// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
import { auditEvents, invoicePaymentIntents as intents, invoices, type Transaction } from '@plaingym/db';
import type { AuditCatchupStep } from '../../../core/audit-catchup.js';
import { holdGymSettings } from '../../settings/settings.js';
import { checkoutReviewAction, lateProcessingResolved } from '../runner/reconciliation.js';
import { stripeTestClearedAction } from '../stripe-writes.js';
import { invoiceLateProcessing, invoiceProcessing } from './bank.js';

type IntentRow = typeof intents.$inferInsert;
type IntentAudit = Pick<typeof auditEvents.$inferSelect, 'id' | 'action' | 'targetId' | 'after' | 'occurredAt'>;
interface Resolution { readonly resolvedAt: Date; readonly resolvedCode: string | null }

const reviewReasons: readonly unknown[] = ['customer_mismatch', 'pending', 'attempt_resolved'];
const text = (value: unknown) => typeof value === 'string' ? value : null;
const fields = (audit: IntentAudit) => (audit.after ?? {}) as Record<string, unknown>;
const intentKey = (invoiceId: string, paymentIntentId: string) => JSON.stringify([invoiceId, paymentIntentId]);
/** What the table's unique indexes hold one row for. */
const rowKey = (row: IntentRow) => JSON.stringify([row.invoiceId, row.kind, row.paymentIntentId, row.stripeTestSwitchId ?? null, row.reviewReason ?? null]);

/** The row the audit stands for, by the rules of the migration that first filled the table (`0075`), if any. */
function auditedRow(gymId: string, audit: IntentAudit, resolutions: ReadonlyMap<string, Resolution>): IntentRow | undefined {
  const after = fields(audit), paymentIntentId = text(after.paymentIntentId);
  if (paymentIntentId === null) return undefined;
  const row = { id: audit.id, gymId, invoiceId: audit.targetId, paymentIntentId, recordedAt: audit.occurredAt };
  switch (audit.action) {
    case invoiceProcessing:
      // `created_at` is when the debit began, not when this step adds the row.
      return /^[1-9][0-9]{0,8}$/.test(String(after.sequence))
        ? { ...row, kind: 'processing', sequence: Number(after.sequence), createdAt: row.recordedAt } : undefined;
    case invoiceLateProcessing:
      return { ...row, kind: 'late', stripeTestSwitchId: text(after.stripeTestSwitchId), ...resolutions.get(intentKey(row.invoiceId, paymentIntentId)) };
    case checkoutReviewAction:
      return reviewReasons.includes(after.reason) ? { ...row, kind: 'review', reviewReason: text(after.reason) } : undefined;
    default: return undefined;
  }
}

/**
 * Numbers each invoice's processing rows from 1 in the order they were recorded, so the last one is the debit the invoice
 * waits for. A number can repeat or be out of order: the earlier release counted audit rows, this one counts table rows.
 * Rows recorded at the same instant keep the order of their numbers. An invoice not in `added` (those that just got a
 * missing processing row) whose numbers already run from 1 keeps them: they were given under the invoice lock, and the
 * app's clock can have been set back between two debits.
 */
async function renumber(tx: Transaction, invoiceIds: readonly string[], added: ReadonlySet<string>) {
  const rows = await tx.select({ id: intents.id, invoiceId: intents.invoiceId, sequence: intents.sequence }).from(intents)
    .where(and(inArray(intents.invoiceId, [...invoiceIds]), eq(intents.kind, 'processing')))
    .orderBy(asc(intents.recordedAt), asc(intents.sequence), asc(intents.id));
  for (const [invoiceId, history] of Map.groupBy(rows, row => row.invoiceId)) {
    const numbers = new Set(history.map(row => row.sequence));
    if (!added.has(invoiceId) && history.every((_, index) => numbers.has(index + 1))) continue;
    for (const [index, row] of history.entries())
      if (row.sequence !== index + 1) await tx.update(intents).set({ sequence: index + 1 }).where(eq(intents.id, row.id));
  }
}

