// SPDX-License-Identifier: AGPL-3.0-only
import { sqlInstant } from '@plaingym/shared/time';
import { and, eq, gte, isNotNull, isNull, lt, ne, or } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Reviewed reversal JSON projection and UUID-array predicates; values are bound and all reads remain gym-scoped.
import { sql } from 'drizzle-orm';
import { auditEvents, chargeTypes, classPacks, classPackSales, disputeReversalEntries, invoiceDisputeRecords, invoiceLineItems, invoices, memberships, payments, plans, refunds, taxRates,
  type Transaction } from '@plaingym/db';
import { recordedByHandReference } from '../billing/paid-by-hand.js';

/**
 * The gym's lost disputes as dated changes of what they reversed. What a record reverses beyond its entries, as after a
 * rollback to a release that writes none, counts where the next change of the dispute would enter it (`enterReversals`):
 * on the day of its last entry, or of the loss when it has none. A gym has few lost disputes, so each is compared.
 */
function datedReversals(tx: Transaction, gymId: string) {
  const missingCents = sql<number>`(${invoiceDisputeRecords.reversedAmountCents} - coalesce(sum(${disputeReversalEntries.amountCents}), 0))::integer`;
  return tx.select({ disputeRecordId: disputeReversalEntries.disputeRecordId, amountCents: disputeReversalEntries.amountCents,
    occurredAt: disputeReversalEntries.occurredAt }).from(disputeReversalEntries)
    .where(and(eq(disputeReversalEntries.gymId, gymId), ne(disputeReversalEntries.amountCents, 0)))
    .unionAll(tx.select({ disputeRecordId: invoiceDisputeRecords.id, amountCents: missingCents,
      occurredAt: sql<Date>`coalesce(max(${disputeReversalEntries.occurredAt}), ${invoiceDisputeRecords.reversedAt})` }).from(invoiceDisputeRecords)
      .leftJoin(disputeReversalEntries, and(eq(disputeReversalEntries.gymId, invoiceDisputeRecords.gymId),
        eq(disputeReversalEntries.disputeRecordId, invoiceDisputeRecords.id)))
      .where(and(eq(invoiceDisputeRecords.gymId, gymId), isNotNull(invoiceDisputeRecords.reversedAt)))
      .groupBy(invoiceDisputeRecords.id).having(ne(missingCents, 0)))
    .as('dated_reversals');
}

