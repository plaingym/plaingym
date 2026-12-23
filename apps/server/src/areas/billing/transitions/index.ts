// SPDX-License-Identifier: AGPL-3.0-only
import { and, desc, eq, isNull, or } from 'drizzle-orm';
import { auditEvents, forGym, households, invoicePaymentIntents, invoices, paymentAttempts, paymentMethods, payments, refunds, uuidv7,
  type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../../core/clock.js';
import { conflict, instant, notFound, requireMoney, type MutationContext } from '../../../core/interfaces/common.js';
import type { CardSuccess, CardFailure, ManualPayment, ProcessingFailure, ProcessorRefundTransition, InvoiceTransitions, InvoiceTransitionResult } from '../../../core/interfaces/invoice-transitions.js';
import { withJobTransaction, type JobRecovery } from '../../../infra/jobs/index.js';
import type { ChargeOutcome } from '../../../infra/payments/index.js';
import type { PaymentsResolver } from '../webhooks/inbox.js';
import { isAssignmentInvoice } from '../assignment-invoices.js';
import { databaseClock } from '../../../lib/database-clock.js';
import { bankAttemptsExhausted, holdErasedDebit, invoiceLateProcessing, invoiceProcessing, processingIntents, recordDebitOutcome, retriesStopped,
  revokeBankMethod } from './bank.js';
import { oneTimeNotice, queueHeldDebitNotice } from './held-debit.js';
import { paymentConflict } from '../payments.errors.js';
import { nextProcessingAudit } from './processing-audit.js';
import { logError, logWarn } from '../../../core/log.js';
import { checkoutReviewAction } from '../runner/reconciliation.js';
import { holdGymSettings, readBillingEnabled, readBillingRules } from '../../settings/settings.js';
import { applyProcessorRefund, applyRefund, lockRefundInvoice, provenanceNeeded, recordRefundProvenance, reviewRefund,
  type CheckoutRefundTransitions, type RefundWarning, type StaffRefund } from './refunds.js';
import { createInvoiceVoid } from './void.js';
import { createDisputeTransitions, type DisputeTransitions } from './disputes.js';
import { createCheckoutReviews, endMatchedReview, heldByReview, type CheckoutReviewTransitions } from './refused-checkout.js';
import { checkoutReviewReason, openCheckoutReview } from '../refused-checkout.js';
import { isManualPayment } from '../alerts/refund-owed.js';
import { paidByHand, recordedByHandReference } from '../paid-by-hand.js';
import { latestTestSwitchId, stripeWriteScope } from '../stripe-writes.js';
import { audit, canceledAttempt, confirmAbandoned, createAbandoned, effect, lockInvoice, paymentRecorded, result, snapshot, terminal,
  type InvoiceRow } from './store.js';

export interface TransitionOptions {
  paymentsFor?: PaymentsResolver;
  scope?: typeof forGym;
  clock?: Clock;
  /** Runs after every transition commits, outside its transaction: publishes the follow-up work it recorded. */
  afterCommit?: (gymId: string) => Promise<unknown>;
  /** The queue's recovery capability: releasing a held debit acknowledges the failed job of the retry it moves. */
  recovery?: JobRecovery;
}
type PaymentRow = typeof payments.$inferSelect;
type CheckoutFailureCode = Extract<ChargeOutcome, { status: 'failed' }>['code'];
type CheckoutProcessingFailure = Omit<ProcessingFailure, 'code'> & { code: CheckoutFailureCode };
/**
 * Staff stop waiting for a Checkout debit that Stripe, read after their click, reports failed. `paymentMethodId` is the
 * debit's bank method, given only when Stripe reported the account unusable; the release then revokes it.
 */
export interface ProcessingRelease { invoiceId: string; paymentIntentId: string; code: CheckoutFailureCode; paymentMethodId?: string }
export const processingReleased = 'billing.invoice.processing_released';
/**
 * The owner records a Checkout debit the sweep flagged for a customer mismatch, after the caller read it from Stripe as
 * succeeded with the invoice's amount and currency. `stripeCustomerId` is the customer Stripe names, which the owner
 * accepted in place of the household's. `linkId` is the signed link Stripe says the debit's Checkout was started from; its
 * completion is queued with the payment.
 */
export interface FlaggedDebitRecord extends Omit<CardSuccess, 'attemptId'> { stripeCustomerId: string; linkId?: string }
export const flaggedDebitRecorded = 'billing.invoice.flagged_debit_recorded';
export type BillingInvoiceTransitions = Omit<InvoiceTransitions, 'processingFailed' | 'refund'> & CheckoutReviewTransitions & CheckoutRefundTransitions & DisputeTransitions & {
  processingFailed: (context: MutationContext, request: CheckoutProcessingFailure) => Promise<InvoiceTransitionResult>;
  refund: (context: MutationContext, request: StaffRefund) => Promise<InvoiceTransitionResult>;
  releaseProcessing: (context: MutationContext, request: ProcessingRelease) => Promise<InvoiceTransitionResult>;
  recordFlaggedDebit: (context: MutationContext, request: FlaggedDebitRecord) => Promise<InvoiceTransitionResult>;
  /** Staff release an invoice held for review; applied once, ignored when it isn't held, and queues the notice a held debit skipped. */
  releaseHold: (context: MutationContext, request: { invoiceId: string }) => Promise<InvoiceTransitionResult>;
};
/**
 * Whether the owner may record this intent: the sweep flagged it for a customer mismatch, and any charge-runner attempt
 * on it is this invoice's and ended as failed or canceled (both stored as `failed`), which nothing else finishes. One
 * flagged for another reason is not offered, and one with a pending, processing, action-needed or succeeded attempt
 * belongs to the runner.
 */
export async function recordableMismatch(tx: Transaction, invoiceId: string, paymentIntentId: string) {
  const findings = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(
    eq(auditEvents.targetType, 'invoice'), eq(auditEvents.targetId, invoiceId), eq(auditEvents.action, checkoutReviewAction)));
  if (!findings.some(event => {
    const after = event.after as { reason?: unknown; paymentIntentId?: unknown } | null;
    return after?.reason === 'customer_mismatch' && after.paymentIntentId === paymentIntentId;
  })) return false;
  const attempts = await tx.select({ invoiceId: paymentAttempts.invoiceId, status: paymentAttempts.status }).from(paymentAttempts)
    .where(eq(paymentAttempts.paymentIntentId, paymentIntentId));
  return attempts.every(row => row.invoiceId === invoiceId && row.status === 'failed');
}
export function createInvoiceTransitions(options: TransitionOptions = {}): BillingInvoiceTransitions {
  const scope = stripeWriteScope(options.scope ?? forGym), clock = options.clock ?? defaultClock;
  async function attempt(tx: Transaction, invoice: InvoiceRow, intentId: string | null, attemptId?: string) {
    // An attempt without an intent is found only by its ID.
    const match = attemptId !== undefined ? eq(paymentAttempts.id, attemptId)
      : intentId !== null ? eq(paymentAttempts.paymentIntentId, intentId) : undefined;
    if (!match) return undefined;
    // Locked after the invoice, which every caller locks first: a reconciler's or the runner's update of the attempt,
    // which locks only the attempt, either committed first and is read here, or waits for this transaction.
    const row = (await tx.select().from(paymentAttempts).where(match).for('update'))[0];
    if (attemptId !== undefined && !row) notFound();
    if (row && (row.invoiceId !== invoice.id || row.paymentIntentId !== intentId)) notFound();
    return row;
  }
  /**
   * `flaggedTx` is the transaction of `recordFlaggedDebit` or `recordRefusedCheckout`, which already holds the invoice lock.
   * Its caller has just read the intent from Stripe as succeeded, so there an attempt recorded as canceled doesn't ignore
   * the payment, and neither does the Checkout review staff are settling. Every other payment of a reviewed intent does.
   * `linkId` is the signed link the paid invoice's activation effect then completes.
   */
  async function pay(context: MutationContext, request: CardSuccess | ManualPayment, flaggedTx?: Transaction, linkId?: string) {
    idSchema.parse(request.paymentId); idSchema.parse(request.invoiceId); instant(request.paidAt);
    const run = async (tx: Transaction) => {
      const invoice = await lockInvoice(tx, request.invoiceId);
      requireMoney(invoice, request);
      if (request.amountCents <= 0) conflict('Payment must be positive');
      const card = 'paymentIntentId' in request;
      if (card && (!request.paymentIntentId || !request.chargeId)) conflict('Processor payment IDs are required');
      if (card && !flaggedTx && await heldByReview(tx, request.paymentIntentId)) return result('ignored', invoice);
      const linkedAttempt = card ? await attempt(tx, invoice, request.paymentIntentId, request.attemptId) : undefined;
      if (!flaggedTx && linkedAttempt && canceledAttempt(linkedAttempt) && invoice.status !== 'void') return result('ignored', invoice);
      const method = request.method;
      if (!card && invoice.status === 'processing') conflict('Payment is processing');
      const previous = await tx.select().from(payments).where(or(eq(payments.id, request.paymentId),
        ...(card ? [eq(payments.paymentIntentId, request.paymentIntentId), eq(payments.chargeId, request.chargeId)] : [])));
      if (previous.length) {
        if (previous.length !== 1 || !samePayment(previous[0]!, request, method)) conflict('Payment ID reused with different parameters');
        if (linkedAttempt && linkedAttempt.status !== 'succeeded') await resolveAttempt(tx, context, linkedAttempt, 'succeeded', null);
        return result('ignored', invoice);
      }
      if (invoice.status === 'void' && !card) conflict('Void invoice cannot accept payment');
      if (terminal(invoice) && !card) conflict('Invoice is already paid');
      // A completed Checkout waits for staff to say whether it paid this invoice: cash or a check could pay it twice.
      if (!card && await openCheckoutReview(tx, invoice.id)) paymentConflict(checkoutReviewReason, 'A completed Checkout of this invoice must be settled first');
      const isAccepted = !terminal(invoice);
      // Staff recorded the invoice by hand after the payer made this payment (`paidAt`, for a bank debit when it was started):
      // it may be the one they recorded, so it is theirs to refund, whatever brought it here. A payment made after theirs
      // is a duplicate like any other, and so is a second one made before it, since staff recorded only one.
      const others = card && !isAccepted ? await tx.select().from(payments).where(eq(payments.invoiceId, invoice.id)) : [];
      const byHand = !others.some(paidByHand)
        && others.some(row => row.accepted && isManualPayment(row.method) && row.createdAt >= new Date(request.paidAt));
      // Unique keys also guard processor/local IDs racing on different invoices.
      const inserted = await tx.insert(payments).values({ id: request.paymentId, gymId: context.gymId,
        invoiceId: invoice.id, method, amountCents: request.amountCents, currency: request.currency,
        paymentIntentId: card ? request.paymentIntentId : null, chargeId: card ? request.chargeId : null,
        reference: byHand ? recordedByHandReference : card ? null : request.reference ?? null, paidAt: new Date(request.paidAt), accepted: isAccepted,
        createdAt: clock.now() })
        .onConflictDoNothing().returning();
      if (!inserted.length) conflict('Payment identity already recorded');
      await audit(tx, context, clock, paymentRecorded, 'payment', request.paymentId,
        { invoiceId: invoice.id, method, amountCents: request.amountCents, currency: request.currency, accepted: isAccepted });
      if (card && !flaggedTx) await endMatchedReview(tx, clock, request.paymentIntentId);
      if (linkedAttempt) await resolveAttempt(tx, context, linkedAttempt, 'succeeded', null);
      if (byHand) {
        await effect(tx, context, clock, { kind: 'staff_notice', notice: 'paid_by_hand', invoiceId: invoice.id, paymentId: request.paymentId });
        return result('duplicate_payment', invoice);
      }
      if (!isAccepted) {
        const refundId = uuidv7();
        await tx.insert(refunds).values({ id: refundId, gymId: context.gymId, paymentId: request.paymentId,
          amountCents: request.amountCents, currency: request.currency, reason: 'duplicate_payment', createdAt: clock.now(),
          taggedAt: clock.now(), duplicateReservedAt: clock.now() });
        await audit(tx, context, clock, 'billing.refund.recorded', 'refund', refundId,
          { paymentId: request.paymentId, status: 'pending', amountCents: request.amountCents, currency: request.currency });
        await audit(tx, context, clock, 'billing.refund.duplicate_reserved', 'refund', refundId, { paymentId: request.paymentId });
        await effect(tx, context, clock, { kind: 'refund_duplicate', invoiceId: invoice.id, paymentId: request.paymentId, refundId });
        await effect(tx, context, clock, { kind: 'staff_notice', invoiceId: invoice.id, paymentId: request.paymentId, refundId });
        return result('duplicate_payment', invoice);
      }
      const paid = { ...invoice, status: 'paid', paidAt: new Date(request.paidAt) };
      await tx.update(invoices).set({ status: paid.status, paidAt: paid.paidAt }).where(eq(invoices.id, invoice.id));
      await audit(tx, context, clock, 'billing.invoice.paid', 'invoice', invoice.id, snapshot(paid), snapshot(invoice));
      await effect(tx, context, clock, { kind: 'activate_memberships', invoiceId: invoice.id, paymentId: request.paymentId,
        ...(linkId ? { linkId } : {}) });
      await effect(tx, context, clock, { kind: 'receipt', invoiceId: invoice.id, paymentId: request.paymentId });
      return result('applied', paid);
    };
    return flaggedTx ? run(flaggedTx) : scope(context.gymId, run);
  }
  /**
   * The invoice no longer collects with this attempt's customer and saved method: it needs review, a Checkout is open,
   * the household's customer changed, or the method is no longer saved. Locks the household after the invoice, the
   * order the method's revocation takes them in. The review hold and an open Checkout count only for an invoice that can
   * still move: a paid, partially refunded, refunded, void or processing invoice (one paid or debiting through Checkout,
   * say) goes on to record the failure and revoke the method.
   */
  async function collectionChanged(tx: Transaction, invoice: InvoiceRow, row: typeof paymentAttempts.$inferSelect) {
    const [home] = await tx.select({ stripeCustomerId: households.stripeCustomerId }).from(households)
      .where(eq(households.id, invoice.householdId)).for('update');
    const [method] = await tx.select({ id: paymentMethods.id }).from(paymentMethods).where(and(
      eq(paymentMethods.householdId, invoice.householdId), eq(paymentMethods.processorId, row.savedPaymentMethod),
      isNull(paymentMethods.revokedAt)));
    const movable = !terminal(invoice) && invoice.status !== 'processing';
    return (movable && (invoice.needsReview || invoice.checkoutSessionId !== null || await openCheckoutReview(tx, invoice.id) !== undefined))
      || home?.stripeCustomerId !== row.stripeCustomerId || !method;
  }
  async function resolveAttempt(tx: Transaction, context: MutationContext, row: typeof paymentAttempts.$inferSelect,
    status: string, declineCode: string | null) {
    if (row.status === status && row.declineCode === declineCode) return;
    await tx.update(paymentAttempts).set({ status, declineCode, error: null, resolvedAt: clock.now() }).where(eq(paymentAttempts.id, row.id));
    await audit(tx, context, clock, 'billing.attempt.resolved', 'payment_attempt', row.id,
      { status, declineCode }, { status: row.status, declineCode: row.declineCode });
  }
  const service: BillingInvoiceTransitions = {
    async paymentProcessing(context, request) {
      return scope(context.gymId, async tx => {
        // The gym first, as for an unusable method below. With a live key the scope doesn't take it, and a late debit
        // must read the test switch after any switch about to commit, or no check would list it.
        await holdGymSettings(tx, context.gymId);
        const invoice = await lockInvoice(tx, request.invoiceId);
        // A debit staff must still settle, or already have, isn't one the invoice waits for.
        if (await heldByReview(tx, request.paymentIntentId)) return result('ignored', invoice);
        const row = await attempt(tx, invoice, request.paymentIntentId, request.attemptId);
        const isTerminal = terminal(invoice);
        if (isTerminal && !row) {
          const [payment] = await tx.select({ id: payments.id }).from(payments).where(eq(payments.paymentIntentId, request.paymentIntentId));
          if (payment) return result('ignored', invoice);
          // Once per invoice, intent and Stripe generation; its audit goes with the first.
          const late = { paymentIntentId: request.paymentIntentId, stripeTestSwitchId: await latestTestSwitchId(tx, context.gymId) };
          const [inserted] = await tx.insert(invoicePaymentIntents).values({ id: uuidv7(), gymId: context.gymId, invoiceId: invoice.id,
            kind: 'late', ...late, recordedAt: clock.now() }).onConflictDoNothing().returning({ id: invoicePaymentIntents.id });
          if (inserted) await audit(tx, context, clock, invoiceLateProcessing, 'invoice', invoice.id, late);
          await endMatchedReview(tx, clock, request.paymentIntentId);
          return result('ignored', invoice);
        }
        const history = isTerminal ? [] : await processingIntents(tx, invoice.id);
        if (history.includes(request.paymentIntentId)) return result('ignored', invoice);
        if (invoice.status === 'processing') {
          if (row?.status === 'processing') return result('ignored', invoice);
          conflict('Another payment is processing');
        }
        if (row) {
          const changed = await tx.update(paymentAttempts).set({ status: 'processing', processingAt: clock.now() })
            .where(and(eq(paymentAttempts.id, row.id), eq(paymentAttempts.status, 'pending'), isNull(paymentAttempts.resolvedAt))).returning();
          if (!changed.length) return result('ignored', invoice);
          if (isTerminal) await audit(tx, context, clock, 'billing.attempt.processing', 'payment_attempt', row.id,
            { status: 'processing', paymentIntentId: request.paymentIntentId }, { status: row.status });
        }
        if (isTerminal) return result('ignored', invoice);
        const next = { ...invoice, status: 'processing' };
        await tx.update(invoices).set({ status: next.status }).where(eq(invoices.id, invoice.id));
        const { paymentIntentId } = request, audited = await nextProcessingAudit(tx, context.gymId, invoice.id);
        // A nightly build from before `started_at` reads the start from `created_at`, after a rollback to it.
        await tx.insert(invoicePaymentIntents).values({ id: uuidv7(), gymId: context.gymId, invoiceId: invoice.id, kind: 'processing',
          paymentIntentId, sequence: history.length + 1, recordedAt: clock.now(), startedAt: databaseClock, createdAt: databaseClock });
        await audit(tx, context, clock, invoiceProcessing, 'invoice', invoice.id,
          { ...snapshot(next), paymentIntentId, sequence: audited }, snapshot(invoice));
        await endMatchedReview(tx, clock, paymentIntentId);
        return result('applied', next);
      });
    },
    async processingFailed(context, request) {
      // A Checkout attempt has no saved-method snapshot. Resolve its exact method before opening the write transaction.
      let processorId: string | undefined;
      if (request.code === 'payment_method_unusable') {
        const ignored = await scope(context.gymId, async tx => {
          const invoice = await lockInvoice(tx, request.invoiceId);
          return invoice.status === 'processing' && (await processingIntents(tx, invoice.id)).at(-1) === request.paymentIntentId
            ? undefined : result('ignored', invoice);
        });
        if (ignored) return ignored;
        const provider = await options.paymentsFor?.(context.gymId);
        const current = await provider?.findCharge({ kind: 'charge', id: request.paymentIntentId });
        if (current?.status !== 'failed' || current.code !== request.code || current.id !== request.paymentIntentId
          || current.metadata.gymId !== context.gymId || current.metadata.invoiceId !== request.invoiceId || !current.paymentMethodId)
          conflict('Failed bank payment method is unresolved');
        processorId = current.paymentMethodId;
      }
      return scope(context.gymId, async tx => {
        // The gym first, as the Stripe key switch's clear takes the gym before invoices.
        if (request.code === 'payment_method_unusable') await holdGymSettings(tx, context.gymId);
        const invoice = await lockInvoice(tx, request.invoiceId);
        if (invoice.status !== 'processing' || (await processingIntents(tx, invoice.id)).at(-1) !== request.paymentIntentId)
          return result('ignored', invoice);
        if (await attempt(tx, invoice, request.paymentIntentId)) conflict('Runner failure requires its attempt');
        await recordDebitOutcome(tx, invoice.id, request.paymentIntentId, { failureCode: request.code });
        return failedInvoice(tx, context, invoice, undefined, request.code, processorId);
      });
    },
    // The caller read the failed intent from Stripe. Unlike processingFailed, the invoice only becomes collectible again:
    // no notice, dunning or retries, and payments and attempts stay as they are. Saved methods stay too, except that an
    // account Stripe reported unusable has its bank method revoked, as processingFailed does.
    async releaseProcessing(context, request) {
      idSchema.parse(request.invoiceId);
      const unusable = request.code === 'payment_method_unusable' ? request.paymentMethodId : undefined;
      return scope(context.gymId, async tx => {
        // The gym first, as the Stripe key switch's clear takes the gym before invoices.
        if (unusable !== undefined) await holdGymSettings(tx, context.gymId);
        const invoice = await lockInvoice(tx, request.invoiceId);
        if (invoice.status !== 'processing' || (await processingIntents(tx, invoice.id)).at(-1) !== request.paymentIntentId)
          return result('ignored', invoice);
        const next = { ...invoice, status: invoice.kind === 'cycle' || await isAssignmentInvoice(tx, invoice.id) ? 'past_due' : 'open',
          checkoutSessionId: null, checkoutExpiresAt: null };
        await tx.update(invoices).set({ status: next.status, checkoutSessionId: null, checkoutExpiresAt: null })
          .where(eq(invoices.id, invoice.id));
        await audit(tx, context, clock, processingReleased, 'invoice', invoice.id,
          { ...snapshot(next), paymentIntentId: request.paymentIntentId, code: request.code }, snapshot(invoice));
        await recordDebitOutcome(tx, invoice.id, request.paymentIntentId, { failureCode: request.code, staffReleased: true });
        await holdErasedDebit(tx, context, clock, invoice);
        if (unusable !== undefined) await revokeBankMethod(tx, context, clock, invoice, unusable);
        return result('applied', next);
      });
    },
    // Staff release an invoice held for review. The failure notice a held erased-household debit skipped is queued in
    // this transaction (`queueHeldDebitNotice`); a release of an invoice no longer held changes nothing.
    async releaseHold(context, request) {
      idSchema.parse(request.invoiceId);
      return withJobTransaction(scope, context.gymId, async transaction => {
        const { tx } = transaction;
        const invoice = await lockInvoice(tx, request.invoiceId);
        if (!['open', 'past_due'].includes(invoice.status)) paymentConflict('not_payable', 'Invoice is not available for review');
        if (!invoice.needsReview) return result('ignored', invoice);
        const next = { ...invoice, needsReview: false };
        await tx.update(invoices).set({ needsReview: false }).where(eq(invoices.id, invoice.id));
        await audit(tx, context, clock, 'billing.invoice.review_released', 'invoice', invoice.id, { needsReview: false }, { needsReview: true });
        await queueHeldDebitNotice(transaction, context, clock, invoice, options.recovery);
        return result('applied', next);
      });
    },
    // Records the payment as the webhook would have, once: a webhook or a repeat that recorded it first leaves the invoice
    // no longer processing, and this is ignored. The extra audit names the customer the owner accepted. The completion of
    // the debit's signed link reads Stripe, so it is queued here and runs once this has committed.
    async recordFlaggedDebit(context, request) {
      idSchema.parse(request.invoiceId); idSchema.parse(request.paymentId); instant(request.paidAt);
      const { stripeCustomerId, linkId, ...payment } = request;
      if (linkId !== undefined) idSchema.parse(linkId);
      return scope(context.gymId, async tx => {
        const invoice = await lockInvoice(tx, request.invoiceId);
        if (invoice.status !== 'processing' || (await processingIntents(tx, invoice.id)).at(-1) !== request.paymentIntentId
          || !await recordableMismatch(tx, invoice.id, request.paymentIntentId)) return result('ignored', invoice);
        const [home] = await tx.select({ stripeCustomerId: households.stripeCustomerId }).from(households)
          .where(eq(households.id, invoice.householdId));
        const paid = await pay(context, payment, tx, linkId);
        if (paid.outcome !== 'applied') return paid;
        await audit(tx, context, clock, flaggedDebitRecorded, 'invoice', invoice.id, { paymentId: request.paymentId,
          paymentIntentId: request.paymentIntentId, amountCents: request.amountCents, currency: request.currency,
          reason: 'customer_mismatch', stripeCustomerId, householdCustomerId: home?.stripeCustomerId ?? null });
        return paid;
      });
    },
    voidInvoice: createInvoiceVoid(scope, clock),
    ...createCheckoutReviews(scope, clock, pay),
    refundRefusedCheckout: (context, request) => reviewRefund(scope, clock, context, request),
    ...createDisputeTransitions(scope, clock),
    cardSucceeded: pay,
    manualPayment: pay,
    async settleZero(context, request) {
      idSchema.parse(request.invoiceId);
      return scope(context.gymId, async tx => {
        const invoice = await lockInvoice(tx, request.invoiceId);
        if (invoice.amountCents !== 0) conflict('Invoice is not zero value');
        if (invoice.status === 'void') conflict('Void invoice cannot be settled');
        if (terminal(invoice)) return result('ignored', invoice);
        if (!['open', 'past_due'].includes(invoice.status)) conflict('Invoice is not payable');
        const existing = await tx.select().from(payments).where(eq(payments.invoiceId, invoice.id));
        if (existing.some(payment => payment.accepted)) conflict('Invoice already has an accepted payment');
        const paid = { ...invoice, status: 'paid', paidAt: clock.now() };
        await tx.update(invoices).set({ status: paid.status, paidAt: paid.paidAt }).where(eq(invoices.id, invoice.id));
        await audit(tx, context, clock, 'billing.invoice.settled_zero', 'invoice', invoice.id, snapshot(paid), snapshot(invoice));
        await effect(tx, context, clock, { kind: 'activate_memberships', invoiceId: invoice.id });
        return result('applied', paid);
      });
    },
    async cardFailed(context: MutationContext, request: CardFailure) {
      idSchema.parse(request.attemptId);
      if (!['failed', 'requires_action', 'canceled', 'insufficient_funds', 'payment_method_unusable', 'method_unusable'].includes(request.outcome))
        conflict('Invalid payment outcome');
      // Only an unusable method fails an attempt before any intent exists.
      const unusable = request.outcome === 'method_unusable';
      if (request.paymentIntentId === null && !unusable) conflict('Invalid payment outcome');
      return scope(context.gymId, async tx => {
        // The gym first, as the Stripe key switch's clear takes the gym before invoices. For an unusable method the
        // share lock also keeps billing from being turned off until this commits.
        const enabled = unusable ? await readBillingEnabled(tx, context.gymId) : true;
        if (request.outcome === 'payment_method_unusable') await holdGymSettings(tx, context.gymId);
        const invoice = await lockInvoice(tx, request.invoiceId);
        const row = await attempt(tx, invoice, request.paymentIntentId, request.attemptId) ?? notFound();
        // An unusable method ends only an attempt still pending: one a reconciler already abandoned keeps its outcome.
        if (unusable && row.status !== 'pending') return result('ignored', invoice);
        // The runner reported an unusable method after its own reads: recheck, under these locks, that the invoice still
        // collects with the attempt's customer and saved method. If not, only close the attempt; the method stays.
        if (unusable) {
          const changed = await collectionChanged(tx, invoice, row);
          if (!enabled || changed) {
            const closed = await tx.update(paymentAttempts).set({ status: 'failed', declineCode: createAbandoned, resolvedAt: clock.now() })
              .where(and(eq(paymentAttempts.id, row.id), eq(paymentAttempts.status, 'pending'),
                isNull(paymentAttempts.paymentIntentId), isNull(paymentAttempts.resolvedAt))).returning();
            // A reconciler that closed the attempt meanwhile keeps its outcome, as above.
            if (!closed.length) return result('ignored', invoice);
            await audit(tx, context, clock, 'billing.runner.create_abandoned', 'payment_attempt', row.id, { invoiceId: invoice.id });
            return result('abandoned', invoice, enabled ? 'collection_changed' : 'billing_disabled');
          }
        }
        // A terminal invoice never moves, and an attempt already resolved on it stays as recorded. One still unresolved
        // (a charge that crossed a manual payment, say) is closed below, so reconciliation stops listing it.
        if (terminal(invoice) && !['pending', 'processing', 'requires_action'].includes(row.status)) return result('ignored', invoice);
        if (row.status === 'succeeded' || canceledAttempt(row)
          || (row.status === 'requires_action' && request.outcome === 'failed')) return result('ignored', invoice);
        // An intent cancelled before it was confirmed never reached the member's card: close the attempt without
        // touching the invoice, dunning or retries, so the next collection charges it. A cancelled action-needed
        // attempt stays a decline below.
        if (request.outcome === 'canceled' && row.status === 'pending') {
          await resolveAttempt(tx, context, row, 'failed', confirmAbandoned);
          return result('applied', invoice);
        }
        const bankCode = request.outcome === 'insufficient_funds' || request.outcome === 'payment_method_unusable' ? request.outcome : undefined;
        const status = request.outcome === 'requires_action' ? 'requires_action' : 'failed';
        const declineCode = request.outcome === 'canceled' ? 'intent_canceled'
          : request.outcome === 'requires_action' ? 'authentication_required' : unusable ? 'method_unusable' : bankCode ?? null;
        if (row.status === status && row.declineCode === declineCode) return result('ignored', invoice);
        const alreadyResolved = row.status === status;
        await resolveAttempt(tx, context, row, status, declineCode);
        // The processor no longer has the method, whatever its type: revoke it now, also when the invoice can't move
        // below (terminal, a later attempt, another intent processing), so the next charge doesn't meet it again.
        if (unusable) await revokeBankMethod(tx, context, clock, invoice, row.savedPaymentMethod, true);
        const latest = (await tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, invoice.id))
          .orderBy(desc(paymentAttempts.attemptNumber)).limit(1))[0]!;
        // The unusable method's attempt and revocation above are recorded even when the invoice can't move.
        const unmoved = unusable ? 'recorded' : 'ignored';
        if (terminal(invoice) || row.attemptNumber < latest.attemptNumber || alreadyResolved) return result(unmoved, invoice);
        if (invoice.status === 'processing' && row.status !== 'processing' && (await processingIntents(tx, invoice.id)).at(-1) !== request.paymentIntentId)
          return result(unmoved, invoice);
        // The method was revoked above: move the invoice as a decline.
        if (unusable) return failedInvoice(tx, context, invoice, row.id, undefined, undefined, false);
        return failedInvoice(tx, context, invoice, row.id, bankCode, row.savedPaymentMethod,
          request.outcome !== 'canceled' ? false : row.status === 'requires_action' ? 'action_needed' : 'other');
      });
    },
    async refund(context: MutationContext, request: StaffRefund) {
      let warnings: RefundWarning[] = [];
      const value = await scope(context.gymId, async tx => {
        warnings = [];
        const invoice = await lockRefundInvoice(tx, request.invoiceId);
        return applyRefund(tx, context, clock, invoice, request, {}, warnings);
      });
      for (const { event, fields } of warnings) logWarn(event, fields);
      return value;
    },
    async processorRefund(context: MutationContext, request: ProcessorRefundTransition) {
      let warnings: RefundWarning[] = [];
      const apply = (asked: boolean) => scope(context.gymId, async (tx): Promise<{ needed: string[] } | { value: InvoiceTransitionResult }> => {
        warnings = [];
        const invoice = await lockRefundInvoice(tx, request.invoiceId);
        if (!asked) {
          const needed = await provenanceNeeded(tx, context, invoice, request);
          if (needed.length) return { needed };
        }
        return { value: await applyProcessorRefund(tx, context, clock, invoice, request, warnings) };
      });
      let applied = await apply(false);
      if ('needed' in applied) {
        // An older failure's provenance commits on its own, so a report that then fails with a conflict doesn't search again.
        const { needed } = applied;
        await scope(context.gymId, async tx => {
          const invoice = await lockInvoice(tx, request.invoiceId);
          await recordRefundProvenance(tx, context, clock, invoice.id, needed, request);
        });
        applied = await apply(true);
      }
      if ('needed' in applied) throw new Error('Refund provenance asked twice');
      for (const { event, fields } of warnings) logWarn(event, fields);
      return applied.value;
    },
  };
  async function failedInvoice(tx: Transaction, context: MutationContext, invoice: InvoiceRow, attemptId?: string,
    failureCode?: CheckoutFailureCode, processorId?: string, canceled: false | 'action_needed' | 'other' = false) {
    const bankCode = failureCode === 'insufficient_funds' || failureCode === 'payment_method_unusable' ? failureCode : undefined;
    const checkoutFailureCode = attemptId ? undefined : failureCode;
    // An assignment invoice a bank failure made past due stays past due on a later card failure, so its retries continue.
    const recurring = invoice.kind === 'cycle' || (!!failureCode || invoice.status === 'past_due') && await isAssignmentInvoice(tx, invoice.id);
    const next = { ...invoice, status: recurring ? 'past_due' : 'open' };
    if (next.status !== invoice.status) {
      await tx.update(invoices).set({ status: next.status, ...(!attemptId ? { checkoutSessionId: null, checkoutExpiresAt: null } : {}) }).where(eq(invoices.id, invoice.id));
      await audit(tx, context, clock, 'billing.invoice.payment_failed', 'invoice', invoice.id,
        { ...snapshot(next), ...(checkoutFailureCode ? { failureCode: checkoutFailureCode } : {}) }, snapshot(invoice));
    }
    const held = invoice.status === 'processing' && await holdErasedDebit(tx, context, clock, invoice, attemptId);
    if (bankCode === 'payment_method_unusable' && processorId) await revokeBankMethod(tx, context, clock, invoice, processorId);
    const stop = bankCode === 'payment_method_unusable' || bankCode === 'insufficient_funds' && await bankAttemptsExhausted(tx, invoice);
    // `invoice` was read under its lock, so its dunning fields are current: each is set once.
    if (stop && !invoice.retriesStoppedAt) {
      await tx.update(invoices).set({ retriesStoppedAt: clock.now() }).where(eq(invoices.id, invoice.id));
      await audit(tx, context, clock, retriesStopped, 'invoice', invoice.id, { bankCode });
    }
    const source = { ...(attemptId ? { attemptId } : {}), ...(bankCode ? { bankCode } : {}),
      ...(checkoutFailureCode && !bankCode ? { checkoutBankFailure: true as const } : {}) };
    // A declined or action-needed staff charge of a saved method on a one-off, or automatic or retry charge of an open
    // assignment invoice (a sign-up fee or first-period proration): the payer hears of it once, the invoice stays open
    // and nothing retries. Cancelling an action-needed intent (before another charge or a cash or check payment) queues
    // no new notice, for one-off and recurring invoices alike: the payer already had the authentication notice for that
    // attempt, if any.
    const oneTime = !canceled && !recurring && !bankCode && attemptId ? await oneTimeNotice(tx, invoice.id, attemptId) : undefined;
    // A held invoice sends no notice: a person added to the household since would hear of the erased person's invoice.
    // Releasing the hold queues the one skipped here, by the same conditions (`queueHeldDebitNotice`).
    if (!held && canceled !== 'action_needed' && (recurring || bankCode === 'payment_method_unusable' || oneTime))
      await effect(tx, context, clock, { kind: 'dunning', invoiceId: invoice.id, ...source, ...oneTime });
    if (recurring && !stop && !invoice.dunningStartedAt && !invoice.retriesStoppedAt) {
      const { retryDays } = await readBillingRules(tx, context.gymId);
      await tx.update(invoices).set({ dunningStartedAt: clock.now(), dunningRetryDays: retryDays }).where(eq(invoices.id, invoice.id));
      await audit(tx, context, clock, 'billing.invoice.dunning_started', 'invoice', invoice.id, { ...source, retryDays });
      for (const day of retryDays) await effect(tx, context, clock, { kind: 'retry', invoiceId: invoice.id, retryDay: day });
    }
    return result('applied', next);
  }
  // The transition has committed; a failed publish is recovered by the hourly sweep.
  async function published<T>(context: MutationContext, work: Promise<T>) {
    const value = await work;
    try { await options.afterCommit?.(context.gymId); }
    catch (error) { logError('billing.transitions.publish_failed', { gymId: context.gymId }, error); }
    return value;
  }
  return {
    voidInvoice: (context, request) => published(context, service.voidInvoice(context, request)),
    paymentProcessing: (context, request) => published(context, service.paymentProcessing(context, request)),
    processingFailed: (context, request) => published(context, service.processingFailed(context, request)),
    releaseProcessing: (context, request) => published(context, service.releaseProcessing(context, request)),
    releaseHold: (context, request) => published(context, service.releaseHold(context, request)),
    recordFlaggedDebit: (context, request) => published(context, service.recordFlaggedDebit(context, request)),
    // Asked for nearly every Stripe report, and only one it holds back queues a notice.
    refuseCheckout: async (context, request) => {
      const value = await service.refuseCheckout(context, request);
      return value.status === 'open' ? published(context, Promise.resolve(value)) : value;
    },
    recordRefusedCheckout: (context, request) => published(context, service.recordRefusedCheckout(context, request)),
    releaseRefusedCheckout: (context, request) => published(context, service.releaseRefusedCheckout(context, request)),
    disputeRefusedCheckout: (context, request) => published(context, service.disputeRefusedCheckout(context, request)),
    refundRefusedCheckout: (context, request) => published(context, service.refundRefusedCheckout(context, request)),
    // Restore reads every open dispute again, and only one that changed can queue a notice.
    recordDispute: async (context, request) => {
      const value = await service.recordDispute(context, request);
      return value.outcome === 'recorded' ? published(context, Promise.resolve(value)) : value;
    },
    settleZero: (context, request) => published(context, service.settleZero(context, request)),
    cardSucceeded: (context, request) => published(context, service.cardSucceeded(context, request)),
    manualPayment: (context, request) => published(context, service.manualPayment(context, request)),
    cardFailed: (context, request) => published(context, service.cardFailed(context, request)),
    refund: (context, request) => published(context, service.refund(context, request)),
    processorRefund: (context, request) => published(context, service.processorRefund(context, request)),
  };
}
function samePayment(row: PaymentRow, request: CardSuccess | ManualPayment, method: string) {
  return row.invoiceId === request.invoiceId && row.amountCents === request.amountCents && row.currency === request.currency
    && row.method === method && ('paymentIntentId' in request
      ? row.paymentIntentId === request.paymentIntentId && row.chargeId === request.chargeId
      : row.reference === (request.reference ?? null));
}
