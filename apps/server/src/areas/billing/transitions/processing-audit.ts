// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from 'drizzle-orm';
import { auditEvents, type Transaction } from '@plaingym/db';
import { invoiceProcessing } from './bank.js';

/**
 * The number of the invoice's next processing audit: above every one its processing audits carry. The previous release
 * orders an invoice's debits by those numbers, and after a rollback and second upgrade the table can lack some of them
 * until the audit catch-up has run, so the table's own count could repeat one. The caller holds the invoice lock.
 *
 * The one audit read of the processing transition, and only for what it writes back to the audit log: what this release
 * does with a debit comes from `invoice_payment_intents` (`runner/payment-intents.scan.test.ts` checks both).
 */
export async function nextProcessingAudit(tx: Transaction, gymId: string, invoiceId: string) {
  const rows = await tx.select({ after: auditEvents.after }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId),
    eq(auditEvents.action, invoiceProcessing), eq(auditEvents.targetId, invoiceId), eq(auditEvents.targetType, 'invoice')));
  return 1 + rows.map(row => (row.after as { sequence?: unknown } | null)?.sequence)
    .reduce<number>((highest, sequence) => typeof sequence === 'number' && sequence > highest ? sequence : highest, 0);
}