/**
 * Invoices' processing, late and review payment intents. Each invoice a page names is brought up to date from all its own
 * audit rows, so neither the page nor its order matters. The invoice itself never changes.
 */
export const paymentIntentsCatchup: AuditCatchupStep = {
  key: 'payment_intents',
  // Read when used, not when this module loads, so an import loop can't leave a name unset.
  get actions() { return [invoiceProcessing, invoiceLateProcessing, lateProcessingResolved, checkoutReviewAction]; },
  async apply(tx, gymId, page) {
    const named = [...new Set(page.filter(row => row.targetType === 'invoice').map(row => row.targetId))];
    if (!named.length) return;
    // The gym first, as the Stripe key switch's clear takes the gym before invoices.
    await holdGymSettings(tx, gymId);
    const locked = await tx.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.gymId, gymId), inArray(invoices.id, named)))
      .orderBy(asc(invoices.id)).for('update');
    const invoiceIds = locked.map(invoice => invoice.id);
    if (!invoiceIds.length) return;

    const audits = await tx.select({ id: auditEvents.id, action: auditEvents.action, targetId: auditEvents.targetId, after: auditEvents.after,
      occurredAt: auditEvents.occurredAt }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.targetType, 'invoice'),
      inArray(auditEvents.action, [...paymentIntentsCatchup.actions]), inArray(auditEvents.targetId, invoiceIds)))
      .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id));
    // A resolution names only the invoice and intent, so the first one resolves the intent in every Stripe generation.
    const resolutions = new Map<string, Resolution>();
    for (const audit of audits) {
      const after = fields(audit), paymentIntentId = text(after.paymentIntentId);
      if (audit.action !== lateProcessingResolved || paymentIntentId === null) continue;
      const key = intentKey(audit.targetId, paymentIntentId);
      if (!resolutions.has(key)) resolutions.set(key, { resolvedAt: audit.occurredAt, resolvedCode: text(after.code) });
    }

    const recorded = await tx.select().from(intents).where(inArray(intents.invoiceId, invoiceIds));
    for (const row of recorded) {
      const resolution = row.kind === 'late' && row.resolvedAt === null ? resolutions.get(intentKey(row.invoiceId, row.paymentIntentId)) : undefined;
      if (resolution) await tx.update(intents).set(resolution).where(eq(intents.id, row.id));
    }
    const switched = recorded.filter(row => row.kind === 'late' && row.stripeTestSwitchId !== null);
    const switches = new Map(switched.length ? (await tx.select({ id: auditEvents.id, occurredAt: auditEvents.occurredAt }).from(auditEvents)
      .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, stripeTestClearedAction)))).map(row => [row.id, row.occurredAt]) : []);
    // The audit names one switch or none, and the debit has a row under a later switch that was made before the audit: the
    // Stripe state step moved the row there, so the audit's own row isn't missing.
    const moved = (row: IntentRow) => {
      const own = row.stripeTestSwitchId ? switches.get(row.stripeTestSwitchId) : new Date(0);
      return row.kind === 'late' && own !== undefined && switched.some(other => {
        const at = switches.get(other.stripeTestSwitchId!);
        return other.invoiceId === row.invoiceId && other.paymentIntentId === row.paymentIntentId
          && at !== undefined && at > own && at <= row.recordedAt;
      });
    };
    // The first audit of each missing row; a row already in the table keeps its values.
    const known = new Set(recorded.map(rowKey)), missing: IntentRow[] = [];
    for (const audit of audits) {
      const row = auditedRow(gymId, audit, resolutions);
      if (!row || known.has(rowKey(row)) || moved(row)) continue;
      known.add(rowKey(row));
      missing.push(row);
    }
    if (missing.length) await tx.insert(intents).values(missing).onConflictDoNothing();
    await renumber(tx, invoiceIds, new Set(missing.filter(row => row.kind === 'processing').map(row => row.invoiceId)));
  },
};
