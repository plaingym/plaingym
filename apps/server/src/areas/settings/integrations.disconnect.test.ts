// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Fixtures store received Stripe events and read whether they were finished.
import { auditEvents, billingTransitionEffects, expiredCheckoutSessions, gymStripeStates, gyms, households, householdStripeCustomers, invoices, memberships, paymentAttempts, paymentMethods, payments, refunds, stripeDisconnects, stripeEvents, uuidv7, type Transaction } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- Removing audit rows needs the maintenance role on the disposable database.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, staffRoles, type StaffRole } from '@plaingym/shared';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { integrationsResponseSchema } from '@plaingym/shared/contracts';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import type { RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { setLogSink } from '../../core/log.js';
import { encryptSecret } from '../../core/secrets.js';
import { authConfig } from '../../infra/auth/config.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import type { Payments } from '../../infra/payments/index.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { StripePayments } from '../../infra/payments/stripe.js';
import { stripeProvisioner } from '../../infra/payments/setup.js';
import { authorize } from '../staff/auth.permissions.js';
import { recordedByHandReference } from '../billing/paid-by-hand.js';
import { createPaymentJobs } from '../billing/payments.jobs.js';
import { detachJob } from '../billing/payments.mutations.js';
import { createPaymentService } from '../billing/payments.js';
import { releaseCheckout } from '../billing/runner/index.js';
import { createReconciliation } from '../billing/runner/reconciliation.js';
import { createSignedLinkCheckout } from '../billing/signed-link-checkout.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { registerBillingWebhookHandlers } from '../billing/webhooks/handlers/index.js';
import { configureWebhookInboxJobs, createWebhookInboxJobs } from '../billing/webhooks/inbox.jobs.js';
import { createWebhookHealthQuery, createWebhookInbox, testEventSkippedAction, webhookDispatchJob, webhookRequeueJob, type PaymentsResolver } from '../billing/webhooks/inbox.js';
import { webhookReadBackJob } from '../billing/webhooks/inbox-missed.js';
import { unfinishedStripeEvents } from '../billing/webhooks/inbox-unfinished.js';
import { createErasureJobs, redactCustomerJob } from '../members/members.routes.js';
import { createMissedEvents } from '../setup/stripe-step.missed.js';
import { createPaymentsResolver, createStripeStep, readStripeConfig } from '../setup/stripe-step.js';
import { createJoinCleanup } from '../../public/pages/join.cleanup.js';
import { createIntegrationsService, type IntegrationsOptions } from './integrations.js';
import { createIntegrationsRoutes } from './integrations.routes.js';
import { createGymSettingsAccessor } from './settings.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-11-02T12:00:00Z');
const key = Buffer.alloc(32, 7), origin = 'https://gym.invalid', rejected = { type: 'StripeAuthenticationError', statusCode: 401 };
const common = { AUTH_SECRET: 'stripe-disconnect-settings-secret-32-characters' };
const singleEnv = { ...common, TENANCY: 'single', AUTH_PASSWORD_LOGIN: 'auto' }, multiEnv = { ...common, TENANCY: 'multi', AUTH_PASSWORD_LOGIN: 'off' };

/** A synthetic account whose requests a test can watch, fail or act between. None may run inside a transaction. */
class Account extends StripeFixtures {
  before: ((method: string, path: string) => unknown) | undefined;
  constructor(readonly live: boolean, firstId: number) { super('provisioning', undefined, firstId); }
  override async request(input: Parameters<StripeFixtures['request']>[0]) {
    assertNoTransaction('test Stripe request');
    await this.before?.(input.method, input.path);
    const result = await super.request(input), stored = typeof result.id === 'string' ? this.objects.get(result.id) : undefined;
    if (stored && this.live) stored.livemode = true;
    return this.live && 'livemode' in result ? { ...result, livemode: true } : result;
  }
}
const accounts = new Map<string, Account>();
const account = (apiKey: string) => {
  if (!accounts.has(apiKey)) accounts.set(apiKey, new Account(apiKey.startsWith('rk_live_'), (accounts.size + 1) * 1000));
  return accounts.get(apiKey)!;
};
const base: IntegrationsOptions = { key, env: singleEnv, config: authConfig(singleEnv, false), origin: async () => origin, hasPassword: async () => true, clock,
  scope: database.forGym, provisioner: apiKey => stripeProvisioner(account(apiKey), apiKey.startsWith('rk_live_') ? 'live' : 'test'), transport: account };
const single = createIntegrationsService(base);

type Service = ReturnType<typeof createIntegrationsService>;
function server(gymId: string, userId: string, options: { service?: Service; role?: StaffRole; principalGym?: string } = {}) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => {
    c.set('context', { gym: { gymId, timezone: 'UTC', enabledModules: new Set() },
      principal: { kind: 'staff', gymId: options.principalGym ?? gymId, userId, roles: [options.role ?? 'owner'] }, clock, requestId: 'test' });
    await next();
  });
  app.onError(errorHandler);
  createServerRegistry({ routes: createIntegrationsRoutes(options.service ?? single) }).mount(app, authorize, new Set());
  return app;
}
async function call(app: ReturnType<typeof server>, method: string, path: string, body?: unknown) {
  const response = await app.request('/api/settings/integrations' + path, { method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const text = await response.text();
  expect(text).not.toMatch(/rk_(test|live)_|fixture-signing-secret/);
  const json = JSON.parse(text) as { data?: unknown; error?: { details?: Record<string, string[]> } };
  return { status: response.status, json, details: json.error?.details };
}
const row = async (gymId: string) => (await database.forGym(gymId, tx => tx.select().from(gyms).where(eq(gyms.id, gymId))))[0]!;
const snapshot = (gymId: string) => database.forGym(gymId, async tx => ({ gym: await tx.select().from(gyms).where(eq(gyms.id, gymId)),
  households: await tx.select().from(households).orderBy(asc(households.id)), cards: await tx.select().from(paymentMethods).orderBy(asc(paymentMethods.id)),
  invoices: await tx.select().from(invoices).orderBy(asc(invoices.id)), attempts: await tx.select().from(paymentAttempts).orderBy(asc(paymentAttempts.id)),
  payments: await tx.select().from(payments).orderBy(asc(payments.id)), state: await tx.select().from(gymStripeStates) }));
const removals = (gymId: string) => database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'integrations.stripe_removed')));

let keys = 0;
/** A gym connected to its own account, with a payer who has a customer and a saved card. Billing is off. */
async function connected(mode: 'test' | 'live' = 'live') {
  const gymId = uuidv7(), apiKey = 'rk_' + mode + '_gym' + ++keys, stripe = account(apiKey);
  await factory('gyms', gymId, { billingEnabled: false });
  const owner = (await factory('authUser', gymId)).id, app = server(gymId, owner);
  const saveKey = async (restrictedKey = apiKey) => call(app, 'PUT', '/stripe', { revision: (await row(gymId)).revision, restrictedKey });
  expect((await saveKey()).status).toBe(200);
  const provider = new StripePayments(gymId, { transport: stripe, webhookSecret: 'fixture', mode, clock });
  const customer = await provider.createCustomer({ email: 'payer@example.test', name: 'Payer', householdId: uuidv7(), idempotencyKey: gymId });
  const payer = await factory('households', gymId, { stripeCustomerId: customer.id, email: 'payer@example.test' });
  await factory('householdStripeCustomers', gymId, { householdId: payer.id, customerId: customer.id, linkSource: 'created', linkedAt: clock.now() });
  const card = await factory('paymentMethods', gymId, { householdId: payer.id, processorId: 'pm_4242', isDefault: true });
  let numbers = 0;
  const invoice = (values: Record<string, unknown> = {}) => factory('invoices', gymId, { householdId: payer.id, kind: 'one_off', status: 'open', number: ++numbers, ...values });
  const payPage = async (values: Record<string, unknown> = {}) => {
    const bill = await invoice(values);
    const session = await provider.createCheckout({ mode: 'payment', customerId: customer.id, invoiceId: bill.id, amount: bill.amountCents, currency: 'usd',
      successUrl: origin + '/l/return', cancelUrl: origin + '/l/return', saveForOffSession: false, idempotencyKey: 'pay:' + bill.id });
    await database.forGym(gymId, tx => tx.update(invoices).set({ checkoutSessionId: session.id, checkoutExpiresAt: new Date('2026-11-03T00:00:00Z') }).where(eq(invoices.id, bill.id)));
    return { bill, session };
  };
  const cardLink = () => factory('signedLinks', gymId, { householdId: payer.id, purpose: 'update_card', expiresAt: new Date('2026-12-01T00:00:00Z') });
  const cardPage = async () => {
    const link = await cardLink();
    const session = await provider.createCheckout({ mode: 'setup', customerId: customer.id, linkId: link.id, successUrl: origin + '/l/return',
      cancelUrl: origin + '/l/return', saveForOffSession: true, idempotencyKey: 'setup:' + link.id });
    await factory('signedLinkSessions', gymId, { linkId: link.id, sessionId: session.id, kind: 'card_setup', startedAt: new Date(clock.now().getTime() - 3600_000) });
    return session;
  };
  const actionNeeded = async () => {
    const bill = await invoice({ status: 'past_due' });
    const intent = await stripe.request({ method: 'POST', path: '/v1/payment_intents', params: { amount: 10000, currency: 'usd', customer: customer.id, metadata: { gym_id: gymId } } });
    const attempt = await factory('paymentAttempts', gymId, { invoiceId: bill.id, status: 'requires_action', paymentIntentId: String(intent.id),
      stripeCustomerId: customer.id, savedPaymentMethod: 'pm_4242', declineCode: 'authentication_required', resolvedAt: new Date(clock.now().getTime() - 60_000) });
    return { bill, attempt, intentId: String(intent.id) };
  };
  const config = async () => readStripeConfig(key, (await row(gymId)).stripeConfig, gymId);
  const disconnect = async (extra: Record<string, unknown> = {}, on = app) => call(on, 'DELETE', '/stripe', { revision: (await row(gymId)).revision, ...extra });
  const status = (id: string) => stripe.objects.get(id)?.status;
  return { gymId, apiKey, stripe, owner, app, saveKey, provider, customer, payer, card, invoice, payPage, cardLink, cardPage, actionNeeded, config, disconnect, status };
}
type Connected = Awaited<ReturnType<typeof connected>>;
/** Stripe with the key the gym has stored. */
const storedKey: PaymentsResolver = async gymId => {
  const config = readStripeConfig(key, (await row(gymId)).stripeConfig, gymId);
  return config && new StripePayments(gymId, { transport: account(config.apiKey), webhookSecret: 'fixture', mode: config.mode, clock });
};
/** The webhook inbox with the billing handlers, and its queue. */
function inboxFor(paymentsFor: PaymentsResolver) {
  const queue = new FakeJobs(clock), scope = database.forGym;
  const inbox = createWebhookInbox({ paymentsFor, jobs: queue, recovery: queue, gymSettings: { get: async () => ({ timezone: 'UTC' }) }, clock, scope, system: database.forSystem });
  registerBillingWebhookHandlers(inbox, { scope, clock, transitions: createInvoiceTransitions({ scope, clock }) });
  for (const job of createWebhookInboxJobs(inbox)) queue.handle(job.id, job.handler);
  return { inbox, queue };
}
/** Refused with `details`, and the gym's rows are exactly what they were. */
async function refused(f: Connected, status: number, details: Record<string, string[]>, extra: Record<string, unknown> = {}) {
  const before = await snapshot(f.gymId), result = await f.disconnect(extra);
  expect({ status: result.status, details: result.details }).toEqual({ status, details });
  expect(await snapshot(f.gymId)).toEqual(before);
  expect(await removals(f.gymId)).toEqual([]);
  expect(f.stripe.objects.has((await f.config())?.endpointId ?? '')).toBe(true);
}

let logs: string[], previousSink: ReturnType<typeof setLogSink>;
beforeEach(() => { logs = []; previousSink = setLogSink(line => { logs.push(line); }); });
afterEach(() => {
  setLogSink(previousSink);
  expect(logs.join('\n')).not.toMatch(/rk_(test|live)_|fixture-signing-secret/);
});

