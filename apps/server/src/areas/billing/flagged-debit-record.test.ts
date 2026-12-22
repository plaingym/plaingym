// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, billingTransitionEffects, invoices, paymentAttempts, payments, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { type StaffRole } from '@plaingym/shared';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { createApp } from '../../app.js';
import { TestClock } from '../../core/clock.js';
import type { Principal } from '../../core/context.js';
import { setLogSink } from '../../core/log.js';
import type { ChargeOutcome, Payments } from '../../infra/payments/index.js';
import { authorize } from '../staff/auth.permissions.js';
import { createCheckoutDebitReviewProvider } from './alerts/checkout-debits.js';
import { createPaymentService } from './payments.js';
import { createPaymentRoutes } from './payments.routes.js';
import { checkoutReviewAction } from './runner/reconciliation.js';
import { invoiceProcessing } from './transitions/bank.js';
import { createInvoiceTransitions, flaggedDebitRecorded } from './transitions/index.js';

const db = useTestDatabase(), factory = createFactories(db), origin = 'https://gym.example.test';
type Answer = ChargeOutcome | Error;
const settledAt = new Date('2026-11-19T15:30:00Z');

/**
 * A processing invoice whose latest Checkout debit `pi_1` the sweep flagged (for a customer mismatch unless `reason`
 * says otherwise). Stripe answers, by default, that `pi_1` succeeded for customer `cus_payer`; the household's is `cus_1`.
 */
