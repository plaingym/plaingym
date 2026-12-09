// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Fixtures store a received Stripe event and read whether it was finished.
import { auditEvents, gyms, invoices, paymentAttempts, payments, refunds, stripeEvents, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError } from '@plaingym/shared';
import { stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { TestClock } from '../../core/clock.js';
import { setLogSink } from '../../core/log.js';
import { authConfig } from '../../infra/auth/config.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakePayments } from '../../infra/payments/index.js';
import { stripeProvisioner } from '../../infra/payments/setup.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { createLapsedRefundJobs } from '../billing/payments.jobs.js';
import { createPaymentService } from '../billing/payments.js';
import { createChargeRunner } from '../billing/runner/index.js';
import { invoiceLateProcessing } from '../billing/transitions/bank.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { paymentIntentsCatchup } from '../billing/transitions/intents.catchup.js';
import { registerBillingWebhookHandlers } from '../billing/webhooks/handlers/index.js';
import { createWebhookInbox } from '../billing/webhooks/inbox.js';
import { oldMarks, withFailingStep } from '../health/audit-catchup.test-helper.js';
import { createIntegrationsService } from './integrations.js';
import { createGymSettingsAccessor } from './settings.js';

const db = useTestDatabase(), factory = createFactories(db);
const env = { AUTH_SECRET: 'stripe-refused-key-settings-secret-32-chars', TENANCY: 'single', AUTH_PASSWORD_LOGIN: 'auto' };
const hour = 3600_000, day = 24 * hour;

/** The gym's account at Stripe. `fails` makes every request fail, as a closed account or an outage does. */
class Account extends StripeFixtures {
  fails: { statusCode?: number } | null = null;
  readonly calls: string[] = [];
  override async request(input: Parameters<StripeFixtures['request']>[0]) {
    assertNoTransaction('test Stripe request');
    this.calls.push(input.method + ' ' + input.path);
    if (this.fails) throw Object.assign(new Error('Stripe failed'), this.fails);
    const result = await super.request(input), stored = typeof result.id === 'string' ? this.objects.get(result.id) : undefined;
    if (stored) stored.livemode = true;
    return 'livemode' in result ? { ...result, livemode: true } : result;
  }
}

let previousSink: ReturnType<typeof setLogSink>;
beforeEach(() => { previousSink = setLogSink(() => undefined); });
afterEach(() => { setLogSink(previousSink); });

let keys = 0;
/** A gym with billing off, connected with a live key. Its charges and refunds settle through a fake provider it has only while connected. */
async function connected() {
  const gymId = uuidv7(), clock = new TestClock('2026-11-02T12:00:00Z'), apiKey = 'rk_live_refused' + ++keys, stripe = new Account('provisioning', undefined, keys * 1000);
  await factory('gyms', gymId, { billingEnabled: false, timezone: 'UTC' });
  const userId = (await factory('authUser', gymId)).id, context = { gymId, actor: { kind: 'user' as const, userId } };
  const service = createIntegrationsService({ key: Buffer.alloc(32, 7), env, config: authConfig(env, false), origin: async () => 'https://gym.invalid',
    hasPassword: async () => true, clock, scope: db.forGym, provisioner: () => stripeProvisioner(stripe, 'live'), transport: () => stripe });
  const gym = async () => (await db.forGym(gymId, tx => tx.select().from(gyms).where(eq(gyms.id, gymId))))[0]!;
  const connect = async () => service.saveStripe(context, { revision: (await gym()).revision, restrictedKey: apiKey, clearTestData: false });
  await connect();
  const customer = String((await stripe.request({ method: 'POST', path: '/v1/customers', params: { email: 'payer@example.invalid' } })).id);
  const payer = await factory('households', gymId, { stripeCustomerId: customer, email: 'payer@example.invalid' });
  await factory('householdStripeCustomers', gymId, { householdId: payer.id, customerId: customer, linkSource: 'created', linkedAt: clock.now() });

  const provider = new FakePayments(gymId, clock), settings = createGymSettingsAccessor({ scope: db.forGym }), jobs = new FakeJobs(clock);
  provider.seedCustomer({ id: customer, email: 'payer@example.invalid' });
  const paymentsFor = async () => {
    if (!(await gym()).stripeConfig) throw new AppError('unavailable', 'Payments are not set up for this gym');
    return provider;
  };
  const transitions = createInvoiceTransitions({ scope: db.forGym, clock }), billing = { scope: db.forGym, clock, settings, jobs, transitions };
  const runner = createChargeRunner({ ...billing, payments: paymentsFor });
  const inbox = createWebhookInbox({ scope: db.forGym, system: db.forSystem, clock, jobs, gymSettings: settings, paymentsFor });
  registerBillingWebhookHandlers(inbox, { scope: db.forGym, clock, transitions });
  const jobContext = { jobId: uuidv7(), gymId, timezone: 'UTC', attempt: 1, clock };
  const [lapsed] = createLapsedRefundJobs({ scope: db.forGym, clock, transitions, payments: paymentsFor });

  let numbers = 0;
  const invoice = (values: Record<string, unknown> = {}) => factory('invoices', gymId, { householdId: payer.id, kind: 'one_off', status: 'open', number: ++numbers, ...values });
  /** A charge that succeeded at Stripe, which the app's attempt doesn't know yet. */
  async function charged(status: string, attempt: Record<string, unknown>) {
    const bill = await invoice({ status }), attemptId = uuidv7();
    const intent = await provider.createCharge({ amount: bill.amountCents, currency: bill.currency.toLowerCase(), customerId: customer, paymentMethodId: 'pm_4242',
      invoiceId: bill.id, attemptId, idempotencyKey: attemptId });
    await provider.confirmCharge(intent.id, { idempotencyKey: attemptId + ':confirm' });
    await factory('paymentAttempts', gymId, { id: attemptId, invoiceId: bill.id, paymentIntentId: intent.id, stripeCustomerId: customer, savedPaymentMethod: 'pm_4242',
      createdAt: new Date(clock.now().getTime() - hour), ...attempt });
    return { bill, intentId: intent.id };
  }
  /** A card payment of a paid invoice, recorded here and at Stripe. */
  async function paid() {
    const { bill, intentId } = await charged('paid', { status: 'succeeded', resolvedAt: clock.now() });
    const payment = await factory('payments', gymId, { invoiceId: bill.id, method: 'card', paymentIntentId: intentId, amountCents: bill.amountCents, currency: bill.currency });
    return { bill, intentId, payment };
  }
  const read = { gym,
    invoice: async (id: string) => (await db.forGym(gymId, tx => tx.select().from(invoices).where(eq(invoices.id, id))))[0]!,
    refunds: () => db.forGym(gymId, tx => tx.select().from(refunds)),
    rows: () => db.forGym(gymId, async tx => ({ invoices: await tx.select().from(invoices).orderBy(invoices.id), attempts: await tx.select().from(paymentAttempts).orderBy(paymentAttempts.id),
      payments: await tx.select().from(payments).orderBy(payments.id), refunds: await tx.select().from(refunds).orderBy(refunds.id),
      events: await tx.select().from(stripeEvents).where(eq(stripeEvents.gymId, gymId)).orderBy(stripeEvents.id) })),
    removals: () => db.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'integrations.stripe_removed'))) };
  const disconnect = async (leavePagesOpen = false) => service.removeStripe(context, { revision: (await read.gym()).revision, leavePagesOpen });
  return { gymId, clock, stripe, context, connect, disconnect, provider, paymentsFor, billing, transitions, runner, inbox, jobContext, invoice, charged, paid, read,
    settleRefunds: () => lapsed!.handler({}, jobContext), later: (ms: number) => clock.set(new Date(clock.now().getTime() + ms)) };
}
type Connected = Awaited<ReturnType<typeof connected>>;
interface Case { counts: { payments: number; refunds: number; events: number }; whileGone?: () => Promise<unknown>; settled: () => Promise<unknown> }
const payment = { payments: 1, refunds: 0, events: 0 }, refund = { payments: 0, refunds: 1, events: 0 }, event = { payments: 0, refunds: 0, events: 1 };

