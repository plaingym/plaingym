// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { invoices, type Transaction } from '@plaingym/db';
import { billingRulesSchema } from '@plaingym/shared/contracts';
import type { AuditCatchupStep, CatchupAuditRow } from '../../../core/audit-catchup.js';

const started = 'billing.invoice.dunning_started', stopped = 'billing.invoice.retries_stopped';

/** The first row of each target: the earliest occurrence, then the lowest ID, as the migration that first filled these fields chose. */
function firstPerTarget(rows: readonly CatchupAuditRow[], action: string) {
  const first = new Map<string, CatchupAuditRow>();
  for (const row of rows) {
    if (row.action !== action) continue;
    const seen = first.get(row.targetId);
    if (!seen || row.occurredAt < seen.occurredAt || row.occurredAt.getTime() === seen.occurredAt.getTime() && row.id < seen.id) first.set(row.targetId, row);
  }
  return first;
}
const field = (value: unknown, name: string) =>
  value && typeof value === 'object' ? (value as Record<string, unknown>)[name] : undefined;

/** The retry days the start recorded, or none when it recorded no list the app accepts (the app then reads [3, 7]). */
function savedDays(row: CatchupAuditRow) {
  const parsed = billingRulesSchema.shape.retryDays.safeParse(field(row.after, 'retryDays'));
  return parsed.success ? parsed.data : null;
}

/**
 * Invoices' retry schedules and stops that a release recorded only as audit rows. Each field is filled from the first
 * such row naming its invoice, and only while it is still empty, so a schedule or stop the running release saved keeps
 * its own value. Attempt reservations are not caught up: the app role cannot update them.
 */
export const dunningCatchup: AuditCatchupStep = {
  key: 'dunning',
  actions: [started, stopped],
  async apply(tx: Transaction, gymId: string, rows: readonly CatchupAuditRow[]) {
    const starts = firstPerTarget(rows, started), stops = firstPerTarget(rows, stopped);
    // Only invoices with a field to fill, so a page of old failures doesn't hold up payments on them; in ID order, so two
    // runs lock the same invoices in the same order.
    const locked = await tx.select({ id: invoices.id, startedAt: invoices.dunningStartedAt, stoppedAt: invoices.retriesStoppedAt })
      .from(invoices).where(and(eq(invoices.gymId, gymId), or(
        and(inArray(invoices.id, [...starts.keys()]), isNull(invoices.dunningStartedAt)),
        and(inArray(invoices.id, [...stops.keys()]), isNull(invoices.retriesStoppedAt)),
      ))).orderBy(invoices.id).for('update');
    for (const invoice of locked) {
      const start = starts.get(invoice.id), stop = stops.get(invoice.id);
      if (start && !invoice.startedAt) await tx.update(invoices).set({ dunningStartedAt: start.occurredAt, dunningRetryDays: savedDays(start) })
        .where(and(eq(invoices.gymId, gymId), eq(invoices.id, invoice.id), isNull(invoices.dunningStartedAt)));
      if (stop && !invoice.stoppedAt) await tx.update(invoices).set({ retriesStoppedAt: stop.occurredAt })
        .where(and(eq(invoices.gymId, gymId), eq(invoices.id, invoice.id), isNull(invoices.retriesStoppedAt)));
    }
  },
};
