// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { invoiceDisputeRecords, invoices, payments, type Transaction } from '@plaingym/db';
import { terminalDisputeStatuses } from '@plaingym/shared/contracts';

const terminal = new Set<string>(terminalDisputeStatuses);
/** Won, lost and closed disputes are final. */
export const isTerminalDispute = (status: string | null) => status !== null && terminal.has(status);
/** The dispute status that means the bank repaid the payer. */
export const lostDispute: typeof terminalDisputeStatuses[number] = 'lost';
/**
 * A lost dispute Stripe reports at this share of its payment or more took the whole payment: exchange rates can make it
 * report a dispute over the whole payment as slightly less (79.93 of 80.00), and the rest is no refund to make or promise.
 */
export const wholeDisputePercent = 99, percentBase = 100;

export interface InvoiceDispute {
  disputeId: string; status: string | null;
  /** The payment it is about and how much of it: each null when an earlier release recorded none. */
  paymentId: string | null; amountCents: number | null;
  /** What its loss takes out of the books, and since when: null for one not lost, or lost before reversals were recorded. */
  reversedCents: number | null; reversedAt: Date | null;
}
/**
 * Every dispute of the invoice, oldest first, each with its own status. The invoice names one of them (`dispute_id`), an open
 * one if there is any, and its `dispute_status` counts for that one, since an earlier release updates nothing else. A dispute
 * named without a record, as a much earlier release left it, has only its status.
 */
export async function invoiceDisputes(tx: Transaction, invoiceId: string): Promise<InvoiceDispute[]> {
  const [invoice] = await tx.select({ disputeId: invoices.disputeId, status: invoices.disputeStatus }).from(invoices).where(eq(invoices.id, invoiceId));
  if (!invoice?.disputeId) return [];
  const records = await tx.select().from(invoiceDisputeRecords).where(eq(invoiceDisputeRecords.invoiceId, invoiceId))
    .orderBy(asc(invoiceDisputeRecords.createdAt), asc(invoiceDisputeRecords.id));
  const disputes = records.map((row): InvoiceDispute => ({ disputeId: row.disputeId, paymentId: row.paymentId, amountCents: row.disputedAmountCents,
    status: row.disputeId === invoice.disputeId ? invoice.status : row.status, reversedCents: row.reversedAmountCents, reversedAt: row.reversedAt }));
  if (!disputes.some(row => row.disputeId === invoice.disputeId)) disputes.push({ disputeId: invoice.disputeId, status: invoice.status,
    paymentId: null, amountCents: null, reversedCents: null, reversedAt: null });
  return disputes;
}
/**
 * How much of a payment a lost dispute of `disputedCents` took: the whole payment when the dispute was recorded without its
 * amount (as by an older release), or for at least `wholeDisputePercent` of it; else that amount.
 */
export const takenByDispute = (paymentCents: number, disputedCents: number | null) =>
  disputedCents === null || disputedCents * percentBase >= paymentCents * wholeDisputePercent ? paymentCents : Math.min(paymentCents, disputedCents);
/**
 * How much each lost dispute of one payment, in this order, took of what the invoice counts of it. When Stripe took more
 * than the invoice (`excessCents`, what its refunds left of that), the disputes take this excess first, since the gym never
 * counted it: of 150.00 taken for a 100.00 invoice, a dispute over 50.00 takes nothing and one over 120.00 takes 70.00.
 * `owedLessons` has the same rule in SQL.
 */
export function takenByDisputes({ chargedCents, excessCents }: { chargedCents: number; excessCents: number }, disputed: readonly (number | null)[]): number[] {
  let excess = excessCents;
  return disputed.map(disputedCents => {
    const taken = takenByDispute(chargedCents + excessCents, disputedCents), ofExcess = Math.min(excess, taken);
    excess -= ofExcess;
    return taken - ofExcess;
  });
}

/** In a query on `invoices`: a lost dispute reversed some payment of the invoice, also one refunded as a duplicate. */
export const reversedInvoice = (tx: Transaction) => inArray(invoices.id, tx.select({ id: invoiceDisputeRecords.invoiceId })
  .from(invoiceDisputeRecords).where(gt(invoiceDisputeRecords.reversedAmountCents, 0)));

/** The invoice's reversals that took something, oldest first, each with its payment. */
export async function invoiceReversals(tx: Transaction, invoiceId: string) {
  const rows = await tx.select({ id: invoiceDisputeRecords.id, paymentId: payments.id, amountCents: invoiceDisputeRecords.reversedAmountCents,
    reversedAt: invoiceDisputeRecords.reversedAt, currency: payments.currency }).from(invoiceDisputeRecords)
    .innerJoin(payments, and(eq(payments.gymId, invoiceDisputeRecords.gymId), eq(payments.id, invoiceDisputeRecords.paymentId)))
    .where(eq(invoiceDisputeRecords.invoiceId, invoiceId)).orderBy(asc(invoiceDisputeRecords.reversedAt), asc(invoiceDisputeRecords.id));
  return rows.flatMap(({ amountCents, reversedAt, ...row }) => amountCents && reversedAt ? [{ ...row, amountCents, reversedAt }] : []);
}