describe('disconnecting Stripe', () => {
  it.each(['test', 'live'] as const)('closes every open page, deletes the key and the endpoint, and keeps the books (%s)', async (mode) => {
    const f = await connected(mode), other = await connected(mode);
    const pay = await f.payPage(), setup = await f.cardPage(), action = await f.actionNeeded(), otherPay = await other.payPage();
    const reserved = await f.invoice({ checkoutExpiresAt: new Date('2026-11-03T00:00:00Z') });
    // A paid invoice keeps its completed session as history, which is never asked about.
    const paid = await f.invoice({ status: 'paid', checkoutSessionId: 'cs_completed' });
    await factory('payments', f.gymId, { invoiceId: paid.id, method: 'card', paymentIntentId: 'pi_paid' });
    const endpoint = (await f.config())!.endpointId, before = await snapshot(f.gymId), otherBefore = await snapshot(other.gymId);

    const result = await f.disconnect();
    expect(result.status, JSON.stringify(result.json)).toBe(200);
    expect(integrationsResponseSchema.parse(result.json).data.payments).toMatchObject({ configured: false, mode: null, webhookRegistered: false, accountLocked: true });
    expect([pay.session.id, setup.id, action.intentId].map(f.status)).toEqual(['expired', 'expired', 'canceled']);
    expect(f.stripe.objects.has(endpoint)).toBe(false);
    const after = await snapshot(f.gymId);
    expect(after.gym[0]).toMatchObject({ stripeConfig: null, billingEnabled: false, revision: before.gym[0]!.revision + 1 });
    expect({ households: after.households, cards: after.cards, payments: after.payments })
      .toEqual({ households: before.households, cards: before.cards, payments: before.payments });
    for (const id of [pay.bill.id, reserved.id]) expect(after.invoices.find(item => item.id === id)).toMatchObject({ status: 'open', checkoutSessionId: null, checkoutExpiresAt: null });
    expect(after.invoices.find(item => item.id === paid.id)).toMatchObject({ status: 'paid', checkoutSessionId: 'cs_completed' });
    expect(after.invoices.find(item => item.id === action.bill.id)).toMatchObject({ status: 'past_due' });
    expect(after.attempts).toMatchObject([{ id: action.attempt.id, status: 'failed', declineCode: 'intent_canceled' }]);
    const [audit, ...rest] = await removals(f.gymId);
    expect(rest).toEqual([]);
    expect(audit).toMatchObject({ actorKind: 'user', actorUserId: f.owner, before: { mode, endpointId: endpoint },
      after: { mode: null, endpointId: null, pagesClosed: 3, pagesLeftOpen: 0, actionNeeded: 1 } });
    expect(JSON.stringify(audit)).not.toContain(f.apiKey);
    expect(after.state).toMatchObject([{ savedMode: null, lastSavedMode: mode, switchSnapshotId: audit!.id, switchSnapshotReason: 'stripe_removed' }]);
    const disconnects = (gymId: string) => database.forGym(gymId, tx => tx.select({ id: stripeDisconnects.id, at: stripeDisconnects.disconnectedAt }).from(stripeDisconnects));
    expect(await disconnects(f.gymId)).toEqual([{ id: audit!.id, at: audit!.occurredAt }]);
    expect(await disconnects(other.gymId)).toEqual([]);
    // The other gym keeps its key, its page and its endpoint.
    expect(await snapshot(other.gymId)).toEqual(otherBefore);
    expect(other.status(otherPay.session.id)).toBe('open');
    expect(other.stripe.objects.has((await other.config())!.endpointId)).toBe(true);
    // A repeated disconnect changes nothing more.
    expect(await f.disconnect()).toMatchObject({ status: 409, details: { stripe: ['not_configured'] } });
    expect(await snapshot(f.gymId)).toEqual(after);
  });

  it('leaves cash and check payments working, on an invoice that had an open page and on one that needed action', async () => {
    const f = await connected(), pay = await f.payPage(), action = await f.actionNeeded();
    expect((await f.disconnect()).status).toBe(200);
    const service = createPaymentService({ scope: database.forGym, clock, transitions: createInvoiceTransitions({ scope: database.forGym, clock }),
      paymentsFor: async () => null });
    for (const [bill, method] of [[pay.bill, 'cash'], [action.bill, 'check']] as const) {
      await service.manualPayment({ gymId: f.gymId, actor: { kind: 'user', userId: f.owner } }, bill.id,
        { method, amountCents: bill.amountCents, currency: bill.currency, paidAt: clock.now().toISOString(), reference: 'Receipt ' + method } as never);
      expect((await database.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, bill.id))))[0]).toMatchObject({ status: 'paid' });
    }
  });

  it('reconnects the same account and mode where it left off, and still refuses another account or mode', async () => {
    const f = await connected();
    expect((await f.disconnect()).status).toBe(200);
    expect(await f.saveKey('rk_test_gymother' + keys)).toMatchObject({ status: 409, details: { restrictedKey: ['mode_locked'] } });
    // Every synthetic account starts with the same sample cards; a real one wouldn't hold this gym's.
    account('rk_live_gymother' + keys).objects.delete('pm_4242');
    expect(await f.saveKey('rk_live_gymother' + keys)).toMatchObject({ status: 409, details: { restrictedKey: ['account_locked'] } });
    expect(await f.config()).toBeNull();
    expect((await f.saveKey()).status).toBe(200);
    const after = await snapshot(f.gymId);
    expect(after.households).toMatchObject([{ stripeCustomerId: f.customer.id }]);
    expect(after.cards).toMatchObject([{ id: f.card.id, isDefault: true, revokedAt: null }]);
    expect(f.stripe.objects.has((await f.config())!.endpointId)).toBe(true);
    expect((await f.disconnect()).status).toBe(200);
  });
});

describe('a refused disconnect changes nothing', () => {
  it('with billing on, a stale revision, or no key ever connected', async () => {
    const f = await connected(), page = await f.payPage();
    await database.forGym(f.gymId, tx => tx.update(gyms).set({ billingEnabled: true }).where(eq(gyms.id, f.gymId)));
    await refused(f, 409, { stripe: ['billing_on'] });
    await refused(f, 409, { stripe: ['billing_on'] }, { leavePagesOpen: true });
    await database.forGym(f.gymId, tx => tx.update(gyms).set({ billingEnabled: false }).where(eq(gyms.id, f.gymId)));
    expect((await f.disconnect({ revision: 99 })).status).toBe(409);
    expect(f.status(page.session.id)).toBe('open');
    const never = uuidv7(), gym = await factory('gyms', never);
    expect(await call(server(never, f.owner), 'DELETE', '/stripe', { revision: gym.revision })).toMatchObject({ status: 409, details: { stripe: ['not_configured'] } });
  });

  const day = 24 * 3600_000;
  it.each<[string, (f: Connected) => Promise<unknown>]>([
    ['a pending charge', async f => factory('paymentAttempts', f.gymId, { invoiceId: (await f.invoice()).id, status: 'pending' })],
    ['a processing bank debit', async f => factory('paymentAttempts', f.gymId, { invoiceId: (await f.invoice({ status: 'processing' })).id, status: 'processing', paymentIntentId: 'pi_debit', processingAt: clock.now() })],
    ['a processing Checkout debit', f => f.invoice({ status: 'processing' })],
    ['a pending refund', async f => {
      const bill = await f.invoice({ status: 'paid' }), payment = await factory('payments', f.gymId, { invoiceId: bill.id, method: 'card', paymentIntentId: 'pi_refunding' });
      return factory('refunds', f.gymId, { invoiceId: bill.id, paymentId: payment.id, status: 'pending' } as never);
    }],
    ['a debit still settling on an invoice paid in cash', async f => {
      const bill = await f.invoice({ status: 'paid' });
      await factory('payments', f.gymId, { invoiceId: bill.id, method: 'cash' });
      return factory('invoicePaymentIntents', f.gymId, { invoiceId: bill.id, paymentIntentId: 'pi_late', kind: 'late', sequence: null, recordedAt: clock.now() } as never);
    }],
    ['a cancelled lesson’s refund not yet sent', async f => {
      const bill = await f.invoice({ status: 'paid' });
      await factory('payments', f.gymId, { invoiceId: bill.id, method: 'card', paymentIntentId: 'pi_lesson' });
      const booking = await factory('privateBookings', f.gymId, { householdId: f.payer.id });
      return factory('privateBookingRefunds', f.gymId, { bookingId: booking.id, invoiceId: bill.id, createdAt: new Date(clock.now().getTime() - day / 2) });
    }],
  ])('with %s', async (_name, prepare) => {
    const f = await connected(), page = await f.payPage();
    await prepare(f);
    await refused(f, 409, { restrictedKey: ['payments_in_progress'] });
    await refused(f, 409, { restrictedKey: ['payments_in_progress'] }, { leavePagesOpen: true });
    expect(f.status(page.session.id)).toBe('open');
  });

  it('with a received event still to be processed, but not with one whose retries ran out or another gym’s', async () => {
    const f = await connected(), other = await connected();
    const event = await factory('stripeEvents', f.gymId, { type: 'payment_intent.succeeded', payload: { objectId: 'pi_x' } });
    await refused(f, 409, { stripe: ['events_pending'] });
    // An expiry this disconnect didn't cause counts too.
    await database.forGym(f.gymId, tx => tx.update(stripeEvents).set({ type: 'checkout.session.expired' }).where(eq(stripeEvents.id, event.id)));
    await refused(f, 409, { stripe: ['events_pending'] });
    expect((await other.disconnect()).status).toBe(200);
    await factory('stripeEventRecovery', f.gymId, { eventId: event.id, resets: 0, exhaustedAt: clock.now() } as never);
    expect((await f.disconnect()).status).toBe(200);
  });

  it('when a page was paid, or is paid while it is being closed', async () => {
    const f = await connected(), first = await f.payPage();
    f.stripe.completeCheckout(first.session.id);
    await refused(f, 409, { restrictedKey: ['payments_in_progress'] });
    const g = await connected(), second = await g.payPage();
    g.stripe.before = (_method, path) => { if (path.endsWith('/expire')) { g.stripe.before = undefined; g.stripe.completeCheckout(second.session.id); } };
    await refused(g, 409, { restrictedKey: ['payments_in_progress'] }, { leavePagesOpen: true });
  });

  it('when a completed page’s payment doesn’t match its invoice, naming the invoice, until staff settle it', async () => {
    const f = await connected(), { bill, session } = await f.payPage(), context = { gymId: f.gymId, actor: { kind: 'user' as const, userId: f.owner } };
    const intent = f.stripe.completeCheckout(session.id), details = { stripe: ['checkout_review'], invoices: [String(bill.number)] };
    intent.amount = 9000;
    // Nothing had reported it yet, as with an invoice an earlier release left stuck: the disconnect itself finds it.
    const first = await f.disconnect({ leavePagesOpen: true });
    expect({ status: first.status, details: first.details }).toEqual({ status: 409, details });
    expect(await removals(f.gymId)).toEqual([]);
    await refused(f, 409, details);
    const payments = createPaymentService({ scope: database.forGym, clock, transitions: createInvoiceTransitions({ scope: database.forGym, clock }), paymentsFor: storedKey });
    await payments.settleCheckout(context, bill.id, { confirm: { paymentIntentId: String(intent.id), action: 'release' } });
    const done = await f.disconnect();
    expect(done.status, JSON.stringify(done.json)).toBe(200);
    expect(await removals(f.gymId)).toHaveLength(1);
  });

  it('when a completed page’s payment doesn’t match its invoice, which the configured transitions tell staff about', async () => {
    const f = await connected(), { bill, session } = await f.payPage();
    f.stripe.completeCheckout(session.id).amount = 9000;
    const transitions = createInvoiceTransitions({ scope: database.forGym, clock }), refuseCheckout = vi.spyOn(transitions, 'refuseCheckout');
    const app = server(f.gymId, f.owner, { service: createIntegrationsService({ ...base, transitions }) });
    expect((await f.disconnect({}, app)).details).toEqual({ stripe: ['checkout_review'], invoices: [String(bill.number)] });
    expect(refuseCheckout).toHaveBeenCalledTimes(1);
    expect(await refuseCheckout.mock.results[0]!.value).toEqual({ status: 'open', invoiceId: bill.id });
  });

  it('when the payer finishes an action-needed charge first', async () => {
    const f = await connected(), action = await f.actionNeeded();
    f.stripe.objects.get(action.intentId)!.status = 'succeeded';
    await refused(f, 409, { restrictedKey: ['payments_in_progress'] });
  });

  it.each(['/v1/checkout/sessions/', '/v1/payment_intents/'])('when Stripe can’t be reached (%s), even with the second confirmation', async (failing) => {
    const f = await connected();
    await f.payPage(); await f.cardPage(); await f.actionNeeded();
    f.stripe.before = (_method, path) => { if (path.startsWith(failing)) throw Object.assign(new Error('down'), { type: 'StripeConnectionError' }); };
    await refused(f, 503, { stripe: ['unreachable'] });
    await refused(f, 503, { stripe: ['unreachable'] }, { leavePagesOpen: true });
    f.stripe.before = undefined;
    expect((await f.disconnect()).status).toBe(200);
  });

  it('when another write holds a row it changes, at once and without waiting for it', async () => {
    const f = await connected(), page = await f.payPage();
    let release!: () => void, ready!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; }), locked = new Promise<void>(resolve => { ready = resolve; });
    const holder = database.forGym(f.gymId, async (tx: Transaction) => {
      await tx.select().from(invoices).where(eq(invoices.id, page.bill.id)).for('update');
      ready(); await released;
    });
    await locked;
    try { await refused(f, 409, { restrictedKey: ['busy'] }); } finally { release(); await holder; }
    expect((await f.disconnect()).status).toBe(200);
  });

  it('when billing is turned on, or another setting is saved, while the pages are closed', async () => {
    const f = await connected();
    await f.payPage();
    f.stripe.before = async (_method, path) => {
      if (!path.endsWith('/expire')) return;
      f.stripe.before = undefined;
      await database.forGym(f.gymId, tx => tx.update(gyms).set({ billingEnabled: true }).where(eq(gyms.id, f.gymId)));
    };
    expect(await f.disconnect()).toMatchObject({ status: 409, details: { stripe: ['billing_on'] } });
    expect(await f.config()).not.toBeNull();
  });
});