async function fixture(options: { reason?: string; findingFor?: string } = {}) {
  const gymId = uuidv7(), clock = new TestClock('2026-11-20T12:00:00Z');
  await factory('gyms', gymId, { currency: 'USD', billingEnabled: true });
  const user = await factory('authUser', gymId), home = await factory('households', gymId, { stripeCustomerId: 'cus_1' });
  const bill = await factory('invoices', gymId, { householdId: home.id, number: 7, status: 'open', currency: 'USD', amountCents: 2500 });
  const system = { gymId, actor: { kind: 'system' as const } };
  const context = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  const transitions = createInvoiceTransitions({ scope: db.forGym, clock });
  await transitions.paymentProcessing(system, { invoiceId: bill.id, paymentIntentId: 'pi_1' });
  await db.forGym(gymId, tx => tx.update(invoices).set({ checkoutSessionId: 'cs_1', checkoutExpiresAt: clock.now() }).where(eq(invoices.id, bill.id)));
  await factory('auditEvents', gymId, { action: checkoutReviewAction, targetType: 'invoice', targetId: bill.id,
    after: { reason: options.reason ?? 'customer_mismatch', paymentIntentId: options.findingFor ?? 'pi_1' } });
  const identity = { id: 'pi_1', amount: 2500, currency: 'usd', customerId: 'cus_payer', paymentMethodType: 'us_bank_account' as const,
    latestChargeId: 'py_1', metadata: { gymId, invoiceId: bill.id } };
  const answers: Answer[] = [];
  const findCharge = vi.fn(async (): Promise<ChargeOutcome> => {
    assertNoTransaction('findCharge');
    const answer = answers.length > 1 ? answers.shift()! : answers[0] ?? { ...identity, status: 'succeeded', succeededAt: settledAt };
    if (answer instanceof Error) throw answer;
    return answer;
  });
  const provider = { findCharge } as unknown as Payments;
  const service = createPaymentService({ scope: db.forGym, clock, transitions, paymentsFor: async () => provider });
  const row = async () => (await db.forGym(gymId, tx => tx.select().from(invoices).where(eq(invoices.id, bill.id))))[0]!;
  const paid = () => db.forGym(gymId, tx => tx.select().from(payments).where(eq(payments.invoiceId, bill.id)));
  const audits = (action?: string) => db.forGym(gymId, tx => tx.select().from(auditEvents)
    .where(and(eq(auditEvents.gymId, gymId), action ? eq(auditEvents.action, action) : undefined)));
  const confirm = { paymentIntentId: 'pi_1', stripeCustomerId: 'cus_payer' };
  /** What a webhook for the settled debit passes the transitions, with its own payment ID. */
  const webhook = () => transitions.cardSucceeded(system, { invoiceId: bill.id, paymentId: uuidv7(), paymentIntentId: 'pi_1',
    chargeId: 'py_1', amountCents: 2500, currency: 'USD', paidAt: settledAt.toISOString(), method: 'bank_debit' });
  return { gymId, clock, user, home, bill, context, system, transitions, service, findCharge, answers, identity, row, paid, audits,
    confirm, webhook };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const refused = (reason: string, code = 'conflict') => ({ code, details: { reason: [reason] } });
const debit = { paymentIntentId: 'pi_1', amountCents: 2500, currency: 'USD', stripeCustomerId: 'cus_payer',
  householdCustomerId: 'cus_1', settledAt: settledAt.toISOString() };

describe("recording a settled Checkout bank debit flagged for its customer", () => {
  it("shows Stripe's payment on a check and records nothing", async () => {
    const f = await fixture();
    const before = (await f.audits()).length;
    expect(await f.service.recordFlaggedDebit(f.context, f.bill.id, {})).toEqual({ debit, invoice: null });
    expect(f.findCharge).toHaveBeenCalledExactlyOnceWith({ kind: 'charge', id: 'pi_1' }, { includeSuccessTime: true });
    expect((await f.row()).status).toBe('processing');
    expect(await f.paid()).toEqual([]);
    expect((await f.audits()).length).toBe(before);
  });

  it('records the payment once on confirm: invoice paid, one payment, one audit naming the accepted customer', async () => {
    const f = await fixture();
    const widget = createCheckoutDebitReviewProvider({ scope: db.forGym });
    const read = () => widget.read({ gymId: f.gymId, roles: ['owner'], clock: f.clock });
    expect(await read()).toHaveProperty('count', 1);
    const result = await f.service.recordFlaggedDebit(f.context, f.bill.id, { confirm: f.confirm });
    expect(result).toMatchObject({ debit, invoice: { id: f.bill.id, status: 'paid', paidAt: settledAt.toISOString() } });
    expect(await f.row()).toMatchObject({ status: 'paid', paidAt: settledAt });
    const recorded = await f.paid();
    expect(recorded).toEqual([expect.objectContaining({ method: 'bank_debit', amountCents: 2500, currency: 'USD',
      paymentIntentId: 'pi_1', chargeId: 'py_1', paidAt: settledAt })]);
    expect(await f.audits(flaggedDebitRecorded)).toEqual([expect.objectContaining({ actorKind: 'user', actorUserId: f.user.id,
      targetType: 'invoice', targetId: f.bill.id, after: { paymentId: recorded[0]!.id, paymentIntentId: 'pi_1', amountCents: 2500,
        currency: 'USD', reason: 'customer_mismatch', stripeCustomerId: 'cus_payer', householdCustomerId: 'cus_1' } })]);
    expect(await f.audits('billing.invoice.paid')).toHaveLength(1);
    expect(await f.audits('billing.payment.recorded')).toHaveLength(1);
    expect(await read()).toBeNull();
  });

  it.each([['the link its Checkout was started from', uuidv7(), true], ['no link when Stripe names none', undefined, false],
    ["no link when Stripe's is not an ID", 'link_1', false]] as const)('queues with the payment %s', async (_, linkId, kept) => {
    const f = await fixture();
    f.answers.push({ ...f.identity, metadata: { ...f.identity.metadata, ...(linkId ? { linkId } : {}) }, status: 'succeeded', succeededAt: settledAt });
    await f.service.recordFlaggedDebit(f.context, f.bill.id, { confirm: f.confirm });
    await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, { confirm: f.confirm })).rejects.toMatchObject(refused('already_paid'));
    const [payment] = await f.paid();
    const queued = await db.forGym(f.gymId, tx => tx.select().from(billingTransitionEffects).where(eq(billingTransitionEffects.kind, 'activate_memberships')));
    expect(queued.map(row => row.work)).toEqual([{ kind: 'activate_memberships', invoiceId: f.bill.id, paymentId: payment!.id, ...(kept ? { linkId } : {}) }]);
  });

  it('refuses the flagged debit once an earlier release started another, with no catch-up since', async () => {
    const f = await fixture();
    f.clock.advance(60_000);
    // What the earlier release left: its audit row only.
    await factory('auditEvents', f.gymId, { action: invoiceProcessing, targetType: 'invoice', targetId: f.bill.id, occurredAt: f.clock.now(),
      after: { status: 'processing', paymentIntentId: 'pi_2', sequence: 2 } });
    await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, { confirm: f.confirm })).rejects.toMatchObject(refused('debit_not_flagged'));
    expect(f.findCharge).not.toHaveBeenCalled();
    expect(await f.paid()).toEqual([]);
  });

  it('records nothing more on a repeat or a late webhook', async () => {
    const f = await fixture();
    await f.service.recordFlaggedDebit(f.context, f.bill.id, { confirm: f.confirm });
    await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, { confirm: f.confirm })).rejects.toMatchObject(refused('already_paid'));
    expect(await f.webhook()).toMatchObject({ outcome: 'ignored' });
    expect(await f.transitions.recordFlaggedDebit(f.context, { invoiceId: f.bill.id, paymentId: uuidv7(), paymentIntentId: 'pi_1',
      chargeId: 'py_1', amountCents: 2500, currency: 'USD', paidAt: settledAt.toISOString(), method: 'bank_debit',
      stripeCustomerId: 'cus_payer' })).toMatchObject({ outcome: 'ignored' });
    expect(await f.paid()).toHaveLength(1);
    expect(await f.audits(flaggedDebitRecorded)).toHaveLength(1);
    expect(await f.audits('billing.invoice.paid')).toHaveLength(1);
  });

  it('records nothing when the webhook records the debit while Stripe is read', async () => {
    const f = await fixture();
    f.findCharge.mockImplementationOnce(async () => {
      await f.webhook();
      return { ...f.identity, status: 'succeeded', succeededAt: settledAt };
    });
    await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, { confirm: f.confirm })).rejects.toMatchObject(refused('already_paid'));
    expect(await f.paid()).toHaveLength(1);
    expect(await f.audits(flaggedDebitRecorded)).toEqual([]);
    expect((await f.row()).status).toBe('paid');
  });

  it('records two concurrent confirms once', async () => {
    const f = await fixture();
    const settled = await Promise.allSettled([0, 1].map(() => f.service.recordFlaggedDebit(f.context, f.bill.id, { confirm: f.confirm })));
    expect(settled.filter(item => item.status === 'fulfilled')).toHaveLength(1);
    expect((settled.find(item => item.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject(refused('already_paid'));
    expect(await f.paid()).toHaveLength(1);
    expect(await f.audits(flaggedDebitRecorded)).toHaveLength(1);
  });

  it("refuses an amount or currency other than the invoice's, and a debit not settled", async () => {
    const f = await fixture();
    const cases: [Answer, ReturnType<typeof refused>][] = [
      [{ ...f.identity, amount: 2400, status: 'succeeded', succeededAt: settledAt }, refused('debit_amount_mismatch')],
      [{ ...f.identity, currency: 'cad', status: 'succeeded', succeededAt: settledAt }, refused('debit_amount_mismatch')],
      [{ ...f.identity, status: 'processing' }, refused('debit_processing')],
      [{ ...f.identity, status: 'pending' }, refused('debit_open')],
      [{ ...f.identity, status: 'action_required', code: 'authentication_required' }, refused('debit_open')],
      [{ ...f.identity, status: 'failed', code: 'canceled' }, refused('debit_failed')],
      [{ ...f.identity, status: 'succeeded', succeededAt: settledAt, metadata: { gymId: f.gymId, invoiceId: uuidv7() } }, refused('debit_mismatch')],
      [{ ...f.identity, status: 'succeeded', succeededAt: settledAt, metadata: { gymId: uuidv7(), invoiceId: f.bill.id } }, refused('debit_mismatch')],
      [{ ...f.identity, customerId: '', status: 'succeeded', succeededAt: settledAt }, refused('debit_mismatch')],
      [{ status: 'unknown', reference: { kind: 'charge', id: 'pi_1' } }, refused('debit_unknown')],
      [{ ...f.identity, status: 'succeeded' }, refused('payments_unavailable', 'unavailable')],
      [Object.assign(new Error('Stripe timed out'), { type: 'StripeConnectionError' }), refused('payments_unavailable', 'unavailable')],
    ];
    const before = (await f.audits()).length;
    for (const [answer, expected] of cases) {
      f.answers.splice(0, f.answers.length, answer);
      for (const body of [{}, { confirm: f.confirm }])
        await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, body)).rejects.toMatchObject(expected);
    }
    expect((await f.row()).status).toBe('processing');
    expect(await f.paid()).toEqual([]);
    expect((await f.audits()).length).toBe(before);
  });

  it('refuses a confirm naming another debit or customer than Stripe reports', async () => {
    const f = await fixture();
    for (const confirm of [{ ...f.confirm, stripeCustomerId: 'cus_1' }, { ...f.confirm, paymentIntentId: 'pi_0' }])
      await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, { confirm })).rejects.toMatchObject(refused('debit_changed'));
    expect(await f.paid()).toEqual([]);
    expect((await f.row()).status).toBe('processing');
  });

  it('refuses without calling Stripe a debit not flagged for a customer mismatch, or an invoice not processing', async () => {
    for (const options of [{ reason: 'pending' }, { reason: 'attempt_resolved' }, { findingFor: 'pi_0' }]) {
      const f = await fixture(options);
      await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, {})).rejects.toMatchObject(refused('debit_not_flagged'));
      expect(f.findCharge).not.toHaveBeenCalled();
    }
    const f = await fixture();
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'open' }).where(eq(invoices.id, f.bill.id)));
    await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, {})).rejects.toMatchObject(refused('not_processing'));
    expect(f.findCharge).not.toHaveBeenCalled();
  });

  it('refuses when a new bank debit started while Stripe was read', async () => {
    const f = await fixture();
    f.findCharge.mockImplementationOnce(async () => {
      await f.transitions.processingFailed(f.system, { invoiceId: f.bill.id, paymentIntentId: 'pi_1', code: 'canceled' });
      await f.transitions.paymentProcessing(f.system, { invoiceId: f.bill.id, paymentIntentId: 'pi_2' });
      return { ...f.identity, status: 'succeeded', succeededAt: settledAt };
    });
    await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, { confirm: f.confirm })).rejects.toMatchObject(refused('debit_not_flagged'));
    expect(await f.paid()).toEqual([]);
    expect(await f.audits(flaggedDebitRecorded)).toEqual([]);
  });

  const runnerAttempt = (f: Fixture, values: { status?: string; declineCode?: string; invoiceId?: string } = {}) =>
    factory('paymentAttempts', f.gymId, { invoiceId: f.bill.id, paymentIntentId: 'pi_1', amountCents: 2500, currency: 'USD',
      ...(values.status === 'processing' ? { processingAt: f.clock.now() } : {}), ...values });

  it.each([
    ['failed', null], ['canceled', 'intent_canceled'], ['abandoned before its confirm', 'confirm_abandoned'],
  ])('offers and records once a mismatched debit whose charge-runner attempt ended as %s', async (_, declineCode) => {
    const f = await fixture();
    const attempt = await runnerAttempt(f, { status: 'failed', ...(declineCode ? { declineCode } : {}) });
    const attemptNow = async () => (await db.forGym(f.gymId, tx => tx.select().from(paymentAttempts)
      .where(eq(paymentAttempts.id, attempt.id))))[0]!;
    expect(await f.service.getInvoice(f.gymId, f.bill.id)).toMatchObject({ debitFlagged: true, debitMismatch: true });
    expect(await f.service.recordFlaggedDebit(f.context, f.bill.id, {})).toEqual({ debit, invoice: null });
    expect(await f.service.recordFlaggedDebit(f.context, f.bill.id, { confirm: f.confirm }))
      .toMatchObject({ invoice: { id: f.bill.id, status: 'paid' } });
    expect(await attemptNow()).toMatchObject({ status: 'succeeded', declineCode: null });
    // The webhook for the settled debit, replayed: it names the attempt it finds on the intent.
    for (let replay = 0; replay < 2; replay++)
      expect(await f.transitions.cardSucceeded(f.system, { invoiceId: f.bill.id, attemptId: attempt.id, paymentId: uuidv7(),
        paymentIntentId: 'pi_1', chargeId: 'py_1', amountCents: 2500, currency: 'USD', paidAt: settledAt.toISOString(),
        method: 'bank_debit' })).toMatchObject({ outcome: 'ignored' });
    expect(await f.paid()).toHaveLength(1);
    expect(await f.audits(flaggedDebitRecorded)).toHaveLength(1);
    expect(await f.audits('billing.invoice.paid')).toHaveLength(1);
    expect((await f.row()).status).toBe('paid');
  });

  const stillHandled = { ...refused('debit_not_flagged'), message: expect.stringContaining('billing run is still handling it') };

  it.each(['pending', 'processing', 'succeeded', 'requires_action'])(
    "neither offers nor checks a mismatched debit with a %s charge-runner attempt: it is the runner's", async status => {
      const f = await fixture();
      await runnerAttempt(f, { status });
      expect(await f.service.getInvoice(f.gymId, f.bill.id)).toMatchObject({ debitFlagged: true, debitMismatch: false });
      for (const body of [{}, { confirm: f.confirm }])
        await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, body)).rejects.toMatchObject(stillHandled);
      expect(f.findCharge).not.toHaveBeenCalled();
      expect(await f.paid()).toEqual([]);
      expect((await f.row()).status).toBe('processing');
    });

  it("doesn't offer a debit whose failed attempt is another invoice's", async () => {
    const f = await fixture();
    const other = await factory('invoices', f.gymId, { householdId: f.home.id, number: 8, status: 'open', currency: 'USD', amountCents: 2500 });
    await runnerAttempt(f, { status: 'failed', invoiceId: other.id });
    expect(await f.service.getInvoice(f.gymId, f.bill.id)).toMatchObject({ debitFlagged: true, debitMismatch: false });
    await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, {})).rejects.toMatchObject(refused('debit_not_flagged'));
  });

  it('records nothing when the debit gains a charge-runner attempt while Stripe is read', async () => {
    const f = await fixture();
    f.findCharge.mockImplementationOnce(async () => {
      await runnerAttempt(f);
      return { ...f.identity, status: 'succeeded', succeededAt: settledAt };
    });
    await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, { confirm: f.confirm })).rejects.toMatchObject(refused('debit_not_flagged'));
    expect(await f.paid()).toEqual([]);
    expect(await f.audits(flaggedDebitRecorded)).toEqual([]);
    expect((await f.row()).status).toBe('processing');
  });

  it('logs a debit Stripe refuses to read under the flagged-debit event', async () => {
    const f = await fixture();
    f.answers.push(Object.assign(new Error('Invalid API key'), { type: 'StripeAuthenticationError', statusCode: 401 }));
    const lines: string[] = [], previous = setLogSink(line => { lines.push(line); });
    try {
      await expect(f.service.recordFlaggedDebit(f.context, f.bill.id, {})).rejects.toMatchObject(refused('debit_unreadable'));
    } finally { setLogSink(previous); }
    expect(lines.map(line => (JSON.parse(line) as { event: string }).event)).toEqual(['billing.flagged_debit.unreadable']);
  });
});

