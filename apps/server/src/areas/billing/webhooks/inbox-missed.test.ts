// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { auditEvents, households, invoices, paymentMethods, payments, refunds, stripeEvents, unsavedPaymentMethods, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- Each test owns this isolated database's queue rows and its gyms' Stripe settings.
import { gyms, jobs } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../../core/clock.js';
import { setLogSink } from '../../../core/log.js';
import { createServerRegistry } from '../../../core/registry.js';
import { encryptSecret } from '../../../core/secrets.js';
import { FakeEmail } from '../../../infra/email/index.js';
import { PostgresJobs } from '../../../infra/jobs/index.js';
import { StripeFixtures } from '../../../infra/payments/stripe-fixtures.js';
import { StripePayments } from '../../../infra/payments/stripe.js';
import { stripeProvisioner } from '../../../infra/payments/setup.js';
import type { CheckoutRequest } from '../../../infra/payments/index.js';
import type { ObjectData, ProviderRequest } from '../../../infra/payments/transport.js';
import { createStripeHealthProvider } from '../../health/stripe.js';
import { createGoLiveService } from '../../settings/go-live.js';
import { createGymSettingsAccessor } from '../../settings/settings.js';
import { createStripeEndpointCheck, createStripeEndpointDisabled } from '../../setup/stripe-step.endpoints.js';
import { createMissedEvents } from '../../setup/stripe-step.missed.js';
import { readStripeConfig, type StripeConfig } from '../../setup/stripe-step.js';
import { recordedByHandReference } from '../paid-by-hand.js';
import { createPaymentMutations } from '../payments.mutations.js';
import { readEffects } from '../transitions/effects.test-helper.js';
import { createInvoiceTransitions } from '../transitions/index.js';
import { createTransitionJobs } from '../transitions/transitions.jobs.js';
import { composeBillingWebhooks } from './handlers/composition.js';
import { missedEventRefusedAction, missedEventsReadAction, webhookReadBackJob } from './inbox-missed.js';
import { configureWebhookInboxJobs, createWebhookInboxJobs } from './inbox.jobs.js';
import { createWebhookHealthQuery, createWebhookInbox, restoredEventSkippedAction, webhookDispatchJob } from './inbox.js';

const db = useTestDatabase(), factory = createFactories(db);
const key = Buffer.alloc(32, 9), origin = 'https://gym.invalid', secret = 'whsec_SYNTHETIC', start = '2026-10-25T12:00:00Z';
const hour = 3_600_000, day = 24 * hour;
beforeEach(async () => { await db.forSystem(tx => tx.delete(jobs)); });

/** The app's inbox, billing handlers, job queue and startup check, over each gym's Stripe account. */
function app() {
  const clock = new TestClock(start), queue = new PostgresJobs({ database: db, clock }), accounts = new Map<string, StripeFixtures>();
  /** Runs before each Stripe request; a test makes one fail, or changes the gym while it is under way. */
  const stripe: { before?: ((input: ProviderRequest) => Promise<void> | void) | undefined; /** This process can't use the stored key. */ unusable?: boolean } = {};
  const transportFor = (apiKey: string) => ({ async request(input: ProviderRequest) { await stripe.before?.(input); return accounts.get(apiKey)!.request(input); } });
  const missed = createMissedEvents({ key, scope: db.forGym, clock });
  const config = async (gymId: string) => readStripeConfig(key,
    (await db.forGym(gymId, tx => tx.select({ config: gyms.stripeConfig }).from(gyms).where(eq(gyms.id, gymId))))[0]!.config, gymId);
  const paymentsFor = Object.assign(async (gymId: string) => {
    const stored = await config(gymId);
    return stripe.unusable ? null : stored && new StripePayments(gymId, { clock, transport: transportFor(stored.apiKey), webhookSecret: secret, mode: stored.mode });
  }, { missedEvents: missed });
  const settings = createGymSettingsAccessor({ scope: db.forGym });
  const inbox = createWebhookInbox({ scope: db.forGym, system: db.forSystem, clock, jobs: queue, recovery: queue, gymSettings: settings, paymentsFor });
  const email = new FakeEmail();
  const composed = composeBillingWebhooks({ scope: db.forGym, clock, jobs: queue, settings, inbox, paymentsFor,
    async prepare() { return { email, origin }; }, async staffRecipients() { return ['owner@example.invalid']; } });
  createServerRegistry({ jobs: [...createWebhookInboxJobs(inbox), ...createTransitionJobs(() => composed.effects)] }).registerJobs(queue, new Set());
  configureWebhookInboxJobs(inbox);
  const drain = async () => { for (let n = 0; n < 400 && await queue.runNext(); n++) { /* bounded, due jobs only */ } };
  const jobsNamed = (name: string) => db.forSystem(tx => tx.select().from(jobs).where(eq(jobs.name, name)).orderBy(asc(jobs.id)));

  /** A gym with Stripe saved and a paid invoice, whose payment event is the last one its endpoint delivered. */
  async function gym(apiKey = 'rk_test_MISSED' + (accounts.size + 1)) {
    const gymId = uuidv7(), shared = accounts.get(apiKey);
    const account = shared ?? new StripeFixtures(gymId, Math.floor(clock.now().getTime() / 1000), (accounts.size + 1) * 1000);
    accounts.set(apiKey, account);
    const customer = 'cus_' + gymId.replaceAll('-', ''), card = 'pm_' + gymId.replaceAll('-', '');
    account.objects.set(customer, { id: customer, object: 'customer', metadata: { gym_id: gymId } });
    account.objects.set(card, { ...account.objects.get('pm_4242')!, id: card, customer, metadata: { gym_id: gymId } });
    const provisioner = () => stripeProvisioner(transportFor(apiKey));
    const { endpointId } = await provisioner().register(gymId, origin, 1);
    const stored: StripeConfig = { apiKey, mode: 'test', endpointId, webhookSecret: secret };
    const save = (value: StripeConfig | null) => db.forGym(gymId, tx => tx.update(gyms).set({ stripeConfig: value
      && encryptSecret(key, { secretClass: 'stripe_config', owner: gymId }, JSON.stringify(value)) }).where(eq(gyms.id, gymId)));
    await factory('gyms', gymId, { currency: 'USD', billingEnabled: true });
    await save(stored);
    const household = await factory('households', gymId, { stripeCustomerId: customer, email: 'payer@example.invalid' });
    let numbers = 0;
    const invoice = () => factory('invoices', gymId, { householdId: household.id, currency: 'USD', status: 'open', kind: 'one_off', number: ++numbers });
    /** A paid intent at Stripe for a new invoice, and its charge. */
    async function charge() {
      const bill = await invoice(), intent = 'pi_' + bill.id.replaceAll('-', ''), chargeId = 'ch_' + bill.id.replaceAll('-', '');
      const attempt = await factory('paymentAttempts', gymId, { invoiceId: bill.id, currency: 'USD', paymentIntentId: intent, savedPaymentMethod: card,
        createdAt: clock.now() });
      account.objects.set(intent, { id: intent, object: 'payment_intent', amount: 10000, currency: 'usd', customer, payment_method: card, status: 'succeeded',
        latest_charge: chargeId, metadata: { gym_id: gymId, invoice_id: bill.id, attempt_id: attempt.id } });
      account.objects.set(chargeId, { id: chargeId, object: 'charge', payment_intent: intent, metadata: {}, created: account.now });
      return { bill, intent, charge: chargeId };
    }
    const put = (object: ObjectData) => { account.objects.set(String(object.id), object); return String(object.id); };
    const refund = (id: string, chargeId: string, status = 'succeeded', amount = 2500) =>
      put({ id, object: 'refund', charge: chargeId, amount, currency: 'usd', status, metadata: {}, created: account.now });
    const dispute = (id: string, chargeId: string, status = 'needs_response') =>
      put({ id, object: 'dispute', charge: chargeId, amount: 10000, currency: 'usd', status, metadata: {}, created: account.now });
    /** Stripe records the event `at` hours from now without delivering it. */
    const send = (type: string, id: string, at = 0, values: ObjectData = {}) =>
      account.send(type, id, new Date(clock.now().getTime() + at * hour), values);
    async function deliver(event: ObjectData) {
      const body = JSON.stringify(event), timestamp = Math.floor(clock.now().getTime() / 1000);
      await inbox.receive(gymId, new TextEncoder().encode(body),
        `t=${timestamp},v1=${createHmac('sha256', secret).update(timestamp + '.' + body).digest('hex')}`);
    }
    const disable = async () => account.request({ method: 'POST', path: '/v1/webhook_endpoints/' + (await config(gymId))!.endpointId, params: { disabled: true } });
    const start = () => createStripeEndpointCheck({ key, clock, scope: db.forGym, gyms: async () => [{ gymId }], origin: async () => origin, provisioner }).run();
    const read = () => db.forGym(gymId, async tx => ({
      invoices: await tx.select().from(invoices).orderBy(asc(invoices.number)), payments: await tx.select().from(payments).orderBy(asc(payments.id)),
      refunds: await tx.select().from(refunds).orderBy(asc(refunds.processorId)),
      events: await tx.select().from(stripeEvents).orderBy(asc(stripeEvents.eventId)),
      reads: await tx.select().from(auditEvents).where(eq(auditEvents.action, missedEventsReadAction)).orderBy(asc(auditEvents.id)) }));
    const tile = () => createStripeHealthProvider({ webhooks: createWebhookHealthQuery(db.forGym, clock), configured: async () => true, scope: db.forGym,
      endpointDisabled: createStripeEndpointDisabled({ key, scope: db.forGym, origin: async () => origin, provisioner }) })
      .read({ gymId, roles: ['owner'], clock });
    const first = await charge();
    await deliver(send('payment_intent.succeeded', first.intent));
    await drain();
    return { gymId, account, apiKey, customer, stored, first, charge, invoice, refund, dispute, send, deliver, disable, start, read, tile, save,
      config: () => config(gymId) };
  }
  return { clock, queue, inbox, stripe, missed, drain, jobsNamed, gym };
}
/** What billing recorded, without the times a replay may touch. */
const books = ({ invoices: bills, payments: paid, refunds: back }: Awaited<ReturnType<Awaited<ReturnType<ReturnType<typeof app>['gym']>>['read']>>) => ({
  invoices: bills.map(row => [row.status, row.disputeId, row.disputeStatus]), payments: paid.map(row => [row.paymentIntentId, row.amountCents]),
  refunds: back.map(row => [row.processorId, row.status, row.amountCents]) });

