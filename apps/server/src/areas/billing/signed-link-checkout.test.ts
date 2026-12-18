// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, households, invoicePaymentIntents, invoices, members, paymentMethods, signedLinks, uuidv7, writeAudit } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, createTranslator } from '@plaingym/shared';
import { TestClock } from '../../core/clock.js';
import { personLocale, withLocale } from '../../core/language.js';
import { createApp } from '../../app.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakeEmail } from '../../infra/email/index.js';
import { BankDebitUnavailable, FakePayments, type CheckoutSession, type Payments } from '../../infra/payments/index.js';
import { StripePayments } from '../../infra/payments/stripe.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { FixtureRecorder, type Tape } from '../../infra/payments/recording.js';
import { recordingTransport, replayTransport } from '../../infra/payments/transport.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { oldMarks, runCatchup, withFailingStep } from '../health/audit-catchup.test-helper.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createSignedLinksService } from '../links/service.js';
import { createCampaignsService } from '../links/campaigns.js';
import { createWaiversService } from '../waivers/waivers.js';
import { demoSignaturePng } from '../../demo/seed/waivers-image.js';
import { createWebhookInbox, createWebhookHealthQuery } from './webhooks/inbox.js';
import { createWebhookInboxRoutes } from './webhooks/inbox.routes.js';
import { composeBillingWebhooks } from './webhooks/handlers/composition.js';
import { unsavedMethodsCatchup } from './webhooks/methods.catchup.js';
import { stripeCustomerCreationsCatchup } from './customers.catchup.js';
import { createSignedLinkCheckout, type CheckoutReturn } from './signed-link-checkout.js';
import { customerUnlinkedAction, recordCustomerUnlinks } from './customers.js';

const db = useTestDatabase(), factory = createFactories(db);
it('replays the invoice reservation by its exact expiry when another link has a same-time audit', async () => {
  const f = await fixture('pay_invoice');
  const other = await f.links.create(f.context, { purpose: 'pay_invoice', householdId: f.household.id,
    invoiceId: f.invoice.id, expiresAt: f.created.link.expiresAt });
  const create = f.fake.createCheckout.bind(f.fake);
  let lost: CheckoutSession | undefined;
  const spy = vi.spyOn(f.fake, 'createCheckout').mockImplementationOnce(async request => {
    lost = await create(request); throw new Error('Reply lost');
  });
  await expect(f.checkout.start(f.gymId, f.linkId)).rejects.toThrow('Reply lost');
  // This newer audit at the same instant belongs to a different reservation, not the invoice's current expiry.
  await db.forGym(f.gymId, tx => writeAudit(tx, { gymId: f.gymId, actorKind: 'system', targetType: 'signed_link',
    targetId: other.link.id, action: 'billing.checkout.reserved', occurredAt: f.clock.now(),
    after: { expiresAt: new Date(f.clock.now().getTime() + 22 * 3600000).toISOString() } }));
  const replay = await f.checkout.start(f.gymId, f.linkId);
  expect(replay.session.id).toBe(lost!.id);
  expect(spy.mock.calls.map(([request]) => request.linkId)).toEqual([f.linkId, f.linkId]);
});
it.each(['time', 'id'] as const)('orders same-expiry Checkout reservations by %s before selecting their link', async order => {
  const f = await fixture('pay_invoice');
  const other = await f.links.create(f.context, { purpose: 'pay_invoice', householdId: f.household.id,
    invoiceId: f.invoice.id, expiresAt: f.created.link.expiresAt });
  const expiresAt = new Date(f.clock.now().getTime() + 23 * 3600000);
  // Distinct pairs for the two cases; the later ID wins only when the audit times tie.
  const firstId = `01900000-0000-7000-8000-00000000000${order === 'time' ? '1' : '3'}`;
  const secondId = `01900000-0000-7000-8000-00000000000${order === 'time' ? '2' : '4'}`;
  await db.forGym(f.gymId, async tx => {
    await tx.update(invoices).set({ checkoutExpiresAt: expiresAt }).where(eq(invoices.id, f.invoice.id));
    await writeAudit(tx, { id: firstId, gymId: f.gymId, actorKind: 'system', targetType: 'signed_link',
      targetId: f.linkId, action: 'billing.checkout.reserved', occurredAt: f.clock.now(), after: { expiresAt: expiresAt.toISOString() } });
    await writeAudit(tx, { id: secondId, gymId: f.gymId, actorKind: 'system', targetType: 'signed_link',
      targetId: other.link.id, action: 'billing.checkout.reservation_renewed', occurredAt: new Date(f.clock.now().getTime() - (order === 'time' ? 1000 : 0)),
      after: { expiresAt: expiresAt.toISOString() } });
  });
  const create = vi.spyOn(f.fake, 'createCheckout');
  await f.checkout.start(f.gymId, f.linkId);
  expect(create.mock.calls[0]![0].linkId).toBe(order === 'time' ? f.linkId : other.link.id);
});
it('replays short card setup with a persisted expiry after a lost response, and renews expired setup', async () => {
  const f = await fixture('update_card'), flow = { successPath: '/join/return', cancelPath: '/join/cancelled', lifetimeMs: 3_600_000 };
  const create = f.provider.createCheckout.bind(f.provider);
  let lost: CheckoutSession | undefined;
  const spy = vi.spyOn(f.provider, 'createCheckout').mockImplementationOnce(async request => {
    lost = await create(request); throw new Error('lost response');
  });
  await expect(f.checkout.start(f.gymId, f.linkId, false, flow)).rejects.toThrow('lost response');
  f.clock.advance(60_000);
  const retries = await Promise.all([f.checkout.start(f.gymId, f.linkId, false, flow), f.checkout.start(f.gymId, f.linkId, false, flow)]);
  expect(retries.map(r => r.session.id)).toEqual([lost!.id, lost!.id]);
  expect(retries.map(r => r.expiresAt)).toEqual(['2026-10-27T13:00:00.000Z', '2026-10-27T13:00:00.000Z']);
  expect(spy.mock.calls.every(([request]) => request.expiresAt?.toISOString() === spy.mock.calls[0]![0].expiresAt?.toISOString())).toBe(true);
  expect(spy.mock.calls[0]![0]).toMatchObject({ mode: 'setup', successUrl: origin + '/join/return', cancelUrl: origin + '/join/cancelled' });
  const firstKey = spy.mock.calls[0]![0].idempotencyKey;
  f.clock.advance(3_600_000);
  const renewed = await f.checkout.start(f.gymId, f.linkId, false, flow);
  expect(renewed.session.id).not.toBe(lost!.id);
  expect(spy.mock.calls.at(-1)![0].idempotencyKey).not.toBe(firstKey);
});
const origin = 'https://gym.example.test', secret = 'synthetic-signing-secret';
async function fixture(purpose: 'pay_invoice' | 'update_card' | 'onboarding' = 'update_card', stripe = false, currency = 'USD', bankDebitsEnabled = false,
  timezone = 'UTC', language = 'en') {
  const gymId = uuidv7(), clock = new TestClock('2026-10-27T12:00:00Z');
  await factory('gyms', gymId, { currency, billingEnabled: true, memberEmailsEnabled: true, bankDebitsEnabled, timezone, language });
  const household = await factory('households', gymId, { stripeCustomerId: 'cus_fixture', email: 'payer@example.test' });
  const member = await factory('members', gymId, { householdId: household.id });
  const invoice = await factory('invoices', gymId, { householdId: household.id, number: 1, status: 'open', amountCents: 100, kind: 'one_off' });
  const fake = new FakePayments(gymId, clock, secret), transport = new StripeFixtures(gymId, clock.now().getTime() / 1000);
  fake.seedCustomer({ id: 'cus_fixture', email: household.email! });
  let provider: Payments = stripe ? new StripePayments(gymId, { transport, clock, webhookSecret: secret }) : fake;
  const paymentsFor = async () => provider;
  const jobs = new FakeJobs(clock), email = new FakeEmail();
  const settings = createGymSettingsAccessor({ scope: db.forGym, clock });
  const links = createSignedLinksService({ scope: db.forGym, clock });
  const campaigns = createCampaignsService({ scope: db.forGym, clock, jobs, paymentsFor,
    delivery: { prepare: async () => ({ gymId, email, origin, gymName: 'Gym', memberEmailsEnabled: true, t: createTranslator({}) }) } });
  const context = { gymId, actor: { kind: 'system' as const } };
  const campaign = await factory('linkCampaigns', gymId, { purpose });
  const created = await links.create(context, { householdId: household.id, campaignId: campaign.id,
    expiresAt: '2026-11-27T12:00:00Z', ...(purpose === 'pay_invoice' ? { purpose, invoiceId: invoice.id } : { purpose }) });
  const linkId = created.link.id;
  const checkout = createSignedLinkCheckout({ scope: db.forGym, clock, paymentsFor, originFor: async () => origin });
  const callback = vi.fn(async (gym: string, link: string, session: string) => {
    try { await checkout.complete(gym, link, session); }
    catch (error) { if (!(error instanceof AppError && error.code === 'not_found')) throw error; }
  });
  const inbox = createWebhookInbox({ scope: db.forGym, system: db.forSystem, clock, jobs, gymSettings: settings, paymentsFor });
  composeBillingWebhooks({ scope: db.forGym, clock, inbox, jobs, settings, paymentsFor,
    afterCheckoutRecorded: callback, prepare: async () => ({ email, origin }), staffRecipients: async () => [] });
  const app = createApp({ clock, skipSetup: true, contributions: { routes: createWebhookInboxRoutes(inbox) },
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
    session: async (_c, next) => { await next(); }, authorize: () => async (_c, next) => { await next(); } });
  const jobContext = { gymId, clock, timezone: 'UTC', attempt: 1, jobId: uuidv7() };
  async function deliver(session: CheckoutSession, type = 'checkout.session.completed', eventId = 'evt_' + uuidv7()) {
    const kind = type.startsWith('setup_') ? 'setup' : type.startsWith('payment_') ? 'charge' : 'checkout';
    const objectId = kind === 'setup' ? session.setupId! : kind === 'charge' ? session.chargeId! : session.id;
    const payload = stripe ? { id: eventId, object: 'event', type, livemode: false,
      data: { object: { id: objectId, object: kind === 'setup' ? 'setup_intent' : kind === 'charge' ? 'payment_intent' : 'checkout.session', metadata: { gym_id: gymId } } } }
      : { id: eventId, type, gymId, objectKind: kind, objectId };
    const body = JSON.stringify(payload), timestamp = Math.floor(clock.now().getTime() / 1000);
    const signature = stripe ? `t=${timestamp},v1=${createHmac('sha256', secret).update(timestamp + '.' + body).digest('hex')}`
      : fake.signWebhook(new TextEncoder().encode(body));
    expect((await app.request(origin + '/webhooks/stripe', { method: 'POST', body, headers: { 'stripe-signature': signature } })).status).toBe(200);
    return eventId;
  }
  async function finish(id: string) {
    if (!stripe) return fake.completeCheckout(id);
    if (transport.objects.has(id)) transport.completeCheckout(id);
    const found = await provider.readPaymentObject({ kind: 'checkout', id });
    if (found.status !== 'found' || found.value.kind !== 'checkout') throw new Error('Checkout missing');
    return found.value.object;
  }
  const used = () => db.forGym(gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.action, 'signed_link.used'), eq(auditEvents.targetId, linkId))));
  const dispatch = (eventId: string, replay = false) => inbox.dispatch({ eventId, replay }, jobContext);
  const health = () => createWebhookHealthQuery(db.forGym).get(gymId);
  return { gymId, clock, household, member, invoice, fake, transport, links, campaigns, campaign, context, created, linkId,
    checkout, callback, inbox, email, deliver, dispatch, finish, used, health,
    get provider() { return provider; },
    setProvider(value: Payments) { provider = value; } };
}

async function tapeFor(f: Awaited<ReturnType<typeof fixture>>, name: string, extraIds: string[] = []) {
  const location = new URL(`./signed-link-checkout.${name}.synthetic.json`, import.meta.url);
  const recording = process.env.RECORD_LINK_CHECKOUT_FIXTURES === '1', recorder = new FixtureRecorder(f.gymId);
  const ids = [f.gymId, f.invoice.id, f.linkId, ...extraIds];
  const placeholder = (index: number) => `00000000-0000-7000-8000-${String(index + 1).padStart(12, '0')}`;
  const bind = (body: string, replay: boolean) => ids.reduce((text, id, index) =>
    replay ? text.replaceAll(placeholder(index), id) : text.replaceAll(id, placeholder(index)), body);
  const replay = recording ? undefined : replayTransport(JSON.parse(bind(await readFile(location, 'utf8'), true)) as Tape, f.gymId);
  f.setProvider(new StripePayments(f.gymId, { clock: f.clock, webhookSecret: secret,
    transport: replay ?? recordingTransport(f.transport, recorder) }));
  return async () => {
    if (recording) await writeFile(location, bind(JSON.stringify({
      $comment: 'SPDX-License-Identifier: AGPL-3.0-only; synthetic Stripe API exchanges, no real account', ...recorder.tape,
    }, null, 2), false) + '\n');
    else replay!.assertConsumed();
  };
}

describe('state an earlier release left only in audit rows', () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const audited = (f: Fixture, action: string, targetType: string, targetId: string, values: { before?: unknown; after: unknown }) =>
    db.forGym(f.gymId, tx => writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action, targetType, targetId, occurredAt: f.clock.now(), ...values }));
  /** A household the earlier release unlinked when it saved a live key, and its next customer creation. */
  async function unlinkedHousehold() {
    const f = await fixture('pay_invoice');
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: null }).where(eq(households.id, f.household.id)));
    await oldMarks(db.forGym, f.gymId);
    await audited(f, 'integrations.stripe_saved', 'gym', f.gymId, { before: { mode: 'test' }, after: { mode: 'live' } });
    const unlinked = await audited(f, customerUnlinkedAction, 'household', f.household.id, { after: { customerId: null, reason: 'stripe_mode_changed' } });
    const create = f.fake.createCustomer.bind(f.fake), spy = vi.spyOn(f.fake, 'createCustomer');
    return { f, create, spy, keys: () => spy.mock.calls.map(([request]) => request.idempotencyKey),
      key: `household:${f.household.id}:customer`, unlinked: unlinked.id };
  }
  it('makes one customer, in the generation its unlink started', async () => {
    const { f, create, spy, keys, key, unlinked } = await unlinkedHousehold();
    // The 15-minute job runs while Stripe answers.
    spy.mockImplementationOnce(async request => {
      const customer = await create(request);
      await runCatchup(db.forGym, f.gymId);
      return customer;
    });
    await f.checkout.start(f.gymId, f.linkId);
    expect(keys()).toEqual([`${key}:after:${unlinked}`]);
    expect(await db.forGym(f.gymId, tx => tx.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.action, customerUnlinkedAction))))
      .toEqual([{ id: unlinked }]);
  });
  it('still makes a customer when a step fails', async () => {
    const { f, keys, key } = await unlinkedHousehold();
    await withFailingStep(stripeCustomerCreationsCatchup, () => f.checkout.start(f.gymId, f.linkId));
    expect(keys()).toEqual([key]);
  });

  /** A finished bank setup whose method the earlier release revoked before it was saved. */
  async function revokedSetup() {
    const f = await fixture('update_card', false, 'USD', true);
    const opened = await f.checkout.start(f.gymId, f.linkId);
    const session = f.fake.completeCheckout(opened.session.id, { method: 'us_bank_account' });
    await oldMarks(db.forGym, f.gymId);
    await audited(f, 'billing.payment_method.unsaved_revoked', 'household', f.household.id,
      { after: { paymentMethodId: session.paymentMethodId, invoiceId: f.invoice.id } });
    return { f, session, saved: () => db.forGym(f.gymId, tx => tx.select({ processorId: paymentMethods.processorId }).from(paymentMethods)) };
  }
  it('saves no revoked bank method when its payer returns or starts again', async () => {
    const returned = await revokedSetup();
    expect(await returned.f.checkout.complete(returned.f.gymId, returned.f.linkId, returned.session.id)).toBe(false);
    expect(await returned.saved()).toEqual([]);
    const restarted = await revokedSetup();
    expect((await restarted.f.checkout.start(restarted.f.gymId, restarted.f.linkId)).session.id).not.toBe(restarted.session.id);
    expect(await restarted.saved()).toEqual([]);
  });
  it('still completes a return when the step fails', async () => {
    const { f, session, saved } = await revokedSetup();
    expect(await withFailingStep(unsavedMethodsCatchup, () => f.checkout.complete(f.gymId, f.linkId, session.id))).toBe(true);
    expect(await saved()).toEqual([{ processorId: session.paymentMethodId }]);
  });
});