/** Each leaves one thing in progress, and says what a reconnect makes of it. */
const cases: [string, (f: Connected) => Promise<Case>][] = [
  ['a charge', async f => {
    const { bill } = await f.charged('open', { status: 'pending' });
    const reconcile = async () => { expect((await f.runner.reconcile(f.gymId)).inspected).toBe(1); };
    return { counts: payment, whileGone: reconcile, settled: async () => { await reconcile(); expect((await f.read.invoice(bill.id)).status).toBe('paid'); } };
  }],
  ['a bank debit', async f => {
    const { bill } = await f.charged('processing', { status: 'processing', processingAt: f.clock.now() });
    return { counts: payment, settled: async () => {
      f.later(11 * day);
      await f.runner.reconcile(f.gymId);
      expect((await f.read.invoice(bill.id)).status).toBe('paid');
    } };
  }],
  ['a refund Stripe holds as pending', async f => {
    const { bill, intentId, payment: row } = await f.paid(), id = uuidv7();
    const made = await f.provider.refund({ chargeId: intentId, amount: bill.amountCents, idempotencyKey: 'refund:' + id, reservationId: id });
    await factory('refunds', f.gymId, { id, paymentId: row.id, amountCents: bill.amountCents, currency: bill.currency, status: 'pending', processorId: made.id,
      taggedAt: f.clock.now(), createdAt: f.clock.now() });
    // Stripe finished it meanwhile, and no webhook will tell this gym.
    return { counts: refund, whileGone: f.settleRefunds, settled: async () => {
      await f.settleRefunds();
      expect(await f.read.refunds()).toMatchObject([{ id, status: 'succeeded', processorId: made.id }]);
      expect((await f.read.invoice(bill.id)).status).toBe('refunded');
    } };
  }],
  ['a refund Stripe never answered for', async f => {
    const { bill, intentId, payment: row } = await f.paid(), id = uuidv7();
    await factory('refunds', f.gymId, { id, paymentId: row.id, amountCents: bill.amountCents, currency: bill.currency, status: 'pending',
      taggedAt: f.clock.now(), createdAt: f.clock.now() });
    const made = await f.provider.refund({ chargeId: intentId, amount: bill.amountCents, idempotencyKey: 'refund:' + id, reservationId: id });
    return { counts: refund, whileGone: async () => { f.later(day); await f.settleRefunds(); }, settled: async () => {
      await f.settleRefunds();
      expect(await f.read.refunds()).toMatchObject([{ id, status: 'succeeded', processorId: made.id }]);
    } };
  }],
  ['an event that keeps failing', async f => {
    const { bill, intentId } = await f.charged('past_due', { status: 'failed', declineCode: 'authentication_required', resolvedAt: f.clock.now() });
    const eventId = 'evt_' + uuidv7(), type = 'payment_intent.succeeded';
    await factory('stripeEvents', f.gymId, { eventId, type, payload: { id: eventId, type, gymId: f.gymId, objectKind: 'charge', objectId: intentId, livemode: true },
      error: 'handler_failed', failedAt: f.clock.now() });
    return { counts: event, whileGone: () => expect(f.inbox.dispatch({ eventId }, f.jobContext)).rejects.toThrow('Payments are not set up'), settled: async () => {
      await f.inbox.dispatch({ eventId }, f.jobContext);
      expect((await f.read.invoice(bill.id)).status).toBe('paid');
      expect((await f.read.rows()).events).toMatchObject([{ error: null, processedAt: expect.any(Date) }]);
    } };
  }],
];
const reason = (counts: Case['counts']): Record<string, string[]> => counts.events ? { stripe: ['events_pending'] } : { restrictedKey: ['payments_in_progress'] };
const named = (counts: Case['counts'], pages = 0) => ({ ...reason(counts),
  payments: [String(counts.payments)], refunds: [String(counts.refunds)], events: [String(counts.events)], pages: [String(pages)] });