describe('while the disconnect runs', () => {
  it('closes a page opened meanwhile too, and gives up when they keep coming', async () => {
    const f = await connected();
    await f.payPage();
    let late: Awaited<ReturnType<Connected['payPage']>> | undefined;
    f.stripe.before = async (_method, path) => { if (path.endsWith('/expire') && !late) { f.stripe.before = undefined; late = await f.payPage(); } };
    expect((await f.disconnect()).status).toBe(200);
    expect(f.status(late!.session.id)).toBe('expired');
    const g = await connected();
    await g.payPage();
    let opening = false;
    g.stripe.before = async (_method, path) => { if (path.endsWith('/expire') && !opening) { opening = true; await g.payPage(); opening = false; } };
    expect(await g.disconnect()).toMatchObject({ status: 409, details: { restrictedKey: ['busy'] } });
    expect(await g.config()).not.toBeNull();
  });

  it('finishes the events its own closings cause, and refuses on any other event', async () => {
    const f = await connected(), page = await f.payPage(), action = await f.actionNeeded(), own: string[] = [];
    f.stripe.before = async (method, path) => {
      if (method !== 'POST' || !/\/(expire|cancel)$/.test(path)) return;
      const cancel = path.endsWith('/cancel');
      own.push((await factory('stripeEvents', f.gymId, { type: cancel ? 'payment_intent.canceled' : 'checkout.session.expired',
        payload: { objectId: cancel ? action.intentId : page.session.id } })).id);
    };
    expect((await f.disconnect()).status).toBe(200);
    expect(own).toHaveLength(2);
    const events = await database.forGym(f.gymId, tx => tx.select().from(stripeEvents).where(inArray(stripeEvents.id, own)));
    expect(events.map(event => event.processedAt)).toEqual([clock.now(), clock.now()]);
    const g = await connected();
    await g.payPage();
    g.stripe.before = async (_method, path) => {
      if (path.endsWith('/expire')) await factory('stripeEvents', g.gymId, { type: 'checkout.session.completed', payload: { objectId: 'cs_other' } });
    };
    expect(await g.disconnect()).toMatchObject({ status: 409, details: { stripe: ['events_pending'] } });
    expect(await g.config()).not.toBeNull();
  });

  /** Verified with the old key just before the disconnect commits, and stored just after it. */
  async function storedAfter(f: Connected, type: string, objectKind: 'checkout' | 'charge', objectId: string) {
    const event = { id: 'evt_' + uuidv7(), type, gymId: f.gymId, objectKind, objectId };
    const verifier = { keyMode: 'live', parseWebhook: async () => { expect((await f.disconnect()).status).toBe(200); return event; } } as unknown as Payments;
    const resolve = createPaymentsResolver({ key, scope: database.forGym });
    let received = false;
    const { inbox, queue } = inboxFor(async (gymId) => { if (received) return resolve(gymId); received = true; return verifier; });
    await inbox.receive(f.gymId, new Uint8Array(), 'signature');
    const run = async () => {
      await queue.runNext();
      return { job: queue.jobs[0]!.status, event: (await database.forGym(f.gymId, tx => tx.select().from(stripeEvents).where(eq(stripeEvents.eventId, event.id))))[0]! };
    };
    return { run };
  }
  it('finishes an expiry or cancellation stored just after it', async () => {
    for (const [type, kind] of [['checkout.session.expired', 'checkout'], ['payment_intent.canceled', 'charge']] as const) {
      const f = await connected(), page = await f.payPage(), action = await f.actionNeeded();
      const { run } = await storedAfter(f, type, kind, kind === 'checkout' ? page.session.id : action.intentId);
      const before = await snapshot(f.gymId);
      expect(await run()).toMatchObject({ job: 'completed', event: { processedAt: clock.now(), error: null, failedAt: null } });
      expect(await snapshot(f.gymId)).toEqual(before);
    }
  });

  it('keeps a payment stored just after it for a reconnect', async () => {
    const f = await connected(), { run } = await storedAfter(f, 'payment_intent.succeeded', 'charge', 'pi_late');
    expect(await run()).toMatchObject({ job: 'queued', event: { processedAt: null, error: 'handler_failed' } });
  });

  it('opens no card page for a start that read the key before the disconnect', async () => {
    const f = await connected(), link = await f.cardLink();
    const checkout = createSignedLinkCheckout({ scope: database.forGym, clock, paymentsFor: async () => f.provider, originFor: async () => origin });
    f.stripe.before = async (method, path) => {
      if (method !== 'POST' || path !== '/v1/checkout/sessions') return;
      f.stripe.before = undefined;
      expect((await f.disconnect()).status).toBe(200);
    };
    await expect(checkout.start(f.gymId, link.id)).rejects.toMatchObject({ code: 'unavailable' });
    const sessions = [...f.stripe.objects.values()].filter(object => object.object === 'checkout.session');
    expect(sessions.map(session => session.status)).toEqual(['expired']);
  });

  it('opens no payment page for a start under way when billing was turned off', async () => {
    const f = await connected(), bill = await f.invoice();
    const billing = (billingEnabled: boolean) => database.forGym(f.gymId, tx => tx.update(gyms).set({ billingEnabled }).where(eq(gyms.id, f.gymId)));
    await billing(true);
    const link = await factory('signedLinks', f.gymId, { householdId: f.payer.id, purpose: 'pay_invoice', invoiceId: bill.id, expiresAt: new Date('2026-12-01T00:00:00Z') });
    const checkout = createSignedLinkCheckout({ scope: database.forGym, clock, paymentsFor: async () => f.provider, originFor: async () => origin });
    f.stripe.before = async (method, path) => {
      if (method !== 'POST' || path !== '/v1/checkout/sessions') return;
      f.stripe.before = undefined;
      await billing(false);
      expect((await f.disconnect()).status).toBe(200);
      // Even reconnected with billing on again before the start goes on, its reservation is gone.
      expect((await f.saveKey()).status).toBe(200);
      await billing(true);
    };
    await expect(checkout.start(f.gymId, link.id)).rejects.toMatchObject({ code: 'conflict' });
    const sessions = [...f.stripe.objects.values()].filter(object => object.object === 'checkout.session');
    expect(sessions.map(session => session.status)).toEqual(['expired']);
  });

  it('stays disconnected when the endpoint can’t be removed, and never removes a new one', async () => {
    const f = await connected(), old = (await f.config())!.endpointId;
    f.stripe.before = (_method, path) => { if (path.startsWith('/v1/webhook_endpoints')) throw Object.assign(new Error('down'), { type: 'StripeConnectionError' }); };
    expect((await f.disconnect()).status).toBe(200);
    expect(await f.config()).toBeNull();
    expect(logs.join('\n')).toContain('payments.webhook_endpoint_remove_failed');
    f.stripe.before = undefined;
    expect((await f.saveKey()).status).toBe(200);
    // The next connection removes the endpoint left behind.
    expect(f.stripe.objects.has(old)).toBe(false);

    const g = await connected(), first = (await g.config())!.endpointId;
    g.stripe.before = async (_method, path) => {
      if (!path.startsWith('/v1/webhook_endpoints')) return;
      g.stripe.before = undefined;
      expect((await g.saveKey()).status).toBe(200);
    };
    expect((await g.disconnect()).status).toBe(200);
    const second = (await g.config())!.endpointId;
    expect(second).not.toBe(first);
    expect([first, second].map(id => g.stripe.objects.has(id))).toEqual([false, true]);
  });
});

describe('a key Stripe refuses, or settings that can’t be read', () => {
  it('asks for the second confirmation only while pages are open, then disconnects', async () => {
    const f = await connected(), page = await f.payPage(), action = await f.actionNeeded();
    f.stripe.before = () => { throw Object.assign(new Error('Invalid API Key'), rejected); };
    await refused(f, 409, { stripe: ['pages_open'] });
    expect((await f.disconnect({ leavePagesOpen: true })).status).toBe(200);
    expect(f.status(page.session.id)).toBe('open');
    expect((await removals(f.gymId))[0]).toMatchObject({ after: { pagesClosed: 0, pagesLeftOpen: 2, actionNeeded: 1 } });
    const after = await snapshot(f.gymId);
    expect(after.invoices.find(item => item.id === page.bill.id)).toMatchObject({ checkoutSessionId: null, checkoutExpiresAt: null });
    // Stripe never cancelled this intent: a success it reports after a reconnect is still recorded, once.
    expect(after.attempts).toMatchObject([{ id: action.attempt.id, status: 'failed', declineCode: 'authentication_required' }]);
    const paid = await createInvoiceTransitions({ scope: database.forGym, clock }).cardSucceeded({ gymId: f.gymId, actor: { kind: 'system' } },
      { method: 'card', invoiceId: action.bill.id, attemptId: action.attempt.id, paymentId: uuidv7(), paymentIntentId: action.intentId, chargeId: 'ch_left_open',
        amountCents: action.bill.amountCents, currency: action.bill.currency, paidAt: clock.now().toISOString() });
    expect(paid.outcome).toBe('applied');
    expect((await snapshot(f.gymId)).invoices.find(item => item.id === action.bill.id)).toMatchObject({ status: 'paid' });
    const g = await connected();
    g.stripe.before = () => { throw Object.assign(new Error('Invalid API Key'), rejected); };
    expect((await g.disconnect()).status).toBe(200);
  });

  it('never closes another gym’s page, whatever the invoice names', async () => {
    const f = await connected(), other = await connected(), theirs = await other.payPage();
    f.stripe.objects.set(theirs.session.id, other.stripe.objects.get(theirs.session.id)!);
    await f.invoice({ checkoutSessionId: theirs.session.id });
    await refused(f, 409, { stripe: ['pages_open'] });
    expect((await f.disconnect({ leavePagesOpen: true })).status).toBe(200);
    expect(other.status(theirs.session.id)).toBe('open');
  });

  it('disconnects unreadable settings, with the second confirmation while a page is open', async () => {
    const f = await connected();
    await f.payPage();
    await database.forGym(f.gymId, tx => tx.update(gyms).set({ stripeConfig: 'unreadable' }).where(eq(gyms.id, f.gymId)));
    expect(integrationsResponseSchema.parse((await call(f.app, 'GET', '')).json).data.payments).toMatchObject({ configured: false, unreadable: true });
    expect(await f.disconnect()).toMatchObject({ status: 409, details: { stripe: ['pages_open'] } });
    expect((await row(f.gymId)).stripeConfig).toBe('unreadable');
    const result = await f.disconnect({ leavePagesOpen: true });
    expect(result.status).toBe(200);
    expect(integrationsResponseSchema.parse(result.json).data.payments).not.toHaveProperty('unreadable');
    expect((await snapshot(f.gymId)).state).toMatchObject([{ savedMode: null, lastSavedMode: 'live' }]);
    expect(await f.saveKey('rk_test_gymunread' + keys)).toMatchObject({ status: 409, details: { restrictedKey: ['mode_locked'] } });
  });
});

