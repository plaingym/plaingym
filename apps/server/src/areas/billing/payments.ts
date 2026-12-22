// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, notInArray, or } from 'drizzle-orm';
import { allocateInvoiceNumber, auditEvents, forGym, households, invoices, invoiceLineItems, payments, refunds,
  paymentAttempts, chargeTypes, chargeTypeTaxRates, taxRates, uuidv7, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import { logError } from '../../core/log.js';
import { notFound, type MutationContext } from '../../core/interfaces/common.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { isProviderOutage, type ChargeOutcome, type DetachOptions, type Payments } from '../../infra/payments/index.js';
import type { JobRecovery, Jobs } from '../../infra/jobs/index.js';
import { ensureCaughtUp } from '../../core/ensure-caught-up.js';
import { gymSettingsAccessor } from '../settings/settings.js';
import { catalogAudit } from './catalog.js';
import { calculateOneOffInvoice } from './invoicing/index.js';
import { createInvoiceTransitions, recordableMismatch, type BillingInvoiceTransitions } from './transitions/index.js';
import { releaseActionNeeded, releaseCheckout, type ChargeRunner } from './runner/index.js';
import { checkoutReviewAction, createReconciliation } from './runner/reconciliation.js';
import { processingIntents } from './transitions/bank.js';
import { paymentIntentsCatchup } from './transitions/intents.catchup.js';
import { collectAgainDetail, createCollectAgain } from './collect-again.js';
import { overchargedAmounts } from './collection.js';
import { invoiceReversals, reversedInvoice } from './dispute-records.js';
import { hasOpenDispute } from './disputes-refunds.js';
import { lostToDispute, owedBackInvoiceCondition } from './alerts/refund-owed.js';
import { chargeSkipped, paymentConflict, paymentUnavailable } from './payments.errors.js';
import { createPaymentMutations } from './payments.mutations.js';
import { checkoutReviewReason, openCheckoutReview, recordedCheckouts, unrefundable } from './refused-checkout.js';
import { createCheckoutSettlement } from './refused-checkout.settle.js';
import { createStripeRefundRecord, stripeRefundLeft } from './stripe-refund-record.js';

export interface PaymentOptions {
  scope?: typeof forGym;
  clock?: Clock;
  settings?: GymSettingsAccessor;
  transitions?: BillingInvoiceTransitions;
  paymentsFor?: (gymId: string) => Promise<Payments | null>;
  jobs?: Jobs;
  recovery?: Pick<JobRecovery, 'failedJobs' | 'retryFailed'>;
  runner?: Pick<ChargeRunner, 'charge'>;
  /** The runtime delegates to the gym's Payments.detachPaymentMethod outside the transaction. */
  detachCard?: (gymId: string, processorId: string, options?: DetachOptions) => Promise<void>;
  /**
   * Run before a flagged bank debit is released or recorded, so a debit an earlier release only audited counts, and before
   * a staff refund, so a duplicate payment it only audited doesn't count toward its invoice. Returns the keys of the steps
   * that aren't done: a release is refused while the payment intents' step is one of them.
   */
  caughtUp?: (gymId: string) => Promise<readonly string[]>;
}
export const presentInvoice = (r: typeof invoices.$inferSelect) => c.invoiceSchema.parse({
  id: r.id, createdAt: r.createdAt.toISOString(), householdId: r.householdId, kind: r.kind, status: r.status,
  number: r.number, dueOn: r.dueOn, periodStartsOn: r.periodStartsOn, periodEndsOn: r.periodEndsOn,
  amountCents: r.amountCents, currency: r.currency, paidAt: r.paidAt?.toISOString() ?? null,
  needsReview: r.needsReview, disputeId: r.disputeId, disputeStatus: r.disputeStatus,
  ...(r.reversedCents > 0 ? { reversedCents: r.reversedCents } : {}),
});
export const presentPayment = (r: typeof payments.$inferSelect) => c.paymentSchema.parse({
  id: r.id, createdAt: r.createdAt.toISOString(), invoiceId: r.invoiceId, method: r.method,
  amountCents: r.amountCents, currency: r.currency, reference: r.reference, paidAt: r.paidAt.toISOString(),
});
export const presentRefund = (r: typeof refunds.$inferSelect) => c.refundSchema.parse({
  id: r.id, createdAt: r.createdAt.toISOString(), paymentId: r.paymentId, amountCents: r.amountCents,
  currency: r.currency, status: r.status, reason: r.reason, resolvedAt: r.resolvedAt?.toISOString() ?? null,
});
export async function loadInvoice(tx: Transaction, id: string, lock = false) {
  const query = tx.select().from(invoices).where(eq(invoices.id, c.idSchema.parse(id)));
  return (await (lock ? query.for('update') : query))[0] ?? notFound();
}
export async function loadHousehold(tx: Transaction, id: string, lock = false) {
  const query = tx.select().from(households).where(eq(households.id, c.idSchema.parse(id)));
  return (await (lock ? query.for('update') : query))[0] ?? notFound();
}
/** Recheck under the invoice lock after releasing provider work. Holds permit cash/check. */
export async function requireCollectible(tx: Transaction, invoice: typeof invoices.$inferSelect) {
  if (['paid', 'partially_refunded', 'refunded'].includes(invoice.status)) paymentConflict('already_paid', 'Invoice is already paid');
  if (!['open', 'past_due'].includes(invoice.status)) paymentConflict('not_payable', 'Invoice is not available for collection');
  if (hasOpenDispute(invoice)) paymentConflict('open_dispute', 'Invoice has an open dispute');
  if (await openCheckoutReview(tx, invoice.id)) chargeSkipped(checkoutReviewReason);
  if (invoice.checkoutSessionId) paymentConflict('checkout_changed', 'Resolve the existing Checkout before recording another payment');
  if ((await tx.select({ id: paymentAttempts.id }).from(paymentAttempts).where(and(eq(paymentAttempts.invoiceId, invoice.id),
    inArray(paymentAttempts.status, ['pending', 'processing', 'requires_action']))).limit(1)).length) chargeSkipped('pending_attempt');
}
const notProcessing = () => paymentConflict('not_processing', 'Invoice is no longer waiting for a bank debit');
/** The invoice's latest processing intent when the sweep flagged it for checking, else null. */
async function flaggedDebit(tx: Transaction, row: typeof invoices.$inferSelect): Promise<string | null> {
  const latest = (await processingIntents(tx, row.id)).at(-1);
  if (latest === undefined) return null;
  const findings = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(
    eq(auditEvents.targetType, 'invoice'), eq(auditEvents.targetId, row.id), eq(auditEvents.action, checkoutReviewAction)));
  return findings.some(event => (event.after as { paymentIntentId?: unknown } | null)?.paymentIntentId === latest) ? latest : null;
}
/** Stripe rejected the gym's key itself (rolled or revoked). */
export const rejectedKey = (error: unknown) => {
  if (typeof error !== 'object' || error === null) return false;
  const { type, statusCode } = error as { type?: unknown; statusCode?: unknown };
  return type === 'StripeAuthenticationError' || statusCode === 401;
};
const presentAttempt = (r: typeof paymentAttempts.$inferSelect) => c.paymentAttemptSchema.parse({
  id: r.id, createdAt: r.createdAt.toISOString(), invoiceId: r.invoiceId, attemptNumber: r.attemptNumber,
  amountCents: r.amountCents, currency: r.currency, status: r.status, declineCode: r.declineCode,
  resolvedAt: r.resolvedAt?.toISOString() ?? null,
});