/** Refused with exactly these details: still connected, and every row as it was. */
async function refused(f: Connected, leavePagesOpen: boolean, details: Record<string, string[]>) {
  const before = { gym: await f.read.gym(), rows: await f.read.rows() };
  const error = await f.disconnect(leavePagesOpen).then(() => null, (failure: unknown) => failure);
  expect(error).toMatchObject({ code: 'conflict' });
  expect((error as AppError).details).toEqual(details);
  expect({ gym: await f.read.gym(), rows: await f.read.rows() }).toEqual(before);
  expect(await f.read.removals()).toEqual([]);
}

it('settles a pending refund behind 100 older ones Stripe can’t find, after a reconnect', async () => {
  const f = await connected(), stuck = await f.paid(), newer = await f.paid();
  for (let count = 1; count <= 100; count++) await factory('refunds', f.gymId, { id: uuidv7(), paymentId: stuck.payment.id, amountCents: 1,
    currency: stuck.bill.currency, status: 'pending', processorId: 're_gone_' + count, taggedAt: f.clock.now(), createdAt: f.clock.now() });
  f.later(60_000);
  const id = uuidv7(), made = await f.provider.refund({ chargeId: newer.intentId, amount: newer.bill.amountCents, idempotencyKey: 'refund:' + id, reservationId: id });
  await factory('refunds', f.gymId, { id, paymentId: newer.payment.id, amountCents: newer.bill.amountCents, currency: newer.bill.currency, status: 'pending',
    processorId: made.id, taggedAt: f.clock.now(), createdAt: f.clock.now() });
  f.later(60_000);
  f.stripe.fails = { statusCode: 401 };
  await f.disconnect(true);
  f.stripe.fails = null;
  await f.connect();
  const read = vi.spyOn(f.provider, 'readPaymentObject');
  await f.settleRefunds();
  const rows = await f.read.refunds();
  expect(rows.filter(row => row.status !== 'pending')).toMatchObject([{ id, status: 'succeeded' }]);
  expect(rows).toHaveLength(101);
  // Each is read once a run.
  expect(new Set(read.mock.calls.map(([reference]) => reference.id)).size).toBe(read.mock.calls.length);
});

