// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, isNotNull } from 'drizzle-orm';
import { disputeReversalEntries, invoiceDisputeRecords, invoices, payments, refunds, type forGym, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { refundReleased, stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { minorUnitStep } from '@plaingym/shared/money';
import type { MutationContext } from '../../../core/interfaces/common.js';
import type { Dispute } from '../../../infra/payments/index.js';
import { overAsking } from '../collection.js';
import { invoiceDisputes, isTerminalDispute, lostDispute, takenByDisputes } from '../dispute-records.js';
import { paidByHand } from '../paid-by-hand.js';
import { excessCents, recordedCheckouts, stripeAmounts } from '../refused-checkout.js';
import { soldInvoiceId } from '../sale-invoices.js';
import { stripeWriteCurrent } from '../stripe-writes.js';
import { hasUncompleted } from './effect-rows.js';
import { audit, effect, lockInvoice, type InvoiceRow, type TransitionEffect } from './store.js';

export const disputeReversed = 'billing.invoice.dispute_reversed';

type DisputedPayment = Pick<typeof payments.$inferSelect, 'id' | 'amountCents' | 'currency' | 'paymentIntentId'>;
export interface DisputeRecord { payment: DisputedPayment & { invoiceId: string }; dispute: Dispute }
/** `first`: the dispute is new to its invoice, so the owner has to hear of it. */
export interface DisputeRecorded { outcome: 'recorded' | 'unchanged'; first: boolean }
export interface DisputeTransitions {
  /** Records a dispute's current status on its payment's invoice (`attachDispute`). */
  recordDispute(context: MutationContext, request: DisputeRecord): Promise<DisputeRecorded>;
}

/** `scope` holds the gym's Stripe writes (`stripeWriteScope`). */
export function createDisputeTransitions(scope: typeof forGym, clock: Clock): DisputeTransitions {
  return {
    async recordDispute(context, { payment, dispute }) {
      return scope(context.gymId, async tx => {
        // A switch from test to live holds the gym row for its whole save and closes the open disputes of the card payments
        // it marks as test: waiting for it first means it either sees this dispute or has marked the payment, whose dispute
        // is then in the test account and isn't recorded (the live key could never read or answer it).
        await stripeWriteCurrent(tx, context.gymId);
        const invoice = await lockInvoice(tx, payment.invoiceId);
        const [current] = await tx.select({ method: payments.method, reference: payments.reference }).from(payments).where(eq(payments.id, payment.id));
        if ((current?.method === 'card' || current?.method === 'bank_debit') && current.reference === stripeTestPaymentReference)
          return { outcome: 'unchanged', first: false };
        return attachDispute(tx, context, clock, invoice, payment, dispute);
      });
    },
  };
}

/**
 * Caller holds the invoice. Puts a dispute's current status on its payment's invoice, with an audit; final statuses never
 * reopen. Each dispute has its own record, so a second one of the same invoice is kept beside the first. The invoice itself
 * names an open one as long as it has any, and otherwise the one recorded last.
 *
 * The first report that a dispute is lost, also as the first report of it at all, starts its reversal
 * (`settleReversals`). One already lost when the app was upgraded is final too, so it never gets one.
 */
export async function attachDispute(tx: Transaction, context: MutationContext, clock: Clock, invoice: InvoiceRow,
  payment: DisputedPayment, value: Dispute): Promise<DisputeRecorded> {
  const disputes = await invoiceDisputes(tx, invoice.id), known = disputes.find(dispute => dispute.disputeId === value.id);
  if (known && (known.status === value.status || isTerminalDispute(known.status))) return { outcome: 'unchanged', first: false };
  const named = disputes.find(dispute => dispute.disputeId === invoice.disputeId);
  const stillOpen = [...named ? [named] : [], ...disputes]
    .find(dispute => dispute.disputeId !== value.id && !isTerminalDispute(dispute.status));
  const shown = stillOpen ? { disputeId: stillOpen.disputeId, disputeStatus: stillOpen.status } : { disputeId: value.id, disputeStatus: value.status };
  const record = (disputeId: string, change: Partial<typeof invoiceDisputeRecords.$inferInsert>) =>
    tx.insert(invoiceDisputeRecords).values({ gymId: context.gymId, invoiceId: invoice.id, disputeId, ...change })
      .onConflictDoUpdate({ target: [invoiceDisputeRecords.gymId, invoiceDisputeRecords.invoiceId, invoiceDisputeRecords.disputeId], set: change });
  // The invoice's own status counted for the dispute it named until now, so that one's record takes it over.
  if (named && named.disputeId !== value.id && named.disputeId !== shown.disputeId) await record(named.disputeId, { status: named.status });
  await tx.update(invoices).set(shown).where(eq(invoices.id, invoice.id));
  // The disputed payment is recorded with the dispute: restore skips one on a payment a switch to live marked as test.
  await audit(tx, context, clock, 'billing.invoice.disputed', 'invoice', invoice.id,
    { disputeId: value.id, disputeStatus: value.status, paymentId: payment.id },
    { disputeId: known?.disputeId ?? null, disputeStatus: known?.status ?? null });
  // A dispute can be over part of the payment, or, through exchange rates, over slightly more than it. An amount in
  // another currency says nothing about the part. Rounded up to the currency's step, so the rest can be refunded.
  // Stripe can have taken more than the payment staff recorded, and a dispute is over that too.
  const usable = Number.isSafeInteger(value.amount) && value.amount > 0
    && (value.currency === undefined || value.currency.toUpperCase() === payment.currency);
  const step = minorUnitStep(payment.currency), lost = value.status === lostDispute;
  const taken = payment.amountCents + excessCents(payment, (await recordedCheckouts(tx, invoice.id)).get(payment.paymentIntentId ?? ''));
  await record(value.id, { paymentId: payment.id, status: value.status,
    disputedAmountCents: usable ? Math.min(Math.ceil(value.amount / step) * step, taken) : null,
    ...(lost ? { reversedAmountCents: 0, reversedAt: clock.now() } : {}) });
  if (lost) await settleReversals(tx, context, clock, invoice.id, payment.id, value.id);
  return { outcome: 'recorded', first: !known };
}

type LostDispute = typeof invoiceDisputeRecords.$inferSelect;

/**
 * Caller holds the invoice. Enters what the disputes' dated entries lack of what they reverse: the whole reversal on the day
 * of the loss when a dispute has no entry, also when refunds left nothing of it, else the change since the last one, at `at`.
 * An entry is never dated before the dispute's earlier ones, even if the clock stepped back, so what they add up to by any
 * day is never negative.
 *
 * Without `at` the change is one an earlier release made without an entry, on a day nobody kept. It goes on the last entry's
 * day, where the revenue report already counts it (`datedReversals`), so entering it moves no month.
 */
async function enterReversals(tx: Transaction, lost: readonly LostDispute[], at?: Date) {
  const entries = lost.length ? await tx.select().from(disputeReversalEntries)
    .where(inArray(disputeReversalEntries.disputeRecordId, lost.map(dispute => dispute.id))).orderBy(asc(disputeReversalEntries.occurredAt)) : [];
  for (const dispute of lost) {
    const own = entries.filter(entry => entry.disputeRecordId === dispute.id), last = own.at(-1)?.occurredAt;
    const amountCents = dispute.reversedAmountCents! - own.reduce((sum, entry) => sum + entry.amountCents, 0);
    if (last && !amountCents) continue;
    await tx.insert(disputeReversalEntries).values({ gymId: dispute.gymId, disputeRecordId: dispute.id, amountCents,
      occurredAt: !last ? dispute.reversedAt! : at && at > last ? at : last });
  }
}

/**
 * Caller holds the invoice. Sets what each lost dispute of a payment takes out of the books: what the dispute took
 * (`takenByDisputes`) as far as the payment's refunds, pending ones too, and the disputes lost before it leave that much. So
 * refunds and reversals together never pass what Stripe took, whichever is reported first. Every refund write of the payment
 * runs this again: a late refund lowers the reversal, and a failed one raises it.
 *
 * The reversal keeps its day (`reversedAt`), and each change of it is a dated entry of its own, which the reports read: the
 * month of the loss, which may be closed, stays as it was. `recorded` is the dispute whose loss the caller just recorded.
 *
 * The invoice's own total leaves out a duplicate payment's, which never settled it. Staff are told of a dispute that takes
 * money of the invoice, since nothing collects it again by itself, and of one that takes a payment left to them
 * (`paidByHand`), which may be the one that settled it. A refund can take all of a reversal before its notice
 * goes out, which then says nothing, so one that comes back queues another, unless an earlier one is still to be sent or
 * was dismissed. The delivery key is the dispute's, so nobody is told twice.
 *
 * A refund that lowers a reversal can leave an invoice that collects the money again asking for too much (`overAsking`):
 * staff are told once for each lowering, and the notice reads what is still too much when it goes out.
 */
export async function settleReversals(tx: Transaction, context: MutationContext, clock: Clock, invoiceId: string, paymentId: string, recorded?: string) {
  const lost = await tx.select().from(invoiceDisputeRecords).where(and(eq(invoiceDisputeRecords.invoiceId, invoiceId),
    eq(invoiceDisputeRecords.paymentId, paymentId), isNotNull(invoiceDisputeRecords.reversedAt)))
    .orderBy(asc(invoiceDisputeRecords.reversedAt), asc(invoiceDisputeRecords.id));
  const [payment] = lost.length ? await tx.select().from(payments).where(eq(payments.id, paymentId)) : [];
  if (!payment) return;
  // What an earlier release reversed without an entry, after a rollback, comes before the changes below.
  const at = clock.now();
  await enterReversals(tx, lost.filter(row => row.disputeId !== recorded));
  const amounts = (await stripeAmounts(tx, invoiceId))(payment), taken = takenByDisputes(amounts, lost.map(row => row.disputedAmountCents));
  const returned = (await tx.select({ amountCents: refunds.amountCents, status: refunds.status }).from(refunds).where(eq(refunds.paymentId, paymentId)))
    .filter(refund => !refundReleased(refund)).reduce((sum, refund) => sum + refund.amountCents, 0);
  let left = Math.max(0, amounts.chargedCents - returned), changed = false, lowered = false;
  for (const [index, row] of lost.entries()) {
    const amountCents = Math.min(left, taken[index]!);
    left -= amountCents;
    if (amountCents === row.reversedAmountCents) {
      if (row.disputeId === recorded) await enterReversals(tx, [row], at);
      continue;
    }
    changed = true;
    lowered ||= amountCents < row.reversedAmountCents!;
    await tx.update(invoiceDisputeRecords).set({ reversedAmountCents: amountCents }).where(eq(invoiceDisputeRecords.id, row.id));
    await audit(tx, context, clock, disputeReversed, 'invoice', invoiceId,
      { disputeId: row.disputeId, paymentId, amountCents, currency: payment.currency }, { amountCents: row.reversedAmountCents });
    await enterReversals(tx, [{ ...row, reversedAmountCents: amountCents }], at);
    if (!(payment.accepted || paidByHand(payment)) || row.reversedAmountCents !== 0) continue;
    const notice: TransitionEffect = { kind: 'staff_notice', notice: 'dispute_lost', invoiceId, paymentId, disputeId: row.disputeId };
    if (!await hasUncompleted(tx, context.gymId, notice)) await effect(tx, context, clock, notice);
  }
  if (!changed || !payment.accepted) return;
  const reversed = await tx.select({ amountCents: invoiceDisputeRecords.reversedAmountCents }).from(invoiceDisputeRecords)
    .innerJoin(payments, and(eq(payments.gymId, invoiceDisputeRecords.gymId), eq(payments.id, invoiceDisputeRecords.paymentId)))
    .where(and(eq(invoiceDisputeRecords.invoiceId, invoiceId), eq(payments.accepted, true)));
  await tx.update(invoices).set({ reversedCents: reversed.reduce((sum, row) => sum + (row.amountCents ?? 0), 0) }).where(eq(invoices.id, invoiceId));
  if (!lowered || payment.reference === stripeTestPaymentReference) return;
  // The sale's own invoice is read, not locked: its lock is taken before a collecting one's, which the caller may hold.
  // Collecting again locks them all, so it either waits for this transaction or its new invoice is read here.
  const [invoice] = await tx.select().from(invoices).where(eq(invoices.id, invoiceId));
  const [original] = await tx.select().from(invoices).where(eq(invoices.id, soldInvoiceId(invoice!)));
  if ((await overAsking(tx, original!)).length)
    await effect(tx, context, clock, { kind: 'staff_notice', notice: 'collection_too_high', invoiceId, paymentId });
}