describe('bank-enabled signed Checkout', () => {
  for (const purpose of ['update_card', 'pay_invoice'] as const) it.each(['USD', 'CAD'])('offers bank payment in ' + purpose + ' for %s', async currency => {
    const f = await fixture(purpose, true, currency, true);
    const recorder = new FixtureRecorder(f.gymId);
    f.setProvider(new StripePayments(f.gymId, { clock: f.clock, webhookSecret: secret, transport: recordingTransport(f.transport, recorder) }));
    const { session } = await f.checkout.start(f.gymId, f.linkId);
    const exchanges = recorder.tape.exchanges.filter(entry => (entry.input as { method: string }).method === 'POST');
    expect(exchanges).toHaveLength(1);
    const wire = JSON.stringify({ ...recorder.tape, exchanges }, null, 2).replaceAll(f.gymId, '00000000-0000-7000-8000-000000000001')
      .replaceAll(f.invoice.id, '00000000-0000-7000-8000-000000000002').replaceAll(f.linkId, '00000000-0000-7000-8000-000000000003') + '\n';
    const location = new URL('./signed-link-checkout.' + purpose + '.' + currency + '.synthetic.json', import.meta.url);
    if (process.env.RECORD_LINK_CHECKOUT_FIXTURES === '1') await writeFile(location, wire);
    expect(JSON.parse(wire)).toEqual(JSON.parse(await readFile(location, 'utf8')));
    const method = currency === 'USD' ? 'us_bank_account' : 'acss_debit';
    expect(exchanges[0]!.input).toMatchObject({ params: { allowed_payment_method_types: ['card', method],
      ...(currency === 'CAD' ? { payment_method_options: { acss_debit: { mandate_options: {
        interval_description: 'Membership dues on each billing date, and other charges you approve' } } } } : {}) } });
    f.transport.completeCheckout(session.id, { method });
    await f.dispatch(await f.deliver(session));
    expect(await f.used()).toHaveLength(1);
    if (purpose === 'pay_invoice') {
      expect(await f.links.resolve(f.gymId, f.created.token, { linkId: f.linkId, sessionId: session.id })).toEqual({ status: 'used', processing: true });
      expect(await f.links.resolve(f.gymId, f.created.token)).toEqual({ status: 'used' });
      expect(await f.links.resolve(f.gymId, f.created.token, { linkId: f.linkId, sessionId: 'wrong' })).toEqual({ status: 'used' });
    }
  });
  const padText = { en: 'Membership dues on each billing date, and other charges you approve',
    'pt-BR': 'Mensalidades em cada data de cobrança e outras cobranças que você autorizar' };
  /** A CAD gym with bank debits in `language`, and its payer's own language (null: none saved). */
  async function padFixture(purpose: 'pay_invoice' | 'update_card', language: string, own: string | null) {
    const f = await fixture(purpose, false, 'CAD', true, 'UTC', language);
    const speak = (to: string | null) => db.forGym(f.gymId, tx => tx.update(members)
      .set({ email: f.household.email, language: to }).where(eq(members.id, f.member.id)));
    await speak(own);
    return { f, speak, create: vi.spyOn(f.fake, 'createCheckout') };
  }
  for (const purpose of ['pay_invoice', 'update_card'] as const) it.each([
    ['pt-BR', null, 'pt-BR'], ['pt-BR', 'en', 'en'], ['en', 'pt-BR', 'pt-BR'],
  ] as const)('writes the debit mandate’s schedule for ' + purpose + ' at a %s gym with a payer who saved %s in %s, whatever the request’s language', async (language, own, expected) => {
    const { f, create } = await padFixture(purpose, language, own);
    const request = personLocale(expected === 'en' ? 'pt-BR' : 'en', { language: 'en', region: null });
    await withLocale(request, () => f.checkout.start(f.gymId, f.linkId));
    expect(create.mock.calls.map(([sent]) => sent.bankDebit)).toEqual([{ type: 'acss_debit', intervalDescription: padText[expected] }]);
  });
  it.each(['pay_invoice', 'update_card'] as const)('repeats the same %s request after a lost reply once the payer’s language changed', async purpose => {
    const { f, speak, create } = await padFixture(purpose, 'pt-BR', null);
    create.mockRejectedValueOnce(new Error('Reply lost'));
    await expect(f.checkout.start(f.gymId, f.linkId)).rejects.toThrow('Reply lost');
    await speak('en');
    expect((await f.checkout.start(f.gymId, f.linkId)).session.status).toBe('open');
    expect(create.mock.calls[0]![0].bankDebit).toEqual({ type: 'acss_debit', intervalDescription: padText['pt-BR'] });
    expect(create.mock.calls[1]).toEqual(create.mock.calls[0]);
  });
  it('repeats the English text an earlier release reserved', async () => {
    const { f, create } = await padFixture('update_card', 'pt-BR', null), bankDebit = { type: 'acss_debit', intervalDescription: padText.en };
    await db.forGym(f.gymId, tx => writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: 'billing.checkout.methods_reserved',
      targetType: 'signed_link', targetId: f.linkId, before: { attemptKey: `signed-link:${f.linkId}:setup` }, after: { bankDebit }, occurredAt: f.clock.now() }));
    await f.checkout.start(f.gymId, f.linkId);
    expect(create.mock.calls.map(([sent]) => sent.bankDebit)).toEqual([bankDebit]);
  });
  it('reuses a card fallback after the provider creates it but its reply is lost', async () => {
    const f = await fixture('pay_invoice', false, 'USD', true);
    const send = f.fake.createCheckout.bind(f.fake);
    let created: CheckoutSession | undefined;
    const create = vi.spyOn(f.fake, 'createCheckout').mockRejectedValueOnce(new BankDebitUnavailable()).mockImplementationOnce(async request => {
      created = await send(request);
      throw new Error('Reply lost');
    });
    await expect(f.checkout.start(f.gymId, f.linkId)).rejects.toThrow('Reply lost');
    expect((await f.checkout.start(f.gymId, f.linkId)).session.id).toBe(created!.id);
    expect(create.mock.calls[2]).toEqual(create.mock.calls[1]);
  });
  it.each(['pay_invoice', 'update_card', 'onboarding'] as const)('falls back to a card for %s and audits the refused link', async purpose => {
    const f = await fixture(purpose, false, 'USD', true);
    const create = vi.spyOn(f.fake, 'createCheckout').mockRejectedValueOnce(new BankDebitUnavailable());
    const { session } = await f.checkout.start(f.gymId, f.linkId);
    expect(session.status).toBe('open');
    const [bank, card] = create.mock.calls.map(([request]) => request);
    const { bankDebit, ...request } = bank!;
    expect(bankDebit).toEqual({ type: 'us_bank_account' });
    expect(card).toEqual({ ...request, idempotencyKey: bank!.idempotencyKey + ':card' });
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.bank_debits.unavailable'))))
      .toMatchObject([{ targetId: f.linkId }]);
  });
});

describe('signed-link audit regressions with real PostgreSQL', () => {
  it.each([[32, 'CAD', 'below_minimum'], [1255, 'KWD', 'off_step']] as const)(
    'refuses an invoice of %s %s before Checkout, including a drop-in one-off', async (amountCents, currency, reason) => {
      const f = await fixture('pay_invoice', true, currency);
      // Replay only: a rejected invoice must consume no recorded Stripe exchange.
      await tapeFor(f, 'pay_invoice');
      const create = vi.spyOn(f.provider, 'createCheckout');
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ amountCents }).where(eq(invoices.id, f.invoice.id)));
      const fee = await factory('chargeTypes', f.gymId, { name: 'Drop-in', amountCents: 1000 });
      await factory('invoiceLineItems', f.gymId, { householdId: f.household.id, invoiceId: f.invoice.id, chargeTypeId: fee.id,
        kind: 'charge', description: 'Drop-in', amountCents });
      await expect(f.checkout.start(f.gymId, f.linkId)).rejects.toMatchObject({ code: 'conflict', details: { reason: [reason] }, message: expect.stringContaining('manual payment') });
      expect(create).not.toHaveBeenCalled();
      const [invoice] = await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, f.invoice.id)));
      expect(invoice).toMatchObject({ status: 'open', checkoutSessionId: null, checkoutExpiresAt: null });
    });
  for (const stripe of [false, true]) describe(stripe ? 'Stripe synthetic tapes' : 'fake provider', () => {
    async function payFixture() {
      const f = await fixture('pay_invoice', stripe);
      const b = await f.links.create(f.context, { purpose: 'pay_invoice', householdId: f.household.id,
        invoiceId: f.invoice.id, expiresAt: f.created.link.expiresAt });
      return Object.assign(f, { b });
    }
    it.each(['second', 'completed', 'same', 'same-completed'] as const)('recovers a lost Checkout response for the %s link path', async path => {
      const f = await payFixture(), done = stripe ? await tapeFor(f, 'lost-' + path, [f.b.link.id]) : async () => {};
      const create = f.provider.createCheckout.bind(f.provider);
      let lost: CheckoutSession | undefined;
      const calls = vi.spyOn(f.provider, 'createCheckout').mockImplementationOnce(async request => {
        lost = await create(request);
        throw new Error('Lost Checkout response');
      });
      await expect(f.checkout.start(f.gymId, f.linkId)).rejects.toThrow('Lost Checkout response');
      expect(lost).toBeDefined();
      const saved = () => db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, f.invoice.id)));
      expect((await saved())[0]!.checkoutSessionId).toBeNull();
      if (path === 'completed' || path === 'same-completed') await f.finish(lost!.id);
      if (path === 'completed' || path === 'same-completed') {
        await expect(f.checkout.start(f.gymId, path === 'completed' ? f.b.link.id : f.linkId)).rejects.toMatchObject({ code: 'conflict' });
        expect((await saved())[0]!.checkoutSessionId).toBe(lost!.id);
        expect(calls).toHaveBeenCalledTimes(2);
      } else {
        const replacement = await f.checkout.start(f.gymId, path === 'same' ? f.linkId : f.b.link.id);
        expect(replacement.session.metadata.linkId).toBe(path === 'same' ? f.linkId : f.b.link.id);
        expect(replacement.session.id === lost!.id).toBe(path === 'same');
        expect(await f.provider.readPaymentObject({ kind: 'checkout', id: lost!.id }))
          .toMatchObject({ value: { object: { status: path === 'same' ? 'open' : 'expired' } } });
        if (path === 'second') {
          expect(calls.mock.calls[2]![0].idempotencyKey).not.toBe(calls.mock.calls[0]![0].idempotencyKey);
          expect(calls.mock.calls[2]![0].idempotencyKey).not.toContain(f.b.link.id);
        }
      }
      expect(calls.mock.calls[1]![0]).toEqual(calls.mock.calls[0]![0]);
      await done();
    });
    it('does not replay Checkout for another gym or a link pointing outside its household', async () => {
      const f = await payFixture(), otherGym = uuidv7();
      await factory('gyms', otherGym);
      const other = await factory('households', f.gymId);
      const create = vi.spyOn(f.provider, 'createCheckout');
      await expect(f.checkout.start(otherGym, f.linkId)).rejects.toMatchObject({ code: 'not_found' });
      await expect(f.links.create(f.context, { householdId: other.id, purpose: 'pay_invoice', invoiceId: f.invoice.id,
        expiresAt: f.created.link.expiresAt })).rejects.toMatchObject({ code: 'not_found' });
      expect(create).not.toHaveBeenCalled();
    });
    it('expires the abandoned link session and completes only the replacement link from its webhook', async () => {
      const f = await payFixture(), done = stripe ? await tapeFor(f, 'handover', [f.b.link.id]) : async () => {};
      const a = await f.checkout.start(f.gymId, f.linkId), b = await f.checkout.start(f.gymId, f.b.link.id);
      expect(b.session.id).not.toBe(a.session.id);
      expect(b.session.metadata.linkId).toBe(f.b.link.id);
      expect(await f.provider.readPaymentObject({ kind: 'checkout', id: a.session.id })).toMatchObject({ value: { object: { status: 'expired' } } });
      await f.dispatch(await f.deliver(await f.finish(b.session.id)));
      expect((await f.links.get(f.gymId, f.b.link.id)).usedAt).not.toBeNull();
      expect((await f.links.get(f.gymId, f.linkId)).usedAt).toBeNull();
      expect(await f.checkout.complete(f.gymId, f.linkId, b.session.id)).toBe(false);
      expect(await f.checkout.complete(f.gymId, f.linkId, null)).toBe(false);
      expect(await f.used()).toHaveLength(0);
      await done();
    });
    it('hands the open invoice back to A when A reopens, with one renewal per handover', async () => {
      const f = await payFixture(), done = stripe ? await tapeFor(f, 'handover-reverse', [f.b.link.id]) : async () => {};
      const a = await f.checkout.start(f.gymId, f.linkId), b = await f.checkout.start(f.gymId, f.b.link.id);
      const again = await f.checkout.start(f.gymId, f.linkId);
      expect(new Set([a.session.id, b.session.id, again.session.id]).size).toBe(3);
      expect(again.session.metadata.linkId).toBe(f.linkId);
      expect(await f.provider.readPaymentObject({ kind: 'checkout', id: b.session.id })).toMatchObject({ value: { object: { status: 'expired' } } });
      expect((await f.checkout.start(f.gymId, f.linkId)).session.id).toBe(again.session.id);
      const renewals = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.checkout.expired')));
      expect(renewals).toHaveLength(2);
      await done();
    });
    it.each([false, true])('returns conflict without a second session when payment wins (during expire: %s)', async racing => {
      const f = await payFixture(), done = stripe ? await tapeFor(f, racing ? 'handover-race' : 'handover-paid', [f.b.link.id]) : async () => {};
      const a = await f.checkout.start(f.gymId, f.linkId);
      if (!racing) await f.finish(a.session.id);
      else if (stripe) {
        const request = f.transport.request.bind(f.transport);
        vi.spyOn(f.transport, 'request').mockImplementation(async input => {
          if (input.path.endsWith('/expire')) f.transport.completeCheckout(a.session.id);
          return request(input);
        });
      } else vi.spyOn(f.fake, 'expireCheckout').mockImplementationOnce(async () =>
        ({ status: 'already_completed', session: f.fake.completeCheckout(a.session.id) }));
      const create = vi.spyOn(f.provider, 'createCheckout');
      await expect(f.checkout.start(f.gymId, f.b.link.id)).rejects.toMatchObject({ code: 'conflict', message: 'Checkout is no longer open' });
      expect(create).not.toHaveBeenCalled();
      expect((await db.forGym(f.gymId, tx => tx.select().from(invoices)))[0]!.checkoutSessionId).toBe(a.session.id);
      await done();
    });
    it('keeps an older untagged session shared when another invoice link starts', async () => {
      const f = await payFixture(), done = stripe ? await tapeFor(f, 'legacy-shared', [f.b.link.id]) : async () => {};
      const legacy = await f.provider.createCheckout({ mode: 'payment', customerId: f.household.stripeCustomerId!,
        invoiceId: f.invoice.id, amount: 100, currency: 'usd', saveForOffSession: false,
        successUrl: origin, cancelUrl: origin, idempotencyKey: 'legacy-shared' });
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: legacy.id,
        checkoutExpiresAt: new Date(f.clock.now().getTime() + 23 * 3600000) }).where(eq(invoices.id, f.invoice.id)));
      const expire = vi.spyOn(f.provider, 'expireCheckout');
      expect((await f.checkout.start(f.gymId, f.b.link.id)).session.id).toBe(legacy.id);
      expect(expire).not.toHaveBeenCalled();
      await done();
    });
    it.each(['pay_invoice', 'update_card', 'onboarding'] as const)('preserves legacy %s browser completion without a start association', async purpose => {
      const f = await fixture(purpose, stripe), done = stripe ? await tapeFor(f, 'legacy-' + purpose) : async () => {};
      const legacy = await f.provider.createCheckout({ mode: purpose === 'pay_invoice' ? 'payment' : 'setup',
        customerId: f.household.stripeCustomerId!, invoiceId: f.invoice.id, amount: 100, currency: 'usd', saveForOffSession: true,
        successUrl: origin, cancelUrl: origin, idempotencyKey: 'legacy' });
      const session = await f.finish(legacy.id);
      expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(false); // Webhook writes are still required.
      if (purpose === 'pay_invoice' && !stripe) { // The recorded tapes replay their reads in order.
        // Another debit leaving the invoice processing doesn't complete an untagged Checkout.
        const [before] = await db.forGym(f.gymId, tx => tx.select({ status: invoices.status }).from(invoices).where(eq(invoices.id, f.invoice.id)));
        await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'processing' }).where(eq(invoices.id, f.invoice.id)));
        expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(false);
        await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: before!.status }).where(eq(invoices.id, f.invoice.id)));
      }
      await f.dispatch(await f.deliver(session));
      expect(f.callback).not.toHaveBeenCalled();
      if (purpose === 'onboarding') {
        const template = await factory('waiverTemplates', f.gymId);
        expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(false);
        const uploads = new FakeUploads(f.gymId, f.clock);
        const waivers = createWaiversService({ scope: db.forGym, clock: f.clock, uploadsFor: async () => uploads });
        const image = await waivers.uploadSignedLink(f.gymId, f.linkId, f.member.id, demoSignaturePng());
        await waivers.signSignedLink(f.gymId, f.linkId, { memberId: f.member.id, templateId: template.id, templateVersion: template.version,
          ...image, consent: true, signer: { kind: 'guardian', name: 'Payer', relationship: 'Parent' } }, { timezone: 'UTC', ipAddress: 'unknown' });
        expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(true);
      } else {
        if (purpose === 'update_card') {
          await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ revokedAt: f.clock.now(), isDefault: false }));
          expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(false);
          await db.forGym(f.gymId, tx => tx.update(paymentMethods).set({ revokedAt: null }));
        }
        expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(true);
        expect(await f.used()).toHaveLength(1);
      }
      await done();
    });
    it.each(['partially_refunded', 'refunded'] as const)('preserves legacy invoice completion after it is %s', async status => {
      const f = await fixture('pay_invoice', stripe), done = stripe ? await tapeFor(f, 'legacy-' + status) : async () => {};
      const legacy = await f.provider.createCheckout({ mode: 'payment', customerId: f.household.stripeCustomerId!,
        invoiceId: f.invoice.id, amount: 100, currency: 'usd', saveForOffSession: false,
        successUrl: origin, cancelUrl: origin, idempotencyKey: 'legacy' });
      const session = await f.finish(legacy.id);
      await f.dispatch(await f.deliver(session));
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ status }).where(eq(invoices.id, f.invoice.id)));
      expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(true);
      await done();
    });
    it('refuses a legacy setup from another household and a paid session tagged to another link', async () => {
      const f = await fixture('update_card', stripe), done = stripe ? await tapeFor(f, 'legacy-isolation') : async () => {};
      const legacy = await f.provider.createCheckout({ mode: 'setup', customerId: f.household.stripeCustomerId!,
        saveForOffSession: true, successUrl: origin, cancelUrl: origin, idempotencyKey: 'legacy' });
      const session = await f.finish(legacy.id);
      await f.dispatch(await f.deliver(session));
      const otherHousehold = await factory('households', f.gymId, { stripeCustomerId: 'cus_other' });
      const other = await f.links.create(f.context, { purpose: 'update_card', householdId: otherHousehold.id, expiresAt: f.created.link.expiresAt });
      expect(await f.checkout.complete(f.gymId, other.link.id, session.id)).toBe(false);
      const tagged = await f.checkout.start(f.gymId, f.linkId), complete = await f.finish(tagged.session.id);
      await f.dispatch(await f.deliver(complete));
      const second = await f.links.create(f.context, { purpose: 'update_card', householdId: f.household.id, expiresAt: f.created.link.expiresAt });
      expect(await f.checkout.complete(f.gymId, second.link.id, complete.id)).toBe(false);
      await done();
    });
    it('accepts an intent before Checkout completes, then completes exactly once and replays both', async () => {
      const f = await fixture('pay_invoice', stripe), done = stripe ? await tapeFor(f, 'intent-before-checkout') : async () => {};
      const opened = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(opened.session.id);
      let sessionComplete = false;
      if (stripe && f.transport.objects.has(session.id)) f.transport.objects.get(session.id)!.status = 'open';
      if (!stripe) {
        const read = f.fake.readPaymentObject.bind(f.fake);
        vi.spyOn(f.fake, 'readPaymentObject').mockImplementation(async reference => {
          const result = await read(reference);
          if (!sessionComplete && result.status === 'found' && result.value.kind === 'checkout')
            result.value.object = { ...result.value.object, status: 'open' };
          return result;
        });
      }
      const intent = await f.deliver(session, 'payment_intent.succeeded');
      await f.dispatch(intent);
      expect(await f.used()).toHaveLength(0);
      expect(f.callback).not.toHaveBeenCalled();
      expect(await f.health()).toMatchObject({ pendingCount: 0, failedCount: 0 });
      sessionComplete = true;
      if (stripe && f.transport.objects.has(session.id)) f.transport.objects.get(session.id)!.status = 'complete';
      const checkout = await f.deliver(session);
      await f.dispatch(checkout);
      const usedAt = (await f.links.get(f.gymId, f.linkId)).usedAt;
      expect(await f.used()).toHaveLength(1);
      await f.dispatch(intent, true); await f.dispatch(checkout, true);
      expect(await f.used()).toHaveLength(1);
      expect((await f.links.get(f.gymId, f.linkId)).usedAt).toBe(usedAt);
      expect(await f.health()).toMatchObject({ pendingCount: 0, failedCount: 0 });
      await done();
    });
    it.each(['association', 'gym', 'link'] as const)('still fails an early intent with a mismatched %s', async mismatch => {
      const f = await fixture('pay_invoice', stripe), done = stripe ? await tapeFor(f, 'intent-mismatch-' + mismatch) : async () => {};
      const opened = await f.provider.createCheckout({ mode: 'payment', customerId: f.household.stripeCustomerId!,
        invoiceId: f.invoice.id, amount: 100, currency: 'usd', saveForOffSession: false, linkId: f.linkId,
        successUrl: origin, cancelUrl: origin, idempotencyKey: 'unassociated' });
      const session = await f.finish(opened.id), otherId = '00000000-0000-7000-8000-999999999999';
      if (mismatch !== 'association') await db.forGym(f.gymId, tx => writeAudit(tx, { gymId: f.gymId, actorKind: 'system',
        action: 'billing.checkout.started', targetType: 'signed_link', targetId: f.linkId, after: { sessionId: session.id }, occurredAt: f.clock.now() }));
      if (mismatch !== 'association') await factory('signedLinkSessions', f.gymId, { linkId: f.linkId, sessionId: session.id, kind: 'checkout', startedAt: f.clock.now() });
      if (stripe && f.transport.objects.has(session.id)) {
        const object = f.transport.objects.get(session.id)!;
        object.status = 'open'; object.metadata = { gym_id: mismatch === 'gym' ? otherId : f.gymId,
          invoice_id: f.invoice.id, link_id: mismatch === 'link' ? otherId : f.linkId };
      } else if (!stripe) {
        const read = f.fake.readPaymentObject.bind(f.fake);
        vi.spyOn(f.fake, 'readPaymentObject').mockImplementation(async reference => {
          const result = await read(reference);
          if (result.status === 'found' && result.value.kind === 'checkout') result.value.object = { ...session,
            status: 'open', metadata: { ...session.metadata, gymId: mismatch === 'gym' ? otherId : f.gymId,
              linkId: mismatch === 'link' ? otherId : f.linkId } };
          return result;
        });
      }
      await expect(f.dispatch(await f.deliver(session, 'payment_intent.succeeded'))).rejects.toThrow(/association|mismatch|unresolved/);
      expect(f.callback).not.toHaveBeenCalled(); expect(await f.used()).toHaveLength(0);
      expect(await f.health()).toMatchObject({ failedCount: 1 });
      await done();
    });
  });
});