describe('an unpaid online join whose payer had opened a Stripe page', () => {
  /** The audits of disconnects and expired pages are history: the cleanup decides the same without them. */
  async function dropExpiryAudits(gymId: string) {
    const maintenance = openConnection(database.maintenanceUrl, 1);
    try {
      await maintenance.sql`delete from audit_events where gym_id = ${gymId} and action in ('integrations.stripe_removed', 'billing.webhook.expiry_finished',
        'billing.webhook.checkout_expired', 'billing.runner.checkout_released', 'billing.checkout.expired')`;
    } finally { await maintenance.close(); }
  }
  /** Submitted the day before the disconnect. The cleanup runs after it, with no provider. */
  async function unpaidJoin(f: Connected) {
    const home = await factory('households', f.gymId), person = await factory('members', f.gymId, { householdId: home.id, status: 'prospect' });
    const plan = await factory('plans', f.gymId), membership = await factory('memberships', f.gymId,
      { householdId: home.id, memberId: person.id, planId: plan.id, status: 'pending' });
    const { bill, session } = await f.payPage({ householdId: home.id });
    const link = await factory('signedLinks', f.gymId, { householdId: home.id, purpose: 'pay_invoice', invoiceId: bill.id, expiresAt: new Date('2026-11-08T00:00:00Z') });
    const audit = (action: string, targetType: string, targetId: string, after?: unknown) => database.forGym(f.gymId, tx => tx.insert(auditEvents)
      .values({ gymId: f.gymId, actorKind: 'system', action, targetType, targetId, after, occurredAt: new Date('2026-11-01T12:00:00Z') }));
    await audit('billing.checkout.started', 'signed_link', link.id, { sessionId: session.id });
    await audit('public.join.submitting', 'household', home.id);
    await audit('public.join.received', 'household', home.id, { invoiceId: bill.id, linkId: link.id, membershipIds: [membership.id] });
    const clean = async (at: string) => { await dropExpiryAudits(f.gymId); return createJoinCleanup({ scope: database.forGym, clock: new TestClock(at), uploadsFor: async () => { throw new Error('No uploads'); },
      paymentsFor: createPaymentsResolver({ key, scope: database.forGym }) }).run(f.gymId, 'UTC'); };
    const read = () => database.forGym(f.gymId, async tx => ({
      invoice: (await tx.select().from(invoices).where(eq(invoices.id, bill.id)))[0]!.status,
      membership: (await tx.select().from(memberships).where(eq(memberships.id, membership.id)))[0]!.status,
      settled: (await tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, home.id),
        inArray(auditEvents.action, ['public.join.voided', 'public.join.retained', 'public.join.void_stalled'])))).map(event => event.action) }));
    return { home, link, bill, session, audit, clean, read };
  }
  const voided = { invoice: 'void', membership: 'cancelled', settled: ['public.join.voided'] };
  const waiting = { invoice: 'open', membership: 'pending', settled: [] };
  /** Stripe's stored expiry event for a page, not dispatched yet. */
  const expiryEvent = (f: Connected, objectId: string, livemode = true) => {
    const id = 'evt_expired_' + uuidv7(), type = 'checkout.session.expired';
    return factory('stripeEvents', f.gymId, { eventId: id, type, payload: { id, type, gymId: f.gymId, objectId, objectKind: 'checkout', livemode } });
  };
  const dispatch = (f: Connected, paymentsFor: PaymentsResolver, eventId: string, replay = false) => inboxFor(paymentsFor).inbox
    .dispatch({ eventId, replay }, { gymId: f.gymId, timezone: 'UTC', clock, jobId: uuidv7(), attempt: 1 });

  it('is voided when its card setup page had expired before the disconnect, and waits with no expiry on record', async () => {
    for (const reported of [true, false]) {
      const f = await connected(), join = await unpaidJoin(f);
      const setup = await f.provider.createCheckout({ mode: 'setup', customerId: f.customer.id, linkId: join.link.id, successUrl: origin + '/l/return',
        cancelUrl: origin + '/l/return', saveForOffSession: true, idempotencyKey: 'setup:' + join.link.id });
      await join.audit('billing.card_setup.started', 'signed_link', join.link.id, { sessionId: setup.id });
      await factory('signedLinkSessions', f.gymId, { linkId: join.link.id, sessionId: setup.id, kind: 'card_setup', startedAt: new Date('2026-11-01T11:00:00Z') });
      await f.provider.expireCheckout(setup.id);
      const recorded = () => database.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, join.link.id)))
        .then(rows => rows.filter(event => event.action === 'billing.webhook.checkout_expired').map(event => event.after));
      if (reported) {
        const event = await expiryEvent(f, setup.id);
        await dispatch(f, async () => f.provider, event.eventId);
        await dispatch(f, async () => f.provider, event.eventId, true);
      }
      // A replay adds neither an audit nor a record.
      expect(await recorded()).toEqual(reported ? [{ expiredSessionId: setup.id }] : []);
      expect((await database.forGym(f.gymId, tx => tx.select().from(expiredCheckoutSessions))).map(item => item.sessionId)).toEqual(reported ? [setup.id] : []);
      expect((await f.disconnect()).status).toBe(200);
      expect((await removals(f.gymId))[0]).toMatchObject({ after: { expiredSessions: [join.session.id] } });
      expect(await join.clean('2026-11-10T12:00:00Z')).toBe(reported ? 1 : 0);
      expect(await join.read()).toEqual(reported ? voided : waiting);
    }
  });

  it('is voided when the payer had restarted an expired page before its webhook ran', async () => {
    const f = await connected(), join = await unpaidJoin(f);
    const billing = (billingEnabled: boolean) => database.forGym(f.gymId, tx => tx.update(gyms).set({ billingEnabled }).where(eq(gyms.id, f.gymId)));
    for (const [id, stripeCustomerId] of [[f.payer.id, null], [join.home.id, f.customer.id]] as const)
      await database.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId }).where(eq(households.id, id)));
    await f.provider.expireCheckout(join.session.id);
    await billing(true);
    const checkout = createSignedLinkCheckout({ scope: database.forGym, clock, paymentsFor: async () => f.provider, originFor: async () => origin });
    const { session } = await checkout.start(f.gymId, join.link.id);
    expect(session.id).not.toBe(join.session.id);
    await billing(false);
    expect((await f.disconnect()).status).toBe(200);
    expect((await removals(f.gymId))[0]).toMatchObject({ after: { expiredSessions: [session.id] } });
    expect(await join.clean('2026-11-10T12:00:00Z')).toBe(1);
    expect(await join.read()).toEqual(voided);
  });

  it('is voided once the expiry of a page the disconnect left open is finished without a key', async () => {
    const f = await connected(), other = await connected(), join = await unpaidJoin(f), elsewhere = await unpaidJoin(other);
    for (const gym of [f, other]) {
      gym.stripe.before = (_method, path) => { if (path.includes('/checkout/sessions/')) throw Object.assign(new Error('Not permitted'), { statusCode: 403 }); };
      expect((await gym.disconnect({ leavePagesOpen: true })).status).toBe(200);
    }
    expect(await join.clean('2026-11-10T12:00:00Z')).toBe(0);
    expect(await join.read()).toEqual(waiting);
    const event = await expiryEvent(f, join.session.id);
    await dispatch(f, createPaymentsResolver({ key, scope: database.forGym }), event.eventId);
    expect(await join.clean('2026-11-10T12:00:00Z')).toBe(1);
    expect(await join.read()).toEqual(voided);
    expect(await elsewhere.clean('2026-11-10T12:00:00Z')).toBe(0);
    expect(await elsewhere.read()).toEqual(waiting);
  });

  /** Stripe refuses every call about a Checkout page, so a disconnect leaves them open. */
  const refusePages = (f: Connected) => {
    f.stripe.before = (_method, path) => { if (path.includes('/checkout/sessions/')) throw Object.assign(new Error('Not permitted'), { statusCode: 403 }); };
  };
  const expiredIds = (gymId: string) => database.forGym(gymId, tx => tx.select().from(expiredCheckoutSessions)).then(rows => rows.map(item => item.sessionId));

  it('is voided when the retries of its page’s expiry event ran out before the disconnect; one with no expiry waits', async () => {
    const f = await connected(), other = await connected(), join = await unpaidJoin(f), open = await unpaidJoin(f), elsewhere = await unpaidJoin(other);
    const event = await expiryEvent(f, join.session.id);
    await factory('stripeEventRecovery', f.gymId, { eventId: event.id, resets: 0, exhaustedAt: clock.now() } as never);
    // An event that reports no expiry doesn't count.
    const paid = await factory('stripeEvents', f.gymId, { type: 'checkout.session.completed', payload: { objectId: open.session.id } });
    await factory('stripeEventRecovery', f.gymId, { eventId: paid.id, resets: 0, exhaustedAt: clock.now() } as never);
    for (const gym of [f, other]) {
      refusePages(gym);
      expect((await gym.disconnect({ leavePagesOpen: true })).status).toBe(200);
    }
    expect((await removals(f.gymId))[0]).toMatchObject({ after: { pagesLeftOpen: 2, expiredSessions: [join.session.id] } });
    expect(await expiredIds(f.gymId)).toEqual([join.session.id]);
    expect(await expiredIds(other.gymId)).toEqual([]);
    expect(await join.clean('2026-11-10T12:00:00Z')).toBe(1);
    expect(await join.read()).toEqual(voided);
    expect(await open.read()).toEqual(waiting);
    expect(await elsewhere.clean('2026-11-10T12:00:00Z')).toBe(0);
    expect(await elsewhere.read()).toEqual(waiting);
  });

  it.each([true, false])('is voided when the handler of a test-mode expiry event runs during the disconnect (event stored in time for it: %s)', async (inTime) => {
    const f = await connected('test'), join = await unpaidJoin(f);
    await f.provider.expireCheckout(join.session.id);
    const event = await expiryEvent(f, join.session.id, false);
    await factory('stripeEventRecovery', f.gymId, { eventId: event.id, resets: 0, exhaustedAt: clock.now() } as never);
    f.stripe.before = async () => {
      refusePages(f);
      expect((await f.disconnect({ leavePagesOpen: true })).status).toBe(200);
      f.stripe.before = undefined;
      expect(await expiredIds(f.gymId)).toEqual([join.session.id]);
      // What an event stored after the disconnect read the others leaves.
      if (!inTime) await database.forGym(f.gymId, tx => tx.delete(expiredCheckoutSessions));
    };
    await dispatch(f, async () => f.provider, event.eventId);
    expect(await expiredIds(f.gymId)).toEqual([join.session.id]);
    expect(await join.clean('2026-11-10T12:00:00Z')).toBe(1);
    expect(await join.read()).toEqual(voided);
  });

  it('is voided when a page one disconnect left open expired before the next one', async () => {
    const f = await connected(), join = await unpaidJoin(f);
    refusePages(f);
    expect((await f.disconnect({ leavePagesOpen: true })).status).toBe(200);
    f.stripe.before = undefined;
    expect((await f.saveKey()).status).toBe(200);
    // No invoice stores the page any more.
    await f.provider.expireCheckout(join.session.id);
    await dispatch(f, async () => f.provider, (await expiryEvent(f, join.session.id)).eventId);
    expect((await f.disconnect()).status).toBe(200);
    expect(await join.clean('2026-11-10T12:00:00Z')).toBe(1);
    expect(await join.read()).toEqual(voided);
  });

  it('is voided when the disconnect closed the page', async () => {
    const f = await connected(), join = await unpaidJoin(f);
    expect((await f.disconnect()).status).toBe(200);
    expect(f.status(join.session.id)).toBe('expired');
    expect(await join.clean('2026-11-10T12:00:00Z')).toBe(1);
    expect(await join.read()).toEqual(voided);
  });

  it('is voided when Stripe had reported the page expired before the disconnect', async () => {
    const f = await connected(), join = await unpaidJoin(f);
    await f.provider.expireCheckout(join.session.id);
    const event = await factory('stripeEvents', f.gymId, { eventId: 'evt_expired_' + f.gymId, type: 'checkout.session.expired',
      payload: { id: 'evt_expired_' + f.gymId, type: 'checkout.session.expired', gymId: f.gymId, objectId: join.session.id, objectKind: 'checkout', livemode: true } });
    await inboxFor(async () => f.provider).inbox.dispatch({ eventId: event.eventId }, { gymId: f.gymId, timezone: 'UTC', clock, jobId: uuidv7(), attempt: 1 });
    expect((await f.disconnect()).status).toBe(200);
    expect(await join.clean('2026-11-10T12:00:00Z')).toBe(1);
    expect(await join.read()).toEqual(voided);
  });

  it('is voided when reconciliation had cleared the expired page before the disconnect', async () => {
    const f = await connected(), join = await unpaidJoin(f), scope = database.forGym;
    const reconciliation = createReconciliation({ scope, clock, settings: createGymSettingsAccessor({ scope }),
      transitions: createInvoiceTransitions({ scope, clock }), payments: async () => f.provider });
    expect(await releaseCheckout(f.gymId, join.bill.id, join.session.id, f.provider, reconciliation, scope, { gymId: f.gymId, actor: { kind: 'system' } })).toBe('released');
    expect((await f.disconnect()).status).toBe(200);
    expect((await removals(f.gymId))[0]).toMatchObject({ after: { expiredSessions: [] } });
    expect(await join.clean('2026-11-10T12:00:00Z')).toBe(1);
    expect(await join.read()).toEqual(voided);
  });

  it('waits when the disconnect left the page open', async () => {
    const f = await connected(), join = await unpaidJoin(f), closed = await f.payPage();
    f.stripe.before = (_method, path) => { if (path.includes(join.session.id)) throw Object.assign(new Error('Not permitted'), { statusCode: 403 }); };
    expect((await f.disconnect({ leavePagesOpen: true })).status).toBe(200);
    expect([join.session.id, closed.session.id].map(f.status)).toEqual(['open', 'expired']);
    expect((await removals(f.gymId))[0]).toMatchObject({ after: { pagesLeftOpen: 1, expiredSessions: [closed.session.id] } });
    expect(await join.clean('2026-11-10T12:00:00Z')).toBe(0);
    expect(await join.read()).toEqual({ invoice: 'open', membership: 'pending', settled: [] });
    expect(await join.clean('2026-11-22T12:00:00Z')).toBe(0);
    expect(await join.read()).toEqual({ invoice: 'open', membership: 'pending', settled: ['public.join.void_stalled'] });
  });

  it('never counts a completed card page as expired', async () => {
    const f = await connected(), completed = await f.cardPage(), open = await f.cardPage();
    f.stripe.completeCheckout(completed.id);
    expect((await f.disconnect()).status).toBe(200);
    expect((await removals(f.gymId))[0]).toMatchObject({ after: { pagesClosed: 2, expiredSessions: [open.id] } });
  });
});