/** The caller holds its catalog item's share lock; re-read links after locking tax rates to honor a detach. */
export async function issueOneOff(tx: Transaction, context: MutationContext, clock: Clock,
  charge: { householdId: string; dueOn: string; description: string; amountCents: number; currency: c.Currency; chargeTypeId?: string;
    /** The invoice whose reversed payment this one collects again (`collect-again.ts`). */
    collectsInvoiceId?: string },
  ids: readonly string[], linkedTaxes?: () => Promise<readonly string[]>) {
  let taxes = ids.length ? await tx.select().from(taxRates).where(inArray(taxRates.id, [...ids])).orderBy(asc(taxRates.id)).for('share') : [];
  const taxIds = (linkedTaxes && taxes.length ? await linkedTaxes() : ids).map(id => id.toLowerCase());
  taxes = taxes.filter(rate => taxIds.includes(rate.id));
  if (taxes.length !== taxIds.length) notFound();
  if (taxes.some(rate => !rate.active)) paymentConflict('tax_rate_inactive', 'Tax rate is inactive');
  const { householdId, dueOn, collectsInvoiceId, ...item } = charge;
  const { lineItems, ...invoice } = calculateOneOffInvoice({ householdId, currency: charge.currency, dueOn,
    charges: [{ ...item, kind: 'charge', taxRates: taxes }] });
  // Issuance is the initial state; only transitions change state after this transaction commits.
  const row = (await tx.insert(invoices).values({ ...invoice, id: uuidv7(), gymId: context.gymId, collectsInvoiceId,
    number: await allocateInvoiceNumber(tx, context.gymId), status: 'open', createdAt: clock.now() }).returning())[0]!;
  await tx.insert(invoiceLineItems).values(lineItems.map(line => ({ ...line, id: uuidv7(), gymId: context.gymId,
    householdId, invoiceId: row.id, createdAt: clock.now() })));
  await catalogAudit(tx, context, clock, 'billing.invoice.issued', 'invoice', row.id, undefined, presentInvoice(row));
  return presentInvoice(row);
}

