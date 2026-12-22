// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, isNull } from 'drizzle-orm';
import { invoicePaymentIntents, type Transaction } from '@plaingym/db';
import { refundReleased } from '@plaingym/shared/contracts';
import type { Refund } from '../../infra/payments/index.js';

/**
 * A completed Checkout whose payment the app couldn't record: one `checkout_refused` review row per Stripe payment, open
 * until staff settle it (`transitions/refused-checkout.ts`). The reads here are what every path that would charge, void,
 * pay or record something asks. Called inside forGym.
 */
type IntentRow = typeof invoicePaymentIntents.$inferSelect;
export type RefusedCheckout = IntentRow & { checkoutSessionId: string; mismatch: NonNullable<IntentRow['mismatch']>;
  reportedAmountCents: number; reportedCurrency: string };
export type CheckoutMismatch = RefusedCheckout['mismatch'];

/** How a review ended, as its `resolved_code` says (`packages/db`, `invoice_payment_intents`). */
export const reviewEnd = { recorded: 'recorded', released: 'released', failed: 'failed', matched: 'matched', testCleared: 'test_cleared' } as const;
/** A reason a path that would collect, void or pay an invoice gives while one of its Checkouts waits for staff. */
export const checkoutReviewReason = 'checkout_review';

const refused = eq(invoicePaymentIntents.reviewReason, 'checkout_refused');
// The table's check requires the four columns with this reason, so the cast only tells the compiler.
const only = (rows: readonly IntentRow[]) => rows[0] as RefusedCheckout | undefined;

/** The invoice's earliest Checkout that still waits for staff, which is the one they settle next. */
export async function openCheckoutReview(tx: Transaction, invoiceId: string): Promise<RefusedCheckout | undefined> {
  return only(await tx.select().from(invoicePaymentIntents).where(and(eq(invoicePaymentIntents.invoiceId, invoiceId), refused,
    isNull(invoicePaymentIntents.resolvedAt))).orderBy(asc(invoicePaymentIntents.recordedAt), asc(invoicePaymentIntents.id)).limit(1));
}
/** The review of this Stripe payment, open or ended; there is at most one in a gym. */
export async function refusedPayment(tx: Transaction, paymentIntentId: string): Promise<RefusedCheckout | undefined> {
  return only(await tx.select().from(invoicePaymentIntents).where(and(eq(invoicePaymentIntents.paymentIntentId, paymentIntentId), refused)));
}
/** The review of the payment this Checkout session took. */
export async function refusedSession(tx: Transaction, sessionId: string): Promise<RefusedCheckout | undefined> {
  return only(await tx.select().from(invoicePaymentIntents).where(and(eq(invoicePaymentIntents.checkoutSessionId, sessionId), refused)).limit(1));
}
/** The payments staff recorded from a refused Checkout, by their Stripe payment. */
export async function recordedCheckouts(tx: Transaction, invoiceId: string): Promise<ReadonlyMap<string, RefusedCheckout>> {
  const rows = await tx.select().from(invoicePaymentIntents).where(and(eq(invoicePaymentIntents.invoiceId, invoiceId), refused,
    eq(invoicePaymentIntents.resolvedCode, reviewEnd.recorded)));
  return new Map(rows.map(row => [row.paymentIntentId, row as RefusedCheckout]));
}
/**
 * Whether a report about this payment may still record it: `open` waits for staff, and `settled` never records anything
 * again, whatever Stripe sends later. Null without a review, or once the review ended by itself: Stripe took no money
 * (`failed`) or reported a payment that matches (`matched`), so the next report is handled like any other.
 */
export function reviewState(row: RefusedCheckout | undefined): 'open' | 'settled' | null {
  if (!row) return null;
  if (!row.resolvedAt) return 'open';
  return row.resolvedCode === reviewEnd.failed || row.resolvedCode === reviewEnd.matched ? null : 'settled';
}
/** Every dispute the review keeps of its payment, the first one reported first, each with its latest status. */
export const reviewDisputes = (row: Pick<RefusedCheckout, 'disputeId' | 'disputeStatus' | 'otherDisputes'>) =>
  [...row.disputeId && row.disputeStatus ? [{ id: row.disputeId, status: row.disputeStatus }] : [], ...row.otherDisputes ?? []];