describe('a Checkout payment whose event used up its retries without a working key', () => {
  const start = clock.now(), dead = () => { throw Object.assign(new Error('Invalid API key'), rejected); };
  afterEach(() => { clock.advance(start.getTime() - clock.now().getTime()); });
  /** Paid at Stripe, its event stored, and the key dead since. The inbox resolves the key the gym has stored. */
  async function paidUnrecorded() {
    const f = await connected(), { bill, session } = await f.payPage();
    f.stripe.completeCheckout(session.id);
    const { inbox, queue } = inboxFor(storedKey);
    configureWebhookInboxJobs(inbox);
    const id = 'evt_paid_' + uuidv7(), type = 'checkout.session.completed';
    const event = await factory('stripeEvents', f.gymId, { eventId: id, type, receivedAt: clock.now(),
      payload: { id, type, gymId: f.gymId, objectId: session.id, objectKind: 'checkout', livemode: true } });
    await queue.enqueue(webhookDispatchJob, { eventId: id }, { gymId: f.gymId, timezone: 'UTC', idempotencyKey: event.id, maxAttempts: 10 });
    f.stripe.before = dead;
    const run = async () => { for (let runs = 0; runs < 12; runs++) { while (await queue.runNext()); clock.advance(600_000); } };
    /** Every attempt and every reset of the hourly sweep. */
    const useUp = async () => {
      let exhausted = 0;
      for (let sweep = 0; sweep < 12 && !exhausted; sweep++) { await run(); clock.advance(4 * 3600_000); ({ exhausted } = await inbox.recoverFailed(f.gymId)); }
      expect(exhausted).toBe(1);
    };
    const read = () => database.forGym(f.gymId, async tx => ({
      processed: (await tx.select().from(stripeEvents).where(eq(stripeEvents.id, event.id)))[0]!.processedAt !== null,
      invoice: (await tx.select().from(invoices).where(eq(invoices.id, bill.id)))[0]!.status,
      payments: (await tx.select().from(payments).where(eq(payments.invoiceId, bill.id))).length }));
    const requeues = () => queue.jobs.filter(job => job.name === webhookRequeueJob).length;
    return { ...f, bill, event, queue, run, useUp, read, requeues };
  }
  const lost = { processed: false, invoice: 'open', payments: 0 }, recorded = { processed: true, invoice: 'paid', payments: 1 };

  it.each([['disconnected', true], ['only dead', false]] as const)('is recorded once after a key for the same account is saved (%s)', async (_name, disconnected) => {
    const f = await paidUnrecorded();
    if (disconnected) expect((await f.disconnect({ leavePagesOpen: true })).status).toBe(200);
    await f.useUp();
    expect(await f.read()).toEqual(lost);
    f.stripe.before = undefined;
    // Another account's key, and a test key, are refused and queue nothing.
    account('rk_live_gymforeign' + keys).objects.delete('pm_4242');
    expect(await f.saveKey('rk_live_gymforeign' + keys)).toMatchObject({ status: 409, details: { restrictedKey: ['account_locked'] } });
    expect(await f.saveKey('rk_test_gymforeign' + keys)).toMatchObject({ status: 409, details: { restrictedKey: ['mode_locked'] } });
    await f.run();
    expect({ ...await f.read(), requeues: f.requeues() }).toEqual({ ...lost, requeues: 0 });
    const newKey = f.apiKey + 'new';
    accounts.set(newKey, f.stripe);
    expect((await f.saveKey(newKey)).status).toBe(200);
    await f.run();
    expect({ ...await f.read(), requeues: f.requeues() }).toEqual({ ...recorded, requeues: 1 });
    // Nothing is left to queue for a later save.
    expect((await f.saveKey(newKey)).status).toBe(200);
    await f.run();
    expect({ ...await f.read(), requeues: f.requeues() }).toEqual({ ...recorded, requeues: 1 });
  });

  it('is recorded without a refund when staff recorded the invoice by hand while Stripe was disconnected', async () => {
    const f = await paidUnrecorded();
    expect((await f.disconnect({ leavePagesOpen: true })).status).toBe(200);
    await f.useUp();
    await createInvoiceTransitions({ scope: database.forGym, clock }).manualPayment({ gymId: f.gymId, actor: { kind: 'user', userId: f.owner } }, {
      invoiceId: f.bill.id, paymentId: uuidv7(), method: 'other', amountCents: f.bill.amountCents, currency: 'USD', paidAt: clock.now().toISOString() });
    f.stripe.before = undefined;
    expect((await f.saveKey()).status).toBe(200);
    await f.run();
    expect(await f.read()).toEqual({ ...recorded, payments: 2 });
    expect(await database.forGym(f.gymId, tx => tx.select().from(payments).where(eq(payments.accepted, false)))).toMatchObject([{ reference: recordedByHandReference }]);
    expect(await database.forGym(f.gymId, tx => tx.select().from(refunds))).toEqual([]);
  });

  it('is recorded once after the same account’s key is saved in the setup wizard', async () => {
    const f = await paidUnrecorded();
    await f.useUp();
    f.stripe.before = undefined;
    await database.forGym(f.gymId, tx => tx.update(gyms).set({ settings: { setup: { ownerId: f.owner, completed: false, completedSteps: [0, 1, 2, 3, 4, 5] } } }).where(eq(gyms.id, f.gymId)));
    const options = { key, origin, clock, scope: database.forGym, provisioner: base.provisioner!, transport: account };
    const save = async (choice: 'configure' | 'skip', restrictedKey = f.apiKey, step = createStripeStep(options)) => {
      const revision = (await row(f.gymId)).revision;
      return step.configure({ gymId: f.gymId, actor: { kind: 'user', userId: f.owner } }, choice === 'skip' ? { choice, revision } : { choice, revision, restrictedKey });
    };
    // Neither another account's key, a save that rolls back nor a skip queues anything.
    account('rk_live_gymforeign' + keys).objects.delete('pm_4242');
    await expect(save('configure', 'rk_live_gymforeign' + keys)).rejects.toMatchObject({ details: { restrictedKey: ['account_locked'] } });
    const failing = createStripeStep({ ...options, scope: (gymId, work) => database.forGym(gymId, async tx => {
      const result = await work(tx);
      if ((await tx.select().from(auditEvents).where(eq(auditEvents.action, 'setup.stripe_configured'))).length) throw new Error('Commit failed');
      return result;
    }) });
    await expect(save('configure', f.apiKey, failing)).rejects.toThrow('Commit failed');
    await save('skip');
    await f.run();
    expect({ ...await f.read(), requeues: f.requeues() }).toEqual({ ...lost, requeues: 0 });
    await save('configure');
    await f.run();
    expect({ ...await f.read(), requeues: f.requeues() }).toEqual({ ...recorded, requeues: 1 });
    await save('configure');
    await f.run();
    expect({ ...await f.read(), requeues: f.requeues() }).toEqual({ ...recorded, requeues: 1 });
  });

  it.each([['disconnected, so any key may connect', true], ['the key only dead, and the other account has the customers', false]] as const)(
  'waits out another account’s key in a gym with only imported customers (%s)', async (_name, disconnected) => {
    const f = await paidUnrecorded(), foreign = 'rk_live_gymforeign' + keys;
    await database.forGym(f.gymId, async tx => {
      await tx.delete(householdStripeCustomers).where(eq(householdStripeCustomers.gymId, f.gymId));
      await tx.delete(paymentMethods).where(eq(paymentMethods.id, f.card.id));
    });
    if (disconnected) expect((await f.disconnect({ leavePagesOpen: true })).status).toBe(200);
    else account(foreign).objects.set(f.customer.id, { ...f.stripe.objects.get(f.customer.id)! });
    await f.useUp();
    f.stripe.before = undefined;
    expect((await f.saveKey(foreign)).status).toBe(200);
    const dispatches = () => f.queue.jobs.filter(job => job.name === webhookDispatchJob).map(job => job.status);
    await f.run();
    expect({ ...await f.read(), dispatches: dispatches() }).toEqual({ ...lost, dispatches: ['failed'] });
    // Only the sweep's own five resets: the other account's key gave the event no new attempts.
    expect(await database.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.webhook.dispatch_retried')))).toHaveLength(5);
    if (disconnected) expect((await f.disconnect()).status).toBe(200);
    expect((await f.saveKey()).status).toBe(200);
    await f.run();
    expect(await f.read()).toEqual(recorded);
  });

  it('is queued only when the key’s save commits, and again when its dispatch job is gone', async () => {
    const f = await paidUnrecorded();
    f.stripe.before = undefined;
    const saves = (tx: Transaction) => tx.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.action, 'integrations.stripe_saved'));
    const failing = createIntegrationsService({ ...base, scope: (gymId, work) => database.forGym(gymId, async tx => {
      const result = await work(tx);
      if ((await saves(tx)).length > 1) throw new Error('Commit failed');
      return result;
    }) });
    expect((await call(server(f.gymId, f.owner, { service: failing }), 'PUT', '/stripe',
      { revision: (await row(f.gymId)).revision, restrictedKey: f.apiKey })).status).toBe(500);
    expect(f.requeues()).toBe(0);
    // A queue that kept none of the earlier jobs.
    const { inbox, queue } = inboxFor(async () => f.provider);
    configureWebhookInboxJobs(inbox);
    expect((await f.saveKey()).status).toBe(200);
    while (await queue.runNext());
    expect(queue.jobs.map(job => [job.name, job.status])).toEqual([[webhookRequeueJob, 'completed'], [webhookDispatchJob, 'completed']]);
    expect(await f.read()).toEqual(recorded);
  });
});

