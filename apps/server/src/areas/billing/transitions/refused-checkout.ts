// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { households, invoicePaymentIntents, invoices, paymentAttempts, payments, uuidv7, type forGym, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import type { MutationContext } from '../../../core/interfaces/common.js';
import type { CardSuccess, InvoiceTransitionResult } from '../../../core/interfaces/invoice-transitions.js';
import type { ChargeOutcome, CheckoutSession, Dispute, Refund } from '../../../infra/payments/index.js';
import { holdGymSettings } from '../../settings/settings.js';
import { isTerminalDispute } from '../dispute-records.js';
import { excessCents, excessRefunds, refusedPayment, reviewDisputes, reviewEnd, reviewState, type CheckoutMismatch, type RefusedCheckout }
  from '../refused-checkout.js';
import { attachDispute, settleReversals } from './disputes.js';
import { audit, effect, lockInvoice, result, type InvoiceRow } from './store.js';

export const checkoutRefused = 'billing.checkout.refused';
export const checkoutRefusedEnded = 'billing.checkout.refused_ended';
export const checkoutRefusedRefunded = 'billing.checkout.refused_refunded';
export const checkoutRefusedDisputed = 'billing.checkout.refused_disputed';
export const checkoutRefusedRecorded = 'billing.checkout.refused_recorded';
export const checkoutRefusedReleased = 'billing.checkout.refused_released';

type KnownOutcome = Exclude<ChargeOutcome, { status: 'unknown' }>;
/** A completed payment Checkout with its payment, or the payment alone, which only an existing review answers. */
export interface CheckoutRefusal { session?: CheckoutSession; outcome: KnownOutcome }
/**
 * `matches`: nothing to review, so the caller records the payment as usual. `open`: it waits for staff. `settled`: staff
 * already decided, so nothing is recorded. `failed`: Stripe took no money, and the invoice can be collected again.
 */
export interface CheckoutRefusalResult { status: 'matches' | 'open' | 'settled' | 'failed'; invoiceId?: string }
/**
 * Staff record the invoice as paid for its own amount with a payment the caller has just read from Stripe as succeeded and
 * not refunded below that amount. `seen` is what the review said of its refunds and disputes before Stripe was asked: one
 * reported since ends it. `disputes` are all it keeps, as Stripe has them now, and go on the invoice with the payment.
 * `refunds` are the payment's refunds in Stripe: the review keeps those that gave back what Stripe took over the invoice's
 * amount (`excessRefunds`), since no other row says so.
 */
export interface CheckoutRecord extends Pick<CardSuccess, 'invoiceId' | 'paymentId' | 'chargeId' | 'paidAt' | 'method'> {
  paymentIntentId: string; stripeCustomerId: string; reported: { amountCents: number; currency: string };
  seen: Pick<RefusedCheckout, 'refundReportedAt' | 'disputeId' | 'disputeStatus' | 'otherDisputes'>; disputes: readonly Dispute[];
  refunds: readonly Refund[];
}
export interface CheckoutRelease { invoiceId: string; paymentIntentId: string }
export interface CheckoutDispute { paymentIntentId: string; dispute: Pick<Dispute, 'id' | 'status'> }
export interface CheckoutReviewTransitions {
  /** Decides, under the invoice's lock, whether a completed Checkout's payment can be recorded, and stores its review when it can't. */
  refuseCheckout(context: MutationContext, request: CheckoutRefusal): Promise<CheckoutRefusalResult>;
  recordRefusedCheckout(context: MutationContext, request: CheckoutRecord): Promise<InvoiceTransitionResult>;
  releaseRefusedCheckout(context: MutationContext, request: CheckoutRelease): Promise<InvoiceTransitionResult>;
  /** Keeps a dispute of a reviewed payment on its review (`reviewDispute`). */
  disputeRefusedCheckout(context: MutationContext, request: CheckoutDispute): ReturnType<typeof reviewDispute>;
}

/** The invoice a completed Checkout belongs to: the one that stores its session, else the one the session or its payment names. */
async function checkoutInvoice(tx: Transaction, { session, outcome }: { session: CheckoutSession; outcome: KnownOutcome }) {
  const [storing] = await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.checkoutSessionId, session.id));
  if (storing) return storing.id;
  for (const named of [session.metadata.invoiceId, outcome.metadata.invoiceId]) {
    const id = idSchema.safeParse(named);
    if (!id.success) continue;
    const [row] = await tx.select({ id: invoices.id, status: invoices.status }).from(invoices).where(eq(invoices.id, id.data));
    if (row && row.status !== 'draft') return row.id;
  }
  return undefined;
}