describe('card setup recovery with real PostgreSQL', () => {
  it.each([true, false])('starts a new setup for the new customer once the household’s customer ID was cleared, never the old session (start names its customer: %s)', async names => {
    const f = await fixture('update_card'), first = await f.checkout.start(f.gymId, f.linkId);
    // A switch from test to live clears the ID and audits it, as Settings → Payments does. A start for the old customer
    // that commits after the unlink (it read the household before the switch) is still recognised as the old customer's.
    await db.forGym(f.gymId, async tx => {
      await tx.update(households).set({ stripeCustomerId: null }).where(eq(households.id, f.household.id));
      const [unlinked] = await tx.insert(auditEvents).values({ gymId: f.gymId, actorKind: 'system', action: customerUnlinkedAction,
        targetType: 'household', targetId: f.household.id, before: { customerId: 'cus_fixture' }, after: { customerId: null },
        occurredAt: f.clock.now() }).returning({ id: auditEvents.id });
      await recordCustomerUnlinks(tx, f.gymId, [{ householdId: f.household.id, generationId: unlinked!.id }]);
    });
    await db.forGym(f.gymId, tx => tx.insert(auditEvents).values({ gymId: f.gymId, actorKind: 'system', action: 'billing.card_setup.started',
      targetType: 'signed_link', targetId: f.linkId, after: names ? { sessionId: first.session.id, customerId: 'cus_fixture' } : { sessionId: first.session.id },
      occurredAt: f.clock.now() }));
    const create = vi.spyOn(f.fake, 'createCheckout');
    const next = await f.checkout.start(f.gymId, f.linkId);
    const customerId = (await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.household.id))))[0]!.stripeCustomerId;
    expect(customerId).not.toBe('cus_fixture');
    expect(next.session).toMatchObject({ status: 'open', mode: 'setup', customerId });
    expect(next.session.id).not.toBe(first.session.id);
    expect(create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ idempotencyKey: `signed-link:${f.linkId}:setup:after:${first.session.id}` }));
    expect((await f.checkout.start(f.gymId, f.linkId)).session.id).toBe(next.session.id);
  });
  it('keeps an imported customer ID a test key can’t read, and offers no Checkout, since it may be a live customer', async () => {
    const f = await fixture('update_card', true);
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_ImportedLive' }).where(eq(households.id, f.household.id)));
    await expect(f.checkout.start(f.gymId, f.linkId)).rejects.toMatchObject({ cause: { reason: 'customer_unreadable' } });
    const [household] = await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.household.id)));
    expect(household!.stripeCustomerId).toBe('cus_ImportedLive');
    expect(f.transport.requests.some(request => request.method === 'POST' && request.path === '/v1/checkout/sessions')).toBe(false);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, customerUnlinkedAction)))).toEqual([]);
  });
  it('replaces an imported customer ID the live Stripe account can’t read before Checkout uses it', async () => {
    const f = await fixture('update_card', true);
    f.setProvider(new StripePayments(f.gymId, { transport: f.transport, clock: f.clock, webhookSecret: secret, mode: 'live' }));
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_FromAnotherAccount' }).where(eq(households.id, f.household.id)));
    const started = await f.checkout.start(f.gymId, f.linkId);
    const [household] = await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.household.id)));
    expect(household!.stripeCustomerId).toMatch(/^cus_\d+$/);
    expect(started.session.customerId).toBe(household!.stripeCustomerId);
    expect(f.transport.requests.filter(request => request.method === 'POST' && request.path === '/v1/checkout/sessions')
      .every(request => request.params?.customer === household!.stripeCustomerId)).toBe(true);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, customerUnlinkedAction)));
    expect(audits).toMatchObject([{ targetId: f.household.id, before: { customerId: 'cus_FromAnotherAccount' }, after: { customerId: null, reason: 'unreadable' } }]);
  });
  it('replaces an imported customer the live Stripe account has deleted before Checkout uses it, and records why', async () => {
    const f = await fixture('update_card', true);
    f.setProvider(new StripePayments(f.gymId, { transport: f.transport, clock: f.clock, webhookSecret: secret, mode: 'live' }));
    f.transport.objects.set('cus_Deleted', { id: 'cus_Deleted', object: 'customer', deleted: true });
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_Deleted' }).where(eq(households.id, f.household.id)));
    const started = await f.checkout.start(f.gymId, f.linkId);
    const [household] = await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.household.id)));
    expect(household!.stripeCustomerId).toMatch(/^cus_\d+$/);
    expect(started.session.customerId).toBe(household!.stripeCustomerId);
    expect(f.transport.requests.filter(request => request.method === 'POST' && request.path === '/v1/checkout/sessions')
      .every(request => request.params?.customer === household!.stripeCustomerId)).toBe(true);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, customerUnlinkedAction)));
    expect(audits).toMatchObject([{ targetId: f.household.id, before: { customerId: 'cus_Deleted' }, after: { customerId: null, reason: 'deleted' } }]);
  });
  it('keeps an imported customer ID a test key reads as deleted, and offers no Checkout', async () => {
    const f = await fixture('update_card', true);
    f.transport.objects.set('cus_Deleted', { id: 'cus_Deleted', object: 'customer', deleted: true });
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_Deleted' }).where(eq(households.id, f.household.id)));
    await expect(f.checkout.start(f.gymId, f.linkId)).rejects.toMatchObject({ cause: { reason: 'customer_unreadable' } });
    const [household] = await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.household.id)));
    expect(household!.stripeCustomerId).toBe('cus_Deleted');
    expect(f.transport.requests.some(request => request.method === 'POST' && request.path === '/v1/checkout/sessions')).toBe(false);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, customerUnlinkedAction)))).toEqual([]);
  });
  for (const stripe of [false, true]) {
    const name = stripe ? 'Stripe' : 'fake';
    const saved = (f: Awaited<ReturnType<typeof fixture>>) => db.forGym(f.gymId, tx => tx.select().from(paymentMethods));
    it.each(['onboarding', 'update_card'] as const)(`${name} repairs a missed webhook on %s return and tolerates late delivery`, async purpose => {
      const f = await fixture(purpose, stripe);
      if (purpose === 'onboarding') await factory('waiverTemplates', f.gymId);
      const first = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(first.session.id);
      expect(await saved(f)).toHaveLength(0);
      expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(purpose === 'update_card');
      expect(await saved(f)).toMatchObject([{ processorId: session.paymentMethodId, isDefault: true, revokedAt: null }]);
      expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(purpose === 'update_card');
      await f.dispatch(await f.deliver(session));
      expect(await saved(f)).toHaveLength(1);
      expect(await f.used()).toHaveLength(purpose === 'update_card' ? 1 : 0);
    });
    it.each(['complete', 'expired'] as const)(`${name} replaces a provider-confirmed %s setup with an open session`, async terminal => {
      const f = await fixture('onboarding', stripe), first = await f.checkout.start(f.gymId, f.linkId);
      if (terminal === 'complete') await f.finish(first.session.id);
      else expect(await f.provider.expireCheckout(first.session.id)).toEqual({ status: 'expired' });
      const next = await f.checkout.start(f.gymId, f.linkId);
      expect(next.session).toMatchObject({ status: 'open', mode: 'setup' });
      expect(next.session.id).not.toBe(first.session.id);
      expect((await f.checkout.start(f.gymId, f.linkId)).session.id).toBe(next.session.id);
      expect(await saved(f)).toHaveLength(terminal === 'complete' ? 1 : 0);
    });
    it(`${name} shares one open session across concurrent clicks`, async () => {
      const f = await fixture('onboarding', stripe);
      const starts = await Promise.all(Array.from({ length: 5 }, () => f.checkout.start(f.gymId, f.linkId)));
      expect(new Set(starts.map(s => s.session.id)).size).toBe(1);
      const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.card_setup.started')));
      expect(audits).toHaveLength(1);
    });
    it(`${name} retries a lost renewal response with the same attempt key`, async () => {
      const f = await fixture('onboarding', stripe), first = await f.checkout.start(f.gymId, f.linkId);
      await f.provider.expireCheckout(first.session.id);
      const create = f.provider.createCheckout.bind(f.provider);
      let lost: CheckoutSession | undefined;
      const spy = vi.spyOn(f.provider, 'createCheckout').mockImplementationOnce(async request => {
        lost = await create(request); throw new Error('Connection lost after creation');
      });
      await expect(f.checkout.start(f.gymId, f.linkId)).rejects.toThrow('Connection lost');
      const next = await f.checkout.start(f.gymId, f.linkId);
      expect(next.session.id).toBe(lost!.id);
      expect(spy.mock.calls[0]![0].idempotencyKey).toBe(spy.mock.calls[1]![0].idempotencyKey);
    });
    it(`${name} re-reads an expired cached creation response before exposing the URL`, async () => {
      const f = await fixture('onboarding', stripe);
      // The provider received creation but its response never reached the app's start write.
      const first = await f.provider.createCheckout({ mode: 'setup', customerId: f.household.stripeCustomerId!, linkId: f.linkId,
        successUrl: origin + '/l/return', cancelUrl: origin + '/l/return', saveForOffSession: true,
        idempotencyKey: `signed-link:${f.linkId}:setup` });
      await f.provider.expireCheckout(first.id);
      const next = await f.checkout.start(f.gymId, f.linkId);
      expect(next.session.status).toBe('open'); expect(next.session.id).not.toBe(first.id);
    });
    it(`${name} refuses unknown sessions without blindly creating another`, async () => {
      const f = await fixture('onboarding', stripe), first = await f.checkout.start(f.gymId, f.linkId);
      const read = f.provider.readPaymentObject.bind(f.provider);
      vi.spyOn(f.provider, 'readPaymentObject').mockImplementation(reference => reference.id === first.session.id
        ? Promise.resolve({ status: 'unknown', reference }) : read(reference));
      const create = vi.spyOn(f.provider, 'createCheckout');
      await expect(f.checkout.start(f.gymId, f.linkId)).rejects.toMatchObject({ code: 'unavailable' });
      expect(create).not.toHaveBeenCalled();
    });
    it(`${name} never restores a staff-revoked card during missed-event recovery`, async () => {
      const f = await fixture('onboarding', stripe), first = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(first.session.id);
      await db.forGym(f.gymId, tx => tx.insert(paymentMethods).values({ gymId: f.gymId, householdId: f.household.id,
        processorId: session.paymentMethodId!, last4: '3155', isDefault: false, revokedAt: f.clock.now() }));
      expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(false);
      expect((await saved(f))[0]!.revokedAt).not.toBeNull();
    });
    it.each(['setup_customer', 'setup_link', 'method_customer'] as const)(`${name} refuses a mismatched %s before saving a card`, async mismatch => {
      const f = await fixture('onboarding', stripe), first = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(first.session.id);
      const read = f.provider.readPaymentObject.bind(f.provider);
      vi.spyOn(f.provider, 'readPaymentObject').mockImplementation(async reference => {
        const result = await read(reference);
        if (result.status === 'found' && result.value.kind === 'setup') {
          const object = result.value.object;
          if (mismatch === 'setup_customer') result.value.object = { ...object, customerId: 'cus_other' };
          if (mismatch === 'setup_link') result.value.object = { ...object, metadata: { ...object.metadata, linkId: uuidv7() } };
        }
        if (result.status === 'found' && result.value.kind === 'payment_method' && mismatch === 'method_customer')
          result.value.object = { ...result.value.object, customerId: 'cus_other' };
        return result;
      });
      await expect(f.checkout.complete(f.gymId, f.linkId, session.id)).rejects.toThrow();
      expect(await saved(f)).toHaveLength(0);
    });
    it(`${name} refuses recovery across gyms, households, links and unassociated sessions`, async () => {
      const f = await fixture('onboarding', stripe), first = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(first.session.id);
      const otherHousehold = await factory('households', f.gymId, { stripeCustomerId: 'cus_other' });
      const sameHouseholdLink = await f.links.create(f.context, { purpose: 'onboarding', householdId: f.household.id, expiresAt: f.created.link.expiresAt });
      const otherLink = await f.links.create(f.context, { purpose: 'onboarding', householdId: otherHousehold.id, expiresAt: f.created.link.expiresAt });
      for (const link of [sameHouseholdLink, otherLink]) expect(await f.checkout.complete(f.gymId, link.link.id, session.id)).toBe(false);
      await expect(f.checkout.complete(uuidv7(), f.linkId, session.id)).rejects.toMatchObject({ code: 'not_found' });
      const unassociated = await f.provider.createCheckout({ mode: 'setup', customerId: f.household.stripeCustomerId!, linkId: f.linkId,
        successUrl: origin, cancelUrl: origin, saveForOffSession: true, idempotencyKey: 'unassociated' });
      expect(await f.checkout.complete(f.gymId, f.linkId, (await f.finish(unassociated.id)).id)).toBe(false);
      expect(await saved(f)).toHaveLength(0);
    });
    it.each(['revoked', 'expired'] as const)(`${name} refuses a %s link before recovering any card`, async state => {
      const f = await fixture('onboarding', stripe), first = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(first.session.id);
      if (state === 'revoked') await f.links.revoke(f.context, f.linkId);
      else f.clock.set('2026-12-01T00:00:00Z');
      await expect(f.checkout.complete(f.gymId, f.linkId, session.id)).rejects.toMatchObject({ code: 'not_found' });
      expect(await saved(f)).toHaveLength(0);
    });
  }
});