it('reads back what a disabled endpoint missed once the key is saved again, and only when that save commits', async () => {
  const f = await connected('test'), { bill, session } = await f.payPage(), before = clock.now();
  const { inbox, queue } = inboxFor(Object.assign((gymId: string) => storedKey(gymId), { missedEvents: createMissedEvents({ key, scope: database.forGym, clock }) }));
  configureWebhookInboxJobs(inbox);
  await f.stripe.request({ method: 'POST', path: '/v1/webhook_endpoints/' + (await f.config())!.endpointId, params: { disabled: true } });
  f.stripe.completeCheckout(session.id);
  f.stripe.send('checkout.session.completed', session.id, before);
  // Repaired at Stripe, but the save fails: what was missed stays noted, and nothing is queued.
  const failing = createIntegrationsService({ ...base, scope: (gymId, work) => database.forGym(gymId, async tx => {
    const saves = () => tx.select().from(auditEvents).where(eq(auditEvents.action, 'integrations.stripe_saved')), count = (await saves()).length;
    const result = await work(tx);
    if ((await saves()).length > count) throw new Error('Commit failed');
    return result;
  }) });
  expect((await call(server(f.gymId, f.owner, { service: failing }), 'PUT', '/stripe', { revision: (await row(f.gymId)).revision, restrictedKey: f.apiKey })).status).toBe(500);
  const noted = (await f.config())!.missed!;
  expect(noted).toMatchObject({ id: expect.any(String), at: clock.now().toISOString() });
  expect(await database.forGym(f.gymId, tx => tx.select().from(stripeEvents))).toEqual([]);
  expect(queue.jobs.filter(job => job.name === webhookReadBackJob)).toEqual([]);
  // The endpoint is on by now; the next save still finds the unfinished read.
  expect((await f.saveKey()).status).toBe(200);
  expect((await f.config())!.missed).toEqual(noted);
  while (await queue.runNext());
  expect((await database.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, bill.id))))[0]).toMatchObject({ status: 'paid' });
  expect(await database.forGym(f.gymId, tx => tx.select().from(payments))).toHaveLength(1);
  expect((await f.config())!.missed).toMatchObject({ id: noted.id, doneAt: clock.now().toISOString(), stored: 1 });
});