/** Caller holds the invoice. What keeps this payment from being recorded on it, or null when it matches. */
async function mismatch(tx: Transaction, invoice: InvoiceRow, { session, outcome }: CheckoutRefusal, paidInvoiceId: string | undefined):
  Promise<CheckoutMismatch | null> {
  const [attempt] = await tx.select({ id: paymentAttempts.id, invoiceId: paymentAttempts.invoiceId }).from(paymentAttempts)
    .where(eq(paymentAttempts.paymentIntentId, outcome.id));
  const named = [outcome.metadata.invoiceId, ...(session ? [session.metadata.invoiceId] : []), ...(attempt ? [attempt.invoiceId] : []),
    ...(paidInvoiceId ? [paidInvoiceId] : [])];
  if (named.some(id => id !== invoice.id) || outcome.metadata.attemptId && outcome.metadata.attemptId !== attempt?.id) return 'invoice';
  const [home] = await tx.select({ customerId: households.stripeCustomerId }).from(households).where(eq(households.id, invoice.householdId));
  if ([outcome.customerId, ...(session ? [session.customerId] : [])].some(id => !id || id !== home?.customerId)) return 'customer';
  if (outcome.currency.toUpperCase() !== invoice.currency) return 'currency';
  if (outcome.amount !== invoice.amountCents) return 'amount';
  // A completed page with a payment Stripe neither finished nor is settling: a bank account waiting for its test
  // deposits, for one. A failed payment is final, so it isn't one of these.
  const settling = outcome.status === 'processing' && (!session || session.paymentStatus === 'unpaid');
  return outcome.status === 'succeeded' || outcome.status === 'failed' || settling ? null : 'unresolved';
}

/**
 * The review of a completed Checkout whose payment can't be recorded (`../refused-checkout.ts`). Each transition locks the
 * gym's settings, then the invoice, as `paymentProcessing` does, and reads the review again under that lock, so a replayed
 * or late report never records, notifies or attaches a payment twice, also after staff settled it. `pay` records within
 * the caller's transaction.
 */