describe('the hourly refund check while Stripe fails', () => {
  /** Connected again after a disconnect that left two refunds Stripe holds as pending and two it never answered for. */
  async function stuck() {
    const f = await connected(), made: string[] = [];
    for (const answered of [true, true, false, false]) {
      const { bill, intentId, payment: row } = await f.paid(), id = uuidv7();
      const refund = await f.provider.refund({ chargeId: intentId, amount: bill.amountCents, idempotencyKey: 'refund:' + id, reservationId: id });
      await factory('refunds', f.gymId, { id, paymentId: row.id, amountCents: bill.amountCents, currency: bill.currency, status: 'pending',
        processorId: answered ? refund.id : null, taggedAt: f.clock.now(), createdAt: f.clock.now() });
      made.push(id);
    }
    f.later(60_000);
    f.stripe.fails = { statusCode: 401 };
    await f.disconnect(true);
    f.stripe.fails = null;
    await f.connect();
    return { f, made, read: vi.spyOn(f.provider, 'readPaymentObject'), listed: vi.spyOn(f.provider, 'listRefunds') };
  }
  const statuses = async (f: Connected) => new Map((await f.read.refunds()).map(row => [row.id, row.status]));

  it.each([['an outage', { type: 'StripeConnectionError' }], ['a refused key', { statusCode: 401 }], ['a missing permission', { statusCode: 403 }]])(
    'stops at the first failure in %s, and settles everything once Stripe answers', async (_name, failure) => {
      const { f, made, read, listed } = await stuck(), error = Object.assign(new Error('Stripe failed'), failure);
      read.mockRejectedValue(error);
      listed.mockRejectedValue(error);
      await expect(f.settleRefunds()).rejects.toBe(error);
      expect(read.mock.calls.length + listed.mock.calls.length).toBe(1);
      // Past the window, the reservations come first: the failure there ends the run too.
      f.later(day);
      read.mockClear();
      await expect(f.settleRefunds()).rejects.toBe(error);
      expect(listed).toHaveBeenCalledTimes(1);
      expect(read).not.toHaveBeenCalled();
      read.mockRestore();
      listed.mockRestore();
      await f.settleRefunds();
      expect(await statuses(f)).toEqual(new Map(made.map(id => [id, 'succeeded'])));
    });
  it('goes on past a refund Stripe can’t find, and past one that fails by itself', async () => {
    for (const first of ['missing', 'failing']) {
      const { f, made, read } = await stuck(), [oldest, next] = made;
      if (first === 'missing') read.mockImplementationOnce(async reference => ({ status: 'unknown', reference, missing: true }));
      else read.mockRejectedValueOnce(Object.assign(new Error('Invalid request'), { statusCode: 400 }));
      await (first === 'missing' ? f.settleRefunds() : expect(f.settleRefunds()).rejects.toThrow('Invalid request'));
      const now = await statuses(f);
      expect([now.get(oldest!), now.get(next!)]).toEqual(['pending', 'succeeded']);
    }
  });
  it('still releases a reservation on a payment marked as test, which needs no Stripe', async () => {
    const { f, made, listed } = await stuck(), last = (await f.read.refunds()).find(row => row.id === made[3])!;
    await db.forGym(f.gymId, tx => tx.update(payments).set({ reference: stripeTestPaymentReference }).where(eq(payments.id, last.paymentId)));
    listed.mockRejectedValue(Object.assign(new Error('Stripe failed'), { statusCode: 503 }));
    f.later(day);
    await expect(f.settleRefunds()).rejects.toThrow('Stripe failed');
    const now = await statuses(f);
    expect(made.map(id => now.get(id))).toEqual(['pending', 'pending', 'pending', 'failed']);
  });
});