describe('what Stripe sent while a gym was disconnected', () => {
  const day = 24 * 3600_000, ago = (days: number) => new Date(clock.now().getTime() - days * day);
  /** A gym whose one card payment is recorded, its inbox and queue, and the refunds the account has reported. */
  async function paidGym(mode: 'test' | 'live' = 'test') {
    const f = await connected(mode), bill = await f.invoice({ status: 'paid' });
    const { inbox, queue } = inboxFor(Object.assign((gymId: string) => storedKey(gymId), { missedEvents: createMissedEvents({ key, scope: database.forGym, clock }) }));
    configureWebhookInboxJobs(inbox);
    const intent = 'pi_' + bill.id.replaceAll('-', ''), charge = 'ch_' + bill.id.replaceAll('-', '');
    const objects = (stripe: Account) => {
      stripe.objects.set(intent, { id: intent, object: 'payment_intent', amount: bill.amountCents, currency: 'usd', customer: f.customer.id, payment_method: 'pm_4242',
        status: 'succeeded', latest_charge: charge, metadata: { gym_id: f.gymId, invoice_id: bill.id } });
      stripe.objects.set(charge, { id: charge, object: 'charge', payment_intent: intent, metadata: {}, created: stripe.now });
    };
    objects(f.stripe);
    await factory('payments', f.gymId, { invoiceId: bill.id, method: 'card', paymentIntentId: intent, chargeId: charge, amountCents: bill.amountCents, currency: bill.currency });
    /** Stripe reports a refund made `days` ago, delivering nothing. */
    const refund = (id: string, days: number, stripe = f.stripe) => {
      stripe.objects.set(id, { id, object: 'refund', charge, amount: 100, currency: 'usd', status: 'succeeded', metadata: {}, created: stripe.now });
      // As at Stripe, no two accounts' events share an ID.
      return stripe.send('refund.created', id, ago(days), { id: 'evt_' + uuidv7().replaceAll('-', ''), livemode: mode === 'live' });
    };
    const delivered = (days: number) => factory('stripeEvents', f.gymId, { type: 'payment_intent.succeeded', receivedAt: ago(days), processedAt: ago(days), payload: {} });
    const refunded = async () => (await database.forGym(f.gymId, tx => tx.select({ id: refunds.processorId }).from(refunds))).map(item => item.id).sort();
    const drain = async () => { while (await queue.runNext()); };
    const reads = () => queue.jobs.filter(job => job.name === webhookReadBackJob);
    const kept = async () => (await database.forGym(f.gymId, tx => tx.select().from(stripeDisconnects).orderBy(asc(stripeDisconnects.id))))[0]!;
    return { ...f, queue, intent, objects, refund, delivered, refunded, drain, reads, kept };
  }

  it.each(['test', 'live'] as const)('is read back once the same account is connected again (%s)', async mode => {
    const other = await paidGym(mode), f = await paidGym(mode), received = await f.delivered(3);
    f.refund('re_away', 1);
    other.refund('re_other', 1);
    expect((await f.disconnect()).status).toBe(200);
    expect(await f.kept()).toMatchObject({ accountReference: '/v1/payment_intents/' + f.intent, mode, lastEventAt: received.receivedAt, unreadSince: null });
    expect(f.reads()).toEqual([]);
    expect((await f.saveKey()).status).toBe(200);
    expect((await f.config())!.missed).toMatchObject({ from: received.receivedAt.toISOString(), at: clock.now().toISOString() });
    // Only this gym's read, and nothing recorded before it runs.
    expect(f.reads()).toMatchObject([{ options: { gymId: f.gymId } }]);
    expect(await f.refunded()).toEqual([]);
    await f.drain();
    expect(await f.refunded()).toEqual(['re_away']);
    expect(await other.refunded()).toEqual([]);
    expect(await other.config()).not.toHaveProperty('missed');
    // Saving the key again reads nothing more.
    expect((await f.saveKey()).status).toBe(200);
    await f.drain();
    expect(await f.refunded()).toEqual(['re_away']);
    expect((await f.config())!.missed).toMatchObject({ stored: 1 });
  });

  it('is read back too after a disconnect with settings that couldn\'t be read', async () => {
    const f = await paidGym(), received = await f.delivered(3);
    f.refund('re_away', 1);
    await database.forGym(f.gymId, tx => tx.update(gyms).set({ stripeConfig: 'unreadable' }).where(eq(gyms.id, f.gymId)));
    expect((await f.disconnect({ leavePagesOpen: true })).status).toBe(200);
    expect(await f.kept()).toMatchObject({ accountReference: '/v1/payment_intents/' + f.intent, mode: 'test', lastEventAt: received.receivedAt, unreadSince: null });
    expect((await f.saveKey()).status).toBe(200);
    await f.drain();
    expect(await f.refunded()).toEqual(['re_away']);
  });

  it('is read from the start of the gap an unfinished read left, and named when Stripe no longer has all of it', async () => {
    const f = await paidGym(), received = await f.delivered(20);
    f.refund('re_before', 15);
    await f.stripe.request({ method: 'POST', path: '/v1/webhook_endpoints/' + (await f.config())!.endpointId, params: { disabled: true } });
    // The repair notes the gap, but the gym disconnects before its read runs. A webhook has arrived since.
    expect((await f.saveKey()).status).toBe(200);
    await f.delivered(0);
    expect((await f.disconnect()).status).toBe(200);
    expect(await f.kept()).toMatchObject({ lastEventAt: clock.now(), unreadSince: received.receivedAt });
    await f.drain();
    expect(await f.refunded()).toEqual([]);
    expect((await f.saveKey()).status).toBe(200);
    expect((await f.config())!.missed).toMatchObject({ from: received.receivedAt.toISOString() });
    await f.drain();
    expect(await f.refunded()).toEqual(['re_before']);

    const long = await paidGym();
    await long.delivered(45);
    expect((await long.disconnect()).status).toBe(200);
    expect((await long.saveKey()).status).toBe(200);
    expect((await long.config())!.missed!.lost).toEqual({ from: ago(45).toISOString(), to: ago(30).toISOString(), at: clock.now().toISOString() });
  });

  it('starts after a read that finished, not at the last webhook before it', async () => {
    const f = await paidGym();
    await f.delivered(20);
    await f.stripe.request({ method: 'POST', path: '/v1/webhook_endpoints/' + (await f.config())!.endpointId, params: { disabled: true } });
    expect((await f.saveKey()).status).toBe(200);
    await f.drain();
    expect((await f.disconnect()).status).toBe(200);
    expect(await f.kept()).toMatchObject({ lastEventAt: clock.now(), unreadSince: null });
  });

  it('starts at the dates a finished read passed over or came too late for, while Health still names them', async () => {
    const f = await paidGym();
    await f.delivered(0);
    f.refund('re_passed', 12);
    /** Disconnects a gym whose finished read left these dates, noted `noted` days ago. */
    const left = async (dates: object, noted: number) => {
      const at = ago(noted).toISOString(), config = { ...(await f.config())!,
        missed: { id: uuidv7(), since: at, from: at, at, doneAt: at, ...Object.fromEntries(Object.entries(dates).map(([name, range]) => [name, { ...range, at }])) } };
      await database.forGym(f.gymId, tx => tx.update(gyms).set({ stripeConfig: encryptSecret(key, { secretClass: 'stripe_config', owner: f.gymId }, JSON.stringify(config)) })
        .where(eq(gyms.id, f.gymId)));
      expect((await f.disconnect()).status).toBe(200);
      const kept = (await database.forGym(f.gymId, tx => tx.select().from(stripeDisconnects).orderBy(desc(stripeDisconnects.id))))[0]!;
      expect((await f.saveKey()).status).toBe(200);
      return kept.unreadSince;
    };
    const lost = { from: ago(50).toISOString(), to: ago(35).toISOString() }, refused = { from: ago(12).toISOString(), to: ago(10).toISOString() };
    expect(await left({ lost, refused }, 31)).toBeNull();
    expect(await left({ refused }, 5)).toEqual(ago(12));
    // Read again, so what Stripe shows by now is recorded.
    await f.drain();
    expect(await f.refunded()).toEqual(['re_passed']);
    expect(await left({ lost, refused }, 5)).toEqual(ago(50));
    expect((await f.config())!.missed!.lost).toMatchObject({ from: ago(50).toISOString() });
  });

  it('stays unread for another account, the other mode, and an account other than the latest disconnect\'s', async () => {
    const f = await paidGym('live');
    f.refund('re_away', 1);
    expect((await f.disconnect()).status).toBe(200);
    // Another account's key is accepted when it reads one of the gym's customers, but it can't read the payment noted at the disconnect.
    const elsewhere = 'rk_live_elsewhere' + keys, there = account(elsewhere);
    there.objects.set(f.customer.id, { ...f.stripe.objects.get(f.customer.id)! });
    f.refund('re_copy', 1, there);
    expect((await f.saveKey(elsewhere)).status).toBe(200);
    expect(await f.config()).not.toHaveProperty('missed');
    expect(f.reads()).toEqual([]);
    // Disconnected from that account, the gym's first one isn't the latest any more.
    f.objects(there);
    await f.delivered(0);
    expect((await f.disconnect()).status).toBe(200);
    await database.forGym(f.gymId, tx => tx.update(stripeDisconnects).set({ accountReference: '/v1/payment_intents/pi_elsewhere' })
      .where(eq(stripeDisconnects.lastEventAt, clock.now())));
    expect((await f.saveKey()).status).toBe(200);
    expect(f.reads()).toEqual([]);

    const g = await paidGym('live');
    g.refund('re_live', 1);
    expect((await g.disconnect()).status).toBe(200);
    await database.forGym(g.gymId, tx => tx.update(stripeDisconnects).set({ mode: 'test' }));
    expect((await g.saveKey()).status).toBe(200);
    expect(g.reads()).toEqual([]);
  });

  it('stays unread after a disconnect an earlier release recorded, and while the key can\'t be checked nothing is saved', async () => {
    const f = await paidGym();
    f.refund('re_away', 1);
    expect((await f.disconnect()).status).toBe(200);
    const { accountReference } = await f.kept(), set = (value: string | null) => database.forGym(f.gymId, tx =>
      tx.update(stripeDisconnects).set({ accountReference: value }));
    await set('/v1/payment_intents/pi_unanswered');
    f.stripe.before = (_method, path) => { if (path.endsWith('pi_unanswered')) throw Object.assign(new Error('Stripe is down'), { type: 'StripeConnectionError' }); };
    expect((await f.saveKey()).status).toBe(503);
    expect(await f.config()).toBeNull();
    f.stripe.before = undefined;
    await set(null);
    expect(accountReference).not.toBeNull();
    expect((await f.saveKey()).status).toBe(200);
    expect(f.reads()).toEqual([]);

    // Stripe refusing that one payment for good proves nothing, but doesn't lock the owner out either.
    const g = await paidGym();
    expect((await g.disconnect()).status).toBe(200);
    await database.forGym(g.gymId, tx => tx.update(stripeDisconnects).set({ accountReference: '/v1/payment_intents/pi_refused' }));
    g.stripe.before = (_method, path) => { if (path.endsWith('pi_refused')) throw Object.assign(new Error('Refused'), { type: 'StripePermissionError', statusCode: 403 }); };
    expect((await g.saveKey()).status).toBe(200);
    expect(g.reads()).toEqual([]);
    expect(logs.join('\n')).toContain('payments.disconnect_reference_unreadable');
  });

  /** Payment pages paid while the gym was disconnected with a key Stripe refused, for invoices staff record by hand meanwhile. */
  async function paidMeanwhile() {
    const f = await paidGym(), transitions = createInvoiceTransitions({ scope: database.forGym, clock });
    const seen = await f.payPage(), later = await f.payPage();
    await f.delivered(1);
    f.stripe.before = () => { throw Object.assign(new Error('Rejected'), rejected); };
    expect((await f.disconnect({ leavePagesOpen: true })).status).toBe(200);
    f.stripe.before = undefined;
    const pay = (page: typeof seen) => {
      f.stripe.completeCheckout(page.session.id);
      const session = f.stripe.objects.get(page.session.id)!, intent = String(session.payment_intent);
      f.stripe.send('checkout.session.completed', page.session.id, clock.now(), { id: 'evt_' + uuidv7().replaceAll('-', '') });
      f.stripe.send('payment_intent.succeeded', intent, clock.now(), { id: 'evt_' + uuidv7().replaceAll('-', '') });
      return { intent, charge: String(f.stripe.objects.get(intent)!.latest_charge) };
    };
    const record = (page: typeof seen) => transitions.manualPayment({ gymId: f.gymId, actor: { kind: 'user', userId: f.owner } }, { invoiceId: page.bill.id,
      paymentId: uuidv7(), method: 'other', amountCents: page.bill.amountCents, currency: 'USD', paidAt: clock.now().toISOString(), reference: 'Seen in Stripe' });
    const books = (page: typeof seen) => database.forGym(f.gymId, async tx => ({
      payments: (await tx.select().from(payments).where(eq(payments.invoiceId, page.bill.id)).orderBy(asc(payments.id)))
        .map(({ method, accepted, reference }) => ({ method, accepted, reference })),
      refunds: (await tx.select({ refund: refunds }).from(refunds).innerJoin(payments, eq(payments.id, refunds.paymentId)).where(eq(payments.invoiceId, page.bill.id)))
        .map(({ refund }) => ({ reason: refund.reason, status: refund.status, amountCents: refund.amountCents })),
      effects: (await tx.select().from(billingTransitionEffects).where(eq(billingTransitionEffects.invoiceId, page.bill.id)))
        .map(effect => effect.work as { kind: string; notice?: string }).filter(({ kind }) => ['refund_duplicate', 'staff_notice'].includes(kind))
        .map(({ kind, notice }) => [kind, notice]).sort(),
    }));
    /** Stripe delivers an event of this type to the connected gym's webhook. */
    const deliver = async (type: string, objectId: string) => {
      const event = f.stripe.send(type, objectId, clock.now(), { id: 'evt_' + uuidv7().replaceAll('-', '') });
      const row = await factory('stripeEvents', f.gymId, { eventId: String(event.id), type, receivedAt: clock.now(), payload: { id: event.id, type,
        gymId: f.gymId, objectId, objectKind: type.startsWith('refund.') ? 'refund' : 'checkout', livemode: false } });
      await f.queue.enqueue(webhookDispatchJob, { eventId: row.eventId }, { gymId: f.gymId, timezone: 'UTC', idempotencyKey: row.id, maxAttempts: 10 });
      await f.drain();
    };
    return { ...f, seen, later, pay, record, books, deliver };
  }

  it('never refunds a payment staff recorded by hand meanwhile, and tells them once', async () => {
    const f = await paidMeanwhile(), { intent, charge } = f.pay(f.seen);
    await f.record(f.seen);
    expect((await f.saveKey()).status).toBe(200);
    await f.drain();
    const held = { payments: [{ method: 'other', accepted: true, reference: 'Seen in Stripe' }, { method: 'card', accepted: false, reference: recordedByHandReference }],
      refunds: [], effects: [['staff_notice', 'paid_by_hand']] };
    expect(await f.books(f.seen)).toEqual(held);
    expect((await database.forGym(f.gymId, tx => tx.select().from(payments).where(eq(payments.paymentIntentId, intent))))).toMatchObject([{ chargeId: charge }]);
    expect(await database.forGym(f.gymId, tx => tx.select({ status: invoices.status }).from(invoices).where(eq(invoices.id, f.seen.bill.id)))).toEqual([{ status: 'paid' }]);
    // A refund staff then make in Stripe is recorded on that payment and leaves the invoice paid.
    f.stripe.objects.set('re_by_staff', { id: 're_by_staff', object: 'refund', charge, amount: f.seen.bill.amountCents, currency: 'usd', status: 'succeeded',
      metadata: {}, created: f.stripe.now });
    await f.deliver('refund.created', 're_by_staff');
    expect(await f.books(f.seen)).toEqual({ ...held, refunds: [{ reason: null, status: 'succeeded', amountCents: f.seen.bill.amountCents }] });
    expect(await database.forGym(f.gymId, tx => tx.select({ status: invoices.status }).from(invoices).where(eq(invoices.id, f.seen.bill.id)))).toEqual([{ status: 'paid' }]);
  });

  it('leaves a bank debit staff recorded by hand to them when it settles after the reconnect', async () => {
    const f = await paidMeanwhile();
    f.stripe.objects.get(f.seen.session.id)!.allowed_payment_method_types = ['card', 'us_bank_account'];
    f.stripe.completeCheckout(f.seen.session.id, { method: 'us_bank_account' });
    const intent = String(f.stripe.objects.get(f.seen.session.id)!.payment_intent), charge = String(f.stripe.objects.get(intent)!.latest_charge);
    f.stripe.objects.get(charge)!.created = Math.floor(clock.now().getTime() / 1000);
    f.stripe.send('checkout.session.completed', f.seen.session.id, clock.now(), { id: 'evt_' + uuidv7().replaceAll('-', '') });
    await f.record(f.seen);
    expect((await f.saveKey()).status).toBe(200);
    await f.drain();
    expect(await f.books(f.seen)).toMatchObject({ payments: [{ method: 'other' }], refunds: [] });
    f.stripe.settle(intent);
    clock.advance(1000);
    await f.deliver('checkout.session.async_payment_succeeded', f.seen.session.id);
    clock.advance(-1000);
    expect(await f.books(f.seen)).toEqual({ payments: [{ method: 'other', accepted: true, reference: 'Seen in Stripe' },
      { method: 'bank_debit', accepted: false, reference: recordedByHandReference }], refunds: [], effects: [['staff_notice', 'paid_by_hand']] });
  });

  it('holds back only the first payment made before staff recorded the invoice', async () => {
    const f = await paidMeanwhile(), transitions = createInvoiceTransitions({ scope: database.forGym, clock });
    await f.record(f.seen);
    for (const n of ['a', 'b']) await transitions.cardSucceeded({ gymId: f.gymId, actor: { kind: 'system' } }, { method: 'card', invoiceId: f.seen.bill.id,
      paymentId: uuidv7(), amountCents: f.seen.bill.amountCents, currency: 'USD', paymentIntentId: `pi_${n}_${f.gymId}`, chargeId: `ch_${n}_${f.gymId}`,
      paidAt: clock.now().toISOString() });
    expect(await f.books(f.seen)).toMatchObject({ payments: [{ method: 'other' }, { reference: recordedByHandReference }, { accepted: false, reference: null }],
      refunds: [{ reason: 'duplicate_payment', status: 'pending', amountCents: f.seen.bill.amountCents }],
      effects: [['refund_duplicate', undefined], ['staff_notice', undefined], ['staff_notice', 'paid_by_hand']] });
  });

  it('still refunds a payment made after staff recorded the invoice, and leaves one made before to them when a webhook delivers it', async () => {
    const refunded = { payments: [{ method: 'other', accepted: true, reference: 'Seen in Stripe' }, { method: 'card', accepted: false, reference: null }],
      refunds: [{ reason: 'duplicate_payment', status: 'pending' }], effects: [['refund_duplicate', undefined], ['staff_notice', undefined]] };
    const f = await paidMeanwhile();
    await f.record(f.later);
    const { charge } = f.pay(f.later);
    f.stripe.objects.get(charge)!.created = Math.floor(clock.now().getTime() / 1000) + 60;
    expect((await f.saveKey()).status).toBe(200);
    await f.drain();
    expect(await f.books(f.later)).toMatchObject(refunded);

    const g = await paidMeanwhile();
    expect((await g.saveKey()).status).toBe(200);
    await g.drain();
    g.pay(g.seen);
    await g.record(g.seen);
    // Received after the disconnect, not at the same instant.
    clock.advance(1000);
    await g.deliver('checkout.session.completed', g.seen.session.id);
    clock.advance(-1000);
    expect(await g.books(g.seen)).toMatchObject({ payments: [{ method: 'other' }, { reference: recordedByHandReference }], refunds: [],
      effects: [['staff_notice', 'paid_by_hand']] });
  });

  it('is read back too when the setup wizard connects the account again', async () => {
    const f = await paidGym();
    f.refund('re_away', 1);
    expect((await f.disconnect()).status).toBe(200);
    await database.forGym(f.gymId, tx => tx.update(gyms).set({ settings: { setup: { ownerId: f.owner, completed: false, completedSteps: [0, 1, 2, 3, 4, 5] } } })
      .where(eq(gyms.id, f.gymId)));
    const step = createStripeStep({ key, origin, clock, scope: database.forGym, transport: account, provisioner: apiKey => stripeProvisioner(account(apiKey)) });
    await step.configure({ gymId: f.gymId, actor: { kind: 'user', userId: f.owner } },
      { choice: 'configure', revision: (await row(f.gymId)).revision, restrictedKey: f.apiKey });
    await f.drain();
    expect(await f.refunded()).toEqual(['re_away']);
  });
});

