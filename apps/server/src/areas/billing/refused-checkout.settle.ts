// SPDX-License-Identifier: AGPL-3.0-only
import { eq, or } from 'drizzle-orm';
import { paymentAttempts, payments, uuidv7, type forGym, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { logError } from '../../core/log.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import type { JobRecovery, Jobs } from '../../infra/jobs/index.js';
import { isProviderOutage, type ChargeOutcome, type Dispute, type Payments, type Refund } from '../../infra/payments/index.js';
import { paymentConflict, paymentUnavailable } from './payments.errors.js';
import { loadHousehold, loadInvoice, presentInvoice, rejectedKey } from './payments.js';
import { excessCents, openCheckoutReview, refusedPayment, reviewDisputes, reviewEnd, type RefusedCheckout } from './refused-checkout.js';
import type { CheckoutReviewTransitions } from './transitions/refused-checkout.js';
import { createCardHandlers } from './webhooks/handlers/methods.js';
import { queueReviewedVoids } from '../privates/cancel.js';

interface Options {
  scope: typeof forGym;
  clock: Clock;
  jobs?: Pick<Jobs, 'enqueue'> | undefined;
  recovery?: Pick<JobRecovery, 'failedJobs' | 'retryFailed'> | undefined;
  transitions: Pick<CheckoutReviewTransitions, 'recordRefusedCheckout' | 'releaseRefusedCheckout'>;
  paymentsFor?: ((gymId: string) => Promise<Payments | null>) | undefined;
}
type Known = Exclude<ChargeOutcome, { status: 'unknown' }>;
const payable = ['open', 'past_due'];

/**
 * Staff settle the invoice's earliest completed Checkout the app couldn't record (`refused-checkout.ts`). Every call reads
 * the payment, its refunds and the disputes the review keeps from Stripe first, outside any transaction, and writes nothing
 * there. Without `confirm` it only answers what Stripe says and which ways are open; `record` marks the invoice as paid for
 * its own amount, with those disputes, and `release` lets go of the Checkout, whose payment staff then refund in Stripe.
 *
 * Recording needs a payment Stripe reports as succeeded and not refunded, but for what it took over the invoice's amount
 * (`excessCents`), and an invoice still unpaid. Letting go needs nothing from Stripe but that the payment isn't on its way:
 * it also works without a Stripe key and for a payment the saved key doesn't know, or the invoice would be stuck again.
 * Repeating a confirmed action changes nothing.
 *
 * Settling also finishes what the review had stopped: recording saves the card the Checkout collected for the household's
 * customer, and either way a cancelled private lesson's void is queued again (`queueReviewedVoids`; hourly without `jobs`).
 *
 * Refusals: nothing waiting is `checkout_not_in_review`; another payment than the confirmed one, or one that changed
 * meanwhile, is `checkout_review_changed`; a read Stripe refuses for a lasting reason is `checkout_unreadable`, and an
 * outage `payments_unavailable`; a payment still on its way is `checkout_unfinished`; one that can't be recorded is
 * `checkout_refunded`, `checkout_not_paid`, `checkout_recorded_elsewhere` or, for the invoice, `not_payable`.
 */
export function createCheckoutSettlement({ scope, clock, transitions, paymentsFor, jobs, recovery }: Options) {
  const cards = createCardHandlers({ scope, clock });
  /** The payment as Stripe has it now, or null when no key is saved or the saved one has no such payment of this gym. */
  async function read(gymId: string, invoiceId: string, review: RefusedCheckout):
    Promise<{ outcome: Known; refunds: readonly Refund[]; refundedCents: number; disputes: Dispute[] } | null> {
    const { paymentIntentId } = review;
    const unavailable = () => paymentUnavailable('payments_unavailable', 'Stripe is unavailable; check the payment again shortly');
    let provider: Payments | null | undefined;
    try { provider = await paymentsFor?.(gymId); }
    catch (error) {
      logError('billing.checkout_review.provider_failed', { gymId, invoiceId }, error);
      return unavailable();
    }
    if (!provider) return null;
    try {
      const outcome = await provider.findCharge({ kind: 'charge', id: paymentIntentId }, { includeSuccessTime: true });
      if (outcome.status === 'unknown' || outcome.id !== paymentIntentId || outcome.metadata.gymId !== gymId) return null;
      const refunds = outcome.status === 'succeeded' ? await provider.listRefunds(paymentIntentId) : [];
      const refundedCents = refunds.filter(refund => !c.refundReleased(refund)).reduce((sum, refund) => sum + refund.amount, 0);
      const disputes: Dispute[] = [];
      for (const { id } of reviewDisputes(review)) {
        const disputed = await provider.readPaymentObject({ kind: 'dispute', id });
        if (disputed.status === 'found' && disputed.value.kind === 'dispute') disputes.push(disputed.value.object);
      }
      return { outcome, refunds, refundedCents, disputes };
    } catch (error) {
      // A rejected or rolled key fails every read the same way until it is replaced, so it is no passing outage.
      if (isProviderOutage(error) && !rejectedKey(error)) return unavailable();
      logError('billing.checkout_review.unreadable', { gymId, invoiceId }, error);
      return paymentConflict('checkout_unreadable', 'Stripe refused to read this payment with the current key');
    }
  }
  /** Whether the payment already stands on an invoice, or belongs to a charge the app made for another one. */
  async function takenElsewhere(tx: Transaction, invoiceId: string, outcome: Known) {
    const [paid] = await tx.select({ id: payments.id }).from(payments).where(or(eq(payments.paymentIntentId, outcome.id),
      ...(outcome.latestChargeId ? [eq(payments.chargeId, outcome.latestChargeId)] : []))).limit(1);
    const [attempt] = await tx.select({ invoiceId: paymentAttempts.invoiceId }).from(paymentAttempts)
      .where(eq(paymentAttempts.paymentIntentId, outcome.id)).limit(1);
    return !!paid || !!attempt && attempt.invoiceId !== invoiceId;
  }
  /** The decision is already recorded, so a failure here is logged and never answered as if it weren't. */
  async function afterwards(event: string, gymId: string, invoiceId: string, step: () => Promise<unknown>) {
    try { await step(); }
    catch (error) { logError('billing.checkout_review.' + event, { gymId, invoiceId }, error); }
  }
  /**
   * Saves the card a recorded Checkout collected, as its event would have (`checkout.session.completed`), but makes it the
   * default only when the household has none it can charge: staff or the payer may have chosen one while it waited. Only the caller's
   * customer, which is the household's: one saved on another Stripe customer stays there, and the settled message says how
   * to import it, as it does when this fails.
   */
  async function saveCard(gymId: string, sessionId: string, customerId: string) {
    const provider = await paymentsFor?.(gymId), found = await provider?.readPaymentObject({ kind: 'checkout', id: sessionId });
    if (!provider || found?.status !== 'found' || found.value.kind !== 'checkout') throw new Error('Recorded Checkout is unresolved');
    const session = found.value.object;
    if (!session.savesCard || session.metadata.gymId !== gymId || session.customerId !== customerId) return;
    if (!session.paymentMethodId) throw new Error('Collected payment method is unresolved');
    await cards.collect(gymId, provider, customerId, session.paymentMethodId, session.mandateId, undefined, { keepDefault: true });
  }
  return async (context: MutationContext, invoiceId: string, input: c.SettleCheckoutRequest): Promise<{ payment: c.CheckoutPayment | null; invoice: c.Invoice | null }> => {
    const { confirm } = c.settleCheckoutRequestSchema.parse(input), { gymId } = context;
    const changed = () => paymentConflict('checkout_review_changed', 'This payment changed while it was being settled; check it again');
    /** The invoice when it already was settled the confirmed way, so a repeated request answers like the first. */
    const repeated = () => scope(gymId, async tx => {
      if (!confirm) return null;
      const row = await refusedPayment(tx, confirm.paymentIntentId), invoice = await loadInvoice(tx, invoiceId);
      return row?.invoiceId === invoice.id && row.resolvedCode === (confirm.action === 'record' ? reviewEnd.recorded : reviewEnd.released)
        ? { payment: null, invoice: presentInvoice(invoice) } : null;
    });
    const loaded = await scope(gymId, async tx => {
      const invoice = await loadInvoice(tx, invoiceId), household = await loadHousehold(tx, invoice.householdId);
      return { invoice, household, review: await openCheckoutReview(tx, invoice.id) };
    });
    const { invoice, household, review } = loaded;
    if (!review || confirm && confirm.paymentIntentId !== review.paymentIntentId) {
      const done = await repeated();
      if (done) return done;
      return review ? changed() : paymentConflict('checkout_not_in_review', 'No completed Checkout of this invoice waits to be settled');
    }
    const { paymentIntentId } = review, current = await read(gymId, invoice.id, review), outcome = current?.outcome;
    const status = !outcome ? 'unknown' as const
      : outcome.status === 'pending' || outcome.status === 'action_required' ? 'open' as const : outcome.status;
    const reported = { amountCents: outcome?.amount ?? review.reportedAmountCents, currency: outcome?.currency.toUpperCase() ?? review.reportedCurrency };
    // Giving back only what Stripe took over the invoice's amount leaves the invoice paid in full, so it can be recorded.
    const refunded = !!current && current.refundedCents > excessCents(invoice, { reportedAmountCents: reported.amountCents, reportedCurrency: reported.currency });
    const taken = !!outcome && await scope(gymId, tx => takenElsewhere(tx, invoice.id, outcome));
    // Stripe answers a success without its charge or its time only while it is still writing them: staff check it again.
    const paid = outcome?.status === 'succeeded' && outcome.latestChargeId && outcome.succeededAt && Number.isFinite(outcome.succeededAt.getTime())
      ? { outcome, chargeId: outcome.latestChargeId, paidAt: outcome.succeededAt.toISOString() } : null;
    const canRelease = status !== 'processing' && status !== 'open';
    const payment = c.checkoutPaymentSchema.parse({ paymentIntentId, mismatch: review.mismatch, status, ...reported,
      stripeCustomerId: outcome?.customerId || null, householdCustomerId: household.stripeCustomerId, refunded,
      canRecord: !!paid && !refunded && !taken && payable.includes(invoice.status), canRelease });
    if (!confirm) return { payment, invoice: null };
    if (!canRelease) paymentConflict('checkout_unfinished', 'Stripe has not finished this payment; settle it once it has');
    if (confirm.action === 'record') {
      if (!payable.includes(invoice.status)) paymentConflict('not_payable', 'Invoice is not available for collection');
      if (status !== 'succeeded') paymentConflict('checkout_not_paid', 'Stripe does not report this payment as paid');
      if (refunded) paymentConflict('checkout_refunded', 'This payment was refunded in Stripe, so it cannot pay the invoice');
      if (taken) paymentConflict('checkout_recorded_elsewhere', 'This payment is already recorded on an invoice');
      if (!paid) return paymentUnavailable('payments_unavailable', 'Stripe has not reported when this payment was made; check it again shortly');
      // Never without every dispute it goes on the invoice with: their own events are over, so nothing would add one later.
      if ((current?.disputes.length ?? 0) < reviewDisputes(review).length)
        return paymentUnavailable('payments_unavailable', 'Stripe did not return a dispute of this payment; check it again shortly');
    }
    const settled = confirm.action === 'record' && paid
      ? await transitions.recordRefusedCheckout(context, { invoiceId: invoice.id, paymentId: uuidv7(), paymentIntentId, chargeId: paid.chargeId,
        paidAt: paid.paidAt, method: paid.outcome.paymentMethodType && paid.outcome.paymentMethodType !== 'card' ? 'bank_debit' : 'card',
        stripeCustomerId: paid.outcome.customerId, reported, seen: review, disputes: current?.disputes ?? [],
        refunds: current?.refunds ?? [] })
      : await transitions.releaseRefusedCheckout(context, { invoiceId: invoice.id, paymentIntentId });
    // A colleague or a report from Stripe got there first.
    if (settled.outcome !== 'applied') return await repeated() ?? changed();
    if (confirm.action === 'record' && outcome && outcome.customerId === household.stripeCustomerId)
      await afterwards('card_failed', gymId, invoice.id, () => saveCard(gymId, review.checkoutSessionId, outcome.customerId));
    if (jobs) await afterwards('void_queue_failed', gymId, invoice.id, () => queueReviewedVoids({ scope, clock, jobs, recovery }, gymId, invoice.id));
    return { payment, invoice: await scope(gymId, async tx => presentInvoice(await loadInvoice(tx, invoice.id))) };
  };
}