describe('signed-link webhook completion with real PostgreSQL', () => {
  for (const stripe of [false, true]) for (const [purpose, type] of [
    ['pay_invoice', 'checkout.session.completed'], ['pay_invoice', 'payment_intent.succeeded'],
    ['update_card', 'checkout.session.completed'], ['update_card', 'setup_intent.succeeded'],
  ] as const) it(`${stripe ? 'Stripe' : 'fake'} ${purpose} completes on ${type} without browser return`, async () => {
    const f = await fixture(purpose, stripe), start = await f.checkout.start(f.gymId, f.linkId);
    const session = await f.finish(start.session.id), eventId = await f.deliver(session, type);
    expect((await f.links.get(f.gymId, f.linkId)).usedAt).toBeNull();
    await f.dispatch(eventId);
    expect(await f.used()).toHaveLength(1);
    const usedAt = (await f.links.get(f.gymId, f.linkId)).usedAt;
    expect(f.callback).toHaveBeenCalledWith(f.gymId, f.linkId, session.id);
    expect((await f.campaigns.get(f.gymId, f.campaign.id)).progress).toMatchObject({ completed: 1, pending: 0 });
    f.clock.set('2026-11-05T12:00:00Z');
    expect(await f.campaigns.remindCampaign(f.context, f.campaign.id)).toEqual({ queued: 0 });
    await f.campaigns.scan(f.gymId);
    await f.campaigns.send({ campaignId: f.campaign.id, linkId: f.linkId, occurrence: 'manual:2026-11-05' }, f.gymId);
    expect(f.email.messages).toHaveLength(0);
    await f.dispatch(eventId, true);
    expect(await f.used()).toHaveLength(1);
    expect((await f.links.get(f.gymId, f.linkId)).usedAt).toBe(usedAt);
    expect(await f.health()).toMatchObject({ pendingCount: 0, failedCount: 0 });
  });
  it.each(['pay_invoice', 'update_card'] as const)('serializes %s browser completion racing duplicate webhook dispatches', async purpose => {
    const f = await fixture(purpose), opened = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(opened.session.id);
    const eventId = await f.deliver(session);
    await Promise.all([f.dispatch(eventId), f.dispatch(eventId), f.checkout.complete(f.gymId, f.linkId, session.id)]);
    expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(true);
    expect(await f.used()).toHaveLength(1);
  });
  it('completes the link ID after a real campaign reminder rotates its token during Checkout', async () => {
    const f = await fixture(), opened = await f.checkout.start(f.gymId, f.linkId);
    // Once the 24-hour hold ends a slow Checkout may still be outstanding.
    f.clock.set('2026-10-29T12:00:00Z');
    await f.campaigns.remindCampaign(f.context, f.campaign.id);
    await f.campaigns.send({ campaignId: f.campaign.id, linkId: f.linkId, occurrence: 'manual:2026-10-29' }, f.gymId);
    expect(f.email.messages).toHaveLength(1);
    expect((await f.links.resolve(f.gymId, f.created.token)).status).toBe('not_found');
    const token = f.email.messages[0]!.text.match(/\/l\/([A-Za-z0-9_-]+)/)![1]!;
    expect((await f.links.resolve(f.gymId, token)).status).toBe('active');
    await f.dispatch(await f.deliver(await f.finish(opened.session.id), 'setup_intent.succeeded'));
    expect((await f.links.resolve(f.gymId, token)).status).toBe('used');
    expect(await f.used()).toHaveLength(1);
  });
  it.each(['pay_invoice', 'update_card'] as const)('refuses unrelated, unassociated, wrong-household and wrong-gym sessions for %s', async purpose => {
    const f = await fixture(purpose), opened = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(opened.session.id);
    const unrelated = await f.fake.createCheckout({ mode: session.mode, customerId: session.customerId,
      amount: 100, currency: 'usd', invoiceId: f.invoice.id, successUrl: origin, cancelUrl: origin,
      saveForOffSession: true, idempotencyKey: 'unassociated', linkId: f.linkId });
    f.fake.completeCheckout(unrelated.id);
    expect(await f.checkout.complete(f.gymId, f.linkId, unrelated.id)).toBe(false);
    const other = await f.links.create(f.context, { householdId: f.household.id, expiresAt: f.created.link.expiresAt,
      ...(purpose === 'pay_invoice' ? { purpose, invoiceId: f.invoice.id } : { purpose }) });
    expect(await f.checkout.complete(f.gymId, other.link.id, session.id)).toBe(false);
    const eventId = await f.deliver(session);
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_other' }).where(eq(households.id, f.household.id)));
    expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(false);
    if (purpose === 'update_card') await expect(f.dispatch(eventId)).rejects.toThrow(/customer|household/);
    else {
      // The payer's money arrived, so it waits for staff, and the link says so.
      await f.dispatch(eventId);
      expect(await db.forGym(f.gymId, tx => tx.select().from(invoicePaymentIntents))).toMatchObject([{ invoiceId: f.invoice.id,
        reviewReason: 'checkout_refused', mismatch: 'customer', checkoutSessionId: session.id, resolvedAt: null }]);
      await expect(f.checkout.complete(f.gymId, f.linkId, session.id)).rejects.toMatchObject({ details: { reason: ['checkout_review'] } });
    }
    const gymB = uuidv7(); await factory('gyms', gymB);
    await expect(f.checkout.complete(gymB, f.linkId, session.id)).rejects.toMatchObject({ code: 'not_found' });
    expect(await f.used()).toHaveLength(0);
  });
  it('requires both metadata and the exact persisted audit association for setup webhooks', async () => {
    const f = await fixture(), opened = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(opened.session.id);
    const foreignSetup = { id: 'seti_unrelated', customerId: session.customerId, status: 'succeeded' as const,
      paymentMethodId: session.paymentMethodId!, metadata: session.metadata };
    f.fake.recordSetup(foreignSetup);
    await expect(f.dispatch(await f.deliver({ ...session, setupId: foreignSetup.id }, 'setup_intent.succeeded'))).rejects.toThrow('association');
    expect(f.callback).not.toHaveBeenCalled();
    const other = await f.links.create(f.context, { purpose: 'update_card', householdId: f.household.id, expiresAt: f.created.link.expiresAt });
    f.fake.recordSetup({ ...foreignSetup, metadata: { gymId: f.gymId, linkId: other.link.id } });
    await db.forGym(f.gymId, tx => writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: 'billing.card_setup.started',
      targetType: 'signed_link', targetId: other.link.id, after: { sessionId: session.id }, occurredAt: f.clock.now() }));
    // The session is kept for the first link only, so another link's audit naming it associates nothing.
    await expect(f.dispatch(await f.deliver({ ...session, setupId: foreignSetup.id }, 'setup_intent.succeeded'))).rejects.toThrow(/association|mismatch/);
    expect(await f.used()).toHaveLength(0);
    expect((await f.links.get(f.gymId, other.link.id)).usedAt).toBeNull();
  });
  it('never uses another household or gym link even when the saved card belongs to the same customer', async () => {
    const f = await fixture(), opened = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(opened.session.id);
    const otherHousehold = await factory('households', f.gymId, { stripeCustomerId: 'cus_other' });
    const other = await f.links.create(f.context, { purpose: 'update_card', householdId: otherHousehold.id, expiresAt: f.created.link.expiresAt });
    expect(await f.checkout.complete(f.gymId, other.link.id, session.id)).toBe(false);
    const gymB = uuidv7(); await factory('gyms', gymB);
    const householdB = await factory('households', gymB);
    const linksB = createSignedLinksService({ scope: db.forGym, clock: f.clock });
    const linkB = await linksB.create({ gymId: gymB, actor: { kind: 'system' } }, { purpose: 'update_card', householdId: householdB.id,
      expiresAt: f.created.link.expiresAt });
    for (const linkId of [other.link.id, linkB.link.id]) {
      f.fake.recordSetup({ id: 'seti_wrong_link', customerId: session.customerId, status: 'succeeded',
        paymentMethodId: session.paymentMethodId!, metadata: { gymId: f.gymId, linkId } });
      await expect(f.dispatch(await f.deliver({ ...session, setupId: 'seti_wrong_link' }, 'setup_intent.succeeded'))).rejects.toThrow('association');
    }
    expect(f.callback).not.toHaveBeenCalled();
    for (const [gymId, linkId, service] of [[f.gymId, f.linkId, f.links], [f.gymId, other.link.id, f.links], [gymB, linkB.link.id, linksB]] as const)
      expect((await service.get(gymId, linkId)).usedAt).toBeNull();
  });
  it('refuses a Stripe setup whose metadata gym differs from dispatch', async () => {
    const f = await fixture('update_card', true), opened = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(opened.session.id);
    const eventId = await f.deliver(session, 'setup_intent.succeeded');
    f.transport.objects.get(session.setupId!)!.metadata = { gym_id: uuidv7(), link_id: f.linkId };
    await expect(f.dispatch(eventId)).rejects.toThrow(/gym|unresolved/);
    expect(f.callback).not.toHaveBeenCalled();
    expect(await f.used()).toHaveLength(0);
    expect(await db.forGym(f.gymId, tx => tx.select().from(paymentMethods))).toHaveLength(0);
  });
  it('leaves unsigned onboarding pending and completes through browser return after all waivers are signed', async () => {
    const f = await fixture('onboarding'), template = await factory('waiverTemplates', f.gymId);
    const opened = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(opened.session.id);
    await f.dispatch(await f.deliver(session, 'setup_intent.succeeded'));
    expect((await f.links.get(f.gymId, f.linkId)).usedAt).toBeNull();
    expect(await f.health()).toMatchObject({ pendingCount: 0, failedCount: 0 });
    const uploads = new FakeUploads(f.gymId, f.clock);
    const waivers = createWaiversService({ scope: db.forGym, clock: f.clock, uploadsFor: async () => uploads });
    const image = await waivers.uploadSignedLink(f.gymId, f.linkId, f.member.id, demoSignaturePng());
    await waivers.signSignedLink(f.gymId, f.linkId, { memberId: f.member.id, templateId: template.id, templateVersion: template.version,
      ...image, consent: true, signer: { kind: 'guardian', name: 'Payer', relationship: 'Parent' } }, { timezone: 'UTC', ipAddress: 'unknown' });
    expect(await f.checkout.complete(f.gymId, f.linkId, session.id)).toBe(true);
    expect(await f.used()).toHaveLength(1);
  });
  it.each(['revoked', 'expired'] as const)('records the card but refuses a %s link', async state => {
    const f = await fixture(), opened = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(opened.session.id);
    if (state === 'revoked') await f.links.revoke(f.context, f.linkId);
    else f.clock.set(f.created.link.expiresAt);
    await f.dispatch(await f.deliver(session, 'setup_intent.succeeded'));
    expect(await f.used()).toHaveLength(0);
    expect(await db.forGym(f.gymId, tx => tx.select().from(paymentMethods))).toHaveLength(1);
    await expect(f.checkout.complete(f.gymId, f.linkId, session.id)).rejects.toMatchObject({ code: 'not_found' });
    expect(await f.health()).toMatchObject({ pendingCount: 0, failedCount: 0 });
  });
  it('awaits the callback after the card commits, keeps failures retryable, and completes on retry', async () => {
    const f = await fixture(), opened = await f.checkout.start(f.gymId, f.linkId), session = await f.finish(opened.session.id);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    f.callback.mockImplementationOnce(async () => {
      expect(await db.forGym(f.gymId, tx => tx.select().from(paymentMethods))).toHaveLength(1);
      entered(); await held; throw new Error('Completion interrupted');
    });
    const eventId = await f.deliver(session), running = f.dispatch(eventId);
    const rejected = expect(running).rejects.toThrow('Completion interrupted');
    try { await ready; expect(await f.health()).toMatchObject({ lastProcessedAt: null, pendingCount: 1 }); }
    finally { release(); }
    await rejected;
    expect(await f.health()).toMatchObject({ lastProcessedAt: null, failedCount: 1 });
    await f.dispatch(eventId);
    expect(await f.used()).toHaveLength(1);
    expect(await f.health()).toMatchObject({ pendingCount: 0, failedCount: 0 });
  });
  it.each(['payment', 'setup'] as const)('processes legacy %s Checkouts without link metadata as before', async mode => {
    const f = await fixture();
    const opened = await f.fake.createCheckout({ mode, customerId: f.household.stripeCustomerId!,
      invoiceId: f.invoice.id, amount: 100, currency: 'usd', successUrl: origin, cancelUrl: origin,
      saveForOffSession: true, idempotencyKey: 'legacy' });
    const session = await f.finish(opened.id);
    await f.dispatch(await f.deliver(session));
    expect(f.callback).not.toHaveBeenCalled();
    expect(await f.used()).toHaveLength(0);
    expect(await f.health()).toMatchObject({ pendingCount: 0, failedCount: 0 });
    if (mode === 'payment') expect((await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, f.invoice.id))))[0]!.status).toBe('paid');
  });
  it.each(['pay_invoice', 'update_card'] as const)('replays a synthetic Stripe tape through %s start, recording and completion', async purpose => {
    const f = await fixture(purpose, true), recorder = new FixtureRecorder(f.gymId);
    const location = new URL(`./signed-link-checkout.${purpose}.synthetic.json`, import.meta.url);
    const recording = process.env.RECORD_LINK_CHECKOUT_FIXTURES === '1';
    const bind = (value: string) => value.replaceAll('00000000-0000-7000-8000-000000000001', f.gymId)
      .replaceAll('00000000-0000-7000-8000-000000000002', f.invoice.id)
      .replaceAll('00000000-0000-7000-8000-000000000003', f.linkId);
    const replay = recording ? undefined : replayTransport(JSON.parse(bind(await readFile(location, 'utf8'))) as Tape, f.gymId);
    f.setProvider(new StripePayments(f.gymId, { clock: f.clock, webhookSecret: secret, transport: replay ?? recordingTransport(f.transport, recorder) }));
    const opened = await f.checkout.start(f.gymId, f.linkId);
    if (recording) f.transport.completeCheckout(opened.session.id);
    const eventId = await f.deliver(opened.session);
    await f.dispatch(eventId); await f.dispatch(eventId, true);
    expect(await f.used()).toHaveLength(1);
    if (recording) await writeFile(location, JSON.stringify({ $comment: 'SPDX-License-Identifier: AGPL-3.0-only; synthetic Stripe API exchanges, no real account', ...recorder.tape }, null, 2)
      .replaceAll(f.gymId, '00000000-0000-7000-8000-000000000001').replaceAll(f.invoice.id, '00000000-0000-7000-8000-000000000002')
      .replaceAll(f.linkId, '00000000-0000-7000-8000-000000000003') + '\n');
    else replay!.assertConsumed();
  });
});