/** Four bounded statements, regardless of month, payment or line count; all names remain under RLS. */
export async function readRevenue(tx: Transaction, gymId: string, startsAt: Date, endsAt: Date) {
  const reversalJoin = and(eq(auditEvents.gymId, refunds.gymId), eq(auditEvents.targetId, refunds.id),
    eq(auditEvents.targetType, 'refund'), eq(auditEvents.action, 'billing.refund.reversed'));
  // A reversed row's resolved_at is its failure time. The append-only event preserves its success time.
  // Fixed JSON key from the billing transition's snapshot, no interpolated SQL identifiers.
  const originalResolvedAt = sql<string | null>`${auditEvents.before}->>'resolvedAt'`;
  const succeededAt = sql`case when ${refunds.status} = 'succeeded' then ${refunds.resolvedAt} else (${originalResolvedAt})::timestamptz end`;
  // Keep the ordinary success range on resolved_at, so its time index remains usable.
  // Reversals are discovered through their audit action, without joining every historical refund.
  const refundPaymentsInRange = tx.select({ id: refunds.paymentId }).from(refunds)
    .where(and(eq(refunds.gymId, gymId), eq(refunds.status, 'succeeded'),
      gte(refunds.resolvedAt, startsAt), lt(refunds.resolvedAt, endsAt)))
    .union(tx.select({ id: refunds.paymentId }).from(auditEvents).innerJoin(refunds, reversalJoin)
      .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.targetType, 'refund'), eq(auditEvents.action, 'billing.refund.reversed'),
        or(and(gte(sql`(${originalResolvedAt})::timestamptz`, sqlInstant(startsAt)),
          lt(sql`(${originalResolvedAt})::timestamptz`, sqlInstant(endsAt))),
        and(gte(auditEvents.occurredAt, startsAt), lt(auditEvents.occurredAt, endsAt))))));
  // A lost dispute counts by its dated entries, so a refund recorded later leaves the month of the loss as it was.
  const reversals = datedReversals(tx, gymId);
  const reversalRecord = and(eq(invoiceDisputeRecords.gymId, gymId), eq(invoiceDisputeRecords.id, reversals.disputeRecordId));
  const reversedPaymentsInRange = tx.select({ id: invoiceDisputeRecords.paymentId }).from(reversals).innerJoin(invoiceDisputeRecords, reversalRecord)
    .where(and(gte(reversals.occurredAt, startsAt), lt(reversals.occurredAt, endsAt)));
  // Refunds and lost disputes of one payment share its cumulative rounding, so activity of either kind reads both.
  const touchedPayments = sql`any(array(${refundPaymentsInRange.getSQL()} union (${reversedPaymentsInRange.getSQL()})))`;
  // An invoice that collects reversed money again has one line of its own; its revenue belongs to what the first invoice sold.
  const invoice = { invoiceAmount: invoices.amountCents, soldOnInvoiceId: sql<string>`coalesce(${invoices.collectsInvoiceId}, ${invoices.id})` };
  // One left to staff counts as the payment they recorded by hand, not a second time, so its refunds and lost disputes don't
  // count either. When it was the very payment they recorded, the notices ask them to record a refund on theirs.
  const counted = or(payments.accepted, isNull(payments.reference), ne(payments.reference, recordedByHandReference));
  const received = await tx.select({ payment: payments, ...invoice }).from(payments)
    .innerJoin(invoices, and(eq(invoices.gymId, payments.gymId), eq(invoices.id, payments.invoiceId)))
    .where(and(eq(payments.gymId, gymId), counted, gte(payments.paidAt, startsAt), lt(payments.paidAt, endsAt)));
  const returned = await tx.select({ refund: refunds, payment: payments, ...invoice,
    originalResolvedAt, reversedAt: auditEvents.occurredAt }).from(refunds)
    .innerJoin(payments, and(eq(payments.gymId, refunds.gymId), eq(payments.id, refunds.paymentId)))
    .innerJoin(invoices, and(eq(invoices.gymId, payments.gymId), eq(invoices.id, payments.invoiceId)))
    .leftJoin(auditEvents, reversalJoin)
    // Earlier successes/reversals establish cumulative rounding for payments with activity in this range.
    // ARRAY runs the candidate query once as an InitPlan and permits indexed payment-ID lookups.
    .where(and(eq(refunds.gymId, gymId), counted, sql`${refunds.paymentId} = ${touchedPayments}`, lt(succeededAt, sqlInstant(endsAt)),
      or(eq(refunds.status, 'succeeded'), eq(auditEvents.action, 'billing.refund.reversed'))));
  const lost = await tx.select({ entry: { disputeRecordId: reversals.disputeRecordId, amountCents: reversals.amountCents,
    occurredAt: reversals.occurredAt }, payment: payments, ...invoice }).from(invoiceDisputeRecords)
    .innerJoin(reversals, reversalRecord)
    .innerJoin(payments, and(eq(payments.gymId, invoiceDisputeRecords.gymId), eq(payments.id, invoiceDisputeRecords.paymentId)))
    .innerJoin(invoices, and(eq(invoices.gymId, payments.gymId), eq(invoices.id, payments.invoiceId)))
    .where(and(eq(invoiceDisputeRecords.gymId, gymId), counted, sql`${invoiceDisputeRecords.paymentId} = ${touchedPayments}`,
      lt(reversals.occurredAt, endsAt)));
  // Reuse IDs already read instead of scanning payments again. One bound UUID-array literal per
  // statement keeps both the bind count and indexed lookups independent of the number of IDs.
  const touched = [...received, ...returned, ...lost];
  const invoiceIds = '{' + [...new Set(touched.map(row => row.soldOnInvoiceId))].join(',') + '}';
  const lines = await tx.select({ line: invoiceLineItems, planId: plans.id, planName: plans.name,
    chargeName: chargeTypes.name, taxName: taxRates.name, packId: classPacks.id, packName: classPacks.name }).from(invoiceLineItems)
    .leftJoin(memberships, and(eq(memberships.gymId, invoiceLineItems.gymId), eq(memberships.id, invoiceLineItems.membershipId)))
    // A line groups under the plan it recorded when billed; a line from before plans were recorded, under its membership's current plan.
    .leftJoin(plans, and(eq(plans.gymId, invoiceLineItems.gymId), or(eq(plans.id, invoiceLineItems.planId),
      and(isNull(invoiceLineItems.planId), eq(plans.id, memberships.planId)))))
    .leftJoin(chargeTypes, and(eq(chargeTypes.gymId, invoiceLineItems.gymId), eq(chargeTypes.id, invoiceLineItems.chargeTypeId)))
    .leftJoin(taxRates, and(eq(taxRates.gymId, invoiceLineItems.gymId), eq(taxRates.id, invoiceLineItems.taxRateId)))
    // A class pack sale's invoice has one untyped charge line: the pack it sold.
    .leftJoin(classPackSales, and(eq(classPackSales.gymId, invoiceLineItems.gymId), eq(classPackSales.invoiceId, invoiceLineItems.invoiceId),
      eq(invoiceLineItems.kind, 'charge'), isNull(invoiceLineItems.chargeTypeId)))
    .leftJoin(classPacks, and(eq(classPacks.gymId, classPackSales.gymId), eq(classPacks.id, classPackSales.packId)))
    .where(and(eq(invoiceLineItems.gymId, gymId), sql`${invoiceLineItems.invoiceId} = any(${invoiceIds}::uuid[])`));
  return { received, returned, lost, lines };
}
export type RevenueData = Awaited<ReturnType<typeof readRevenue>>;