export function createCheckoutReviews(scope: typeof forGym, clock: Clock,
  pay: (context: MutationContext, request: CardSuccess, tx: Transaction) => Promise<InvoiceTransitionResult>): CheckoutReviewTransitions {
  const end = (tx: Transaction, id: string, resolvedCode: string, change: Partial<typeof invoicePaymentIntents.$inferInsert> = {}) =>
    tx.update(invoicePaymentIntents).set({ ...change, resolvedAt: clock.now(), resolvedCode }).where(eq(invoicePaymentIntents.id, id));
  const letGo = (tx: Transaction, invoice: InvoiceRow) =>
    tx.update(invoices).set({ checkoutSessionId: null, checkoutExpiresAt: null }).where(eq(invoices.id, invoice.id));
  const describe = (row: Pick<RefusedCheckout, 'paymentIntentId' | 'checkoutSessionId' | 'mismatch' | 'reportedAmountCents' | 'reportedCurrency'>) => ({
    paymentIntentId: row.paymentIntentId, checkoutSessionId: row.checkoutSessionId, mismatch: row.mismatch,
    reportedAmountCents: row.reportedAmountCents, reportedCurrency: row.reportedCurrency });
  return {
    async refuseCheckout(context, { session, outcome }) {
      const { gymId } = context;
      // Another gym's object is never this gym's to review: the caller refuses it.
      if (outcome.metadata.gymId !== gymId || session && (session.metadata.gymId !== gymId || session.mode !== 'payment'
        || session.status !== 'complete')) return { status: 'matches' };
      return scope(gymId, async (tx): Promise<CheckoutRefusalResult> => {
        const known = await refusedPayment(tx, outcome.id);
        const target = known?.invoiceId ?? (session ? await checkoutInvoice(tx, { session, outcome }) : undefined);
        if (!target) return { status: 'matches' };
        await holdGymSettings(tx, gymId);
        const invoice = await lockInvoice(tx, target), row = await refusedPayment(tx, outcome.id), state = reviewState(row);
        const answer = (status: CheckoutRefusalResult['status']) => ({ status, invoiceId: invoice.id });
        if (state === 'settled') return answer('settled');
        if (!session && state !== 'open') return answer('matches');
        const [payment] = await tx.select({ invoiceId: payments.invoiceId }).from(payments).where(or(eq(payments.paymentIntentId, outcome.id),
          ...(outcome.latestChargeId ? [eq(payments.chargeId, outcome.latestChargeId)] : [])));
        // Already recorded on this invoice, or a bank debit the invoice already waits for, which has its own review.
        if (payment?.invoiceId === invoice.id) return answer('matches');
        if (!row && (await tx.select({ id: invoicePaymentIntents.id }).from(invoicePaymentIntents).where(and(
          eq(invoicePaymentIntents.invoiceId, invoice.id), eq(invoicePaymentIntents.paymentIntentId, outcome.id),
          inArray(invoicePaymentIntents.kind, ['processing', 'late']))).limit(1)).length) return answer('matches');
        const found = state === 'open' && row!.mismatch !== 'unresolved' ? row!.mismatch
          : await mismatch(tx, invoice, { ...(session ? { session } : {}), outcome }, payment?.invoiceId);
        if (outcome.status === 'failed') {
          // A failure on a page the invoice no longer stores must not end the one it does.
          const replaced = !!session && invoice.checkoutSessionId !== null && invoice.checkoutSessionId !== session.id;
          if (!found && state !== 'open' && !replaced) return answer('matches');
          // No money was taken, so staff have nothing to settle: the invoice can be collected again.
          const sessionId = row?.checkoutSessionId ?? session?.id, storing = !!sessionId && invoice.checkoutSessionId === sessionId;
          if (storing) await letGo(tx, invoice);
          if (state === 'open') await end(tx, row!.id, reviewEnd.failed);
          if (storing || state === 'open') await audit(tx, context, clock, checkoutRefusedEnded, 'invoice', invoice.id,
            { paymentIntentId: outcome.id, checkoutSessionId: sessionId, outcome: reviewEnd.failed, code: outcome.code });
          return answer('failed');
        }
        // Only a payment Stripe hadn't finished can come to match; `pay` or `paymentProcessing` then ends its review.
        if (!found) return answer('matches');
        const reported = { mismatch: found, reportedAmountCents: outcome.amount, reportedCurrency: outcome.currency.toUpperCase() };
        if (state === 'open') {
          if (row!.mismatch === found) return answer('open');
          await tx.update(invoicePaymentIntents).set(reported).where(eq(invoicePaymentIntents.id, row!.id));
          await audit(tx, context, clock, checkoutRefused, 'invoice', invoice.id, describe({ ...row!, ...reported }), describe(row!));
          return answer('open');
        }
        const values = { ...reported, checkoutSessionId: session!.id, recordedAt: clock.now() };
        const [stored] = row
          ? await tx.update(invoicePaymentIntents).set({ ...values, resolvedAt: null, resolvedCode: null, refundReportedAt: null,
            disputeId: null, disputeStatus: null, otherDisputes: null })
            .where(eq(invoicePaymentIntents.id, row.id)).returning({ id: invoicePaymentIntents.id })
          : await tx.insert(invoicePaymentIntents).values({ ...values, id: uuidv7(), gymId, invoiceId: invoice.id, kind: 'review',
            reviewReason: 'checkout_refused', paymentIntentId: outcome.id }).onConflictDoNothing().returning({ id: invoicePaymentIntents.id });
        // The session stays on the invoice: an earlier release running against this database also refuses to charge it.
        if (stored) {
          await audit(tx, context, clock, checkoutRefused, 'invoice', invoice.id, describe({ ...values, paymentIntentId: outcome.id }));
          await effect(tx, context, clock, { kind: 'staff_notice', notice: 'checkout_refused', invoiceId: invoice.id, paymentIntentId: outcome.id });
        }
        return answer('open');
      });
    },
    // Staff accepted the payment for the invoice. A report or a colleague that settled it first, a refund or dispute
    // reported since Stripe was read, or an invoice that moved meanwhile leaves everything as it is.
    async recordRefusedCheckout(context, request) {
      return scope(context.gymId, async tx => {
        await holdGymSettings(tx, context.gymId);
        const invoice = await lockInvoice(tx, request.invoiceId), row = await refusedPayment(tx, request.paymentIntentId);
        const { seen } = request;
        if (!row || row.invoiceId !== invoice.id || reviewState(row) !== 'open'
          || (row.refundReportedAt?.getTime() ?? null) !== (seen.refundReportedAt?.getTime() ?? null)
          || JSON.stringify(reviewDisputes(row)) !== JSON.stringify(reviewDisputes(seen))
          || !['open', 'past_due'].includes(invoice.status)) return result('ignored', invoice);
        const { paymentId, chargeId, paymentIntentId, paidAt, method, stripeCustomerId, reported, disputes } = request;
        const paid = await pay(context, { invoiceId: invoice.id, paymentId, paymentIntentId, chargeId, paidAt, method,
          amountCents: invoice.amountCents, currency: invoice.currency as CardSuccess['currency'] }, tx);
        if (paid.outcome !== 'applied') return paid;
        const now = { reportedAmountCents: reported.amountCents, reportedCurrency: reported.currency };
        // A refund reported while it waited failed, or gave back only what Stripe took over the invoice's amount.
        const returned = excessCents(invoice, now) > 0 ? excessRefunds(request.refunds) : null;
        await end(tx, row.id, reviewEnd.recorded, { ...now, refundReportedAt: null, excessRefunds: returned });
        // After the review, which says how much Stripe took and gave back: a dispute already lost reverses no more than that
        // leaves. The owner's alerts come from the hourly dispute scan. Each one changes which dispute the invoice names, so
        // the invoice is read again.
        for (const dispute of disputes) await attachDispute(tx, context, clock, await lockInvoice(tx, invoice.id),
          { id: paymentId, amountCents: invoice.amountCents, currency: invoice.currency, paymentIntentId }, dispute);
        await audit(tx, context, clock, checkoutRefusedRecorded, 'invoice', invoice.id, { ...describe({ ...row, ...now }), paymentId,
          amountCents: invoice.amountCents, currency: invoice.currency, stripeCustomerId,
          ...(returned ? { refundedCents: returned.reduce((sum, refund) => sum + refund.amountCents, 0) } : {}) });
        return paid;
      });
    },
    // Staff let go of the Checkout: whatever Stripe reports of this payment later, nothing is recorded or collected with it.
    async releaseRefusedCheckout(context, request) {
      return scope(context.gymId, async tx => {
        await holdGymSettings(tx, context.gymId);
        const invoice = await lockInvoice(tx, request.invoiceId), row = await refusedPayment(tx, request.paymentIntentId);
        if (!row || row.invoiceId !== invoice.id || reviewState(row) !== 'open') return result('ignored', invoice);
        // A newer page the invoice stores isn't this Checkout's, so it stays.
        const storing = invoice.checkoutSessionId === row.checkoutSessionId;
        if (storing) await letGo(tx, invoice);
        await end(tx, row.id, reviewEnd.released);
        await audit(tx, context, clock, checkoutRefusedReleased, 'invoice', invoice.id, { ...describe(row), sessionCleared: storing });
        return result('applied', invoice);
      });
    },
    disputeRefusedCheckout: (context, { paymentIntentId, dispute }) => reviewDispute(scope, clock, context, paymentIntentId, dispute),
  };
}
/**
 * Caller holds the invoice. Whether a payment or debit of this intent is already decided by its review, so nothing may
 * record it but the staff action. A review of a payment Stripe hadn't finished lets its normal report through, and
 * `endMatchedReview` then ends it.
 */
