// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { invoiceDisputeRecords, invoices, type payments, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { terminalDisputeStatuses } from '@plaingym/shared/contracts';
import { minorUnitStep } from '@plaingym/shared/money';
import type { MutationContext } from '../../../core/interfaces/common.js';
import type { Dispute } from '../../../infra/payments/index.js';
import { audit, type InvoiceRow } from './store.js';

const terminal = new Set<string>(terminalDisputeStatuses);
/** Won, lost and closed disputes are final. */
export const isTerminalDispute = (status: string | null) => status !== null && terminal.has(status);

/**
 * Caller holds the invoice. Puts a dispute's current status on its payment's invoice: only the dispute ID and status change,
 * with an audit, and final statuses never reopen. `conflict`: the invoice has another dispute, which staff must resolve.
 */
export async function attachDispute(tx: Transaction, context: MutationContext, clock: Clock, invoice: InvoiceRow,
  payment: Pick<typeof payments.$inferSelect, 'id' | 'amountCents' | 'currency'>, value: Dispute): Promise<'recorded' | 'unchanged' | 'conflict'> {
  if (invoice.disputeId && invoice.disputeId !== value.id) return 'conflict';
  if (invoice.disputeId === value.id && (invoice.disputeStatus === value.status || isTerminalDispute(invoice.disputeStatus))) return 'unchanged';
  const after = { disputeId: value.id, disputeStatus: value.status };
  await tx.update(invoices).set(after).where(eq(invoices.id, invoice.id));
  // The disputed payment is recorded with the dispute: restore skips one on a payment a switch to live marked as test.
  await audit(tx, context, clock, 'billing.invoice.disputed', 'invoice', invoice.id, { ...after, paymentId: payment.id },
    { disputeId: invoice.disputeId, disputeStatus: invoice.disputeStatus });
  // A dispute can be over part of the payment, or, through exchange rates, over slightly more than it. An amount in
  // another currency says nothing about the part. Rounded up to the currency's step, so the rest can be refunded.
  const usable = Number.isSafeInteger(value.amount) && value.amount > 0
    && (value.currency === undefined || value.currency.toUpperCase() === payment.currency);
  const step = minorUnitStep(payment.currency);
  const disputed = { paymentId: payment.id,
    disputedAmountCents: usable ? Math.min(Math.ceil(value.amount / step) * step, payment.amountCents) : null };
  await tx.insert(invoiceDisputeRecords).values({ gymId: context.gymId, invoiceId: invoice.id, disputeId: value.id, ...disputed })
    .onConflictDoUpdate({ target: [invoiceDisputeRecords.gymId, invoiceDisputeRecords.invoiceId, invoiceDisputeRecords.disputeId],
      set: disputed });
  return 'recorded';
}