describe('reading back what Stripe sent while the webhook endpoint was off', () => {
  it('records a missed refund, failed refund, new and changed dispute and Checkout payment once, also when Stripe delivers them late', async () => {
    const a = app(), g = await a.gym();
    const second = await g.charge(), third = await g.charge();
    for (const { intent } of [second, third]) await g.deliver(g.send('payment_intent.succeeded', intent));
    await g.deliver(g.send('refund.created', g.refund('re_2', second.charge)));
    await g.deliver(g.send('charge.dispute.created', g.dispute('dp_3', third.charge)));
    await a.drain();
    const before = await g.read();
    expect(before.events).toHaveLength(5);
    await g.disable();

    a.clock.advance(2 * day);
    const missed = [g.send('charge.refunded', (g.refund('re_1', g.first.charge), g.first.charge)), g.send('refund.created', 're_1')];
    g.account.objects.get('re_2')!.status = 'failed';
    missed.push(g.send('refund.failed', 're_2'), g.send('charge.dispute.created', g.dispute('dp_1', g.first.charge)));
    g.account.objects.get('dp_3')!.status = 'lost';
    missed.push(g.send('charge.dispute.closed', 'dp_3'));
    const bill = await g.invoice(), provider = new StripePayments(g.gymId, { clock: a.clock, transport: g.account, webhookSecret: secret });
    const session = await provider.createCheckout({ mode: 'payment', customerId: g.customer, invoiceId: bill.id, amount: 10000, currency: 'usd',
      saveForOffSession: false, idempotencyKey: 'pay:' + bill.id, successUrl: origin, cancelUrl: origin });
    g.account.completeCheckout(session.id);
    missed.push(g.send('checkout.session.completed', session.id));
    // Types the app doesn't handle are never listed.
    g.send('customer.updated', g.customer);
    await a.drain();
    expect(books(await g.read())).toMatchObject({ refunds: [['re_2', 'succeeded', 2500]], payments: { length: 3 } });

    a.clock.advance(2 * day);
    await g.start();
    // One job, in the lane for long work, and nothing recorded before it runs.
    expect(await a.jobsNamed(webhookReadBackJob)).toMatchObject([{ gymId: g.gymId, status: 'pending' }]);
    await a.drain();
    const recorded = await g.read();
    expect(recorded.events.map(row => row.eventId)).toEqual([...before.events.map(row => row.eventId), ...missed.map(event => event.id)].sort());
    expect(recorded.events.every(row => row.processedAt && !row.error)).toBe(true);
    expect(books(recorded).refunds).toEqual([['re_1', 'succeeded', 2500], ['re_2', 'failed', 2500]]);
    expect(books(recorded).invoices).toEqual([['partially_refunded', 'dp_1', 'open'], ['paid', null, null], [expect.any(String), 'dp_3', 'lost'], ['paid', null, null]]);
    expect(recorded.payments).toHaveLength(4);
    expect(recorded.reads).toMatchObject([{ actorKind: 'system', after: { stored: missed.length } }]);
    expect((await g.config())!.missed).toMatchObject({ doneAt: a.clock.now().toISOString(), stored: missed.length });
    expect(await g.tile()).toMatchObject({ status: 'healthy' });

    const dispatches = (await a.jobsNamed(webhookDispatchJob)).length, ids = missed.map(event => event.id);
    const webhooks = createWebhookHealthQuery(db.forGym, a.clock);
    expect(await webhooks.get(g.gymId)).toMatchObject({ lastReceivedAt: new Date(start).toISOString() });
    a.clock.advance(hour);
    for (const event of missed) await g.deliver(event);
    await a.drain();
    const late = await g.read();
    expect(books(late)).toEqual(books(recorded));
    // Now they count as delivered. Nothing else about them changed, and none was handled again.
    expect(late.events).toEqual(recorded.events.map(row => ids.includes(row.eventId)
      ? { ...row, receivedAt: a.clock.now(), payload: { ...row.payload as object, readBack: undefined, createdAt: undefined } } : row));
    expect(await webhooks.get(g.gymId)).toMatchObject({ lastReceivedAt: a.clock.now().toISOString() });
    expect(await a.jobsNamed(webhookDispatchJob)).toHaveLength(dispatches);
  });

  it('does not take an event it read back for a sign that webhooks arrive', async () => {
    const a = app(), g = await a.gym();
    await db.forSystem(tx => tx.delete(stripeEvents).where(eq(stripeEvents.gymId, g.gymId)));
    await g.disable();
    const missed = g.send('refund.created', g.refund('re_1', g.first.charge), 1);
    a.clock.advance(day);
    await g.start(); await a.drain();
    expect(books(await g.read()).refunds).toEqual([['re_1', 'succeeded', 2500]]);
    const webhooks = createWebhookHealthQuery(db.forGym, a.clock);
    const goLive = createGoLiveService({ scope: db.forGym, clock: a.clock, webhooks, smtpConfigured: async () => true, paymentsConfigured: async () => true });
    const ready = async () => (await goLive.checklist(g.gymId)).items.find(item => item.id === 'webhook_ready')!.status;
    expect(await webhooks.get(g.gymId)).toMatchObject({ lastReceivedAt: null, lastProcessedAt: null, pendingCount: 0, failedCount: 0 });
    expect(await ready()).toBe('needs_attention');
    expect(await g.tile()).toMatchObject({ message: expect.stringContaining('No webhook has arrived yet') });
    // A charge made after the repair goes a day without its webhook.
    a.clock.advance(hour);
    await g.charge();
    a.clock.advance(day);
    expect(await g.tile()).toMatchObject({ status: 'warning', message: expect.stringContaining('no Stripe webhook has arrived') });

    await g.deliver(missed);
    expect(await webhooks.get(g.gymId)).toMatchObject({ lastReceivedAt: a.clock.now().toISOString() });
    expect(await ready()).toBe('ready');
  });

  it('counts the next gap from the last webhook or finished read, not from when a read stored its events', async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    for (let n = 0; n < 60; n++) g.send('payment_method.updated', 'pm_' + g.gymId.replaceAll('-', ''), n / 60);
    a.clock.advance(day);
    await g.start();
    const repaired = a.clock.now().toISOString();
    // The read stops after its first page, and deliveries fail while it waits.
    let pages = 0;
    a.stripe.before = input => { if (input.path === '/v1/events' && ++pages > 1) throw Object.assign(new Error('Stripe is down'), { type: 'StripeConnectionError' }); };
    await a.drain();
    g.send('refund.created', g.refund('re_1', g.first.charge), 24);
    a.clock.advance(7 * day);
    a.stripe.before = undefined;
    await a.drain();
    expect((await g.config())!.missed).toMatchObject({ doneAt: a.clock.now().toISOString() });
    expect(books(await g.read()).refunds).toEqual([]);

    await g.disable();
    a.clock.advance(day);
    await g.start(); await a.drain();
    expect((await g.config())!.missed).toMatchObject({ from: repaired });
    expect(books(await g.read()).refunds).toEqual([['re_1', 'succeeded', 2500]]);
    // Still no webhook, but the finished read covered the time before it, so no dates are named as lost.
    a.clock.advance(25 * day);
    await g.disable(); await g.start(); await a.drain();
    expect((await g.config())!.missed!.lost).toBeUndefined();
    expect(await g.tile()).toMatchObject({ status: 'healthy' });
  });

  it("applies an object's current state, not the older one an event carries", async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    // The first event says the dispute is open; Stripe has decided it since. Its payload is another API version's shape.
    g.send('charge.dispute.created', g.dispute('dp_1', g.first.charge), 1, { data: { object: { id: 'dp_1', object: 'dispute', status: 'needs_response', charge: { nested: true } } } });
    g.account.objects.get('dp_1')!.status = 'won';
    g.send('charge.dispute.closed', 'dp_1', 2);
    a.clock.advance(day);
    await g.start(); await a.drain();
    expect(books(await g.read()).invoices).toEqual([['paid', 'dp_1', 'won']]);
  });

  it('reads back once after two repairs in a row, from the first gap on', async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    g.send('refund.created', g.refund('re_1', g.first.charge, 'succeeded', 1000), 1);
    a.clock.advance(day);
    await g.start();
    const first = (await g.config())!.missed!;
    // Off again before the first read ran.
    await g.disable();
    g.send('refund.created', g.refund('re_2', g.first.charge, 'succeeded', 1000), 1);
    a.clock.advance(day);
    await g.start();
    const second = (await g.config())!.missed!;
    expect(second).toMatchObject({ since: first.since, from: first.from });
    expect(second.id).not.toBe(first.id);
    await a.drain();
    let rows = await g.read();
    expect(books(rows).refunds).toEqual([['re_1', 'succeeded', 1000], ['re_2', 'succeeded', 1000]]);
    expect(rows.reads).toHaveLength(1);
    // A third gap, after a read that finished, starts at the last event received.
    a.clock.advance(5 * day);
    await g.disable();
    g.send('refund.created', g.refund('re_3', g.first.charge, 'succeeded', 1000));
    a.clock.advance(hour);
    await g.start(); await a.drain();
    rows = await g.read();
    expect(books(rows).refunds).toHaveLength(3);
    expect(rows.reads.map(row => (row.after as { stored: number }).stored)).toEqual([2, 1]);
  });

  it('goes on where it stopped, and starts again from a later start when its attempts ran out', async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    // Three pages of an event a minute; the oldest, on the last page, is a refund.
    g.send('refund.created', g.refund('re_1', g.first.charge));
    for (let n = 1; n < 120; n++) g.send('payment_method.updated', 'pm_' + g.gymId.replaceAll('-', ''), n / 60);
    a.clock.advance(day);
    await g.start();
    const lists: unknown[] = [];
    let down = true;
    a.stripe.before = input => {
      if (input.path !== '/v1/events') return;
      lists.push(input.params?.starting_after);
      if (down && lists.length > 1) throw Object.assign(new Error('Invalid key'), { type: 'StripeAuthenticationError', statusCode: 401 });
    };
    for (let attempt = 0; attempt < 10; attempt++) { await a.drain(); a.clock.advance(hour); }
    expect(await a.jobsNamed(webhookReadBackJob)).toMatchObject([{ status: 'failed' }]);
    const stopped = await g.read(), { cursor } = (await g.config())!.missed!;
    expect(stopped.events).toHaveLength(51);
    expect(books(stopped).refunds).toEqual([]);
    expect(cursor).toBeDefined();
    expect(new Set(lists.slice(1))).toEqual(new Set([cursor]));
    // Health says which dates to check once a day has passed.
    expect(await g.tile()).toMatchObject({ status: 'healthy' });
    a.clock.advance(day);
    expect(await g.tile()).toMatchObject({ status: 'warning', message: expect.stringMatching(/from Oct 25, 2026 to Oct 26, 2026.*couldn't be read back/) });

    down = false; lists.length = 0;
    await g.start(); await a.drain();
    expect(lists).toEqual([cursor, expect.any(String)]);
    const done = await g.read();
    expect(done.events).toHaveLength(121);
    expect(books(done).refunds).toEqual([['re_1', 'succeeded', 2500]]);
    expect(done.reads).toMatchObject([{ after: { stored: 120 } }]);
    expect(await g.tile()).toMatchObject({ status: 'healthy' });
  });

  it('waits out a Stripe outage and rate limits without using its attempts, and Health warns after a day', async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    g.send('refund.created', g.refund('re_1', g.first.charge), 1);
    a.clock.advance(day);
    await g.start();
    let tries = 0;
    a.stripe.before = input => {
      if (input.path !== '/v1/events') return;
      throw Object.assign(new Error('Stripe is down'), ++tries % 2 ? { type: 'StripeConnectionError' } : { statusCode: 429 });
    };
    for (let wait = 0; wait < 25; wait++) { await a.drain(); a.clock.advance(hour); }
    expect(tries).toBeGreaterThan(20);
    expect(await a.jobsNamed(webhookReadBackJob)).toMatchObject([{ status: 'pending', attempts: 0 }]);
    a.stripe.before = undefined;
    expect(await g.tile()).toMatchObject({ status: 'warning', message: expect.stringContaining("couldn't be read back yet") });
    // No start or key save: the job goes on by itself.
    await a.drain();
    expect(books(await g.read()).refunds).toEqual([['re_1', 'succeeded', 2500]]);
    expect(await g.tile()).toMatchObject({ status: 'healthy' });
  });

  it('is noted before the repair, so one cut short is read back from the next start', async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    g.send('refund.created', g.refund('re_1', g.first.charge), 1);
    a.clock.advance(day);
    // Stripe enables the endpoint, but its answer never arrives.
    a.stripe.before = async input => {
      if (input.method !== 'POST') return;
      await g.account.request(input);
      throw Object.assign(new Error('Connection lost'), { type: 'StripeConnectionError' });
    };
    const previous = setLogSink(() => {});
    try { await g.start(); } finally { setLogSink(previous); }
    a.stripe.before = undefined;
    expect(await a.jobsNamed(webhookReadBackJob)).toEqual([]);
    await g.start(); await a.drain();
    expect(books(await g.read()).refunds).toEqual([['re_1', 'succeeded', 2500]]);
  });

  it('reads the 30 days Stripe keeps after a longer gap, and Health names the dates before them for 30 days', async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    g.send('refund.created', g.refund('re_old', g.first.charge, 'succeeded', 1000), 24);
    g.send('refund.created', g.refund('re_new', g.first.charge, 'succeeded', 1000), 20 * 24);
    a.clock.advance(40 * day);
    await g.start(); await a.drain();
    expect(books(await g.read()).refunds).toEqual([['re_new', 'succeeded', 1000]]);
    const warning = { status: 'warning', message: expect.stringMatching(/no event received since Oct 25, 2026\. .* from Oct 25, 2026 to Nov 4, 2026 may be missing here\./) };
    expect(await g.tile()).toMatchObject(warning);
    // A later, short gap keeps the dates.
    a.clock.advance(5 * day);
    await g.deliver(g.send('payment_method.updated', 'pm_' + g.gymId.replaceAll('-', '')));
    await a.drain();
    await g.disable(); await g.start(); await a.drain();
    expect(await g.tile()).toMatchObject(warning);
    a.clock.advance(25 * day);
    expect(await g.tile()).toMatchObject({ status: 'healthy' });
  });

  it('says that webhooks stopped again before it names the dates Stripe no longer has', async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    a.clock.advance(40 * day);
    await g.start(); await a.drain();
    const lost = { status: 'warning', message: expect.stringContaining('may be missing here') };
    expect(await g.tile()).toMatchObject(lost);
    a.clock.advance(hour);
    const { intent } = await g.charge();
    expect(await g.tile()).toMatchObject(lost);
    a.clock.advance(day);
    expect(await g.tile()).toMatchObject({ status: 'warning', message: expect.stringContaining('no Stripe webhook has arrived since') });
    // Webhooks arrive again, and the dates are still to be checked.
    await g.deliver(g.send('payment_intent.succeeded', intent));
    await a.drain();
    expect(await g.tile()).toMatchObject(lost);
  });

  it('names what Stripe dropped while the read waited, and is queued again after a start that could not use the key', async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    g.send('refund.created', g.refund('re_early', g.first.charge, 'succeeded', 1000), 1);
    g.send('refund.created', g.refund('re_late', g.first.charge, 'succeeded', 1000), 9 * 24);
    a.clock.advance(10 * day);
    a.stripe.unusable = true;
    await g.start();
    for (let attempt = 0; attempt < 10; attempt++) { await a.drain(); a.clock.advance(hour); }
    expect(await a.jobsNamed(webhookReadBackJob)).toMatchObject([{ status: 'failed' }]);
    // The first refund's event passes its 30 days before the key works again.
    a.clock.advance(25 * day);
    g.account.sentEvents.splice(0, g.account.sentEvents.length, ...g.account.sentEvents.filter(event =>
      Number(event.created) * 1000 >= a.clock.now().getTime() - 30 * day));
    a.stripe.unusable = false;
    await g.start(); await a.drain();
    expect(books(await g.read()).refunds).toEqual([['re_late', 'succeeded', 1000]]);
    expect(await g.tile()).toMatchObject({ status: 'warning', message: expect.stringMatching(/from Oct 25, 2026 to Oct 30, 2026 may be missing here\./) });
  });

  it('reads the full 30 days when no event was ever received, whenever the state row was written', async () => {
    const a = app(), g = await a.gym();
    await db.forSystem(tx => tx.delete(stripeEvents).where(eq(stripeEvents.gymId, g.gymId)));
    await g.disable();
    g.send('refund.created', g.refund('re_1', g.first.charge), 1);
    a.clock.advance(20 * day);
    // An upgrade adds the row of a gym that saved its key before the table existed.
    await factory('gymStripeStates', g.gymId, { savedMode: 'test', lastSavedMode: 'test', createdAt: a.clock.now() });
    await g.start(); await a.drain();
    expect(books(await g.read()).refunds).toEqual([['re_1', 'succeeded', 2500]]);
  });

  it('is not taken for finished by a process that cannot decrypt the settings', async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    g.send('refund.created', g.refund('re_1', g.first.charge), 1);
    a.clock.advance(day);
    await g.start();
    const settings = (await g.config())!, previous = setLogSink(() => {});
    try {
      await db.forGym(g.gymId, tx => tx.update(gyms).set({ stripeConfig: encryptSecret(Buffer.alloc(32, 8),
        { secretClass: 'stripe_config', owner: g.gymId }, JSON.stringify(settings)) }).where(eq(gyms.id, g.gymId)));
      for (let attempt = 0; attempt < 10; attempt++) { await a.drain(); a.clock.advance(hour); }
    } finally { setLogSink(previous); }
    expect(await a.jobsNamed(webhookReadBackJob)).toMatchObject([{ status: 'failed' }]);
    await g.save(settings);
    await g.start(); await a.drain();
    expect(books(await g.read()).refunds).toEqual([['re_1', 'succeeded', 2500]]);
  });

  it('stops at a disconnect while it runs, storing nothing after it', async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    for (let n = 0; n < 60; n++) g.send('payment_method.updated', 'pm_' + g.gymId.replaceAll('-', ''), n / 60);
    a.clock.advance(day);
    await g.start();
    let pages = 0;
    // The second page is already being read when the owner disconnects.
    a.stripe.before = async input => { if (input.path === '/v1/events' && ++pages === 2) await g.save(null); };
    await a.drain();
    expect(pages).toBe(2);
    expect((await g.read()).events).toHaveLength(51);
    expect(await a.jobsNamed(webhookReadBackJob)).toMatchObject([{ status: 'succeeded' }]);
    expect((await g.read()).reads).toEqual([]);
  });

  it("never takes in another account's events once the key changed, nor another mode's", async () => {
    const a = app(), g = await a.gym(), other = await a.gym();
    await g.disable();
    g.send('refund.created', g.refund('re_live', g.first.charge), 1, { livemode: true });
    // The other account holds an event about an object with this gym's own tag.
    other.account.objects.set('pi_copy', { ...g.account.objects.get(g.first.intent)!, id: 'pi_copy' });
    other.send('payment_intent.succeeded', 'pi_copy', 1);
    a.clock.advance(day);
    await g.start();
    // A key for the other account is saved while the first page is read: that save drops the missed events.
    let changed = false;
    a.stripe.before = async input => {
      if (input.path !== '/v1/events' || changed) return;
      changed = true;
      await g.save({ ...g.stored, apiKey: other.apiKey, endpointId: 'we_other' });
    };
    await a.drain();
    expect(changed).toBe(true);
    expect((await g.read()).events).toHaveLength(1);
    // With the first account's key, the live-mode event is still left out.
    a.stripe.before = undefined;
    await g.save(g.stored);
    await g.disable(); await g.start(); await a.drain();
    const rows = await g.read();
    expect(rows.reads).toMatchObject([{ after: { stored: 0 } }]);
    expect(books(rows).refunds).toEqual([]);
  });

  it("takes in only its own gym's events from an account two gyms share", async () => {
    const a = app(), g = await a.gym(), neighbor = await a.gym(g.apiKey);
    await g.disable();
    g.send('refund.created', g.refund('re_mine', g.first.charge), 1);
    // Untagged, as Stripe sends a dashboard refund: only the payment behind it names the gym.
    const theirs = g.send('refund.created', neighbor.refund('re_theirs', neighbor.first.charge), 1);
    const received = g.send('charge.dispute.created', neighbor.dispute('dp_theirs', neighbor.first.charge), 2);
    await neighbor.deliver(received);
    g.send('customer.subscription.updated', g.customer, 2);
    a.clock.advance(day);
    await g.start(); await a.drain();
    const mine = await g.read(), other = await neighbor.read();
    expect(books(mine).refunds).toEqual([['re_mine', 'succeeded', 2500]]);
    expect(mine.events).toHaveLength(2);
    expect(books(other)).toMatchObject({ refunds: [], invoices: [['paid', 'dp_theirs', 'open']] });
    expect(other.events.map(row => row.eventId)).not.toContain(theirs.id);
    expect((await g.config())!.missed).toMatchObject({ stored: 1 });
  });

  it('queues an event the webhook stored without its dispatch job, and passes over an object it cannot read', async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    const stored = g.send('refund.created', g.refund('re_1', g.first.charge), 1);
    await factory('stripeEvents', g.gymId, { eventId: String(stored.id), type: 'refund.created', receivedAt: a.clock.now(),
      payload: { id: stored.id, type: 'refund.created', gymId: g.gymId, objectId: 're_1', objectKind: 'refund', livemode: false } });
    g.account.objects.set('pm_link', { id: 'pm_link', object: 'payment_method', type: 'link', customer: g.customer, metadata: {} });
    const unreadable = g.send('payment_method.updated', 'pm_link', 2);
    a.clock.advance(day);
    const lines: string[] = [], previous = setLogSink(line => { lines.push(line); });
    try { await g.start(); await a.drain(); } finally { setLogSink(previous); }
    const rows = await g.read();
    expect(books(rows).refunds).toEqual([['re_1', 'succeeded', 2500]]);
    expect(rows.events.map(row => row.eventId)).not.toContain(unreadable.id);
    expect(lines.map(line => JSON.parse(line) as unknown)).toContainEqual(expect.objectContaining({ event: 'billing.webhook.missed_event_unreadable', eventId: unreadable.id }));
    expect(rows.reads).toHaveLength(1);
  });
});