/**
 * What the app can't refund of a payment staff recorded from a refused Checkout: all of it when Stripe took it in another
 * currency, whose amounts don't map to the invoice's, and otherwise the part of the recorded amount Stripe never took.
 */
export function unrefundable(payment: { amountCents: number; currency: string }, row: RefusedCheckout | undefined):
  { stripeOnly: boolean; notChargedCents: number } {
  if (!row) return { stripeOnly: false, notChargedCents: 0 };
  if (row.reportedCurrency !== payment.currency) return { stripeOnly: true, notChargedCents: 0 };
  return { stripeOnly: false, notChargedCents: Math.max(0, payment.amountCents - row.reportedAmountCents) };
}
/**
 * How much more Stripe took than the payment staff recorded, in the payment's own currency. The gym never counted it, so
 * what Stripe gives back is this excess first: to refunds made there (`applyOverpaidRefund`, `transitions/refunds.ts`), and
 * what they leave of it to lost disputes (`takenByDisputes`).
 */
export const excessCents = (payment: { amountCents: number; currency: string },
  row: Pick<RefusedCheckout, 'reportedAmountCents' | 'reportedCurrency'> | undefined) =>
  row?.reportedCurrency === payment.currency ? Math.max(0, row.reportedAmountCents - payment.amountCents) : 0;
/**
 * The refunds that give such an excess back, as the review keeps them (`excess_refunds`): the succeeded ones made in Stripe,
 * without those staff recorded by hand for the invoice (`byStaff`). Sorted, so the same refunds always store the same.
 */
export function excessRefunds(refunds: readonly Refund[], byStaff: ReadonlySet<string | null> = new Set()) {
  const made = refunds.filter(refund => refund.status === 'succeeded' && refund.reservationId === undefined && !byStaff.has(refund.id))
    .map(({ id, amount }) => ({ id, amountCents: amount })).sort((a, b) => a.id.localeCompare(b.id));
  return made.length ? made : null;
}
/**
 * For a payment recorded from another currency, `excess_refunds` instead lists the refunds Stripe is known to have failed or
 * canceled, which never succeed again, each with no amount: there is no excess, and nothing else in the app has a row of
 * them. So a failure can end what staff recorded by hand only the first time it is seen (`reviewRefund`). Sorted, as above.
 */
export function failedRefunds(known: RefusedCheckout['excessRefunds'], refunds: readonly Refund[]) {
  const ids = new Set([...(known ?? []).map(({ id }) => id), ...refunds.filter(refundReleased).map(({ id }) => id)]);
  return ids.size ? [...ids].sort((a, b) => a.localeCompare(b)).map(id => ({ id, amountCents: 0 })) : null;
}
type ChargedPayment = { amountCents: number; currency: string; paymentIntentId: string | null };
/**
 * What Stripe took for each of the invoice's payments. `chargedCents`: how much of it there was to give back before its
 * refunds and disputes, which is all of it, less what Stripe never took (`unrefundable`), and nothing of one taken in
 * another currency that Stripe has since refunded in full. `excessCents`: what Stripe's refunds left of the excess it took
 * beside that. `owedLessons` has the same rules in SQL.
 */
export async function stripeAmounts(tx: Transaction, invoiceId: string) {
  const settled = await recordedCheckouts(tx, invoiceId);
  return (payment: ChargedPayment) => {
    const row = settled.get(payment.paymentIntentId ?? ''), { stripeOnly, notChargedCents } = unrefundable(payment, row);
    const returned = (row?.excessRefunds ?? []).reduce((sum, refund) => sum + refund.amountCents, 0);
    return { chargedCents: stripeOnly && row?.refundReportedAt ? 0 : payment.amountCents - notChargedCents,
      excessCents: Math.max(0, excessCents(payment, row) - returned) };
  };
}
/** The `chargedCents` of `stripeAmounts` alone. */
export async function chargedAmounts(tx: Transaction, invoiceId: string) {
  const amounts = await stripeAmounts(tx, invoiceId);
  return (payment: ChargedPayment) => amounts(payment).chargedCents;
}