describe('fixed return flows with real PostgreSQL', () => {
  it('refuses to open a pay link while its invoice is processing', async () => {
    const f = await fixture('pay_invoice'), create = vi.spyOn(f.fake, 'createCheckout');
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'processing' }).where(eq(invoices.id, f.invoice.id)));
    await expect(f.checkout.start(f.gymId, f.linkId)).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });
  const flow = { successPath: '/join/return', cancelPath: '/join/cancelled', lifetimeMs: 60 * 60 * 1000 };
  const saved = (f: Awaited<ReturnType<typeof fixture>>) => db.forGym(f.gymId, async tx => (await tx.select().from(invoices).where(eq(invoices.id, f.invoice.id)))[0]!);
  it('keeps pay links on /l/return, the provider default expiry and the 23-hour reservation without a flow', async () => {
    const f = await fixture('pay_invoice'), create = vi.spyOn(f.fake, 'createCheckout');
    const opened = await f.checkout.start(f.gymId, f.linkId);
    expect(create.mock.calls[0]![0]).toMatchObject({ successUrl: origin + '/l/return', cancelUrl: origin + '/l/return' });
    expect(create.mock.calls[0]![0]).not.toHaveProperty('expiresAt');
    expect((await saved(f)).checkoutExpiresAt).toEqual(new Date('2026-10-28T11:00:00Z'));
    expect(opened.expiresAt).toBe('2026-10-28T11:00:00.000Z');
  });
  it.each([['a pay link', 'pay_invoice', undefined], ['a join', 'pay_invoice', flow], ['a drop-in', 'pay_invoice', undefined],
    ['a card link', 'update_card', undefined], ['a join that only saves a card', 'update_card', flow]] as const)(
    'has Stripe charge the invoice\'s own currency on %s, and leaves card setup as it was', async (name, purpose, returns) => {
      const f = await fixture(purpose, true, 'CAD');
      if (name === 'a drop-in') {
        const fee = await factory('chargeTypes', f.gymId, { name: 'Drop-in', amountCents: 100 });
        await factory('invoiceLineItems', f.gymId, { householdId: f.household.id, invoiceId: f.invoice.id, chargeTypeId: fee.id,
          kind: 'charge', description: 'Drop-in', amountCents: 100 });
      }
      await f.checkout.start(f.gymId, f.linkId, false, returns);
      const [session] = f.transport.requests.filter(({ method, path }) => method === 'POST' && path === '/v1/checkout/sessions');
      expect(session!.params!.mode).toBe(purpose === 'pay_invoice' ? 'payment' : 'setup');
      if (purpose === 'pay_invoice') expect(session!.params).toMatchObject({ adaptive_pricing: { enabled: false }, line_items: [{ price_data: { currency: 'cad' } }] });
      else expect(session!.params).not.toHaveProperty('adaptive_pricing');
    });
  it('returns to fixed same-origin pages with a short provider expiry, renews after it lapses and completes by webhook', async () => {
    const f = await fixture('pay_invoice'), create = vi.spyOn(f.fake, 'createCheckout');
    const opened = await f.checkout.start(f.gymId, f.linkId, false, flow);
    expect(create.mock.calls[0]![0]).toMatchObject({ successUrl: origin + '/join/return', cancelUrl: origin + '/join/cancelled',
      expiresAt: new Date('2026-10-27T13:00:00Z') });
    expect(opened.expiresAt).toBe('2026-10-27T13:00:00.000Z');
    expect((await f.checkout.start(f.gymId, f.linkId, false, flow)).session.id).toBe(opened.session.id);
    f.clock.set('2026-10-27T13:00:00Z');
    const renewed = await f.checkout.start(f.gymId, f.linkId, false, flow);
    expect(renewed.session.id).not.toBe(opened.session.id);
    expect(create.mock.calls.at(-1)![0]).toMatchObject({ expiresAt: new Date('2026-10-27T14:00:00Z') });
    expect(() => f.fake.completeCheckout(opened.session.id)).toThrow('expired');
    await f.dispatch(await f.deliver(f.fake.completeCheckout(renewed.session.id)));
    expect(await f.used()).toHaveLength(1);
    expect((await saved(f)).status).toBe('paid');
  });
  it('renews a reservation too short for the provider minimum and never reuses a key with other parameters', async () => {
    const lost = async () => {
      const f = await fixture('pay_invoice'), create = vi.spyOn(f.fake, 'createCheckout');
      f.fake.loseNextResponse('createCheckout');
      await expect(f.checkout.start(f.gymId, f.linkId, false, flow)).rejects.toThrow('Provider response lost');
      expect((await saved(f)).checkoutSessionId).toBeNull();
      return { f, create };
    };
    // Twenty-five minutes left: the flow renews rather than ask for an expiry under thirty minutes.
    const short = await lost();
    short.f.clock.set('2026-10-27T12:35:00Z');
    const renewed = await short.f.checkout.start(short.f.gymId, short.f.linkId, false, flow);
    expect(short.create.mock.calls.at(-1)![0]).toMatchObject({ expiresAt: new Date('2026-10-27T13:35:00Z') });
    expect(short.create.mock.calls.at(-1)![0].idempotencyKey).not.toBe(short.create.mock.calls[0]![0].idempotencyKey);
    expect(renewed.expiresAt).toBe('2026-10-27T13:35:00.000Z');
    // A pay link replaying the flow's reservation uses its own key and keeps its own parameters.
    const shared = await lost();
    shared.f.clock.set('2026-10-27T12:10:00Z');
    await shared.f.checkout.start(shared.f.gymId, shared.f.linkId);
    expect(shared.create.mock.calls[1]![0]).toMatchObject({ successUrl: origin + '/l/return' });
    expect(shared.create.mock.calls[1]![0]).not.toHaveProperty('expiresAt');
    expect(shared.create.mock.calls[1]![0].idempotencyKey).toBe(shared.create.mock.calls[0]![0].idempotencyKey.split(':/join')[0]);
  });
  it.each([
    ['an absolute success URL', { ...flow, successPath: 'https://evil.example/join' }],
    ['a protocol-relative cancel path', { ...flow, cancelPath: '//evil.example/join' }],
    ['a query string', { ...flow, successPath: '/join/return?next=https://evil.example' }],
    ['a lifetime below the provider minimum', { ...flow, lifetimeMs: 30 * 60 * 1000 }],
    ['a lifetime beyond the idempotency window', { ...flow, lifetimeMs: 24 * 60 * 60 * 1000 }],
  ])('refuses %s before reserving or calling the provider', async (_name, invalid) => {
    const f = await fixture('pay_invoice'), create = vi.spyOn(f.fake, 'createCheckout');
    await expect(f.checkout.start(f.gymId, f.linkId, false, invalid)).rejects.toMatchObject({ code: 'unavailable' });
    expect(create).not.toHaveBeenCalled();
    expect((await saved(f)).checkoutExpiresAt).toBeNull();
  });
  it('uses setup mode and the fixed return pages for a card-only flow', async () => {
    const f = await fixture('update_card'), create = vi.spyOn(f.fake, 'createCheckout');
    const result = await f.checkout.start(f.gymId, f.linkId, false, flow);
    expect(result.session.mode).toBe('setup');
    expect(create.mock.calls[0]![0]).toMatchObject({ successUrl: origin + '/join/return', cancelUrl: origin + '/join/cancelled',
      expiresAt: new Date('2026-10-27T13:00:00Z') });
  });
  it('audits customer adoption once when Checkout tags an untagged customer and writes none for a tagged customer', async () => {
    const f = await fixture('update_card');
    f.fake.seedCustomer({ id: 'cus_untagged', email: f.household.email!, gymId: null });
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_untagged' }).where(eq(households.id, f.household.id)));
    await f.checkout.start(f.gymId, f.linkId);
    const adopted = await db.forGym(f.gymId, tx => tx.select().from(auditEvents)
      .where(eq(auditEvents.action, 'billing.customer.adopted')));
    expect(adopted).toHaveLength(1);
    expect(adopted[0]).toMatchObject({
      actorKind: 'system', targetType: 'household', targetId: f.household.id,
      after: { customerId: 'cus_untagged', source: 'checkout' },
    });

    const second = await f.links.create(f.context, {
      purpose: 'update_card', householdId: f.household.id, campaignId: f.campaign.id, expiresAt: '2026-11-27T12:00:00Z',
    });
    await f.checkout.start(f.gymId, second.link.id);
    const afterSecond = await db.forGym(f.gymId, tx => tx.select().from(auditEvents)
      .where(eq(auditEvents.action, 'billing.customer.adopted')));
    expect(afterSecond).toHaveLength(1);

    const tagged = await fixture('update_card');
    await tagged.checkout.start(tagged.gymId, tagged.linkId);
    const taggedAudits = await db.forGym(tagged.gymId, tx => tx.select().from(auditEvents)
      .where(eq(auditEvents.action, 'billing.customer.adopted')));
    expect(taggedAudits).toHaveLength(0);
  });
});