/** Runs the read's attempts, with the time each waits for. */
async function attempts(a: ReturnType<typeof app>, count: number) {
  for (let attempt = 0; attempt < count; attempt++) { await a.drain(); a.clock.advance(hour); }
}
const refuse = (statusCode: number) => { throw Object.assign(new Error('Refused'),
  { type: statusCode === 403 ? 'StripePermissionError' : 'StripeInvalidRequestError', statusCode }); };

describe('an object Stripe refuses to read', () => {
  it('is passed over on the last attempt only, audited, and Health names its dates for 30 days', async () => {
    const a = app(), g = await a.gym(), second = await g.charge();
    await g.deliver(g.send('payment_intent.succeeded', second.intent));
    await a.drain();
    await g.disable();
    g.send('refund.created', g.refund('re_1', g.first.charge), 1);
    // One is refused where its object is read, the other already where the listing looks up its charge's payment.
    const refused = [g.send('charge.dispute.created', g.dispute('dp_refused', g.first.charge), 26), g.send('charge.refunded', second.charge, 50)];
    a.clock.advance(3 * day);
    await g.start();
    a.stripe.before = input => {
      if (input.path === '/v1/disputes/dp_refused') refuse(403);
      if (input.path === '/v1/charges/' + second.charge) refuse(400);
    };
    const lines: string[] = [], previous = setLogSink(line => { lines.push(line); });
    try {
      await attempts(a, 9);
      expect(books(await g.read()).refunds).toEqual([]);
      expect((await g.config())!.missed).not.toHaveProperty('refused');
      await attempts(a, 1);
    } finally { setLogSink(previous); }
    expect(await a.jobsNamed(webhookReadBackJob)).toMatchObject([{ status: 'succeeded' }]);
    const rows = await g.read();
    expect(books(rows).refunds).toEqual([['re_1', 'succeeded', 2500]]);
    expect(rows.events).toHaveLength(3);
    expect(rows.reads).toMatchObject([{ after: { stored: 1 } }]);
    const audits = await db.forGym(g.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, missedEventRefusedAction)).orderBy(asc(auditEvents.id)));
    expect(audits.map(row => (row.after as { eventId: string }).eventId).sort()).toEqual(refused.map(event => event.id).sort());
    for (const event of refused) expect(lines.map(line => JSON.parse(line) as unknown))
      .toContainEqual(expect.objectContaining({ event: 'billing.webhook.missed_event_refused', eventId: event.id }));
    expect(await g.tile()).toMatchObject({ status: 'warning', message: expect.stringMatching(/refused.* from Oct 26, 2026 to Oct 27, 2026/) });
    // A later repair whose read ends keeps the dates.
    a.stripe.before = undefined;
    a.clock.advance(5 * day);
    await g.deliver(g.send('payment_method.updated', 'pm_' + g.gymId.replaceAll('-', '')));
    await a.drain();
    await g.disable(); await g.start(); await a.drain();
    expect(await g.tile()).toMatchObject({ status: 'warning', message: expect.stringMatching(/refused.* from Oct 26, 2026 to Oct 27, 2026/) });
    a.clock.advance(30 * day);
    expect(await g.tile()).toMatchObject({ status: 'healthy' });
  });

  it.each<[string, (g: Awaited<ReturnType<ReturnType<typeof app>['gym']>>, charge: string) => [string, string][]]>([
    ['refunds', (g, charge) => [['refund.created', g.refund('re_a', charge)], ['refund.created', g.refund('re_b', charge)]]],
    ['disputes', (g, charge) => [['charge.dispute.created', g.dispute('dp_a', charge)], ['charge.dispute.created', g.dispute('dp_b', charge)]]],
  ])('is passed over once for two %s of one refused charge, and older events are read', async (_name, make) => {
    const a = app(), g = await a.gym(), second = await g.charge();
    await g.deliver(g.send('payment_intent.succeeded', second.intent));
    await a.drain();
    await g.disable();
    const older = g.send('payment_intent.succeeded', (await g.charge()).intent, 1);
    for (const [type, id] of make(g, second.charge)) g.send(type, id, 2);
    a.clock.advance(day);
    await g.start();
    a.stripe.before = input => { if (input.path === '/v1/charges/' + second.charge) refuse(403); };
    const previous = setLogSink(() => {});
    try { await attempts(a, 10); } finally { setLogSink(previous); }
    expect(await a.jobsNamed(webhookReadBackJob)).toMatchObject([{ status: 'succeeded' }]);
    expect((await g.read()).events.map(row => row.eventId)).toContain(older.id);
    expect((await g.config())!.missed).toMatchObject({ refused: { from: expect.any(String) } });
  });

  it('is named beside the dates Stripe no longer has, by its one date', async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    g.send('charge.dispute.created', g.dispute('dp_refused', g.first.charge), 20 * 24);
    a.clock.advance(40 * day);
    await g.start();
    a.stripe.before = input => { if (input.path === '/v1/disputes/dp_refused') refuse(403); };
    await attempts(a, 10);
    expect(await g.tile()).toMatchObject({ status: 'warning',
      message: expect.stringMatching(/from Oct 25, 2026 to Nov 4, 2026 may be missing here\..*refused.* Nov 14, 2026/) });
  });

  it.each<[string, (input: ProviderRequest) => boolean, number]>([
    ['the permission for the kind', input => input.path.startsWith('/v1/disputes'), 403],
    ['the permission for the charge behind the object', input => input.path.startsWith('/v1/charges'), 403],
    ['every object of the kind, though it can list them', input => input.path.startsWith('/v1/disputes/'), 400],
  ])('fails the read and drops nothing when the key lacks %s', async (_name, lacking, status) => {
    const a = app(), g = await a.gym();
    await g.disable();
    g.send('charge.dispute.created', g.dispute('dp_1', g.first.charge), 1);
    g.send('charge.dispute.created', g.dispute('dp_2', g.first.charge), 2);
    a.clock.advance(day);
    await g.start();
    a.stripe.before = input => { if (lacking(input)) refuse(status); };
    await attempts(a, 10);
    expect(await a.jobsNamed(webhookReadBackJob)).toMatchObject([{ status: 'failed' }]);
    expect((await g.read()).events).toHaveLength(1);
    expect((await g.config())!.missed).not.toHaveProperty('refused');
    a.clock.advance(day);
    expect(await g.tile()).toMatchObject({ status: 'warning', message: expect.stringContaining("couldn't be read back yet") });
    a.stripe.before = undefined;
    await g.start(); await a.drain();
    expect((await g.read()).events).toHaveLength(3);
  });

  it.each([['an outage', { type: 'StripeConnectionError' }], ['a rate limit', { statusCode: 429 }]])(
    'waits out %s on the last attempt, also while it checks what the key may read', async (_name, failure) => {
      const a = app(), g = await a.gym();
      await g.disable();
      g.send('refund.created', g.refund('re_1', g.first.charge), 1);
      g.send('charge.dispute.created', g.dispute('dp_refused', g.first.charge), 2);
      a.clock.advance(day);
      await g.start();
      let down = true;
      a.stripe.before = input => {
        if (input.path === '/v1/disputes/dp_refused') refuse(403);
        if (down && input.path === '/v1/refunds') throw Object.assign(new Error('Stripe is down'), failure);
      };
      await attempts(a, 12);
      expect(await a.jobsNamed(webhookReadBackJob)).toMatchObject([{ status: 'pending' }]);
      expect((await g.read()).events).toHaveLength(1);
      down = false;
      await attempts(a, 2);
      expect(books(await g.read()).refunds).toEqual([['re_1', 'succeeded', 2500]]);
      expect((await g.config())!.missed).toMatchObject({ refused: { from: expect.any(String) } });
    });
});