export function createPaymentService(options: PaymentOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const settings = options.settings ?? gymSettingsAccessor;
  const caughtUp = options.caughtUp ?? (gymId => ensureCaughtUp(gymId, scope));
  const transitions = options.transitions ?? createInvoiceTransitions({ scope, clock });
  const dependencies = { ...options, scope, clock, settings, transitions, caughtUp };
  const mutations = createPaymentMutations(dependencies);
  const providerFor = async (gymId: string) => await options.paymentsFor?.(gymId)
    ?? paymentUnavailable('payments_unavailable', 'Stripe is unavailable; existing card or Checkout payments must be resolved before recording cash');
  const reconciliation = createReconciliation({ scope, clock, settings, transitions, payments: providerFor });
  /**
   * Reads a flagged Checkout debit from Stripe, outside any transaction, as this gym's debit for this invoice. Refusals:
   * no Stripe key saved is `debit_unconfigured`; a read Stripe refuses for a lasting reason, a rejected key included, is
   * `debit_unreadable`; an outage (or a provider lookup that throws, which is logged) is `payments_unavailable`; an
   * intent held for another gym, with no gym tag, or naming another invoice is `debit_mismatch`; an intent Stripe has no
   * record of under the current key is `debit_unknown`.
   */
  async function readDebit(context: MutationContext, invoiceId: string, paymentIntentId: string, log: string,
    readOptions?: { includeSuccessTime: true }): Promise<Exclude<ChargeOutcome, { status: 'unknown' }>> {
    const unavailable = () => paymentUnavailable('payments_unavailable', 'Stripe is unavailable; check the bank debit again shortly');
    let provider: Payments | null | undefined;
    try { provider = await options.paymentsFor?.(context.gymId); }
    catch (error) {
      logError(log + '.provider_failed', { gymId: context.gymId, invoiceId }, error);
      return unavailable();
    }
    if (!provider) paymentConflict('debit_unconfigured', 'No Stripe key is saved; the bank debit cannot be checked');
    let current: ChargeOutcome;
    const reference = { kind: 'charge', id: paymentIntentId } as const;
    try { current = await (readOptions ? provider.findCharge(reference, readOptions) : provider.findCharge(reference)); }
    catch (error) {
      // A rejected or rolled key fails every read the same way until it is replaced, so it is no passing outage.
      if (isProviderOutage(error) && !rejectedKey(error)) return unavailable();
      logError(log + '.unreadable', { gymId: context.gymId, invoiceId }, error);
      return paymentConflict('debit_unreadable', 'Stripe refused to read this debit with the current key');
    }
    if (current.status === 'unknown') {
      if (current.notForGym) paymentConflict('debit_mismatch', "Stripe's record of this debit does not match this invoice");
      paymentConflict('debit_unknown', 'Stripe has no record of this debit under the current key');
    }
    if (current.id !== paymentIntentId || current.metadata.gymId !== context.gymId
      || (current.metadata.invoiceId !== undefined && current.metadata.invoiceId !== invoiceId))
      paymentConflict('debit_mismatch', "Stripe's record of this debit does not match this invoice");
    return current;
  }
  async function getInvoice(gymId: string, id: string) {
    return scope(gymId, async tx => {
      const row = await loadInvoice(tx, id);
      const lines = await tx.select().from(invoiceLineItems).where(eq(invoiceLineItems.invoiceId, id))
        .orderBy(asc(invoiceLineItems.kind), asc(invoiceLineItems.id));
      const paid = await tx.select().from(payments).where(eq(payments.invoiceId, id)).orderBy(asc(payments.id));
      const returned = await tx.select({ refund: refunds }).from(refunds).innerJoin(payments, eq(payments.id, refunds.paymentId))
        .where(eq(payments.invoiceId, id)).orderBy(asc(refunds.id));
      const flagged = row.status === 'processing' ? await flaggedDebit(tx, row) : null;
      const debitFlagged = flagged !== null;
      const debitMismatch = flagged !== null && await recordableMismatch(tx, id, flagged);
      const stripeRefundLeftCents = await stripeRefundLeft(tx, id);
      // What a lost dispute took of each payment, which a refund the app makes can't take again (`applyRefund`).
      const lost = await lostToDispute(tx, id), overcharged = await overchargedAmounts(tx, row);
      const reversals = await invoiceReversals(tx, id), again = await collectAgainDetail(tx, row);
      const review = await openCheckoutReview(tx, id), settled = await recordedCheckouts(tx, id);
      const withLost = (payment: typeof paid[number]) => {
        const lostToDisputeCents = lost(payment), overchargedCents = overcharged(payment);
        const { stripeOnly, notChargedCents } = unrefundable(payment, settled.get(payment.paymentIntentId ?? ''));
        return { ...presentPayment(payment), ...(lostToDisputeCents > 0 ? { lostToDisputeCents } : {}), ...(overchargedCents > 0 ? { overchargedCents } : {}),
          ...(stripeOnly ? { refundInStripeOnly: true as const } : {}), ...(notChargedCents ? { notChargedCents } : {}) };
      };
      return c.invoiceDetailSchema.parse({ invoice: presentInvoice(row), debitFlagged, debitMismatch, ...(stripeRefundLeftCents ? { stripeRefundLeftCents } : {}),
        ...(review ? { checkoutReview: { paymentIntentId: review.paymentIntentId, mismatch: review.mismatch, reportedAmountCents: review.reportedAmountCents,
          reportedCurrency: review.reportedCurrency, reportedAt: review.recordedAt.toISOString() } } : {}),
        ...(reversals.length ? { reversals: reversals.map(reversal => ({ ...reversal, reversedAt: reversal.reversedAt.toISOString() })) } : {}),
        ...(again ? { collectAgain: again } : {}),
        lineItems: lines.map(({ gymId: _gym, createdAt, ...line }) => ({ ...line, createdAt: createdAt.toISOString() })),
        payments: paid.map(withLost), refunds: returned.map(r => presentRefund(r.refund)) });
    });
  }
  return {
    ...mutations, getInvoice, recordStripeRefund: createStripeRefundRecord({ scope, clock, caughtUp }),
    collectAgain: createCollectAgain({ scope, clock, settings }),
    settleCheckout: createCheckoutSettlement({ scope, clock, transitions, paymentsFor: options.paymentsFor, jobs: options.jobs, recovery: options.recovery }),
    /**
     * Expires the Checkout an open or past-due invoice still stores as `sessionId` and reconciles it, as recording a cash
     * payment does; `none` when the invoice can't be paid or stores no session or another one, and `review` when the
     * completed Checkout waits for staff.
     */
    async releaseStoredCheckout(context: MutationContext, invoiceId: string, sessionId: string): Promise<'none' | 'released' | 'paid' | 'changed' | 'processing' | 'review'> {
      const invoice = await scope(context.gymId, tx => loadInvoice(tx, invoiceId));
      if (!['open', 'past_due'].includes(invoice.status) || invoice.checkoutSessionId !== sessionId) return 'none';
      return releaseCheckout(context.gymId, invoiceId, sessionId, await providerFor(context.gymId), reconciliation, scope, context);
    },
    async voidInvoice(context: MutationContext, invoiceId: string, input: c.VoidInvoiceRequest) {
      const request = c.voidInvoiceRequestSchema.parse(input);
      const unpaid = (status: string) => ['open', 'past_due'].includes(status);
      const loaded = await scope(context.gymId, async tx => {
        const invoice = await loadInvoice(tx, invoiceId);
        // Before any provider work is released: a completed Checkout waiting for staff refuses the void whatever else is open.
        if (unpaid(invoice.status) && await openCheckoutReview(tx, invoiceId)) chargeSkipped(checkoutReviewReason);
        const attempts = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, invoiceId)).orderBy(desc(paymentAttempts.attemptNumber));
        return { invoice, pending: attempts.some(a => a.status === 'pending'), action: attempts.find(a => a.status === 'requires_action') };
      });
      // Release the provider work that blocks the void first, outside any transaction, as a cash payment does.
      // A pending attempt is left for the transition to refuse, with no provider call.
      if (unpaid(loaded.invoice.status) && !loaded.pending && (loaded.action || loaded.invoice.checkoutSessionId)) {
        try {
          const provider = await providerFor(context.gymId);
          if (loaded.action) {
            if (!loaded.action.paymentIntentId) paymentUnavailable('payments_unavailable', 'The action-needed payment must be reconciled first');
            if (await releaseActionNeeded(context.gymId, loaded.action.paymentIntentId, provider, reconciliation, context) === 'paid')
              paymentConflict('not_payable', 'Only unpaid invoices can be voided');
          }
          if (loaded.invoice.checkoutSessionId) {
            const released = await releaseCheckout(context.gymId, invoiceId, loaded.invoice.checkoutSessionId, provider, reconciliation, scope, context);
            if (released === 'paid') paymentConflict('not_payable', 'Only unpaid invoices can be voided');
            if (released === 'processing') chargeSkipped('pending_attempt');
            if (released === 'changed') chargeSkipped('checkout_changed');
            if (released === 'review') chargeSkipped(checkoutReviewReason);
          }
        } catch (error) {
          if (error instanceof AppError) throw error;
          paymentUnavailable('payments_unavailable', 'Stripe is unavailable; the card or Checkout payment must be released before voiding');
        }
      }
      // A reservation with no session has nothing to expire at the provider; a Checkout saving its session now fails that save.
      await scope(context.gymId, async tx => {
        const invoice = await loadInvoice(tx, invoiceId, true);
        // A reservation already past its expiry doesn't block the void, so it is left as it is and not audited.
        if (!unpaid(invoice.status) || invoice.checkoutSessionId || !invoice.checkoutExpiresAt || invoice.checkoutExpiresAt <= clock.now()) return;
        if ((await tx.select({ id: paymentAttempts.id }).from(paymentAttempts).where(and(eq(paymentAttempts.invoiceId, invoiceId),
          inArray(paymentAttempts.status, ['pending', 'requires_action']))).limit(1)).length) return;
        await tx.update(invoices).set({ checkoutExpiresAt: null }).where(eq(invoices.id, invoiceId));
        await catalogAudit(tx, context, clock, 'billing.checkout.reservation_cleared', 'invoice', invoiceId,
          { checkoutExpiresAt: invoice.checkoutExpiresAt.toISOString() }, { checkoutExpiresAt: null });
      });
      await transitions.voidInvoice(context, { ...request, invoiceId });
      return (await getInvoice(context.gymId, invoiceId)).invoice;
    },
    async charge(context: MutationContext, invoiceId: string) {
      const row = await scope(context.gymId, tx => loadInvoice(tx, invoiceId));
      if (row.amountCents === 0) paymentConflict('zero_invoice', 'A zero-value invoice cannot be charged from this action');
      if (hasOpenDispute(row)) paymentConflict('open_dispute', 'Invoice has an open dispute');
      if (!options.runner) paymentUnavailable('runner_unavailable', 'Card collection is not configured');
      let result;
      try { result = await options.runner.charge(context.gymId, invoiceId, { mode: 'staff', context }); }
      catch (error) {
        if (error instanceof AppError) throw error;
        paymentUnavailable('payments_unavailable', 'Stripe is unavailable; check back shortly while the charge is reconciled');
      }
      switch (result.status) {
        case 'skipped': return chargeSkipped(result.reason);
        case 'settled_zero': return paymentConflict('zero_invoice', 'A zero-value invoice has no card attempt');
        case 'succeeded': case 'failed': case 'action_required': case 'pending': case 'processing': case 'unknown':
          return scope(context.gymId, async tx => presentAttempt((await tx.select().from(paymentAttempts)
            .where(eq(paymentAttempts.invoiceId, invoiceId)).orderBy(desc(paymentAttempts.attemptNumber)).limit(1))[0] ?? notFound()));
        default: { const exhaustive: never = result; return exhaustive; }
      }
    },
    async releaseHold(context: MutationContext, invoiceId: string) {
      // The transition releases the hold and queues the failure notice a held erased-household debit skipped, in one transaction.
      await transitions.releaseHold(context, { invoiceId: c.idSchema.parse(invoiceId) });
      return scope(context.gymId, async tx => presentInvoice(await loadInvoice(tx, invoiceId)));
    },
    /**
     * Stops waiting for a Checkout bank debit the sweep flagged for checking. Stripe is read after the click, and only an
     * intent it reports failed or cancelled releases the invoice; nothing is written to Stripe. A debit that failed on an
     * unusable bank account also revokes that saved method, only when the intent's metadata names this invoice and its
     * customer is the household's. Refusals: no Stripe key saved is `debit_unconfigured`; a read Stripe refuses for a
     * lasting reason, a rejected key included, is `debit_unreadable`; an outage (or a provider lookup that throws, which
     * is logged) is `payments_unavailable`; an intent held for another gym, with no gym tag, or naming another invoice is
     * `debit_mismatch`; an intent Stripe has no record of under the current key is `debit_unknown`, which can't be
     * released here; a release that loses to a new bank debit is `debit_not_stuck`. While the payment intents' catch-up
     * step isn't done, a newer debit may be only in its audit row, so Stripe isn't read and nothing is released: `catchup_failed`.
     */
    async releaseProcessing(context: MutationContext, invoiceId: string) {
      const behind = await caughtUp(context.gymId);
      const { paymentIntentId, customerId } = await scope(context.gymId, async tx => {
        const row = await loadInvoice(tx, invoiceId, true);
        if (row.status !== 'processing') notProcessing();
        if (behind.includes(paymentIntentsCatchup.key))
          paymentUnavailable('catchup_failed', 'The upgrade is still finishing, so the invoice still waits for the bank debit; try again in a few minutes');
        const latest = await flaggedDebit(tx, row);
        if (latest === null) paymentConflict('debit_not_stuck', 'This bank debit has not been flagged for checking');
        const household = await loadHousehold(tx, row.householdId);
        return { paymentIntentId: latest, customerId: household.stripeCustomerId };
      });
      const current = await readDebit(context, invoiceId, paymentIntentId, 'billing.processing_release');
      switch (current.status) {
        case 'succeeded': return paymentConflict('debit_paid', 'Stripe reports this debit as paid');
        case 'processing': return paymentConflict('debit_processing', 'Stripe reports this debit as still processing');
        case 'pending': case 'action_required': return paymentConflict('debit_open', 'Stripe still shows this debit as open');
        case 'failed': break;
        default: { const exhaustive: never = current; return exhaustive; }
      }
      const released = await transitions.releaseProcessing(context, { invoiceId, paymentIntentId, code: current.code,
        ...(current.code === 'payment_method_unusable' && current.paymentMethodId && current.metadata.invoiceId === invoiceId
          && customerId !== null && current.customerId === customerId
          ? { paymentMethodId: current.paymentMethodId } : {}) });
      if (released.outcome === 'ignored') {
        // A new bank debit that started meanwhile leaves the invoice processing again, on a debit not yet flagged.
        const now = await scope(context.gymId, tx => loadInvoice(tx, invoiceId));
        if (now.status === 'processing') paymentConflict('debit_not_stuck', 'This bank debit has not been flagged for checking');
        notProcessing();
      }
      return scope(context.gymId, async tx => presentInvoice(await loadInvoice(tx, invoiceId)));
    },
    /**
     * The owner records a settled Checkout bank debit the sweep flagged because its Stripe customer isn't the household's.
     * Every call reads the debit from Stripe after the click; a call without `confirm` only returns it, and one with
     * `confirm` records it once, only when Stripe still names the payment and customer the owner checked. Refusals beyond
     * `readDebit`'s: an invoice already paid is `already_paid`, one not processing is `not_processing`; a latest debit not
     * flagged for a customer mismatch, or with a charge-runner attempt that hasn't ended as failed or canceled
     * (`recordableMismatch`), is `debit_not_flagged`; one Stripe reports still processing is `debit_processing`,
     * open `debit_open`, failed or cancelled `debit_failed`; an amount or currency other than the invoice's is
     * `debit_amount_mismatch`; a debit or customer other than the confirmed ones is `debit_changed`.
     */
    async recordFlaggedDebit(context: MutationContext, invoiceId: string, input: c.RecordFlaggedDebitRequest) {
      const { confirm } = c.recordFlaggedDebitRequestSchema.parse(input);
      await caughtUp(context.gymId);
      const notFlagged = () => paymentConflict('debit_not_flagged',
        'This bank debit has not been flagged for a customer mismatch, or the billing run is still handling it');
      const flagged = () => scope(context.gymId, async tx => {
        const row = await loadInvoice(tx, invoiceId);
        if (['paid', 'partially_refunded', 'refunded'].includes(row.status)) paymentConflict('already_paid', 'Invoice is already paid');
        if (row.status !== 'processing') notProcessing();
        const latest = (await processingIntents(tx, row.id)).at(-1);
        if (latest === undefined || !await recordableMismatch(tx, row.id, latest)) return notFlagged();
        return { row, paymentIntentId: latest, household: await loadHousehold(tx, row.householdId) };
      });
      const { row, paymentIntentId, household } = await flagged();
      const current = await readDebit(context, invoiceId, paymentIntentId, 'billing.flagged_debit', { includeSuccessTime: true });
      switch (current.status) {
        case 'succeeded': break;
        case 'processing': return paymentConflict('debit_processing', 'Stripe reports this debit as still processing');
        case 'pending': case 'action_required': return paymentConflict('debit_open', 'Stripe still shows this debit as open');
        case 'failed': return paymentConflict('debit_failed', 'Stripe reports this debit as failed or cancelled');
        default: { const exhaustive: never = current; return exhaustive; }
      }
      // A debit the sweep flagged for its customer names one; one that names none isn't that debit.
      if (!current.customerId) paymentConflict('debit_mismatch', "Stripe's record of this debit does not match this invoice");
      const currency = current.currency.toUpperCase();
      if (current.amount !== row.amountCents || currency !== row.currency)
        paymentConflict('debit_amount_mismatch', "Stripe's amount for this debit is not the invoice's");
      const settledAt = current.succeededAt;
      if (!settledAt || !Number.isFinite(settledAt.getTime()) || !current.latestChargeId)
        paymentUnavailable('payments_unavailable', 'Stripe has not reported when this debit settled; check it again shortly');
      const debit = c.flaggedDebitSchema.parse({ paymentIntentId, amountCents: current.amount, currency,
        stripeCustomerId: current.customerId, householdCustomerId: household.stripeCustomerId, settledAt: settledAt.toISOString() });
      if (!confirm) return { debit, invoice: null };
      if (confirm.paymentIntentId !== paymentIntentId || confirm.stripeCustomerId !== current.customerId)
        paymentConflict('debit_changed', 'Stripe reports another debit or customer than the one checked; check it again');
      // Checkout copies its signed link's ID to the intent; one that isn't an ID names no link of this app.
      const link = c.idSchema.safeParse(current.metadata.linkId);
      const recorded = await transitions.recordFlaggedDebit(context, { invoiceId, paymentId: uuidv7(), paymentIntentId,
        ...(link.success ? { linkId: link.data } : {}),
        chargeId: current.latestChargeId, amountCents: current.amount, currency, paidAt: debit.settledAt,
        method: current.paymentMethodType && current.paymentMethodType !== 'card' ? 'bank_debit' : 'card',
        stripeCustomerId: current.customerId });
      // A webhook, a repeat or a new bank debit got there first: say which, as a fresh check would.
      if (recorded.outcome !== 'applied') {
        await flagged();
        paymentConflict('debit_changed', 'This debit changed while it was being recorded; check it again');
      }
      return { debit, invoice: await scope(context.gymId, async tx => presentInvoice(await loadInvoice(tx, invoiceId))) };
    },
    async listInvoices(gymId: string, input: unknown) {
      const q = c.invoiceListQuerySchema.parse(input);
      return scope(gymId, async tx => {
        if (q.householdId) await loadHousehold(tx, q.householdId);
        const where = and(q.householdId ? eq(invoices.householdId, q.householdId) : undefined,
          q.kind ? eq(invoices.kind, q.kind) : undefined, q.status ? eq(invoices.status, q.status) : undefined,
          q.dueFrom ? gte(invoices.dueOn, q.dueFrom) : undefined, q.dueThrough ? lte(invoices.dueOn, q.dueThrough) : undefined,
          q.dispute === 'open' ? and(isNotNull(invoices.disputeId), or(isNull(invoices.disputeStatus),
            notInArray(invoices.disputeStatus, [...c.terminalDisputeStatuses]))) : undefined,
          q.dispute === 'lost' ? reversedInvoice(tx) : undefined,
          q.refundOwed === 'cash' ? owedBackInvoiceCondition(gymId) : undefined);
        const total = await tx.$count(invoices, where);
        const rows = await tx.select().from(invoices).where(where).orderBy(desc(invoices.createdAt), desc(invoices.id)).limit(q.limit).offset(q.offset);
        return { data: rows.map(presentInvoice), pagination: { limit: q.limit, offset: q.offset, total } };
      });
    },
    async createOneOff(context: MutationContext, input: c.CreateOneOffInvoiceRequest) {
      const request = c.createOneOffInvoiceRequestSchema.parse(input), gym = await settings.get(context.gymId);
      const invoice = await scope(context.gymId, async tx => {
        await loadHousehold(tx, request.householdId);
        let description: string, amountCents: number, currency: c.Currency, taxIds: string[], chargeTypeId: string | undefined;
        if (request.source === 'charge_type') {
          const row = (await tx.select().from(chargeTypes).where(eq(chargeTypes.id, request.chargeTypeId)).for('share'))[0] ?? notFound();
          if (!row.active) paymentConflict('charge_type_inactive', 'Charge type is inactive');
          description = row.name; amountCents = row.amountCents; currency = c.currencySchema.parse(row.currency); chargeTypeId = row.id;
          taxIds = (await tx.select().from(chargeTypeTaxRates).where(eq(chargeTypeTaxRates.chargeTypeId, row.id))).map(t => t.taxRateId);
        } else { ({ description, amountCents, currency } = request); taxIds = request.taxRateIds; }
        if (currency !== gym.currency) paymentConflict('currency_mismatch', 'Currency does not match the gym');
        return issueOneOff(tx, context, clock, { householdId: request.householdId, dueOn: request.dueOn,
          description, amountCents, currency, ...(chargeTypeId ? { chargeTypeId } : {}) }, taxIds,
        chargeTypeId ? async () => (await tx.select().from(chargeTypeTaxRates)
          .where(eq(chargeTypeTaxRates.chargeTypeId, chargeTypeId))).map(link => link.taxRateId) : undefined);
      });
      if (invoice.amountCents === 0) {
        try { return { ...invoice, ...(await transitions.settleZero(context, { invoiceId: invoice.id })).invoice }; }
        catch (error) { logError('billing.one_off.settle_failed', { gymId: context.gymId, invoiceId: invoice.id }, error); }
      }
      return invoice;
    },
    async manualPayment(context: MutationContext, invoiceId: string, input: c.RecordManualPaymentRequest) {
      const request = c.recordManualPaymentRequestSchema.parse(input), paymentId = uuidv7();
      const loaded = await scope(context.gymId, async tx => {
        const invoice = await loadInvoice(tx, invoiceId, true);
        if (['paid', 'partially_refunded', 'refunded'].includes(invoice.status)) paymentConflict('already_paid', 'Invoice is already paid');
        if (!['open', 'past_due'].includes(invoice.status)) paymentConflict('not_payable', 'Invoice is not available for collection');
        if (hasOpenDispute(invoice)) paymentConflict('open_dispute', 'Invoice has an open dispute');
        if (await openCheckoutReview(tx, invoiceId)) chargeSkipped(checkoutReviewReason);
        if (request.amountCents !== invoice.amountCents || request.currency !== invoice.currency)
          paymentConflict('payment_mismatch', 'Payment amount or currency does not match');
        const attempts = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, invoiceId)).orderBy(desc(paymentAttempts.attemptNumber));
        if (attempts.some(a => a.status === 'pending')) chargeSkipped('pending_attempt');
        return { invoice, action: attempts.find(a => a.status === 'requires_action') };
      });
      if (loaded.action || loaded.invoice.checkoutSessionId) {
        try {
          const provider = await providerFor(context.gymId);
          if (loaded.action) {
            if (!loaded.action.paymentIntentId) paymentUnavailable('payments_unavailable', 'The action-needed payment must be reconciled first');
            if (await releaseActionNeeded(context.gymId, loaded.action.paymentIntentId, provider, reconciliation, context) === 'paid')
              paymentConflict('already_paid', 'Invoice is already paid');
          }
          if (loaded.invoice.checkoutSessionId) {
            const released = await releaseCheckout(context.gymId, invoiceId, loaded.invoice.checkoutSessionId, provider, reconciliation, scope, context);
            if (released === 'paid') paymentConflict('already_paid', 'Invoice is already paid');
            if (released === 'processing') chargeSkipped('pending_attempt');
            if (released === 'changed') chargeSkipped('checkout_changed');
            if (released === 'review') chargeSkipped(checkoutReviewReason);
          }
        } catch (error) {
          if (error instanceof AppError) throw error;
          paymentUnavailable('payments_unavailable', 'Stripe is unavailable; resolve the card or Checkout payment before recording cash');
        }
      }
      // The transition takes the same invoice lock and enforces the exact amount and terminal-state guard.
      await scope(context.gymId, async tx => { await requireCollectible(tx, await loadInvoice(tx, invoiceId, true)); });
      const { reference, ...money } = request;
      await transitions.manualPayment(context, { ...money, invoiceId, paymentId, ...(reference ? { reference } : {}) });
      return scope(context.gymId, async tx => {
        const row = await loadInvoice(tx, invoiceId, true);
        const payment = (await tx.select().from(payments).where(eq(payments.id, paymentId)))[0] ?? notFound();
        if (row.needsReview) {
          await tx.update(invoices).set({ needsReview: false }).where(eq(invoices.id, invoiceId));
          await catalogAudit(tx, context, clock, 'billing.invoice.review_cleared_by_payment', 'invoice', invoiceId,
            { needsReview: true }, { needsReview: false, paymentId });
        }
        return presentPayment(payment);
      });
    },
    async listPayments(gymId: string, input: unknown) {
      const q = c.billingPaymentListQuerySchema.parse(input);
      return scope(gymId, async tx => {
        if (q.invoiceId) await loadInvoice(tx, q.invoiceId);
        const where = and(q.invoiceId ? eq(payments.invoiceId, q.invoiceId) : undefined, q.method ? eq(payments.method, q.method) : undefined);
        const total = await tx.$count(payments, where);
        const rows = await tx.select().from(payments).where(where).orderBy(desc(payments.paidAt), desc(payments.id)).limit(q.limit).offset(q.offset);
        return { data: rows.map(presentPayment), pagination: { limit: q.limit, offset: q.offset, total } };
      });
    },
    async listRefunds(gymId: string, input: unknown) {
      const q = c.billingRefundListQuerySchema.parse(input);
      return scope(gymId, async tx => {
        if (q.paymentId && !(await tx.select({ id: payments.id }).from(payments).where(eq(payments.id, q.paymentId)))[0]) notFound();
        const where = and(q.paymentId ? eq(refunds.paymentId, q.paymentId) : undefined, q.status ? eq(refunds.status, q.status) : undefined);
        const total = await tx.$count(refunds, where);
        const rows = await tx.select().from(refunds).where(where).orderBy(desc(refunds.createdAt), desc(refunds.id)).limit(q.limit).offset(q.offset);
        return { data: rows.map(presentRefund), pagination: { limit: q.limit, offset: q.offset, total } };
      });
    },
  };
}
export type PaymentService = ReturnType<typeof createPaymentService>;