describe('an onboarding link keeping a card already on file', () => {
  type Method = { type?: 'card' | 'us_bank_account' | 'acss_debit'; expiryMonth?: number | null; expiryYear?: number | null;
    isDefault?: boolean; revokedAt?: Date | null; mandateId?: string | null; bankName?: string | null };
  /** An onboarding link whose household has one saved method and one current waiver, signed unless `unsigned`. */
  async function kept(method: Method = {}, options: { currency?: string; timezone?: string; unsigned?: boolean; purpose?: 'onboarding' | 'update_card' | 'pay_invoice' } = {}) {
    const f = await fixture(options.purpose ?? 'onboarding', false, options.currency ?? 'USD', false, options.timezone ?? 'UTC');
    const template = await factory('waiverTemplates', f.gymId);
    if (!options.unsigned) await factory('waiverSignatures', f.gymId, { memberId: f.member.id, templateId: template.id });
    const type = method.type ?? 'card';
    const saved = await factory('paymentMethods', f.gymId, { householdId: f.household.id, type, isDefault: method.isDefault ?? true,
      revokedAt: method.revokedAt ?? null, mandateId: method.mandateId ?? null, bankName: method.bankName ?? null,
      ...(type === 'card' ? { expiryMonth: method.expiryMonth === undefined ? 12 : method.expiryMonth,
        expiryYear: method.expiryYear === undefined ? 2030 : method.expiryYear } : { brand: null }) });
    const checkouts = vi.spyOn(f.fake, 'createCheckout'), reads = vi.spyOn(f.fake, 'readPaymentObject');
    const keep = () => f.checkout.complete(f.gymId, f.linkId, null, true);
    const usedAt = async () => (await f.links.get(f.gymId, f.linkId)).usedAt;
    return { ...f, template, saved, checkouts, reads, keep, usedAt };
  }
  it('completes with a usable default card and every waiver signed, with no provider call', async () => {
    const f = await kept();
    expect(await f.checkout.keepableCard(f.gymId, f.linkId)).toEqual({ type: 'card', bankName: null, last4: '4242' });
    expect(await f.keep()).toBe(true);
    expect(await f.usedAt()).not.toBeNull();
    expect(await f.used()).toHaveLength(1);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.action, 'signed_link.card_kept'), eq(auditEvents.targetId, f.linkId))));
    expect(audits.map(row => row.after)).toEqual([{ paymentMethodId: f.saved.id }]);
    expect(f.checkouts).not.toHaveBeenCalled(); expect(f.reads).not.toHaveBeenCalled();
    // The saved method is unchanged, and the campaign its link belongs to is complete.
    const [method] = await db.forGym(f.gymId, tx => tx.select().from(paymentMethods).where(eq(paymentMethods.id, f.saved.id)));
    expect(method).toEqual(f.saved);
    expect((await f.campaigns.get(f.gymId, f.campaign.id)).campaign.completedAt).not.toBeNull();
  });
  it('without keepCard, or with a waiver unsigned, leaves the link open', async () => {
    const f = await kept();
    expect(await f.checkout.complete(f.gymId, f.linkId, null)).toBe(false);
    expect(await f.usedAt()).toBeNull();
    const unsigned = await kept({}, { unsigned: true });
    expect(await unsigned.keep()).toBe(false);
    expect(await unsigned.usedAt()).toBeNull();
    expect(await unsigned.used()).toHaveLength(0);
  });
  it('decides card expiry by the gym-local month', async () => {
    // 2026-10-27: a card expiring 2026-09 is expired; 2026-10 and no expiry are usable.
    for (const [method, expected] of [[{ expiryYear: 2026, expiryMonth: 9 }, false], [{ expiryYear: 2026, expiryMonth: 10 }, true],
      [{ expiryYear: null, expiryMonth: null }, true]] as const) {
      const f = await kept(method);
      expect(await f.checkout.keepableCard(f.gymId, f.linkId), JSON.stringify(method)).toEqual(expected ? expect.objectContaining({ last4: '4242' }) : null);
      expect(await f.keep(), JSON.stringify(method)).toBe(expected);
    }
    // 03:00 UTC on 1 November is still 31 October in Los Angeles, so an October card is current there but not in UTC.
    for (const [timezone, expected] of [['America/Los_Angeles', true], ['UTC', false]] as const) {
      const f = await kept({ expiryYear: 2026, expiryMonth: 10 }, { timezone });
      f.clock.set(new Date('2026-11-01T03:00:00Z'));
      expect(await f.keep(), timezone).toBe(expected);
    }
  });
  it('never keeps a missing default, a revoked method or one of another currency', async () => {
    const cases: [Method, { currency?: string }, boolean][] = [
      [{ isDefault: false }, {}, false],
      [{ isDefault: false, revokedAt: new Date('2026-10-01Z') }, {}, false],
      [{ type: 'us_bank_account', bankName: 'Test Bank' }, { currency: 'USD' }, true],
      [{ type: 'us_bank_account', bankName: 'Test Bank' }, { currency: 'CAD' }, false],
      [{ type: 'acss_debit', mandateId: 'mandate_test' }, { currency: 'CAD' }, true],
      [{ type: 'acss_debit' }, { currency: 'CAD' }, false],
    ];
    for (const [method, options, expected] of cases) {
      const f = await kept(method, options), label = JSON.stringify([method, options]);
      expect(await f.keep(), label).toBe(expected);
      expect(await f.usedAt() !== null, label).toBe(expected);
      expect(f.checkouts, label).not.toHaveBeenCalled();
    }
  });
  it('neither offers nor keeps a method the charge runner could not charge or the page could not name', async () => {
    const unlinked = await kept();
    await db.forGym(unlinked.gymId, tx => tx.update(households).set({ stripeCustomerId: null }).where(eq(households.id, unlinked.household.id)));
    const unnamed = await kept();
    await db.forGym(unnamed.gymId, tx => tx.update(paymentMethods).set({ last4: null }).where(eq(paymentMethods.id, unnamed.saved.id)));
    for (const [label, f] of [['no customer', unlinked], ['no last four', unnamed]] as const) {
      expect(await f.checkout.keepableCard(f.gymId, f.linkId), label).toBeNull();
      expect(await f.keep(), label).toBe(false);
      expect(await f.usedAt(), label).toBeNull();
    }
  });
  it('uses the link once under concurrent keeps, and rechecks a method revoked after the page offered it', async () => {
    const f = await kept();
    expect(await Promise.all([f.keep(), f.keep()])).toEqual([true, true]);
    expect(await f.used()).toHaveLength(1);
    const revoked = await kept();
    expect(await revoked.checkout.keepableCard(revoked.gymId, revoked.linkId)).not.toBeNull();
    await db.forGym(revoked.gymId, tx => tx.update(paymentMethods).set({ isDefault: false, revokedAt: revoked.clock.now() })
      .where(eq(paymentMethods.id, revoked.saved.id)));
    expect(await revoked.keep()).toBe(false);
    expect(await revoked.usedAt()).toBeNull();
  });
  it('offers a bank account only of the gym currency’s kind, and a PAD only with a mandate', async () => {
    const cases: [Method, { currency?: string }, boolean][] = [
      [{ type: 'us_bank_account', bankName: 'Test Bank' }, { currency: 'USD' }, true],
      [{ type: 'acss_debit', mandateId: 'mandate_test' }, { currency: 'CAD' }, true],
      [{ type: 'us_bank_account', bankName: 'Test Bank' }, { currency: 'CAD' }, false],
      [{ type: 'acss_debit' }, { currency: 'CAD' }, false],
    ];
    for (const [method, options, expected] of cases) {
      const f = await kept(method, options), label = JSON.stringify([method, options]);
      expect(await f.checkout.keepableCard(f.gymId, f.linkId), label)
        .toEqual(expected ? expect.objectContaining({ type: method.type, last4: f.saved.last4 }) : null);
    }
  });
  it('answers used for a completed link, and not_found for a revoked or expired one', async () => {
    const f = await kept();
    expect(await f.keep()).toBe(true);
    expect(await f.checkout.keepableCard(f.gymId, f.linkId)).toBe('used');
    const revoked = await kept();
    await db.forGym(revoked.gymId, tx => tx.update(signedLinks).set({ revokedAt: revoked.clock.now() }).where(eq(signedLinks.id, revoked.linkId)));
    await expect(revoked.checkout.keepableCard(revoked.gymId, revoked.linkId)).rejects.toMatchObject({ code: 'not_found' });
    const expired = await kept();
    expired.clock.set(new Date('2026-11-28T12:00:00Z'));
    await expect(expired.checkout.keepableCard(expired.gymId, expired.linkId)).rejects.toMatchObject({ code: 'not_found' });
  });
  it('reads the offer without waiting on a completion that holds the link lock', async () => {
    const f = await kept();
    let release!: () => void, locked!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }), lockTaken = new Promise<void>(resolve => { locked = resolve; });
    const holder = db.forGym(f.gymId, async tx => {
      await tx.select().from(signedLinks).where(eq(signedLinks.id, f.linkId)).for('update');
      locked();
      await held;
    });
    await lockTaken;
    // A read that waited on the held row lock would lose to this two-second timer.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<'waited'>(resolve => { timer = setTimeout(() => resolve('waited'), 2000); });
    try {
      expect(await Promise.race([f.checkout.keepableCard(f.gymId, f.linkId), waited]))
        .toEqual({ type: 'card', bankName: null, last4: '4242' });
    } finally { clearTimeout(timer); release(); await holder; }
  });
  it.each(['update_card', 'pay_invoice'] as const)('ignores keepCard on a %s link', async purpose => {
    const f = await kept({}, { purpose });
    expect(await f.checkout.keepableCard(f.gymId, f.linkId)).toBeNull();
    expect(await f.keep()).toBe(false);
    expect(await f.usedAt()).toBeNull();
  });
});

describe('a link restart racing the expired Checkout webhook', () => {
  type Race = 'cleared' | 'replaced' | 'voided' | 'reconciled';
  /** Link A holds an open session; every expiry at the provider is followed by the invoice write the race names. */
  async function raced(race: Race) {
    const f = await fixture('pay_invoice');
    const b = await f.links.create(f.context, { purpose: 'pay_invoice', householdId: f.household.id,
      invoiceId: f.invoice.id, expiresAt: f.created.link.expiresAt });
    const a = await f.checkout.start(f.gymId, f.linkId);
    // The member opens link B a minute later: the webhook clears the old reservation's expiry, so B's is a new one.
    f.clock.advance(60_000);
    const expire = f.fake.expireCheckout.bind(f.fake);
    vi.spyOn(f.fake, 'expireCheckout').mockImplementation(async id => {
      const result = await expire(id);
      await db.forGym(f.gymId, async tx => {
        // As the webhook handler does: only the open or past-due invoice still storing this exact session.
        const [invoice] = await tx.select().from(invoices).where(eq(invoices.checkoutSessionId, id)).for('update');
        if (!invoice || !['open', 'past_due'].includes(invoice.status)) return;
        if (race === 'replaced') {
          await tx.update(invoices).set({ checkoutSessionId: 'cs_replaced' }).where(eq(invoices.id, invoice.id));
          return;
        }
        if (race === 'reconciled') {
          // As reconciliation does: it clears the session and leaves its reservation in place.
          await tx.update(invoices).set({ checkoutSessionId: null }).where(eq(invoices.id, invoice.id));
          return;
        }
        await tx.update(invoices).set({ checkoutSessionId: null, checkoutExpiresAt: null,
          ...(race === 'voided' ? { status: 'void' } : {}) }).where(eq(invoices.id, invoice.id));
        if (race === 'cleared') await writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: 'billing.webhook.checkout_expired',
          targetType: 'invoice', targetId: invoice.id, occurredAt: f.clock.now(), after: { checkoutSessionId: null, expiredSessionId: id } });
      });
      return result;
    });
    const audits = async (action: string, targetId = b.link.id) => (await db.forGym(f.gymId, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, targetId)))));
    const stored = async () => (await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, f.invoice.id))))[0]!;
    return Object.assign(f, { a, b, audits, stored });
  }
  it('opens a new session for the second link once the webhook cleared the first', async () => {
    const f = await raced('cleared');
    const started = await f.checkout.start(f.gymId, f.b.link.id);
    expect(started.session).toMatchObject({ status: 'open', metadata: { linkId: f.b.link.id } });
    expect(started.session.id).not.toBe(f.a.session.id);
    expect(await f.fake.readPaymentObject({ kind: 'checkout', id: f.a.session.id })).toMatchObject({ value: { object: { status: 'expired' } } });
    expect((await f.stored()).checkoutSessionId).toBe(started.session.id);
    expect(await f.audits('billing.checkout.reserved')).toHaveLength(1);
    expect(await f.audits('billing.checkout.reservation_renewed')).toHaveLength(0);
    expect(await f.audits('billing.checkout.expired')).toHaveLength(0);
    expect(await f.audits('billing.checkout.expired', f.linkId)).toHaveLength(0);
    expect(await f.audits('billing.webhook.checkout_expired', f.invoice.id)).toHaveLength(1);
  });
  it('still answers Invoice changed when another session took the cleared one’s place', async () => {
    const f = await raced('replaced'), create = vi.spyOn(f.fake, 'createCheckout');
    await expect(f.checkout.start(f.gymId, f.b.link.id)).rejects.toMatchObject({ code: 'conflict', message: 'Invoice changed' });
    expect(create).not.toHaveBeenCalled();
    expect((await f.stored()).checkoutSessionId).toBe('cs_replaced');
  });
  it('refuses an invoice voided meanwhile as one that cannot be paid', async () => {
    const f = await raced('voided'), create = vi.spyOn(f.fake, 'createCheckout');
    await expect(f.checkout.start(f.gymId, f.b.link.id)).rejects.toMatchObject({ code: 'conflict', message: 'Invoice cannot be paid' });
    expect(create).not.toHaveBeenCalled();
    expect(await f.stored()).toMatchObject({ status: 'void', checkoutSessionId: null });
  });
  it('answers Invoice changed as before when reconciliation, not the webhook, cleared the session and left its reservation', async () => {
    const f = await raced('reconciled');
    const refused = await f.checkout.start(f.gymId, f.b.link.id).then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'conflict', message: 'Invoice changed' });
    expect((refused as AppError).details?.reason ?? []).not.toContain('checkout_in_progress');
    expect((await f.stored()).checkoutSessionId).toBeNull();
    expect(await f.audits('billing.checkout.started', f.linkId)).toHaveLength(1);
    // The member's retry renews link A's leftover reservation and opens B's own session.
    const started = await f.checkout.start(f.gymId, f.b.link.id);
    expect(started.session).toMatchObject({ status: 'open', metadata: { linkId: f.b.link.id } });
    expect(started.session.id).not.toBe(f.a.session.id);
    expect((await f.stored()).checkoutSessionId).toBe(started.session.id);
  });
  it('stores one session when two restarts of the second link race the webhook', async () => {
    const f = await raced('cleared'), create = f.fake.createCheckout.bind(f.fake), created: string[] = [];
    vi.spyOn(f.fake, 'createCheckout').mockImplementation(async request => {
      const session = await create(request); created.push(session.id); return session;
    });
    const results = await Promise.allSettled([f.checkout.start(f.gymId, f.b.link.id), f.checkout.start(f.gymId, f.b.link.id)]);
    const stored = (await f.stored()).checkoutSessionId;
    expect(stored).not.toBeNull(); expect(stored).not.toBe(f.a.session.id);
    expect(results.some(result => result.status === 'fulfilled')).toBe(true);
    for (const result of results) {
      if (result.status === 'fulfilled') expect(result.value.session.id).toBe(stored);
      else expect(result.reason).toMatchObject({ code: 'conflict' });
    }
    expect(new Set(created)).toEqual(new Set([stored]));
    expect(await f.audits('billing.checkout.reserved')).toHaveLength(1);
    expect(await f.audits('billing.checkout.expired')).toHaveLength(0);
  });
});

/**
 * A Checkout service over the fixture whose transactions fail, once `armed`, by their number from then on: the billing
 * check is 1, the last write 2 and the read after its failure 3. Each failure is PostgreSQL refusing a statement at the
 * end of the transaction, which rolls it back.
 */
function failing(transactions: readonly number[]) {
  const state = { armed: false, count: 0 };
  const scope: typeof db.forGym = (gymId, fn) => db.forGym(gymId, async tx => {
    const fails = state.armed && transactions.includes(++state.count);
    const result = await fn(tx);
    if (fails) await tx.update(households).set({ gymId: uuidv7() });
    return result;
  });
  return { state, over: (f: Awaited<ReturnType<typeof fixture>>) => createSignedLinkCheckout({ scope, clock: f.clock,
    paymentsFor: async () => f.provider, originFor: async () => origin }) };
}