describe.each(cases)('disconnecting Stripe with %s in progress', (_name, prepare) => {
  it('and a key Stripe refuses: refused once, then left as it is and settled after a reconnect', async () => {
    const f = await connected(), work = await prepare(f);
    f.stripe.fails = { statusCode: 401 };
    await refused(f, false, named(work.counts));
    const before = await f.read.rows();
    await f.disconnect(true);
    expect(await f.read.rows()).toEqual(before);
    expect((await f.read.gym()).stripeConfig).toBeNull();
    expect(await f.read.removals()).toMatchObject([{ after: { paymentsInProgress: work.counts.payments, refundsInProgress: work.counts.refunds,
      eventsUnprocessed: work.counts.events } }]);
    // Nothing decides it while Stripe is gone, and no hourly job fails for it.
    f.later(60_000);
    await work.whileGone?.();
    const gone = await f.read.rows();
    expect({ ...gone, events: [] }).toEqual({ ...before, events: [] });
    f.stripe.fails = null;
    await f.connect();
    await work.settled();
  });

  it('and a working key, or Stripe not answering: refused, also with the second confirmation', async () => {
    const f = await connected(), { counts } = await prepare(f);
    for (const fails of [null, {}, { statusCode: 500 }, { statusCode: 429 }, { statusCode: 404 }]) {
      f.stripe.fails = fails;
      f.stripe.calls.length = 0;
      for (const leavePagesOpen of [false, true]) await refused(f, leavePagesOpen, reason(counts));
      // The key was only read with.
      expect(f.stripe.calls.every(call => call === 'GET /v1/payment_intents')).toBe(true);
    }
  });
});

describe('disconnecting a key that no longer works', () => {
  it('names open pages too, and covers settings that can’t be read', async () => {
    const f = await connected();
    const page = await f.invoice({ checkoutSessionId: 'cs_left_open', checkoutExpiresAt: new Date(f.clock.now().getTime() + hour) });
    await f.charged('open', { status: 'pending' });
    await db.forGym(f.gymId, tx => tx.update(gyms).set({ stripeConfig: 'unreadable' }).where(eq(gyms.id, f.gymId)));
    f.stripe.calls.length = 0;
    await refused(f, false, named(payment, 1));
    await f.disconnect(true);
    expect(f.stripe.calls).toEqual([]);
    expect(await f.read.removals()).toMatchObject([{ after: { pagesLeftOpen: 1, paymentsInProgress: 1 } }]);
    expect(await f.read.invoice(page.id)).toMatchObject({ status: 'open', checkoutSessionId: null });
  });

  it('still needs billing off, and counts a refused permission as a refused key', async () => {
    const f = await connected();
    await f.charged('open', { status: 'pending' });
    f.stripe.fails = { statusCode: 403 };
    await db.forGym(f.gymId, tx => tx.update(gyms).set({ billingEnabled: true }).where(eq(gyms.id, f.gymId)));
    await refused(f, true, { stripe: ['billing_on'] });
    await db.forGym(f.gymId, tx => tx.update(gyms).set({ billingEnabled: false }).where(eq(gyms.id, f.gymId)));
    await f.disconnect(true);
    expect((await f.read.gym()).stripeConfig).toBeNull();
  });
});

