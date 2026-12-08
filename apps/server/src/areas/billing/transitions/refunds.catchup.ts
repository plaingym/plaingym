// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
import { auditEvents, classPackSales, invoices, payments, refunds, type Transaction } from '@plaingym/db';
import type { AuditCatchupStep, CatchupAuditRow } from '../../../core/audit-catchup.js';

/** The audit actions the fields are filled from, and what each one names. */
const targetTypes: ReadonlyMap<string, string> = new Map([
  ['billing.payment.recorded', 'payment'],
  ['billing.refund.recorded', 'refund'],
  ['billing.refund.reversed', 'refund'],
  ['billing.refund.provenance', 'refund'],
  ['billing.refund.missing_found', 'refund'],
  ['billing.refund.missing_found_failed', 'refund'],
  ['billing.refund.missing_failed_before_found', 'refund'],
  ['billing.refund.requested', 'refund'],
  ['billing.refund.duplicate_reserved', 'refund'],
  ['billing.refund.release_corrected', 'refund'],
  ['billing.invoice.refunded', 'invoice'],
  ['billing.credits.not_granted', 'class_pack_sale'],
]);
const actions = [...targetTypes.keys()];

const after = (row: CatchupAuditRow): Record<string, unknown> =>
  row.after && typeof row.after === 'object' ? row.after as Record<string, unknown> : {};
const releaseFlag = (row: CatchupAuditRow) => {
  const { releasedMissing } = after(row);
  return typeof releasedMissing === 'boolean' ? releasedMissing : undefined;
};
/** A refund's failure, whose audit says whether it released a missing refund. */
const flaggedFailure = (row: CatchupAuditRow) => ['billing.refund.recorded', 'billing.refund.reversed'].includes(row.action)
  && after(row).status === 'failed' && releaseFlag(row) !== undefined;
/** The app's own reservation was recorded pending with a JSON null processor ID; an external refund always had one. */
const appReservation = (row: CatchupAuditRow) => row.action === 'billing.refund.recorded'
  && after(row).status === 'pending' && after(row).processorId === null;
/** Whether a field depends on the row: most payment and refund audits say nothing the defaults don't. */
function matters(row: CatchupAuditRow): boolean {
  if (targetTypes.get(row.action) !== row.targetType) return false;
  if (row.action === 'billing.payment.recorded') return after(row).accepted === false;
  if (row.action === 'billing.refund.recorded') return flaggedFailure(row) || appReservation(row);
  return true;
}

interface Change { invoiceId: string; write: () => Promise<unknown> }

/** What these payments, refunds, invoices and pack sales lack. It reads all of their audits, not only a page's, since the
 * first or the newest one decides a field. */