describe('a start whose link a simultaneous start revoked', () => {
  /**
   * Link B's start reserves and calls the provider; link A's start reads B's reservation and gets the same session. B's
   * start stores it and returns; A's start waits before its last transaction until `release()`.
   */
  async function interleaved(losing?: (f: Awaited<ReturnType<typeof fixture>>) => Pick<Awaited<ReturnType<typeof fixture>>['checkout'], 'start'>) {
    const f = await fixture('pay_invoice');
    const b = await f.links.create(f.context, { purpose: 'pay_invoice', householdId: f.household.id,
      invoiceId: f.invoice.id, expiresAt: f.created.link.expiresAt });
    const create = f.fake.createCheckout.bind(f.fake);
    const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
    const firstIn = Promise.withResolvers<void>(), secondIn = Promise.withResolvers<void>();
    let calls = 0;
    const created = vi.spyOn(f.fake, 'createCheckout').mockImplementation(async request => {
      const call = ++calls, session = await create(request);
      if (call === 1) { firstIn.resolve(); await first.promise; }
      else if (call === 2) { secondIn.resolve(); await second.promise; }
      return session;
    });
    const winner = f.checkout.start(f.gymId, b.link.id);
    await firstIn.promise;
    const loser = (losing?.(f) ?? f.checkout).start(f.gymId, f.linkId);
    // The assertions below attach their own handlers; this one only keeps an early rejection from going unhandled.
    loser.catch(() => undefined);
    await secondIn.promise;
    first.resolve();
    const won = await winner;
    const expire = vi.spyOn(f.fake, 'expireCheckout');
    return { f, b, won, loser, created, expire, release: () => second.resolve() };
  }
  const stored = async (f: Awaited<ReturnType<typeof fixture>>) =>
    (await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, f.invoice.id))))[0]!;
  const status = async (f: Awaited<ReturnType<typeof fixture>>, id: string) => {
    const found = await f.fake.readPaymentObject({ kind: 'checkout', id });
    return found.status === 'found' && found.value.kind === 'checkout' ? found.value.object.status : null;
  };
  async function released(run: Awaited<ReturnType<typeof interleaved>>) {
    expect((await stored(run.f)).checkoutSessionId).toBe(run.won.session.id);
    run.release();
    await expect(run.loser).rejects.toMatchObject({ code: 'not_found' });
    expect((await run.created.mock.results[1]!.value as CheckoutSession).id).toBe(run.won.session.id);
  }
  it('leaves open the session the other start stored', async () => {
    const run = await interleaved(), { f, b, won } = run;
    await f.links.revoke(f.context, f.linkId);
    await released(run);
    expect(await f.fake.readPaymentObject({ kind: 'checkout', id: won.session.id })).toMatchObject({ value: { object: { status: 'open' } } });
    expect(run.expire).not.toHaveBeenCalled();
    expect((await stored(f)).checkoutSessionId).toBe(won.session.id);
    const started = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.checkout.started')));
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ targetId: b.link.id, after: { sessionId: won.session.id } });
  });
  it('expires the session when the link was not revoked but the household’s customer changed', async () => {
    const run = await interleaved(), { f, won } = run;
    await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_other' }).where(eq(households.id, f.household.id)));
    await released(run);
    expect(run.expire).toHaveBeenCalledTimes(1);
    expect(run.expire).toHaveBeenCalledWith(won.session.id);
    expect(await status(f, won.session.id)).toBe('expired');
  });
  it('expires the session when the invoice was voided meanwhile', async () => {
    const run = await interleaved(), { f, won } = run;
    await f.links.revoke(f.context, f.linkId);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'void' }).where(eq(invoices.id, f.invoice.id)));
    expect((await stored(f)).checkoutSessionId).toBe(won.session.id);
    run.release();
    await expect(run.loser).rejects.toMatchObject({ code: 'not_found' });
    expect((await run.created.mock.results[1]!.value as CheckoutSession).id).toBe(won.session.id);
    expect(await status(f, won.session.id)).toBe('expired');
  });
  it('expires the session when the invoice no longer stores it or keeps its reservation', async () => {
    const run = await interleaved(), { f, won } = run;
    await f.links.revoke(f.context, f.linkId);
    expect((await stored(f)).checkoutSessionId).toBe(won.session.id);
    // As disconnecting Stripe does: it clears the stored session and its reservation.
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: null, checkoutExpiresAt: null }).where(eq(invoices.id, f.invoice.id)));
    run.release();
    await expect(run.loser).rejects.toMatchObject({ code: 'not_found' });
    expect((await run.created.mock.results[1]!.value as CheckoutSession).id).toBe(won.session.id);
    expect(await status(f, won.session.id)).toBe('expired');
  });
  /** Both starts have the session and the other one stored it; `change` comes before this start's last write fails. */
  async function failed(transactions: readonly number[], change?: (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>) {
    const service = failing(transactions), run = await interleaved(service.over);
    await change?.(run.f);
    expect((await stored(run.f)).checkoutSessionId).toBe(run.won.session.id);
    service.state.armed = true;
    run.release();
    const error = await run.loser.then(() => null, (reason: unknown) => reason);
    expect((await run.created.mock.results[1]!.value as CheckoutSession).id).toBe(run.won.session.id);
    return { ...run, error };
  }
  it.each([['billing check', 1], ['last write', 2]] as const)('leaves open the session the other start stored when the database fails the %s', async (_name, transaction) => {
    const { f, won, expire, error } = await failed([transaction]);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AppError);
    expect(expire).not.toHaveBeenCalled();
    expect(await status(f, won.session.id)).toBe('open');
    expect((await stored(f)).checkoutSessionId).toBe(won.session.id);
  });
  /**
   * The other start reserves and has its session, not stored yet. This start replays the reservation and gets the same
   * session; `change` comes before its last write, which fails. `release()` lets the other start store it.
   */
  async function failedBeforeStored(transactions: readonly number[], change?: (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>) {
    const f = await fixture('pay_invoice'), service = failing(transactions), create = f.fake.createCheckout.bind(f.fake);
    const b = await f.links.create(f.context, { purpose: 'pay_invoice', householdId: f.household.id,
      invoiceId: f.invoice.id, expiresAt: f.created.link.expiresAt });
    const firstIn = Promise.withResolvers<void>(), first = Promise.withResolvers<void>(), sessions: string[] = [];
    vi.spyOn(f.fake, 'createCheckout').mockImplementation(async request => {
      const session = await create(request), call = sessions.push(session.id);
      if (call === 1) { firstIn.resolve(); await first.promise; }
      else if (call === 2) { await change?.(f); service.state.armed = true; }
      return session;
    });
    const other = f.checkout.start(f.gymId, b.link.id);
    // The assertions attach their own handlers; this one only keeps an early rejection from going unhandled.
    other.catch(() => undefined);
    await firstIn.promise;
    const error = await service.over(f).start(f.gymId, f.linkId).then(() => null, (reason: unknown) => reason);
    expect(sessions).toEqual([sessions[0], sessions[0]]);
    expect((await stored(f)).checkoutSessionId).toBeNull();
    return { f, error, other, sessionId: sessions[0]!, release: () => first.resolve() };
  }
  it.each([['the database fails its last write', [2], false], ['its link was revoked', [], true]] as const)(
    'leaves open the session the other start has yet to store when %s', async (_name, transactions, revoked) => {
      const { f, error, other, sessionId, release } = await failedBeforeStored(transactions,
        revoked ? f => f.links.revoke(f.context, f.linkId) : undefined);
      if (revoked) expect(error).toMatchObject({ code: 'not_found' });
      else { expect(error).toBeInstanceOf(Error); expect(error).not.toBeInstanceOf(AppError); }
      release();
      expect((await other).session.id).toBe(sessionId);
      expect(await status(f, sessionId)).toBe('open');
      expect((await stored(f)).checkoutSessionId).toBe(sessionId);
    });
  it.each([
    ['the invoice was voided', { status: 'void' }],
    ['the reservation was renewed', { checkoutExpiresAt: new Date('2099-01-01T00:00:00Z') }],
    ['the reservation was cleared', { checkoutExpiresAt: null }],
  ] as const)('expires the session no start stored when the last write fails and %s', async (_name, change) => {
    const { f, other, sessionId, release } = await failedBeforeStored([1],
      f => db.forGym(f.gymId, tx => tx.update(invoices).set(change).where(eq(invoices.id, f.invoice.id))));
    expect(await status(f, sessionId)).toBe('expired');
    release();
    await expect(other).rejects.toMatchObject({ code: 'conflict' });
  });
  it('leaves a session no start stored open when the database fails the last write, and the next start hands it out', async () => {
    const f = await fixture('pay_invoice'), service = failing([2]), create = f.fake.createCheckout.bind(f.fake);
    const created = vi.spyOn(f.fake, 'createCheckout').mockImplementationOnce(async request => {
      const session = await create(request);
      service.state.armed = true;
      return session;
    });
    const error = await service.over(f).start(f.gymId, f.linkId).then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AppError);
    const lost = await created.mock.results[0]!.value as CheckoutSession;
    expect(await status(f, lost.id)).toBe('open');
    expect((await stored(f)).checkoutSessionId).toBeNull();
    const next = await f.checkout.start(f.gymId, f.linkId);
    expect(next.session.id).toBe(lost.id);
    expect(await status(f, next.session.id)).toBe('open');
    expect((await stored(f)).checkoutSessionId).toBe(next.session.id);
  });
  it.each([
    ['the invoice was voided', f => db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'void' }).where(eq(invoices.id, f.invoice.id)))],
    ['a charge of the invoice is pending', f => factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, amountCents: 100, currency: 'USD', status: 'pending' })],
    ['the household’s customer changed', f => db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_other' }).where(eq(households.id, f.household.id)))],
  ] as [string, (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>][])(
    'expires the stored session when the database fails the last write and %s', async (_name, change) => {
      const { f, won } = await failed([1], change);
      expect(await status(f, won.session.id)).toBe('expired');
    });
  it.each([['the last write', [2, 3], undefined], ['only the read, after the link was revoked', [3], 'revoked']] as const)(
    'leaves the session open when the read after the failure fails too: %s', async (_name, transactions, revoked) => {
      const { f, won, expire, error } = await failed(transactions, revoked && (f => f.links.revoke(f.context, f.linkId)));
      if (revoked) expect(error).toMatchObject({ code: 'not_found' });
      else expect(error).not.toBeInstanceOf(AppError);
      expect(expire).not.toHaveBeenCalled();
      expect(await status(f, won.session.id)).toBe('open');
    });
  it('expires the stored session when the last write finds a pending charge, also while the database fails what follows', async () => {
    const { f, won, error } = await failed([3],
      f => factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, amountCents: 100, currency: 'USD', status: 'pending' }));
    expect(error).toMatchObject({ code: 'conflict', message: 'Invoice cannot be paid' });
    expect(await status(f, won.session.id)).toBe('expired');
  });
});

describe('two starts that both take over an earlier Checkout', () => {
  /**
   * An earlier link's open session is stored on the invoice. The provider's first and second expiries each signal and wait
   * on their own gate, and its first new Checkout is created, then signals and waits on `firstCreate`.
   */
  async function overtaken() {
    const f = await fixture('pay_invoice');
    const link = () => f.links.create(f.context, { purpose: 'pay_invoice', householdId: f.household.id,
      invoiceId: f.invoice.id, expiresAt: f.created.link.expiresAt });
    const old = await link(), b = await link();
    const earlier = await f.checkout.start(f.gymId, old.link.id);
    const gates = { firstExpire: Promise.withResolvers<void>(), secondExpire: Promise.withResolvers<void>(), firstCreate: Promise.withResolvers<void>() };
    const signals = { firstExpire: Promise.withResolvers<void>(), secondExpire: Promise.withResolvers<void>(), firstCreate: Promise.withResolvers<void>() };
    const gated = { secondExpire: true };
    const expire = f.fake.expireCheckout.bind(f.fake), create = f.fake.createCheckout.bind(f.fake);
    let expiries = 0, creates = 0;
    const expired = vi.spyOn(f.fake, 'expireCheckout').mockImplementation(async id => {
      const call = ++expiries;
      if (call === 1) { signals.firstExpire.resolve(); await gates.firstExpire.promise; }
      else if (call === 2 && gated.secondExpire) { signals.secondExpire.resolve(); await gates.secondExpire.promise; }
      return expire(id);
    });
    vi.spyOn(f.fake, 'createCheckout').mockImplementation(async request => {
      const session = await create(request);
      if (++creates === 1) { signals.firstCreate.resolve(); await gates.firstCreate.promise; }
      return session;
    });
    const stored = async () => (await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, f.invoice.id))))[0]!;
    const status = async (id: string) => {
      const found = await f.fake.readPaymentObject({ kind: 'checkout', id });
      return found.status === 'found' && found.value.kind === 'checkout' ? found.value.object.status : null;
    };
    return { f, b, earlier, gates, signals, gated, expired, stored, status };
  }
  it('answers checkout_in_progress to the start that finds the other start’s new session stored, leaving it open', async () => {
    const { f, b, earlier, gates, signals, expired, stored, status } = await overtaken();
    const one = f.checkout.start(f.gymId, f.linkId);
    one.catch(() => undefined);
    await signals.firstExpire.promise;
    const two = f.checkout.start(f.gymId, b.link.id);
    two.catch(() => undefined);
    await signals.secondExpire.promise;
    gates.firstExpire.resolve();
    await signals.firstCreate.promise;
    gates.secondExpire.resolve();
    await expect(two).rejects.toMatchObject({ code: 'conflict', details: { reason: ['checkout_in_progress'] } });
    gates.firstCreate.resolve();
    const won = await one;
    expect(won.session).toMatchObject({ status: 'open', metadata: { linkId: f.linkId } });
    expect(await status(won.session.id)).toBe('open');
    expect((await stored()).checkoutSessionId).toBe(won.session.id);
    expect(expired).toHaveBeenCalledTimes(2);
    expect(expired.mock.calls).toEqual([[earlier.session.id], [earlier.session.id]]);
  });
  it('answers checkout_in_progress to a takeover that finds another start’s new session stored', async () => {
    const { f, b, gates, signals, gated, stored, status } = await overtaken();
    gated.secondExpire = false;
    gates.firstCreate.resolve();
    const two = f.checkout.start(f.gymId, b.link.id);
    two.catch(() => undefined);
    await signals.firstExpire.promise;
    const won = await f.checkout.start(f.gymId, f.linkId);
    gates.firstExpire.resolve();
    await expect(two).rejects.toMatchObject({ code: 'conflict', message: 'Invoice changed', details: { reason: ['checkout_in_progress'] } });
    expect(await status(won.session.id)).toBe('open');
    expect((await stored()).checkoutSessionId).toBe(won.session.id);
  });
});