describe('a payment read back after staff recorded its invoice as paid by hand', () => {
  /** A page paid while the endpoint was off, whose invoice staff record an hour later; the read is queued a day after that. */
  async function byHand(a: ReturnType<typeof app>) {
    const g = await a.gym();
    await g.disable();
    const bill = await g.invoice(), provider = new StripePayments(g.gymId, { clock: a.clock, transport: g.account, webhookSecret: secret });
    const session = await provider.createCheckout({ mode: 'payment', customerId: g.customer, invoiceId: bill.id, amount: 10000, currency: 'usd',
      saveForOffSession: false, idempotencyKey: 'pay:' + bill.id, successUrl: origin, cancelUrl: origin });
    g.account.completeCheckout(session.id);
    const charge = String(g.account.objects.get(String(g.account.objects.get(session.id)!.payment_intent))!.latest_charge);
    g.account.objects.get(charge)!.created = Math.floor(a.clock.now().getTime() / 1000);
    const event = g.send('checkout.session.completed', session.id);
    a.clock.advance(hour);
    await createInvoiceTransitions({ scope: db.forGym, clock: a.clock }).manualPayment({ gymId: g.gymId, actor: { kind: 'system' } }, { invoiceId: bill.id,
      paymentId: uuidv7(), method: 'other', amountCents: 10000, currency: 'USD', paidAt: a.clock.now().toISOString() });
    a.clock.advance(day);
    await g.start();
    const notices = async () => (await readEffects(db.forGym, g.gymId, { invoiceId: bill.id })).map(effect => effect.work.notice).filter(Boolean);
    return { ...g, bill, charge, event, notices };
  }

  it('is left to staff also when Stripe delivers its event again before it is handled', async () => {
    const a = app(), g = await byHand(a);
    while ((await a.jobsNamed(webhookReadBackJob))[0]!.status !== 'succeeded') await a.queue.runNext();
    const stored = async () => (await g.read()).events.find(row => row.eventId === g.event.id)!;
    expect(await stored()).toMatchObject({ processedAt: null, payload: { readBack: true } });
    await g.deliver(g.event);
    expect((await stored()).payload).not.toHaveProperty('readBack');
    await a.drain();
    expect((await stored()).processedAt).not.toBeNull();
    const rows = await g.read();
    expect(rows.payments.filter(row => row.invoiceId === g.bill.id)).toMatchObject([{ method: 'other', accepted: true },
      { method: 'card', accepted: false, reference: recordedByHandReference }]);
    expect(rows.refunds).toEqual([]);
    expect(await g.notices()).toEqual(['paid_by_hand']);
  });

  it('has its lost dispute told to staff, though the invoice stays paid', async () => {
    const a = app(), g = await byHand(a);
    await a.drain();
    await g.deliver(g.send('charge.dispute.created', g.dispute('dp_hand', g.charge)));
    await a.drain();
    expect(await g.notices()).toEqual(['paid_by_hand']);
    g.account.objects.get('dp_hand')!.status = 'lost';
    await g.deliver(g.send('charge.dispute.closed', 'dp_hand'));
    await a.drain();
    expect(await g.notices()).toEqual(['paid_by_hand', 'dispute_lost']);
    expect((await g.read()).invoices.find(row => row.id === g.bill.id)).toMatchObject({ status: 'paid', disputeId: 'dp_hand', disputeStatus: 'lost', reversedCents: 0 });
  });
});

