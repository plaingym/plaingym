// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, ne, not, notExists, or, type SQL } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The scoped Drizzle anti-join needs one isolated JSON text extraction to match the recorded dispute ID.
import { sql } from 'drizzle-orm';
import { auditEvents, invoiceDisputeRecords, invoices, payments, type Transaction } from '@plaingym/db';
import { stripeTestPaymentReference } from '@plaingym/shared/contracts';

/**
 * Called inside forGym, in a query on `invoices`: the invoice's dispute is a Stripe test-mode one, which the live account
 * never has. Either a switch from test to live closed it (its `invoice_dispute_records` row has `test_closed_at`), or
 * its record names the disputed payment and a switch marked that payment as test. For a dispute recorded without its
 * payment (before the app kept it), every payment on the invoice must be marked. Alerts and restore share this condition.
 */
export function testModeDispute(tx: Transaction, gymId: string) {
  const record = (condition: SQL) => tx.select({ id: invoiceDisputeRecords.id }).from(invoiceDisputeRecords).where(and(
    eq(invoiceDisputeRecords.gymId, gymId), eq(invoiceDisputeRecords.invoiceId, invoices.id),
    eq(invoiceDisputeRecords.disputeId, invoices.disputeId), condition));
  const recordedTest = tx.select({ id: payments.id }).from(payments).where(and(eq(payments.invoiceId, invoices.id),
    eq(payments.id, invoiceDisputeRecords.paymentId), eq(payments.reference, stripeTestPaymentReference)));
  const marked = tx.select({ id: payments.id }).from(payments)
    .where(and(eq(payments.invoiceId, invoices.id), eq(payments.reference, stripeTestPaymentReference)));
  const other = tx.select({ id: payments.id }).from(payments)
    .where(and(eq(payments.invoiceId, invoices.id), or(isNull(payments.reference), ne(payments.reference, stripeTestPaymentReference))));
  return or(exists(record(or(isNotNull(invoiceDisputeRecords.testClosedAt), exists(recordedTest))!)),
    and(notExists(record(isNotNull(invoiceDisputeRecords.paymentId))), exists(marked), notExists(other)))!;
}

/** Called inside forGym: the disputes invoices name that the owner hasn't been told of. The isolated SQL fragment only
 * extracts the audit JSON's dispute identity. */
export function unalertedDisputes(tx: Transaction, gymId: string, cursor?: string) {
  // A notice that may have been delivered (uncertain) is never resent, so it counts as alerted too.
  const sent = tx.select({ id: auditEvents.id }).from(auditEvents).where(and(
    eq(auditEvents.gymId, gymId), inArray(auditEvents.action, ['billing.alert.dispute.sent', 'billing.alert.dispute.uncertain']),
    eq(auditEvents.targetType, 'invoice'), eq(auditEvents.targetId, invoices.id),
    eq(sql<string>`${auditEvents.after}->>'disputeId'`, invoices.disputeId)));
  // A test-mode dispute is never alerted: the owner can't act on it with the live account.
  return tx.select({ id: invoices.id, disputeId: invoices.disputeId }).from(invoices).where(and(
    isNotNull(invoices.disputeId), cursor ? gt(invoices.id, cursor) : undefined, notExists(sent), not(testModeDispute(tx, gymId))))
    .orderBy(asc(invoices.id)).limit(100);
}

/**
 * Called inside forGym: the live disputes of an invoice that names another one, each with its own status. An invoice names
 * only one of its disputes, so every read of what an invoice names reads these too. Select from `invoice_dispute_records`.
 */
export function otherDisputes(tx: Transaction, gymId: string) {
  const test = tx.select({ id: payments.id }).from(payments).where(and(eq(payments.invoiceId, invoiceDisputeRecords.invoiceId),
    eq(payments.id, invoiceDisputeRecords.paymentId), eq(payments.reference, stripeTestPaymentReference)));
  return { onInvoice: and(eq(invoices.gymId, invoiceDisputeRecords.gymId), eq(invoices.id, invoiceDisputeRecords.invoiceId)),
    where: and(eq(invoiceDisputeRecords.gymId, gymId), ne(invoiceDisputeRecords.disputeId, invoices.disputeId),
      isNull(invoiceDisputeRecords.testClosedAt), notExists(test)) };
}
/**
 * Called inside forGym: the `otherDisputes` whose record doesn't say that the owner was told (`owner_alerted_at`). `cursor`
 * is the last row's `recordId`. One that an earlier release alerted has no mark, so the scan keeps finding it, and its
 * permanent queue and delivery keys keep it from being sent again.
 */
export function unalertedOtherDisputes(tx: Transaction, gymId: string, cursor?: string) {
  const other = otherDisputes(tx, gymId);
  return tx.select({ recordId: invoiceDisputeRecords.id, id: invoices.id, disputeId: invoiceDisputeRecords.disputeId }).from(invoiceDisputeRecords)
    .innerJoin(invoices, other.onInvoice).where(and(other.where, isNull(invoiceDisputeRecords.ownerAlertedAt),
      cursor ? gt(invoiceDisputeRecords.id, cursor) : undefined))
    .orderBy(asc(invoiceDisputeRecords.id)).limit(100);
}
/** Called inside forGym: the number and the dispute's status, for an alert about one of the invoice's live disputes. */
export async function alertedDispute(tx: Transaction, gymId: string, invoiceId: string, disputeId: string) {
  const [named] = await tx.select({ id: invoices.id, number: invoices.number, status: invoices.disputeStatus }).from(invoices)
    .where(and(eq(invoices.id, invoiceId), eq(invoices.disputeId, disputeId), not(testModeDispute(tx, gymId))));
  if (named) return named;
  const other = otherDisputes(tx, gymId);
  const [kept] = await tx.select({ id: invoices.id, number: invoices.number, status: invoiceDisputeRecords.status }).from(invoiceDisputeRecords)
    .innerJoin(invoices, other.onInvoice).where(and(other.where, eq(invoices.id, invoiceId), eq(invoiceDisputeRecords.disputeId, disputeId)));
  return kept;
}