export async function heldByReview(tx: Transaction, paymentIntentId: string): Promise<boolean> {
  const row = await refusedPayment(tx, paymentIntentId), state = reviewState(row);
  return state === 'settled' || state === 'open' && row!.mismatch !== 'unresolved';
}
/**
 * A refund Stripe reports of a reviewed payment: marks one waiting for staff, and answers how its review stands, or null
 * without one. `stripe_only` is a payment staff recorded from another currency: its refunds don't map to the invoice's
 * amounts, so none is recorded, and it is marked only while Stripe's succeeded refunds (`refundedCents`) return all it
 * took. The mark says whether a lost dispute took anything, so its reversal is settled again with it; a notice that
 * queues goes out with the hourly publish. `before` is the mark read before Stripe was: another report that changed it
 * since then read Stripe later.
 */
export async function reviewRefund(scope: typeof forGym, clock: Clock, context: MutationContext, paymentIntentId: string,
  { before, refundedCents }: { before: Date | null; refundedCents: number }): Promise<'open' | 'recorded' | 'stripe_only' | 'released' | null> {
  return scope(context.gymId, async tx => {
    const known = await refusedPayment(tx, paymentIntentId);
    if (!known) return null;
    await holdGymSettings(tx, context.gymId);
    const invoice = await lockInvoice(tx, known.invoiceId), row = (await refusedPayment(tx, paymentIntentId))!, state = reviewState(row);
    if (state === null) return null;
    if (state === 'settled' && row.resolvedCode !== reviewEnd.recorded) return 'released';
    if (state === 'settled' && row.reportedCurrency === invoice.currency) return 'recorded';
    const mark = (refundReportedAt: Date | null) =>
      tx.update(invoicePaymentIntents).set({ refundReportedAt }).where(eq(invoicePaymentIntents.id, row.id));
    if (state === 'open') {
      // Any report: staff who read Stripe before it must read again before they record the payment.
      await mark(clock.now());
      if (!row.refundReportedAt) await audit(tx, context, clock, checkoutRefusedRefunded, 'invoice', invoice.id, { paymentIntentId, refundedCents });
      return 'open';
    }
    const refunded = refundedCents >= row.reportedAmountCents;
    if (refunded !== !!row.refundReportedAt && (row.refundReportedAt?.getTime() ?? null) === (before?.getTime() ?? null)) {
      await mark(refunded ? clock.now() : null);
      await audit(tx, context, clock, checkoutRefusedRefunded, 'invoice', invoice.id, { paymentIntentId, refundedCents, refunded });
      const [payment] = await tx.select({ id: payments.id }).from(payments).where(eq(payments.paymentIntentId, paymentIntentId));
      if (payment) await settleReversals(tx, context, clock, invoice.id, payment.id);
    }
    return 'stripe_only';
  });
}
/**
 * A dispute Stripe reports of a reviewed payment, and how its review stands, or null without one. Until staff record the
 * payment it has no invoice to be on, however long they take, so the review keeps its latest status for then
 * (`recordRefusedCheckout`), also after they let go. Staff are told once of each open one, since Stripe wants an answer by
 * a date. A final status never reopens, and one of a test payment a switch to live cleared isn't kept.
 *
 * The review names the first dispute, which is all an earlier release knows of, and lists any others beside it.
 */