describe('portal starts of one login for one invoice', () => {
  /** Two links one login minted for the invoice, `a` a second before `b`, and a second login of the gym. */
  async function logins() {
    const f = await fixture('pay_invoice');
    const user = await factory('authUser', f.gymId, { email: uuidv7() + '@example.invalid' });
    const other = await factory('authUser', f.gymId, { email: uuidv7() + '@example.invalid' });
    const mint = (userId: string) => f.links.create({ gymId: f.gymId, actor: { kind: 'user' as const, userId } },
      { purpose: 'pay_invoice', householdId: f.household.id, invoiceId: f.invoice.id, expiresAt: f.created.link.expiresAt });
    const a = await mint(user.id);
    f.clock.advance(1_000);
    const b = await mint(user.id);
    const portal = (linkId: string) => f.checkout.start(f.gymId, linkId, false, undefined, true);
    const stored = async () => (await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, f.invoice.id))))[0]!;
    const status = async (id: string) => {
      const found = await f.fake.readPaymentObject({ kind: 'checkout', id });
      return found.status === 'found' && found.value.kind === 'checkout' ? found.value.object.status : null;
    };
    return { f, user, other, mint, a, b, portal, status, stored };
  }
  const inProgress = { code: 'conflict', details: { reason: ['checkout_in_progress'] } };
  it('answers checkout_in_progress to an older link’s start and leaves the newer link’s Checkout open', async () => {
    const { f, a, b, portal, status, stored } = await logins();
    const won = await portal(b.link.id);
    // However long ago the newer link was made.
    f.clock.advance(60 * 60_000);
    const expire = vi.spyOn(f.fake, 'expireCheckout');
    await expect(portal(a.link.id)).rejects.toMatchObject(inProgress);
    expect(expire).not.toHaveBeenCalled();
    expect(await status(won.session.id)).toBe('open');
    expect((await stored()).checkoutSessionId).toBe(won.session.id);
    const expired = await db.forGym(f.gymId, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, 'billing.checkout.expired'), eq(auditEvents.targetId, a.link.id))));
    expect(expired).toHaveLength(0);
  });
  it('answers checkout_in_progress to an older link’s start that read the stored Checkout before its link was revoked', async () => {
    const { f, a, b, portal, status, stored } = await logins();
    const won = await portal(b.link.id);
    const read = f.fake.readPaymentObject.bind(f.fake);
    const paused = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    let reads = 0;
    vi.spyOn(f.fake, 'readPaymentObject').mockImplementation(async request => {
      if (++reads === 1) { paused.resolve(); await gate.promise; }
      return read(request);
    });
    const expire = vi.spyOn(f.fake, 'expireCheckout');
    const late = portal(a.link.id);
    // The assertion below attaches its own handler; this one only keeps an early rejection from going unhandled.
    late.catch(() => undefined);
    await paused.promise;
    await f.links.revoke(f.context, a.link.id);
    gate.resolve();
    await expect(late).rejects.toMatchObject(inProgress);
    expect(expire).not.toHaveBeenCalled();
    expect(await status(won.session.id)).toBe('open');
    expect((await stored()).checkoutSessionId).toBe(won.session.id);
  });
  it('answers checkout_in_progress to an older link’s start that got the same Checkout and replays it', async () => {
    const { f, a, b, portal, status, stored } = await logins();
    const create = f.fake.createCheckout.bind(f.fake);
    const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
    const firstIn = Promise.withResolvers<void>(), secondIn = Promise.withResolvers<void>();
    let calls = 0;
    const created = vi.spyOn(f.fake, 'createCheckout').mockImplementation(async request => {
      const call = ++calls, session = await create(request);
      if (call === 1) { firstIn.resolve(); await first.promise; }
      else if (call === 2) { secondIn.resolve(); await second.promise; }
      return session;
    });
    const winner = portal(b.link.id);
    await firstIn.promise;
    const loser = portal(a.link.id);
    // The assertion below attaches its own handler; this one only keeps an early rejection from going unhandled.
    loser.catch(() => undefined);
    await secondIn.promise;
    first.resolve();
    const won = await winner;
    const expire = vi.spyOn(f.fake, 'expireCheckout');
    second.resolve();
    await expect(loser).rejects.toMatchObject(inProgress);
    expect((await created.mock.results[1]!.value as CheckoutSession).id).toBe(won.session.id);
    expect(created).toHaveBeenCalledTimes(2);
    expect(expire).not.toHaveBeenCalled();
    expect(await status(won.session.id)).toBe('open');
    expect((await stored()).checkoutSessionId).toBe(won.session.id);
  });
  /**
   * The older link `a` reserves and gets its session, and waits before it stores it until `release()`. `newer` replays that
   * reservation, stores and expires the session, and renews the reservation: up to its own session, or until that is stored.
   */
  async function overtakenWhileStoring(newer: 'reserved' | 'stored', login: 'same' | 'other' = 'same', portal = true) {
    const all = await logins(), { f, a, b, mint, other } = all;
    const link = login === 'same' ? b : await mint(other.id);
    // With another login's link, this login has no newer link of its own in use.
    if (login === 'other') await f.links.revoke(f.context, b.link.id);
    const start = (linkId: string) => f.checkout.start(f.gymId, linkId, false, undefined, portal);
    const create = f.fake.createCheckout.bind(f.fake);
    const held = { first: Promise.withResolvers<void>(), third: Promise.withResolvers<void>() };
    const reached = { first: Promise.withResolvers<void>(), third: Promise.withResolvers<void>() };
    let calls = 0;
    vi.spyOn(f.fake, 'createCheckout').mockImplementation(async request => {
      const call = ++calls, session = await create(request);
      if (call === 1) { reached.first.resolve(); await held.first.promise; }
      else if (call === 3) { reached.third.resolve(); await held.third.promise; }
      return session;
    });
    const older = start(a.link.id);
    // The assertions attach their own handlers; these only keep an early rejection from going unhandled.
    older.catch(() => undefined);
    await reached.first.promise;
    const winner = start(link.link.id);
    winner.catch(() => undefined);
    await Promise.race([reached.third.promise, winner]);
    if (newer === 'stored') { held.third.resolve(); await winner; }
    held.first.resolve();
    const refused = await older.then(() => null, (error: unknown) => error);
    held.third.resolve();
    const won = await winner;
    expect(won.session.metadata.linkId).toBe(link.link.id);
    expect(await all.status(won.session.id)).toBe('open');
    expect((await all.stored()).checkoutSessionId).toBe(won.session.id);
    expect(refused).toMatchObject({ code: 'conflict', message: 'Invoice changed' });
    return refused as AppError;
  }
  it.each(['reserved', 'stored'] as const)('answers checkout_in_progress to an older link’s start that comes to store its session once the newer one has %s its own', async newer => {
    expect(await overtakenWhileStoring(newer)).toMatchObject(inProgress);
  });
  it.each([['another login’s link', 'other', true], ['a start that isn’t a portal start', 'same', false]] as const)(
    'gives no such reason when the reservation went to %s', async (_name, login, portal) => {
      expect((await overtakenWhileStoring('stored', login, portal)).details?.reason ?? []).not.toContain('checkout_in_progress');
    });
  /**
   * The older link `a` reserves and gets its session, and waits before its last write until `release()`. `b` replays that
   * reservation, stores the session and waits just before or after expiring it, so the invoice still stores it, or until the
   * expired-Checkout webhook has `cleared` it too. With a `flow`, whose key differs, `b` gets and stores a session of its own.
   */
  async function storedByNewer(held: 'before' | 'after' | 'cleared', flow?: CheckoutReturn, change?: (all: Awaited<ReturnType<typeof logins>>) => Promise<unknown>) {
    const all = await logins(), { f, a, b, portal } = all;
    const create = f.fake.createCheckout.bind(f.fake), expire = f.fake.expireCheckout.bind(f.fake);
    const first = Promise.withResolvers<void>(), firstIn = Promise.withResolvers<void>();
    const expiry = Promise.withResolvers<void>(), expiryIn = Promise.withResolvers<void>();
    const sessions: string[] = [];
    vi.spyOn(f.fake, 'createCheckout').mockImplementation(async request => {
      const session = await create(request);
      if (sessions.push(session.id) === 1) { firstIn.resolve(); await first.promise; }
      return session;
    });
    vi.spyOn(f.fake, 'expireCheckout').mockImplementationOnce(async id => {
      if (held !== 'before') await expire(id);
      if (held === 'cleared') {
        await db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: null, checkoutExpiresAt: null }).where(eq(invoices.checkoutSessionId, id)));
        // The next reservation is made later, so its expiry is a new one.
        f.clock.advance(60_000);
      }
      expiryIn.resolve();
      await expiry.promise;
      return expire(id);
    });
    const older = portal(a.link.id);
    // The assertions attach their own handlers; these only keep an early rejection from going unhandled.
    older.catch(() => undefined);
    await firstIn.promise;
    const newer = f.checkout.start(f.gymId, b.link.id, false, flow, true);
    newer.catch(() => undefined);
    await Promise.race([expiryIn.promise, newer]);
    expect(sessions).toHaveLength(2);
    expect(sessions[1] === sessions[0]).toBe(!flow);
    expect((await all.stored()).checkoutSessionId).toBe(held === 'cleared' ? null : sessions[1]);
    await change?.(all);
    first.resolve();
    return { ...all, older, newer, sessionId: sessions[0]!, finish: () => expiry.resolve() };
  }
  it('answers checkout_in_progress to an older link’s start whose session the newer one stored and has just expired', async () => {
    const { b, older, newer, sessionId, finish, status, stored } = await storedByNewer('after');
    await expect(older).rejects.toMatchObject(inProgress);
    finish();
    const won = await newer;
    expect(won.session.metadata.linkId).toBe(b.link.id);
    expect(won.session.id).not.toBe(sessionId);
    expect(await status(won.session.id)).toBe('open');
    expect((await stored()).checkoutSessionId).toBe(won.session.id);
  });
  /** As reconciliation does once the provider says the session expired: it clears the session and leaves its reservation in place. */
  const reconcile = ({ f }: Pick<Awaited<ReturnType<typeof logins>>, 'f'>) =>
    db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: null }).where(eq(invoices.id, f.invoice.id)));
  it('hands out no closed page when reconciliation cleared the session another start stored and expired', async () => {
    const { b, older, newer, sessionId, finish, status, stored } = await storedByNewer('after', undefined, reconcile);
    await expect(older).rejects.toMatchObject(inProgress);
    expect(await status(sessionId)).toBe('expired');
    finish();
    const won = await newer;
    expect(won.session.metadata.linkId).toBe(b.link.id);
    expect(await status(won.session.id)).toBe('open');
    expect((await stored()).checkoutSessionId).toBe(won.session.id);
  });
  it('hands out no page it can’t check when reconciliation cleared the session', async () => {
    const { older, newer, finish } = await storedByNewer('after', undefined, async all => {
      await reconcile(all);
      vi.spyOn(all.f.fake, 'readPaymentObject').mockRejectedValueOnce(new Error('provider timeout'));
    });
    await expect(older).rejects.toThrow('provider timeout');
    finish();
    await newer;
  });
  it('hands out no closed page when its stored session was expired and cleared after the start read it, and the next start opens one', async () => {
    const all = await logins(), { f, b, portal, status, stored } = all;
    const first = await portal(b.link.id), read = f.fake.readPaymentObject.bind(f.fake);
    vi.spyOn(f.fake, 'readPaymentObject').mockImplementationOnce(async request => {
      const open = structuredClone(await read(request));
      await f.fake.expireCheckout(first.session.id);
      await reconcile(all);
      return open;
    });
    await expect(portal(b.link.id)).rejects.toMatchObject(inProgress);
    const next = await portal(b.link.id);
    expect(next.session.id).not.toBe(first.session.id);
    expect(await status(next.session.id)).toBe('open');
    expect((await stored()).checkoutSessionId).toBe(next.session.id);
  });
  it('reads nothing from the provider again for a single start', async () => {
    const { f, b, portal } = await logins(), read = vi.spyOn(f.fake, 'readPaymentObject');
    const first = await portal(b.link.id);
    expect(read).not.toHaveBeenCalled();
    expect((await portal(b.link.id)).session.id).toBe(first.session.id);
    expect(read).toHaveBeenCalledTimes(1);
  });
  const packs: CheckoutReturn = { successPath: '/l/return', cancelPath: '/portal/privates/packs', lifetimeMs: 23 * 60 * 60 * 1000 };
  it.each([
    ['the webhook cleared the reservation before the newer start reserved again', 'cleared', undefined],
    ['a newer start with other return pages stored its own session under the older one’s reservation', 'after', packs],
  ] as const)('answers checkout_in_progress to an older link’s start when %s', async (_name, held, flow) => {
    const { b, older, newer, finish, status, stored } = await storedByNewer(held, flow);
    const refused = await older.then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ ...inProgress, message: 'Invoice changed' });
    finish();
    const won = await newer;
    expect(won.session.metadata.linkId).toBe(b.link.id);
    expect(await status(won.session.id)).toBe('open');
    expect((await stored()).checkoutSessionId).toBe(won.session.id);
  });
  it.each([
    ['revoked', { revokedAt: new Date('2026-01-01T00:00:00Z') }],
    ['used', { usedAt: new Date('2026-01-01T00:00:00Z') }],
    ['expired', { expiresAt: new Date('2026-01-01T00:00:00Z') }],
    ['another login’s', 'other'],
    ['staff’s or the system’s', { createdBy: null }],
  ] as const)('gives no such reason when the only newer link is %s', async (_name, change) => {
    const { older, finish, newer } = await storedByNewer('cleared', undefined, ({ f, b, other }) => db.forGym(f.gymId, tx =>
      tx.update(signedLinks).set(change === 'other' ? { createdBy: other.id } : change).where(eq(signedLinks.id, b.link.id))));
    const refused = await older.then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'conflict', message: 'Invoice changed' });
    expect((refused as AppError).details?.reason ?? []).not.toContain('checkout_in_progress');
    finish();
    await newer.catch(() => undefined);
  });
  it.each([['a newer link made two minutes ago whose Checkout never opened', 120_000, false], ['one made just under two minutes ago', 119_000, true]] as const)(
    'decides by age whether a start without a Checkout is in progress: %s', async (_name, age, counts) => {
      // `cleared` has advanced the clock by a minute since `b` was made.
      const { older, finish, newer } = await storedByNewer('cleared', undefined, async ({ f }) => f.clock.advance(age - 60_000));
      const refused = await older.then(() => null, (error: unknown) => error);
      expect(refused).toMatchObject({ code: 'conflict', message: 'Invoice changed' });
      expect(((refused as AppError).details?.reason ?? []).includes('checkout_in_progress')).toBe(counts);
      finish();
      await newer;
    });
  it('still answers checkout_in_progress for a newer link with a Checkout, however long ago it was made', async () => {
    const { f, a, b, portal, status, stored } = await logins(), create = f.fake.createCheckout.bind(f.fake);
    const held = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    vi.spyOn(f.fake, 'createCheckout').mockImplementationOnce(async request => {
      const session = await create(request);
      reached.resolve();
      await held.promise;
      return session;
    });
    const older = portal(a.link.id);
    // The assertion below attaches its own handler; this one only keeps an early rejection from going unhandled.
    older.catch(() => undefined);
    await reached.promise;
    const won = await portal(b.link.id);
    f.clock.advance(60 * 60_000);
    held.resolve();
    await expect(older).rejects.toMatchObject({ ...inProgress, message: 'Invoice changed' });
    expect(await status(won.session.id)).toBe('open');
    expect((await stored()).checkoutSessionId).toBe(won.session.id);
  });
  it('hands an older link’s start its session while the newer start that stored it has not expired it', async () => {
    const { older, newer, sessionId, finish, status } = await storedByNewer('before');
    expect((await older).session).toMatchObject({ id: sessionId, status: 'open' });
    expect(await status(sessionId)).toBe('open');
    finish();
    expect(await status((await newer).session.id)).toBe('open');
  });
  it('hands out the session another start stored when the provider can’t be read again', async () => {
    const { older, newer, sessionId, finish } = await storedByNewer('before', undefined, async ({ f }) => {
      vi.spyOn(f.fake, 'readPaymentObject').mockRejectedValueOnce(new Error('provider timeout'));
    });
    expect((await older).session).toMatchObject({ id: sessionId, status: 'open' });
    finish();
    await newer;
  });
  it('does not call a session another start stored and the payer has completed a payment in progress', async () => {
    const all = await storedByNewer('before', undefined, async ({ f, stored }) => {
      f.fake.completeCheckout((await stored()).checkoutSessionId!);
    });
    const refused = await all.older.then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ code: 'conflict', message: 'Checkout is no longer open' });
    expect((refused as AppError).details?.reason ?? []).not.toContain('checkout_in_progress');
    all.finish();
    await expect(all.newer).rejects.toMatchObject({ code: 'conflict' });
    expect((await all.stored()).checkoutSessionId).toBe(all.sessionId);
  });
  /** Both starts got `b`’s Checkout, `b` failed to store it and its link is revoked; `a` waits before its last write until `release()`. */
  async function newerFailed() {
    const all = await logins(), { f, a, b, portal, status } = all, service = failing([2]), create = f.fake.createCheckout.bind(f.fake);
    const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
    const firstIn = Promise.withResolvers<void>(), secondIn = Promise.withResolvers<void>(), sessions: string[] = [];
    vi.spyOn(f.fake, 'createCheckout').mockImplementation(async request => {
      const session = await create(request), call = sessions.push(session.id);
      if (call === 1) { firstIn.resolve(); await first.promise; service.state.armed = true; }
      else if (call === 2) { secondIn.resolve(); await second.promise; }
      return session;
    });
    const newer = service.over(f).start(f.gymId, b.link.id, false, undefined, true);
    // The assertions attach their own handlers; these only keep an early rejection from going unhandled.
    newer.catch(() => undefined);
    await firstIn.promise;
    const older = portal(a.link.id);
    older.catch(() => undefined);
    await secondIn.promise;
    first.resolve();
    const error = await newer.then(() => null, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(AppError);
    expect(sessions).toEqual([sessions[0], sessions[0]]);
    expect(await status(sessions[0]!)).toBe('open');
    // As the portal does with the link of a start that failed.
    await f.links.revoke(f.context, b.link.id);
    return { ...all, older, sessionId: sessions[0]!, release: () => second.resolve() };
  }
  it('opens a page for the older link’s start when the newer one failed to store the Checkout both got', async () => {
    const { a, older, sessionId, release, status, stored } = await newerFailed();
    release();
    const won = await older;
    expect(won.session.metadata.linkId).toBe(a.link.id);
    expect(await status(won.session.id)).toBe('open');
    expect(await status(sessionId)).toBe('expired');
    expect((await stored()).checkoutSessionId).toBe(won.session.id);
  });
  it('leaves the failed start’s Checkout to the login’s newest start, not to the older link’s', async () => {
    const { f, user, mint, older, sessionId, release, portal, status, stored } = await newerFailed();
    f.clock.advance(1_000);
    const retry = await mint(user.id);
    release();
    await expect(older).rejects.toMatchObject(inProgress);
    expect(await status(sessionId)).toBe('open');
    const won = await portal(retry.link.id);
    expect(won.session.metadata.linkId).toBe(retry.link.id);
    expect(await status(won.session.id)).toBe('open');
    expect(await status(sessionId)).toBe('expired');
    expect((await stored()).checkoutSessionId).toBe(won.session.id);
  });
  it.each([
    ['revoked', { revokedAt: new Date('2026-01-01T00:00:00Z') }],
    ['expired', { expiresAt: new Date('2026-01-01T00:00:00Z') }],
  ] as const)('lets an older link’s start take over a newer link’s Checkout once that link is %s', async (_name, change) => {
    const { f, a, b, portal, status, stored } = await logins();
    const theirs = await portal(b.link.id);
    await db.forGym(f.gymId, tx => tx.update(signedLinks).set(change).where(eq(signedLinks.id, b.link.id)));
    const won = await portal(a.link.id);
    expect(won.session.metadata.linkId).toBe(a.link.id);
    expect(await status(theirs.session.id)).toBe('expired');
    expect(await status(won.session.id)).toBe('open');
    expect((await stored()).checkoutSessionId).toBe(won.session.id);
  });
  it('lets a newer link’s start take over an older link’s open Checkout', async () => {
    const { a, b, portal, status, stored } = await logins();
    const first = await portal(a.link.id), second = await portal(b.link.id);
    expect(second.session.id).not.toBe(first.session.id);
    expect(second.session.metadata.linkId).toBe(b.link.id);
    expect(await status(first.session.id)).toBe('expired');
    expect((await stored()).checkoutSessionId).toBe(second.session.id);
  });
  it('keeps the takeover for starts that are not portal starts, also for two links of one creator', async () => {
    const { f, a, b, status } = await logins();
    const later = await f.checkout.start(f.gymId, b.link.id), again = await f.checkout.start(f.gymId, a.link.id);
    expect(again.session.metadata.linkId).toBe(a.link.id);
    expect(await status(later.session.id)).toBe('expired');
  });
  it('lets an older link of one login take over a newer link of another login', async () => {
    const { f, other, mint, a, portal, status } = await logins();
    f.clock.advance(1_000);
    const c = await mint(other.id);
    const theirs = await portal(c.link.id), mine = await portal(a.link.id);
    expect(mine.session.metadata.linkId).toBe(a.link.id);
    expect(await status(theirs.session.id)).toBe('expired');
  });
});