describe('events about payments made after the snapshot a gym was restored from', () => {
  /** A payment at Stripe whose invoice and attempt this database doesn't have. */
  function lost(a: ReturnType<typeof app>, g: Awaited<ReturnType<ReturnType<typeof app>['gym']>>, id: string, at: number, values: ObjectData = {}) {
    const intent = 'pi_' + id, charge = 'ch_' + id, created = Math.floor(a.clock.now().getTime() / 1000) + at * 3600;
    g.account.objects.set(intent, { ...g.account.objects.get(g.first.intent)!, id: intent, latest_charge: charge,
      metadata: { gym_id: g.gymId, invoice_id: uuidv7(), attempt_id: uuidv7() }, ...values });
    g.account.objects.set(charge, { id: charge, object: 'charge', payment_intent: intent, metadata: {}, created });
    return { intent, charge };
  }
  async function restored(gymId: string, completedAt: Date) {
    const audit = await factory('auditEvents', gymId, { action: 'restore.completed', targetType: 'gym', targetId: gymId, occurredAt: completedAt });
    await factory('gymRestores', gymId, { id: audit.id, restoreAuditId: audit.id, completedAt });
  }
  const finished = (gymId: string) => db.forGym(gymId, tx => tx.select().from(auditEvents)
    .where(eq(auditEvents.action, restoredEventSkippedAction)).orderBy(asc(auditEvents.id)));

  it("are finished unread with an audit, while an older payment's refund is recorded", async () => {
    const a = app(), g = await a.gym();
    await g.disable();
    const paid = lost(a, g, 'lost', 1), failed = lost(a, g, 'failed', 1, { status: 'requires_payment_method', last_payment_error: { code: 'card_declined' } });
    const events = [g.send('payment_intent.succeeded', paid.intent, 1), g.send('payment_intent.payment_failed', failed.intent, 1),
      g.send('refund.created', g.refund('re_lost', paid.charge), 2), g.send('charge.refunded', paid.charge, 2),
      g.send('charge.dispute.created', g.dispute('dp_lost', paid.charge), 3)];
    g.send('refund.created', g.refund('re_old', g.first.charge), 4);
    a.clock.advance(day);
    await restored(g.gymId, a.clock.now());
    a.clock.advance(hour);
    await g.start(); await a.drain();
    const rows = await g.read();
    expect(rows.events).toHaveLength(7);
    expect(rows.events.every(row => row.processedAt && !row.error)).toBe(true);
    expect(books(rows)).toEqual({ invoices: [['partially_refunded', null, null]], payments: [[g.first.intent, 10000]], refunds: [['re_old', 'succeeded', 2500]] });
    const audits = await finished(g.gymId);
    expect(audits.map(row => (row.after as { eventId: string }).eventId).sort()).toEqual(events.map(event => String(event.id)).sort());
    expect(audits).toContainEqual(expect.objectContaining({ actorKind: 'system', targetType: 'stripe_event',
      targetId: rows.events.find(row => row.eventId === events[4]!.id)!.id, after: { eventId: events[4]!.id, type: 'charge.dispute.created', paymentIntentId: paid.intent } }));
    expect(await g.tile()).toMatchObject({ status: 'healthy' });
  });

  it('still fail when one read back is newer than the restore, so a new dispute shows in Health', async () => {
    const a = app(), g = await a.gym(), paid = lost(a, g, 'lost', 0);
    a.clock.advance(day);
    await restored(g.gymId, a.clock.now());
    a.clock.advance(21 * day);
    await g.disable();
    const dispute = g.send('charge.dispute.created', g.dispute('dp_new', paid.charge), 1);
    a.clock.advance(day);
    await g.start();
    const previous = setLogSink(() => {});
    try { await a.drain(); } finally { setLogSink(previous); }
    expect((await g.read()).events.find(row => row.eventId === dispute.id)).toMatchObject({ error: 'handler_failed', processedAt: null });
    expect(await finished(g.gymId)).toEqual([]);
    expect(await g.tile()).toMatchObject({ status: 'error' });
  });

  it('still fail when a webhook delivers one, so a new dispute shows in Health', async () => {
    const a = app(), g = await a.gym(), paid = lost(a, g, 'lost', 0);
    a.clock.advance(day);
    await restored(g.gymId, a.clock.now());
    a.clock.advance(21 * day);
    const previous = setLogSink(() => {});
    try {
      await g.deliver(g.send('charge.dispute.created', g.dispute('dp_new', paid.charge)));
      await a.drain();
    } finally { setLogSink(previous); }
    expect((await g.read()).events.at(-1)).toMatchObject({ type: 'charge.dispute.created', error: 'handler_failed', processedAt: null });
    expect(await finished(g.gymId)).toEqual([]);
    expect(await g.tile()).toMatchObject({ status: 'error' });
  });

  it.each<[string, (a: ReturnType<typeof app>, g: Awaited<ReturnType<ReturnType<typeof app>['gym']>>) => Promise<unknown>]>([
    ['the gym was never restored', async () => {}],
    ['the payment was made after the restore', async (a, g) => restored(g.gymId, new Date(a.clock.now().getTime() - 23.5 * hour))],
    ['only another gym was restored', async (a) => restored((await a.gym()).gymId, a.clock.now())],
    ['the invoice is here and only the attempt is missing', async (a, g) => {
      const bill = await g.invoice();
      (g.account.objects.get('pi_lost')!.metadata as ObjectData).invoice_id = bill.id;
      await restored(g.gymId, a.clock.now());
    }],
    ['its attempt is here and only the invoice it names is missing', async (a, g) => {
      const attempt = await factory('paymentAttempts', g.gymId, { invoiceId: (await g.invoice()).id, currency: 'USD', attemptNumber: 1 });
      (g.account.objects.get('pi_lost')!.metadata as ObjectData).attempt_id = attempt.id;
      await restored(g.gymId, a.clock.now());
    }],
  ])('still fail when %s', async (_name, prepare) => {
    const a = app(), g = await a.gym();
    await g.disable();
    const { intent, charge } = lost(a, g, 'lost', 1);
    g.send('payment_intent.succeeded', intent, 1);
    g.send('refund.created', g.refund('re_lost', charge), 2);
    a.clock.advance(day);
    await prepare(a, g);
    await g.start();
    const previous = setLogSink(() => {});
    try { await a.drain(); } finally { setLogSink(previous); }
    const { events } = await g.read();
    expect(events.filter(row => row.error === 'handler_failed' && !row.processedAt)).toHaveLength(2);
    expect(await finished(g.gymId)).toEqual([]);
    expect(await g.tile()).toMatchObject({ status: 'error' });
  });
});

