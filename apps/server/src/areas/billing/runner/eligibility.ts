// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, isNull } from 'drizzle-orm';
import { households, invoices, paymentAttempts, paymentMethods, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { billingRulesSchema } from '@plaingym/shared/contracts';
import { cardChargeIssue } from '@plaingym/shared/money';
import { addDays, localDate, zonedInstant } from '@plaingym/shared/time';
import type { GymSettings } from '../../../core/interfaces/gym-settings.js';
import { isAssignmentInvoice } from '../assignment-invoices.js';
import { defaultRefusal } from '../payments.mutations.js';
import { checkoutReviewReason, openCheckoutReview } from '../refused-checkout.js';
import { abandonedAttempt } from '../transitions/store.js';
import { bankAttemptsExhausted } from '../transitions/bank.js';
export { assignmentInvoiceCondition, isAssignmentInvoice } from '../assignment-invoices.js';

export type ChargeMode = 'automatic' | 'retry' | 'staff';
export type SkipReason = 'billing_disabled' | 'not_payable' | 'needs_review' | 'pending_attempt' | 'no_saved_card'
  | 'already_attempted' | 'outside_retry_window' | 'not_auto_collectable' | 'not_due' | 'checkout_changed'
  | 'reservation_lost' | 'action_required' | 'collection_changed' | 'below_minimum' | 'off_step' | 'manual_collection' | 'checkout_review';
export const skipped = (reason: SkipReason) => ({ status: 'skipped' as const, reason });
export type Skipped = ReturnType<typeof skipped>;
export interface Eligible {
  status: 'eligible';
  invoice: typeof invoices.$inferSelect;
  latest: typeof paymentAttempts.$inferSelect | undefined;
  payment: { customerId: string; methodId: string; mandateId: string | null } | null;
}
/** Exactly the same rules before provider I/O and again under the reservation lock. */
export async function eligibility(tx: Transaction, gym: GymSettings, clock: Clock, invoiceId: string,
  mode: ChargeMode, lock = false): Promise<Eligible | Skipped> {
  if (!gym.billingEnabled) return skipped('billing_disabled');
  const query = tx.select().from(invoices).where(eq(invoices.id, invoiceId));
  const invoice = (await (lock ? query.for('update') : query))[0];
  if (!invoice || !['open', 'past_due'].includes(invoice.status)) return skipped('not_payable');
  // Stripe may hold this invoice's money already: staff say first whether a completed Checkout paid it.
  if (await openCheckoutReview(tx, invoice.id)) return skipped(checkoutReviewReason);
  if (invoice.needsReview) return skipped('needs_review');
  // What a lost dispute took back is charged again only when staff do it.
  if (mode !== 'staff' && invoice.collectsInvoiceId) return skipped('not_auto_collectable');
  if (mode !== 'staff' && invoice.dueOn > localDate(clock.now(), gym.timezone)) return skipped('not_due');
  if (mode === 'automatic' && invoice.kind !== 'cycle' && !await isAssignmentInvoice(tx, invoiceId))
    return skipped('not_auto_collectable');
  const attempts = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, invoice.id))
    .orderBy(asc(paymentAttempts.attemptNumber));
  if (attempts.some(row => row.status === 'pending' || row.status === 'processing')) return skipped('pending_attempt');
  if (mode === 'retry') {
    if (invoice.kind !== 'cycle' && !(invoice.status === 'past_due' && await isAssignmentInvoice(tx, invoiceId))) return skipped('not_auto_collectable');
    const deadline = (await retryDeadlines(tx, gym, invoiceId)).filter(date => date <= clock.now()).at(-1);
    if (!deadline || retryWindowUsed(attempts, deadline))
      return skipped('outside_retry_window');
  } else if (mode === 'automatic' && attempts.some(row => !abandonedAttempt(row))) return skipped('already_attempted');
  const latest = attempts.at(-1);
  if (invoice.amountCents === 0) return { status: 'eligible', invoice, latest, payment: null };
  const home = (await tx.select().from(households).where(eq(households.id, invoice.householdId)))[0]!;
  // A household that pays at the gym: staff record its payments, and only a staff charge uses its saved method.
  if (mode !== 'staff' && home.collection === 'manual') return skipped('manual_collection');
  // Stripe refuses these, so no attempt is reserved: the invoice stays open for a manual payment.
  const issue = cardChargeIssue(invoice.amountCents, invoice.currency);
  if (issue) return skipped(issue);
  const method = (await tx.select().from(paymentMethods).where(and(eq(paymentMethods.householdId, home.id),
    eq(paymentMethods.isDefault, true), isNull(paymentMethods.revokedAt))))[0];
  if (!home.stripeCustomerId || !method) return skipped('no_saved_card');
  if (method.type !== 'card' && await bankAttemptsExhausted(tx, invoice)) return skipped('already_attempted');
  // A default that couldn't be made the default now (a PAD without a mandate, a bank account of the other currency's
  // kind) is one Stripe refuses: the invoice page tells staff the run can't charge it, so no attempt is reserved.
  if (defaultRefusal(method, gym.currency)) return skipped('no_saved_card');
  return { status: 'eligible', invoice, latest, payment: { customerId: home.stripeCustomerId, methodId: method.processorId,
    mandateId: method.type === 'acss_debit' ? method.mandateId : null } };
}
/** The invoice's retry windows: each saved retry day at 09:00 gym time, counted from its first failure. None before one. */
export async function retryDeadlines(tx: Transaction, gym: GymSettings, invoiceId: string) {
  const [dunning] = await tx.select({ startedAt: invoices.dunningStartedAt, retryDays: invoices.dunningRetryDays,
    stoppedAt: invoices.retriesStoppedAt }).from(invoices).where(eq(invoices.id, invoiceId));
  if (!dunning?.startedAt || dunning.stoppedAt) return [];
  const firstDate = localDate(dunning.startedAt, gym.timezone);
  // Legacy invoices have no saved days; an explicitly empty schedule must stay empty.
  const retryDays = billingRulesSchema.shape.retryDays.parse(dunning.retryDays ?? [3, 7]);
  return retryDays.map(day => retryAt(firstDate, day, gym.timezone));
}
/** The first unused retry window; an abandoned create never consumes a window. Pending outcomes need reconciliation. */
export async function nextRetryDeadline(tx: Transaction, gym: GymSettings, invoiceId: string,
  attempts: readonly (typeof paymentAttempts.$inferSelect)[]) {
  if (attempts.some(row => row.status === 'pending' || row.status === 'processing')) return undefined;
  return (await retryDeadlines(tx, gym, invoiceId)).find(date =>
    !retryWindowUsed(attempts, date));
}
function retryWindowUsed(attempts: readonly (typeof paymentAttempts.$inferSelect)[], deadline: Date) {
  return attempts.some(row => row.createdAt >= deadline && !abandonedAttempt(row));
}
/** Retries run at 09:00 gym time, `days` after the local `date`; a 09:00 lost to a DST gap moves to the next valid time. */
export function retryAt(date: string, days: number, timezone: string) {
  return zonedInstant(addDays(date, days), '09:00', timezone, { gap: 'shift' })!;
}