export async function reviewDispute(scope: typeof forGym, clock: Clock, context: MutationContext, paymentIntentId: string,
  value: Pick<Dispute, 'id' | 'status'>): Promise<'kept' | 'recorded' | null> {
  return scope(context.gymId, async tx => {
    const known = await refusedPayment(tx, paymentIntentId);
    if (!known) return null;
    await holdGymSettings(tx, context.gymId);
    const invoice = await lockInvoice(tx, known.invoiceId), row = (await refusedPayment(tx, paymentIntentId))!;
    if (reviewState(row) === null) return null;
    if (row.resolvedCode === reviewEnd.recorded) return 'recorded';
    if (row.resolvedCode === reviewEnd.testCleared) return 'kept';
    const kept = reviewDisputes(row).find(dispute => dispute.id === value.id), first = (row.disputeId ?? value.id) === value.id;
    if (kept && (kept.status === value.status || isTerminalDispute(kept.status))) return 'kept';
    const named = { disputeId: value.id, disputeStatus: value.status };
    await tx.update(invoicePaymentIntents).set(first ? named : { otherDisputes: [
      ...(row.otherDisputes ?? []).filter(dispute => dispute.id !== value.id), { id: value.id, status: value.status }] })
      .where(eq(invoicePaymentIntents.id, row.id));
    await audit(tx, context, clock, checkoutRefusedDisputed, 'invoice', invoice.id, { paymentIntentId, ...named },
      { disputeId: kept?.id ?? null, disputeStatus: kept?.status ?? null });
    if (!kept && !isTerminalDispute(value.status)) await effect(tx, context, clock, { kind: 'staff_notice', notice: 'checkout_disputed',
      invoiceId: invoice.id, paymentIntentId, ...(first ? {} : { disputeId: value.id }) });
    return 'kept';
  });
}
/**
 * Ends every open review when the gym switches from test to live, since a test payment moved no money: the invoices can be
 * collected again. The caller holds the gym row and the payable invoices, so no lock here waits.
 */
export async function clearTestReviews(tx: Transaction, context: MutationContext, clock: Clock) {
  const rows = await tx.select().from(invoicePaymentIntents).where(and(eq(invoicePaymentIntents.reviewReason, 'checkout_refused'),
    isNull(invoicePaymentIntents.resolvedAt))).for('update', { noWait: true });
  for (const row of rows) {
    await tx.update(invoicePaymentIntents).set({ resolvedAt: clock.now(), resolvedCode: reviewEnd.testCleared }).where(eq(invoicePaymentIntents.id, row.id));
    await audit(tx, context, clock, checkoutRefusedEnded, 'invoice', row.invoiceId,
      { paymentIntentId: row.paymentIntentId, checkoutSessionId: row.checkoutSessionId, outcome: reviewEnd.testCleared });
  }
}
/** Caller holds the invoice and has just recorded the intent's payment or debit the normal way. */
export async function endMatchedReview(tx: Transaction, clock: Clock, paymentIntentId: string) {
  const row = await refusedPayment(tx, paymentIntentId);
  if (reviewState(row) === 'open') await tx.update(invoicePaymentIntents).set({ resolvedAt: clock.now(), resolvedCode: reviewEnd.matched })
    .where(eq(invoicePaymentIntents.id, row!.id));
}