it('finishes leftover test events, unread, after the switch to live', async () => {
  const f = await connected('test'), { inbox, queue } = inboxFor(storedKey);
  configureWebhookInboxJobs(inbox);
  const received = new Date(clock.now().getTime() - 60_000), type = 'payment_intent.succeeded';
  const store = async (payload: Record<string, unknown>) => {
    const id = 'evt_leftover_' + uuidv7();
    const event = await factory('stripeEvents', f.gymId, { eventId: id, type, receivedAt: received, error: 'handler_failed', failedAt: received,
      payload: { id, type, gymId: f.gymId, objectId: 'pi_missing', objectKind: 'charge', ...payload } });
    await factory('stripeEventRecovery', f.gymId, { eventId: event.id, resets: 0, exhaustedAt: received } as never);
    return event.id;
  };
  // One stored before the mode was recorded too. The live account has no such live event's object, so that one waits.
  const test = [await store({ livemode: false }), await store({})], live = await store({ livemode: true, objectId: 'cs_missing', objectKind: 'checkout' });
  expect((await call(f.app, 'PUT', '/stripe', { revision: (await row(f.gymId)).revision, restrictedKey: 'rk_live_leftover' + keys, clearTestData: true })).status).toBe(200);
  const requests: string[] = [];
  account('rk_live_leftover' + keys).before = (_method, path) => { requests.push(path); };
  while (await queue.runNext());
  const left = await database.forGym(f.gymId, tx => tx.select().from(stripeEvents).where(isNull(stripeEvents.processedAt)));
  expect(left.map(event => event.id)).toEqual([live]);
  expect(requests.every(path => path.includes('cs_missing'))).toBe(true);
  const skipped = await database.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, testEventSkippedAction)));
  expect(skipped.map(audit => audit.targetId).sort()).toEqual([...test].sort());
});

describe('an event that fails with a working key too', () => {
  const start = clock.now(), pending = { status: 409, details: { stripe: ['events_pending'] } };
  afterEach(() => { clock.advance(start.getTime() - clock.now().getTime()); });
  /** A payment event whose object Stripe doesn't have, so every try fails. */
  async function failing(maxAttempts = 10) {
    const f = await connected();
    const { inbox, queue } = inboxFor(async () => f.provider);
    configureWebhookInboxJobs(inbox);
    const store = async (payload: Record<string, unknown> = {}) => {
      const id = 'evt_failing_' + uuidv7(), type = 'payment_intent.succeeded';
      const event = await factory('stripeEvents', f.gymId, { eventId: id, type,
        payload: { id, type, gymId: f.gymId, objectId: 'pi_missing', objectKind: 'charge', livemode: true, ...payload } });
      await queue.enqueue(webhookDispatchJob, { eventId: id }, { gymId: f.gymId, timezone: 'UTC', idempotencyKey: event.id, maxAttempts });
      return event;
    };
    /** Every job due within the hour. */
    const run = async () => { for (let runs = 0; runs < 60; runs++) { while (await queue.runNext()); clock.advance(60_000); } };
    const resets = () => database.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.webhook.dispatch_retried')));
    const failed = async () => (await createWebhookHealthQuery(database.forGym, clock).get(f.gymId)).failedCount;
    return { ...f, inbox, queue, event: await store(), store, run, resets, failed };
  }

  it.each([['ran out', true], ['are left', false]] as const)('blocks the disconnect after a save only until its next try (retries %s)', async (_name, ranOut) => {
    const f = await failing();
    await f.run();
    if (ranOut) await factory('stripeEventRecovery', f.gymId, { eventId: f.event.id, resets: 0, exhaustedAt: clock.now() } as never);
    else expect(await f.disconnect()).toMatchObject(pending);
    clock.advance(60_000);
    expect((await f.saveKey()).status).toBe(200);
    expect(await f.queue.runNext()).toBe(true);
    expect(await f.disconnect()).toMatchObject(pending);
    expect(await f.queue.runNext()).toBe(true);
    const blocking = () => database.forGym(f.gymId, tx => unfinishedStripeEvents(tx, f.gymId));
    expect(await blocking()).toEqual([]);
    expect(await f.resets()).toHaveLength(1);
    // Its later tries, and the sweep's resets, don't block it again.
    await f.run();
    expect(await f.inbox.recoverFailed(f.gymId)).toEqual({ recovered: 1, exhausted: 0 });
    expect(await blocking()).toEqual([]);
    expect(await f.failed()).toBe(1);
    // The next save queues it again, and it blocks from the moment that save commits.
    expect((await f.saveKey()).status).toBe(200);
    expect(await f.disconnect()).toMatchObject(pending);
    await f.run();
    expect((await f.disconnect()).status).toBe(200);
    expect(await f.failed()).toBe(1);
  });

  it.each([['the same clock', 1000], ['a clock behind the try’s', -1000]] as const)(
  'still blocks the disconnect when the try that failed began before the save, and gets its retries (saved by %s)', async (_name, offset) => {
    const f = await failing(1), earlier = new Date(clock.now().getTime() - 60_000);
    await factory('stripeEventRecovery', f.gymId, { eventId: f.event.id, resets: 5, lastResetAt: earlier, lastResetStamp: earlier, lastDispatchStamp: earlier } as never);
    await database.forGym(f.gymId, tx => tx.update(stripeEvents).set({ error: 'handler_failed', failedAt: earlier }).where(eq(stripeEvents.id, f.event.id)));
    f.stripe.before = async () => {
      f.stripe.before = undefined;
      clock.advance(offset);
      expect((await f.saveKey()).status).toBe(200);
      const job = f.queue.jobs.find(item => item.name === webhookRequeueJob)!;
      await f.inbox.requeue(job.payload, { jobId: job.id, gymId: f.gymId, timezone: 'UTC', attempt: 1, clock });
      clock.advance(2000 - offset);
    };
    expect(await f.queue.runNext()).toBe(true);
    expect(f.queue.jobs[0]).toMatchObject({ name: webhookDispatchJob, status: 'failed' });
    expect(await f.disconnect()).toMatchObject(pending);
    // It had used its five resets, but the saved key starts the count again.
    clock.advance(4 * 3600_000);
    expect(await f.inbox.recoverFailed(f.gymId)).toEqual({ recovered: 1, exhausted: 0 });
    expect(await f.queue.runNext()).toBe(true);
    expect((await f.disconnect()).status).toBe(200);
  });

  it('still blocks the disconnect when its first try under one saved key fails after the next save', async () => {
    const f = await failing(1), start = clock.now(), earlier = new Date(start.getTime() - 60_000);
    await factory('stripeEventRecovery', f.gymId, { eventId: f.event.id, resets: 1, restartedAt: start } as never);
    await database.forGym(f.gymId, tx => tx.update(stripeEvents).set({ error: 'handler_failed', failedAt: earlier }).where(eq(stripeEvents.id, f.event.id)));
    f.stripe.before = async () => {
      f.stripe.before = undefined;
      clock.advance(1000);
      expect((await f.saveKey()).status).toBe(200);
      clock.advance(1000);
    };
    expect(await f.queue.runNext()).toBe(true);
    expect(await f.failed()).toBe(1);
    expect(await f.disconnect()).toMatchObject(pending);
    clock.advance(1000);
    await f.run();
    expect((await f.disconnect()).status).toBe(200);
  });

  it('isn’t queued again because another event can’t be', async () => {
    const f = await failing(1), broken = await f.store({ objectKind: 'unknown' });
    await f.run();
    await factory('stripeEventRecovery', f.gymId, { eventId: broken.id, resets: 0, exhaustedAt: clock.now() } as never);
    expect((await f.saveKey()).status).toBe(200);
    await f.run();
    expect((await f.resets()).map(audit => audit.targetId)).toEqual([f.event.id]);
    expect((await f.disconnect()).status).toBe(200);
  });

  it('blocks the disconnect as before when it first failed after the save', async () => {
    const f = await failing();
    expect((await f.saveKey()).status).toBe(200);
    while (await f.queue.runNext());
    expect(await f.failed()).toBe(1);
    expect(await f.disconnect()).toMatchObject(pending);
  });
});

describe('who can disconnect Stripe', () => {
  const service = (env: NodeJS.ProcessEnv, extra: Partial<IntegrationsOptions> = {}) =>
    createIntegrationsService({ ...base, env, config: authConfig(env, true), ...extra });
  it('only owners, and only of this gym', async () => {
    const f = await connected(), other = await connected(), before = await snapshot(f.gymId);
    for (const role of staffRoles.filter(role => role !== 'owner'))
      expect((await f.disconnect({}, server(f.gymId, f.owner, { role }))).status, role).toBe(403);
    expect((await f.disconnect({}, server(f.gymId, other.owner, { principalGym: other.gymId }))).status).toBe(403);
    expect(await snapshot(f.gymId)).toEqual(before);
  });
  it.each([[undefined, false], ['operator', false], ['payments', true], ['gym', true]] as const)('on a multi-gym install with GYM_INTEGRATIONS=%s: %s', async (value, allowed) => {
    const f = await connected(), before = await snapshot(f.gymId);
    const result = await f.disconnect({}, server(f.gymId, f.owner, { service: service({ ...multiEnv, GYM_INTEGRATIONS: value }) }));
    expect(result.status).toBe(allowed ? 200 : 403);
    if (allowed) return expect(await f.config()).toBeNull();
    expect(result.details).toEqual({ integrations: ['operator_managed'] });
    expect(await snapshot(f.gymId)).toEqual(before);
  });
  it('a single-gym install whatever the variable says, and never a demo gym', async () => {
    const f = await connected(), demo = server(f.gymId, f.owner, { service: service({ ...multiEnv, GYM_INTEGRATIONS: 'gym' }, { sandbox: true }) });
    expect((await f.disconnect({}, demo)).status).toBe(403);
    expect(await f.config()).not.toBeNull();
    const app = server(f.gymId, f.owner, { service: createIntegrationsService({ ...base, env: { ...singleEnv, GYM_INTEGRATIONS: 'operator' } }) });
    expect((await f.disconnect({}, app)).status).toBe(200);
  });
});

describe('an erasure’s cleanup at Stripe', () => {
  const queueFor = (provider: () => StripePayments | null) => {
    const queue = new FakeJobs(clock);
    const required = () => provider() ?? (() => { throw new AppError('unavailable', 'Stripe is not configured for this gym'); })();
    for (const job of [...createErasureJobs({ scope: database.forGym, redactCustomer: async (_gymId, customerId) => required().redactCustomer(customerId) }),
      ...createPaymentJobs({ scope: database.forGym, notifications: {} as never, detachCard: async (_gymId, id, options) => required().detachPaymentMethod(id, options) })])
      if (job.id === redactCustomerJob || job.id === detachJob) queue.handle(job.id, job.handler);
    return queue;
  };
  async function enqueue(queue: FakeJobs, f: { gymId: string }, customerId: string, paymentMethodId: string) {
    const options = { gymId: f.gymId, timezone: 'UTC', maxAttempts: 2 };
    await queue.enqueue(redactCustomerJob, { customerId }, options);
    await queue.enqueue(detachJob, { paymentMethodId }, options);
  }
  const start = clock.now();
  afterEach(() => { clock.advance(start.getTime() - clock.now().getTime()); });
  it('waits for a reconnect without using up its attempts', async () => {
    const f = await connected();
    let provider: StripePayments | null = null;
    const queue = queueFor(() => provider);
    Object.assign(f.stripe.objects.get('pm_4242')!, { customer: f.customer.id, metadata: { gym_id: f.gymId } });
    await database.forGym(f.gymId, tx => tx.update(paymentMethods).set({ isDefault: false, revokedAt: clock.now() }).where(eq(paymentMethods.id, f.card.id)));
    expect((await f.disconnect()).status).toBe(200);
    await enqueue(queue, f, f.customer.id, f.card.id);
    for (let run = 0; run < 6; run++) { while (await queue.runNext()); clock.advance(3600_000); }
    expect(queue.jobs.map(job => [job.status, job.attempt])).toEqual([['queued', 0], ['queued', 0]]);
    expect((await f.saveKey()).status).toBe(200);
    provider = f.provider;
    while (await queue.runNext());
    expect(queue.jobs.map(job => job.status)).toEqual(['completed', 'completed']);
    expect(f.stripe.objects.get('pm_4242')).toMatchObject({ customer: null });
  });
  it('fails as before for a gym that never connected Stripe', async () => {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    const home = await factory('households', gymId), card = await factory('paymentMethods', gymId, { householdId: home.id, processorId: 'pm_imported', revokedAt: clock.now() });
    const queue = queueFor(() => null);
    await enqueue(queue, { gymId }, 'cus_imported', card.id);
    for (let run = 0; run < 3; run++) { while (await queue.runNext()); clock.advance(3600_000); }
    expect(queue.jobs.map(job => [job.status, job.attempt])).toEqual([['failed', 2], ['failed', 2]]);
  });
});
