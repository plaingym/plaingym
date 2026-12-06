// SPDX-License-Identifier: AGPL-3.0-only
import { auditEvents, invoiceDisputeRecords, writeAudit, type forGym, type Transaction } from '@plaingym/db';
import { recordStripeSave, recordTestSwitch, stripeTestClearedAction } from './stripe-writes.js';

type AuditValues = typeof auditEvents.$inferInsert;
const mode = (value: unknown) => {
  const recorded = (value as { mode?: unknown } | null | undefined)?.mode;
  return recorded === 'test' || recorded === 'live' ? recorded : null;
};

/**
 * Writes a Stripe save, test-to-live switch or dispute audit as a fixture, with the state the app keeps beside it, as
 * the app's own writers record it: the gym's Stripe state row for a save or switch, the dispute record for a dispute.
 * Any other audit is written alone.
 */
export async function writeStripeAudit(tx: Transaction, values: AuditValues) {
  const audit = await writeAudit(tx, values);
  const after = (audit.after ?? {}) as Record<string, unknown>;
  if (audit.action === stripeTestClearedAction) await recordTestSwitch(tx, audit.gymId, audit);
  else if (audit.action === 'integrations.stripe_saved' || audit.action === 'setup.stripe_configured')
    await recordStripeSave(tx, audit.gymId, { auditId: audit.id, before: mode(audit.before), after: mode(after),
      testDataCleared: after.testDataCleared === true });
  else if (audit.action === 'billing.invoice.disputed' && typeof after.disputeId === 'string') {
    const closed = after.reason === 'stripe_test_cleared';
    const paymentId = typeof after.paymentId === 'string' ? after.paymentId : null;
    const change = closed ? { testClosedAt: audit.occurredAt } : { paymentId };
    await tx.insert(invoiceDisputeRecords).values({ gymId: audit.gymId, invoiceId: audit.targetId, disputeId: after.disputeId, ...change })
      .onConflictDoUpdate({ target: [invoiceDisputeRecords.gymId, invoiceDisputeRecords.invoiceId, invoiceDisputeRecords.disputeId],
        set: change });
  }
  return audit;
}

/** `factory('auditEvents', ...)` for those audits: the same defaults, in its own transaction. */
export const stripeAuditFactory = (scope: typeof forGym) =>
  (gymId: string, values: Partial<AuditValues> & Pick<AuditValues, 'action' | 'targetType' | 'targetId'>) =>
    scope(gymId, tx => writeStripeAudit(tx, { actorKind: 'system', occurredAt: new Date('2026-01-15T12:00:00Z'), ...values, gymId }));
