// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, gte } from 'drizzle-orm';
import { auditEvents, billingTransitionEffects as effects, invoices, payments, refunds, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import type { MutationContext } from '../../../core/interfaces/common.js';
import { notFound } from '../../../core/interfaces/common.js';
import type { BankFailureCode, InvoiceSnapshot, InvoiceTransitionResult } from '../../../core/interfaces/invoice-transitions.js';
import { insertEffect } from './effect-rows.js';

export const paymentRecorded = 'billing.payment.recorded';
export const systemContext = (gymId: string): MutationContext => ({ gymId, actor: { kind: 'system' } });
export type InvoiceRow = typeof invoices.$inferSelect;
export interface TransitionEffect {
  kind: 'receipt' | 'activate_memberships' | 'reverse_credits' | 'dunning' | 'retry' | 'refund_duplicate' | 'staff_notice';
  invoiceId: string;
  paymentId?: string;
  attemptId?: string;
  refundId?: string;
  retryDay?: number;
  /** A retry moved off its day (an invoice released from a hold): run at this instant instead. Absent on older effects. */
  runAt?: string;
  bankCode?: BankFailureCode;
  checkoutBankFailure?: true;
  /** A declined staff charge of a saved method on a one-off: send the failed-payment notice, no retries. Absent on older effects. */
  staffCharge?: true;
  /** A declined automatic or retry charge of an open assignment invoice: send the failed-payment notice, no retries. Absent on older effects. */
  assignmentCharge?: true;
  /** A staff notice's subject; absent on older notices, which all report a duplicate payment. */
  notice?: 'refund_canceled' | 'refund_failed' | 'refund_released' | 'refund_missing' | 'refund_found' | 'refund_found_failed'
    | 'refund_arrived' | 'duplicate_released' | 'credits_not_granted' | 'private_credits_not_granted' | 'checkout_refused'
    | 'checkout_disputed' | 'dispute_lost' | 'collection_too_high' | 'paid_by_hand';
  /** The Stripe payment of a `checkout_refused` or `checkout_disputed` notice, whose review row holds what the notice says. */
  paymentIntentId?: string;
  /** The dispute of a `dispute_lost` notice, and of a `checkout_disputed` one about another dispute than the first. */
  disputeId?: string;
  /** A `reverse_credits` of a sale whose lost payment was collected again: credits go only once nothing is held for it. */
  collectedAgain?: true;
  /** An `activate_memberships` of a debit the owner recorded: the signed link its Checkout was started from, still to complete. */
  linkId?: string;
}
/** A refund released as missing that Stripe later reported succeeded, and the failure Stripe reported after that. */
export const missingFound = 'billing.refund.missing_found', missingFoundFailed = 'billing.refund.missing_found_failed';
/** A verified failure for a refund released as missing, recorded before any success for it: no later success counts. */
export const missingFailedBeforeFound = 'billing.refund.missing_failed_before_found';
/** The app gave up on these attempts before the member's card was charged: neither a decline nor a collection. */
export const createAbandoned = 'create_abandoned', confirmAbandoned = 'confirm_abandoned';
export const testCleared = 'test_cleared';
export const abandonedAttempt = (row: { declineCode: string | null }) =>
  row.declineCode === createAbandoned || row.declineCode === confirmAbandoned || row.declineCode === testCleared;
/** A cancelled intent never pays, whether or not its cancellation was a decline. */
export const canceledAttempt = (row: { declineCode: string | null }) =>
  row.declineCode === 'intent_canceled' || row.declineCode === confirmAbandoned;
export const terminalInvoiceStatuses = ['paid', 'partially_refunded', 'refunded', 'void'];
export const terminal = (invoice: InvoiceRow) => terminalInvoiceStatuses.includes(invoice.status);
export function snapshot(row: InvoiceRow): InvoiceSnapshot {
  if (row.status === 'draft' || row.number === null) throw new Error('Invoice must be issued before payment');
  return { id: row.id, householdId: row.householdId, number: row.number, kind: row.kind as InvoiceSnapshot['kind'],
    status: row.status as InvoiceSnapshot['status'], amountCents: row.amountCents, currency: row.currency as InvoiceSnapshot['currency'],
    paidAt: row.paidAt?.toISOString() ?? null };
}
export function result(outcome: InvoiceTransitionResult['outcome'], row: InvoiceRow,
  reason?: InvoiceTransitionResult['reason']): InvoiceTransitionResult {
  return { outcome, invoice: snapshot(row), ...(reason ? { reason } : {}) };
}
export async function lockInvoice(tx: Transaction, id: string): Promise<InvoiceRow> {
  const row = (await tx.select().from(invoices).where(eq(invoices.id, id)).for('update'))[0] ?? notFound();
  snapshot(row);
  return row;
}
export async function audit(tx: Transaction, context: MutationContext, clock: Clock, action: string,
  targetType: string, targetId: string, after: unknown, before?: unknown) {
  await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
    ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
    action, targetType, targetId, after, ...(before === undefined ? {} : { before }), occurredAt: clock.now(), createdAt: clock.now() });
}
export async function recorded(tx: Transaction, action: string, targetId: string) {
  return (await tx.select().from(auditEvents).where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, targetId))))[0];
}
/** Whether the payment settled its invoice; false for an excess payment refunded as a duplicate. */
export async function accepted(tx: Transaction, paymentId: string): Promise<boolean> {
  const [payment] = await tx.select({ accepted: payments.accepted }).from(payments).where(eq(payments.id, paymentId));
  // A payment that doesn't exist was never a duplicate.
  return payment?.accepted !== false;
}
/** Records follow-up work in the transition's transaction, so it commits with the transition or not at all. */
export async function effect(tx: Transaction, context: MutationContext, clock: Clock, work: TransitionEffect,
  id = uuidv7()): Promise<string> {
  return insertEffect(tx, context.gymId, work, clock.now(), id);
}
/** Durable reversal command, recorded at or after the invoice's first refund. */
export async function hasCreditReversal(tx: Transaction, invoiceId: string) {
  const [invoice] = await tx.select({ firstRefundedAt: invoices.firstRefundedAt }).from(invoices).where(eq(invoices.id, invoiceId));
  if (!invoice?.firstRefundedAt) return false;
  const work: TransitionEffect = { kind: 'reverse_credits', invoiceId };
  // The transaction's gym scopes the lookup, as it does the invoice's own rows.
  return (await tx.select({ id: effects.id }).from(effects).where(and(eq(effects.invoiceId, invoiceId), eq(effects.kind, work.kind),
    eq(effects.work, work), gte(effects.createdAt, invoice.firstRefundedAt))).limit(1)).length > 0;
}
/** New duplicate reservations have their own durable marker. Older rows predate it: only the worker can have set
 * this reason without a staff request on a payment explicitly recorded as a duplicate. */
export async function duplicateReservation(tx: Transaction,
  row: Pick<typeof refunds.$inferSelect, 'paymentId' | 'reason' | 'duplicateReservedAt' | 'staffRequestedAt'>) {
  return row.duplicateReservedAt !== null
    || row.reason === 'duplicate_payment' && row.staffRequestedAt === null && !await accepted(tx, row.paymentId);
}