describe('the upgrade catch-up before a disconnect', () => {
  /** A debit still settling on an invoice paid in cash, as an older release records it: in an audit row only. */
  async function olderDebit() {
    const f = await connected();
    await oldMarks(db.forGym, f.gymId);
    const bill = await f.invoice({ status: 'paid' });
    await factory('payments', f.gymId, { invoiceId: bill.id, method: 'cash' });
    await factory('auditEvents', f.gymId, { action: invoiceLateProcessing, targetType: 'invoice', targetId: bill.id,
      after: { paymentIntentId: 'pi_older', stripeTestSwitchId: null }, occurredAt: f.clock.now() });
    return f;
  }
  it('finds a debit an older release recorded only in an audit row', async () => {
    const f = await olderDebit();
    await refused(f, false, { restrictedKey: ['payments_in_progress'] });
  });
  it('answers unavailable and stays connected when a step fails', async () => {
    const f = await olderDebit(), before = await f.read.gym();
    f.stripe.calls.length = 0;
    await withFailingStep(paymentIntentsCatchup, async () => {
      for (const leavePagesOpen of [false, true])
        await expect(f.disconnect(leavePagesOpen)).rejects.toMatchObject({ code: 'unavailable', details: { stripe: ['catchup_failed'] } });
    });
    expect(await f.read.gym()).toEqual(before);
    expect(f.stripe.calls).toEqual([]);
  });
});

describe('a staff refund racing the disconnect', () => {
  const request = (bill: { amountCents: number; currency: string }) => ({ amountCents: bill.amountCents, currency: bill.currency, reason: 'Returned item' });
  /** Disconnects, with a key Stripe refuses, between the refund's reservation and its send. */
  function disconnectFirst(f: Connected) {
    const reserve = f.transitions.refund.bind(f.transitions);
    vi.spyOn(f.transitions, 'refund').mockImplementationOnce(async (context, input) => {
      const reserved = await reserve(context, input);
      f.stripe.fails = { statusCode: 401 };
      await f.disconnect(true);
      return reserved;
    });
  }
  it('is refused as disconnected, with its unsent reservation released', async () => {
    const f = await connected(), { bill, payment: row } = await f.paid(), service = createPaymentService({ ...f.billing, paymentsFor: f.paymentsFor, runner: f.runner });
    const send = vi.spyOn(f.provider, 'refund');
    disconnectFirst(f);
    await expect(service.refund(f.context, row.id, request(bill))).rejects.toMatchObject({ code: 'conflict', details: { reason: ['stripe_disconnected'] } });
    expect(send).not.toHaveBeenCalled();
    expect(await f.read.refunds()).toMatchObject([{ status: 'failed', processorId: null }]);
  });
  it('leaves a refund sent before as it is, since Stripe may have made it', async () => {
    const f = await connected(), { bill, payment: row } = await f.paid(), service = createPaymentService({ ...f.billing, paymentsFor: f.paymentsFor, runner: f.runner });
    const send = vi.spyOn(f.provider, 'refund').mockRejectedValueOnce(new Error('No answer'));
    await expect(service.refund(f.context, row.id, request(bill))).rejects.toThrow('No answer');
    disconnectFirst(f);
    await expect(service.refund(f.context, row.id, request(bill))).rejects.toMatchObject({ details: { reason: ['stripe_disconnected'] } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(await f.read.refunds()).toMatchObject([{ status: 'pending', processorId: null }]);
  });
});