describe('a payment method saved while the webhook endpoint was off, and read back after a later choice of default', () => {
  type App = ReturnType<typeof app>;
  type Way = 'setup' | 'setup page' | 'payment page';
  type MethodType = 'card' | 'us_bank_account';

  /** A gym whose household has an older default card and a second card that staff can choose. */
  async function household(a: App) {
    const g = await a.gym();
    const [home] = await db.forGym(g.gymId, tx => tx.select().from(households));
    const saved = (processorId: string, values: Partial<typeof paymentMethods.$inferInsert> = {}) => factory('paymentMethods', g.gymId,
      { householdId: home!.id, processorId, processorCreatedAt: new Date('2026-01-01T00:00:00Z'), ...values });
    await saved('pm_old', { isDefault: true });
    const other = await saved('pm_other', { last4: '1111' });
    // Choosing a default needs only these two of the service's dependencies.
    const mutations = createPaymentMutations({ scope: db.forGym, clock: a.clock } as unknown as Parameters<typeof createPaymentMutations>[0]);
    /** Staff choose the default, as on the household's page. */
    const choose = (id = other.id) => mutations.setDefault({ gymId: g.gymId, actor: { kind: 'system' } }, home!.id, id);
    /** Stripe saves a method for the payer now, and the app isn't told. */
    function atStripe(type: MethodType = 'card') {
      const id = type === 'card' ? 'pm_3155' : 'pm_usbank_6789';
      g.account.objects.set(id, { ...g.account.objects.get(id)!, customer: g.customer, metadata: { gym_id: g.gymId },
        created: Math.floor(a.clock.now().getTime() / 1000) });
      return id;
    }
    /** The event Stripe records, without delivering it, for a method saved through a setup or a payment page. */
    async function event(way: Way, method: string) {
      if (way === 'setup') {
        g.account.objects.set('seti_gap', { id: 'seti_gap', object: 'setup_intent', customer: g.customer, status: 'succeeded',
          payment_method: method, metadata: { gym_id: g.gymId } });
        return g.send('setup_intent.succeeded', 'seti_gap');
      }
      const provider = new StripePayments(g.gymId, { clock: a.clock, transport: g.account, webhookSecret: secret });
      const page = { customerId: g.customer, successUrl: origin, cancelUrl: origin };
      const request: CheckoutRequest = way === 'setup page' ? { mode: 'setup', ...page, saveForOffSession: false, idempotencyKey: 'setup:' + g.gymId }
        : { mode: 'payment', ...page, invoiceId: (await g.invoice()).id, amount: 10000, currency: 'usd', saveForOffSession: true,
          idempotencyKey: 'pay:' + g.gymId };
      const session = await provider.createCheckout(request);
      g.account.completeCheckout(session.id);
      return g.send('checkout.session.completed', session.id);
    }
    const methods = () => db.forGym(g.gymId, tx => tx.select().from(paymentMethods).orderBy(asc(paymentMethods.processorId)));
    const defaults = async () => (await methods()).filter(row => row.isDefault).map(row => row.processorId);
    return { ...g, home: home!, other, saved, choose, atStripe, event, methods, defaults };
  }
  /** A day later the app starts, turns its endpoint on again and reads back what it missed. */
  async function readBack(a: App, g: { start(): Promise<unknown>; read(): Promise<{ events: { processedAt: Date | null; error: string | null }[] }> }) {
    a.clock.advance(day);
    await g.start();
    await a.drain();
    expect((await g.read()).events.every(row => row.processedAt && !row.error)).toBe(true);
  }

  it.each<Way>(['setup', 'setup page', 'payment page'])('keeps a default chosen after the card was saved (%s), also on a replay', async way => {
    const a = app(), g = await household(a);
    await g.disable();
    a.clock.advance(day);
    const event = await g.event(way, g.atStripe());
    a.clock.advance(hour);
    await g.choose();
    await readBack(a, g);
    expect(await g.defaults()).toEqual(['pm_other']);
    const before = await g.methods();
    expect(before.find(row => row.processorId === 'pm_3155')).toMatchObject({ householdId: g.home.id, isDefault: false, revokedAt: null });
    await a.inbox.replay(g.gymId, String(event.id));
    await a.drain();
    expect(await g.methods()).toEqual(before);
  });

  it('makes the card the default when nothing was chosen since it was saved', async () => {
    const a = app(), g = await household(a);
    await g.disable();
    a.clock.advance(day);
    await g.event('setup', g.atStripe());
    await readBack(a, g);
    expect(await g.defaults()).toEqual(['pm_3155']);
  });

  it('makes a card saved after the last choice the default', async () => {
    const a = app(), g = await household(a);
    await g.disable();
    await g.choose();
    a.clock.advance(day);
    await g.event('setup', g.atStripe());
    await readBack(a, g);
    expect(await g.defaults()).toEqual(['pm_3155']);
  });

  it('keeps a default chosen after the app saved the card itself, when the card’s event is read back later', async () => {
    const a = app(), g = await household(a);
    await g.disable();
    a.clock.advance(day);
    await g.event('setup', g.atStripe());
    await g.saved('pm_3155', { last4: '3155', processorCreatedAt: a.clock.now() });
    a.clock.advance(hour);
    await g.choose();
    await readBack(a, g);
    expect(await g.defaults()).toEqual(['pm_other']);
  });

  it('treats the event as ever when a webhook delivers it, however late', async () => {
    const a = app(), g = await household(a);
    a.clock.advance(day);
    const event = await g.event('setup', g.atStripe());
    a.clock.advance(hour);
    await g.choose();
    a.clock.advance(2 * day);
    await g.deliver(event);
    await a.drain();
    expect(await g.defaults()).toEqual(['pm_3155']);
  });

  it('keeps a default chosen after a bank account was saved', async () => {
    const a = app(), g = await household(a);
    await g.disable();
    a.clock.advance(day);
    await g.event('setup', g.atStripe('us_bank_account'));
    a.clock.advance(hour);
    await g.choose();
    await readBack(a, g);
    expect(await g.defaults()).toEqual(['pm_other']);
    expect((await g.methods()).find(row => row.processorId === 'pm_usbank_6789'))
      .toMatchObject({ type: 'us_bank_account', isDefault: false, revokedAt: null });
  });

  it('keeps a default chosen before the app first skipped a bank account that a read-back update then completes', async () => {
    const a = app(), g = await household(a);
    await g.disable();
    a.clock.advance(day);
    const bank = g.atStripe('us_bank_account');
    g.send('payment_method.updated', bank);
    a.clock.advance(hour);
    await g.choose();
    a.clock.advance(hour);
    // The setup was handled after the choice, while the account still had no last digits.
    await db.forGym(g.gymId, tx => tx.insert(unsavedPaymentMethods).values({ id: uuidv7(), gymId: g.gymId, householdId: g.home.id,
      processorId: bank, skippedAt: a.clock.now() }));
    await readBack(a, g);
    expect(await g.defaults()).toEqual(['pm_other']);
    expect((await g.methods()).find(row => row.processorId === bank)).toMatchObject({ isDefault: false });
  });

  it('replaces a chosen default that the gym’s currency can no longer charge', async () => {
    const a = app(), g = await household(a);
    const chosen = await g.saved('pm_bank_chosen', { type: 'us_bank_account', brand: null, last4: '1111', bankName: 'Example Bank' });
    await g.disable();
    a.clock.advance(day);
    await g.event('setup', g.atStripe());
    a.clock.advance(hour);
    await g.choose(chosen.id);
    // As a change of the gym's currency leaves a bank account chosen before it.
    await db.forGym(g.gymId, tx => tx.update(paymentMethods).set({ type: 'acss_debit', mandateId: 'mandate_chosen' })
      .where(eq(paymentMethods.id, chosen.id)));
    await readBack(a, g);
    expect(await g.defaults()).toEqual(['pm_3155']);
  });

  it('goes by each gym’s own choice', async () => {
    const a = app(), chose = await household(a), did_not = await household(a);
    for (const g of [chose, did_not]) await g.disable();
    a.clock.advance(day);
    for (const g of [chose, did_not]) await g.event('setup', g.atStripe());
    a.clock.advance(hour);
    await chose.choose();
    await readBack(a, chose);
    await readBack(a, did_not);
    expect(await chose.defaults()).toEqual(['pm_other']);
    expect(await did_not.defaults()).toEqual(['pm_3155']);
  });
});