describe('record-flagged-debit route', () => {
  function app(f: Fixture, principal: Principal) {
    return createApp({ clock: f.clock, origin, authorize, contributions: { routes: createPaymentRoutes(f.service) },
      resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
      session: async (c, next) => { c.set('context', { ...c.get('context'), principal }); await next(); },
    });
  }
  const staff = (f: Fixture, role: StaffRole): Principal => ({ kind: 'staff', gymId: f.gymId, userId: f.user.id, roles: [role] });
  const post = (f: Fixture, principal: Principal, invoiceId: string, body: unknown = { confirm: f.confirm }) => app(f, principal).request(
    `${origin}/api/billing/invoices/${invoiceId}/record-flagged-debit`,
    { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });

  it('lets an owner check the debit, then record it', async () => {
    const f = await fixture();
    const check = await post(f, staff(f, 'owner'), f.bill.id, {});
    expect(check.status, await check.clone().text()).toBe(200);
    expect(await check.json()).toEqual({ data: { debit, invoice: null } });
    const response = await post(f, staff(f, 'owner'), f.bill.id);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ data: { debit, invoice: { id: f.bill.id, status: 'paid' } } });
  });

  it.each(['admin', 'coach', 'front_desk'] as const)('refuses an %s', async role => {
    const f = await fixture();
    for (const body of [{}, { confirm: f.confirm }]) expect((await post(f, staff(f, role), f.bill.id, body)).status).toBe(403);
    expect(f.findCharge).not.toHaveBeenCalled();
    expect((await f.row()).status).toBe('processing');
    expect(await f.paid()).toEqual([]);
  });

  it("answers 404 for another gym's invoice and leaves it processing", async () => {
    const f = await fixture(), other = await fixture();
    expect((await post(f, staff(f, 'owner'), other.bill.id)).status).toBe(404);
    expect((await other.row()).status).toBe('processing');
    expect(other.findCharge).not.toHaveBeenCalled();
    expect(await other.paid()).toEqual([]);
  });

  it('answers a refusal with its reason', async () => {
    const f = await fixture();
    f.answers.push({ ...f.identity, amount: 2400, status: 'succeeded', succeededAt: settledAt });
    const response = await post(f, staff(f, 'owner'), f.bill.id);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { details: { reason: ['debit_amount_mismatch'] } } });
  });
});