async function missingState(tx: Transaction, gymId: string, ids: string[]): Promise<Change[]> {
  const audits = new Map<string, CatchupAuditRow[]>();
  for (const row of await tx.select({ id: auditEvents.id, action: auditEvents.action, targetType: auditEvents.targetType,
    targetId: auditEvents.targetId, before: auditEvents.before, after: auditEvents.after, occurredAt: auditEvents.occurredAt })
    .from(auditEvents).where(and(eq(auditEvents.gymId, gymId), inArray(auditEvents.action, actions), inArray(auditEvents.targetId, ids)))
    .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id)))
    if (matters(row)) audits.set(row.targetId, [...audits.get(row.targetId) ?? [], row]);
  const first = (id: string, action: string) => audits.get(id)?.find(row => row.action === action)?.occurredAt ?? null;
  const changes: Change[] = [];

  for (const { id, invoiceId } of await tx.select({ id: payments.id, invoiceId: payments.invoiceId }).from(payments)
    .where(and(eq(payments.gymId, gymId), inArray(payments.id, ids), eq(payments.accepted, true))))
    if (audits.has(id)) changes.push({ invoiceId, write: () => tx.update(payments).set({ accepted: false })
      .where(and(eq(payments.gymId, gymId), eq(payments.id, id))) });

  for (const { refund, invoiceId } of await tx.select({ refund: refunds, invoiceId: payments.invoiceId }).from(refunds)
    .innerJoin(payments, and(eq(payments.gymId, refunds.gymId), eq(payments.id, refunds.paymentId)))
    .where(and(eq(refunds.gymId, gymId), inArray(refunds.id, ids)))) {
    const rows = audits.get(refund.id) ?? [], failure = rows.findLast(flaggedFailure);
    const provenance = rows.find(row => row.action === 'billing.refund.provenance');
    const at = (stored: Date | null, action: string) => stored ?? first(refund.id, action);
    const missingFoundAt = at(refund.missingFoundAt, 'billing.refund.missing_found');
    // Stripe reported the refund failed before this step, and the report took its release for an ordinary failure, so it
    // didn't record that the failure came before any success.
    const failedUnrecorded = !missingFoundAt && failure && releaseFlag(failure) === true && provenance && releaseFlag(provenance) === false
      && after(provenance).reportedStatus === 'failed' ? provenance.occurredAt : null;
    const fields = {
      // The one stored refund value an audit replaces. Every failure is recorded with its flag, so a different one was stored by a
      // report that came before this step and found neither the flag nor the release's follow-up.
      releasedMissing: (failure && releaseFlag(failure)) ?? refund.releasedMissing ?? (provenance && releaseFlag(provenance)) ?? null,
      missingFoundAt,
      missingFoundFailedAt: at(refund.missingFoundFailedAt, 'billing.refund.missing_found_failed'),
      missingFailedBeforeFoundAt: at(refund.missingFailedBeforeFoundAt, 'billing.refund.missing_failed_before_found') ?? failedUnrecorded,
      reversedAt: at(refund.reversedAt, 'billing.refund.reversed'),
      staffRequestedAt: at(refund.staffRequestedAt, 'billing.refund.requested'),
      duplicateReservedAt: at(refund.duplicateReservedAt, 'billing.refund.duplicate_reserved'),
      releaseCorrectedAt: at(refund.releaseCorrectedAt, 'billing.refund.release_corrected'),
      // A tagged row needs no flag.
      legacyAppReservation: refund.legacyAppReservation || refund.taggedAt === null && rows.some(appReservation),
    };
    if ((Object.keys(fields) as (keyof typeof fields)[]).some(name => fields[name] !== refund[name]))
      changes.push({ invoiceId, write: () => tx.update(refunds).set(fields).where(and(eq(refunds.gymId, gymId), eq(refunds.id, refund.id))) });
  }

  for (const invoice of await tx.select({ id: invoices.id, firstRefundedAt: invoices.firstRefundedAt }).from(invoices)
    .where(and(eq(invoices.gymId, gymId), inArray(invoices.id, ids)))) {
    const firstRefundedAt = first(invoice.id, 'billing.invoice.refunded');
    // The earliest refund decides, as in `applyRefund`: one made before this step can have stored a later time.
    if (firstRefundedAt && (!invoice.firstRefundedAt || firstRefundedAt < invoice.firstRefundedAt)) changes.push({ invoiceId: invoice.id,
      write: () => tx.update(invoices).set({ firstRefundedAt }).where(and(eq(invoices.gymId, gymId), eq(invoices.id, invoice.id))) });
  }

  for (const sale of await tx.select({ id: classPackSales.id, invoiceId: classPackSales.invoiceId, at: classPackSales.creditsNotGrantedAt })
    .from(classPackSales).where(and(eq(classPackSales.gymId, gymId), inArray(classPackSales.id, ids)))) {
    const creditsNotGrantedAt = first(sale.id, 'billing.credits.not_granted');
    if (creditsNotGrantedAt && !sale.at) changes.push({ invoiceId: sale.invoiceId, write: () => tx.update(classPackSales)
      .set({ creditsNotGrantedAt }).where(and(eq(classPackSales.gymId, gymId), eq(classPackSales.id, sale.id))) });
  }
  return changes;
}

/**
 * Refunds' provenance and once-only markers, invoices' first refund, pack sales' ungranted credits and payments'
 * acceptance that a release recorded only as audit rows. A payment only ever becomes not accepted, and every other field
 * is filled only while empty, by the rules of the migrations that first filled them, except `releasedMissing` (above) and
 * an invoice's first refund, which an earlier one replaces.
 *
 * Audits the running release wrote find their fields set, so a page usually locks nothing. What is missing is read again
 * under the invoice locks, which every writer of these fields holds. They are taken in ID order, as other steps do.
 */
export const refundsCatchup: AuditCatchupStep = {
  key: 'refunds',
  actions,
  async apply(tx, gymId, rows) {
    const ids = [...new Set(rows.filter(matters).map(row => row.targetId))];
    if (!ids.length) return;
    const invoiceIds = [...new Set((await missingState(tx, gymId, ids)).map(change => change.invoiceId))];
    if (!invoiceIds.length) return;
    const locked = new Set((await tx.select({ id: invoices.id }).from(invoices)
      .where(and(eq(invoices.gymId, gymId), inArray(invoices.id, invoiceIds))).orderBy(asc(invoices.id)).for('update')).map(row => row.id));
    for (const change of await missingState(tx, gymId, ids)) if (locked.has(change.invoiceId)) await change.write();
  },
};
