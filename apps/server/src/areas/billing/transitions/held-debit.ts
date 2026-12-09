// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, isNotNull } from 'drizzle-orm';
import { invoicePaymentIntents, members, paymentAttempts, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { localDate } from '@plaingym/shared/time';
import type { MutationContext } from '../../../core/interfaces/common.js';
import { readGymTimezone } from '../../settings/settings.js';
import { retryAt } from '../runner/eligibility.js';
import { hasFailureNotice, listUnfinishedRetries, markDismissed } from './effect-rows.js';
import { abandonedAttempt, audit, canceledAttempt, effect, type InvoiceRow, type TransitionEffect } from './store.js';

const dayMs = 86_400_000;
export const heldNoticeQueued = 'billing.invoice.held_notice_queued';

/**
 * Caller holds the invoice, just released from review. A failed bank debit in a household whose last member was erased
 * is held without a failure notice (`holdErasedDebit`), yet dunning started, so the retries would charge a payer who
 * never heard of the failure. Queues that notice now, to whoever the household's recipient is at delivery, unless one
 * is already queued for that debit, and moves the next retry to a day after `now` when it would run sooner.
 *
 * Stored state alone can't tell an erased-debit hold from another review hold, so this runs for any released hold on an
 * unpaid invoice with dunning started, whose latest debit failed without a queued notice and whose household has an
 * erased member. The decision reads the invoice, its attempts and its effects, never `audit_events`.
 */
export async function queueHeldDebitNotice(tx: Transaction, context: MutationContext, clock: Clock, invoice: InvoiceRow) {
  if (!invoice.dunningStartedAt || !['open', 'past_due'].includes(invoice.status)) return false;
  if (!(await tx.select({ id: members.id }).from(members)
    .where(and(eq(members.householdId, invoice.householdId), isNotNull(members.anonymizedAt))).limit(1)).length) return false;
  const [debit] = await tx.select({ intentId: invoicePaymentIntents.paymentIntentId, startedAt: invoicePaymentIntents.recordedAt })
    .from(invoicePaymentIntents).where(and(eq(invoicePaymentIntents.invoiceId, invoice.id), eq(invoicePaymentIntents.kind, 'processing')))
    .orderBy(desc(invoicePaymentIntents.sequence)).limit(1);
  const attempts = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, invoice.id))
    .orderBy(asc(paymentAttempts.attemptNumber));
  // The debit's own attempt when the intent names one, else the latest attempt that reached the processor.
  const attempt = debit ? attempts.find(row => row.paymentIntentId === debit.intentId)
    : attempts.filter(row => !abandonedAttempt(row)).at(-1);
  let notice: TransitionEffect;
  if (attempt) {
    if (attempt.status !== 'failed' || canceledAttempt(attempt) || await hasFailureNotice(tx, invoice.id, { attemptId: attempt.id })) return false;
    const bankCode = attempt.declineCode === 'insufficient_funds' ? 'insufficient_funds' as const
      : attempt.declineCode === 'method_unusable' ? 'payment_method_unusable' as const : undefined;
    notice = { kind: 'dunning', invoiceId: invoice.id, attemptId: attempt.id, ...(bankCode ? { bankCode } : {}) };
  } else {
    // A Checkout debit has no attempt row: its failure notice is any one queued since the debit began.
    if (!debit || await hasFailureNotice(tx, invoice.id, { since: debit.startedAt })) return false;
    notice = { kind: 'dunning', invoiceId: invoice.id, checkoutBankFailure: true };
  }
  await effect(tx, context, clock, notice);
  const moved = await moveNextRetry(tx, context, clock, invoice);
  await audit(tx, context, clock, heldNoticeQueued, 'invoice', invoice.id,
    { ...(notice.attemptId ? { attemptId: notice.attemptId } : {}), ...(moved ? { retryRunAt: moved } : {}) });
  return true;
}

/** Moves the earliest unfinished retry to a day after now when it is due sooner: the dismissed row is replaced by one at the new time. */
async function moveNextRetry(tx: Transaction, context: MutationContext, clock: Clock, invoice: InvoiceRow) {
  if (invoice.retriesStoppedAt) return undefined;
  const timezone = await readGymTimezone(tx, context.gymId);
  const due = (await listUnfinishedRetries(tx, invoice.id)).map(row => {
    const work = row.work as TransitionEffect;
    return { row, work, at: work.runAt ? new Date(work.runAt) : retryAt(localDate(row.createdAt, timezone), work.retryDay!, timezone) };
  }).sort((a, b) => a.at.getTime() - b.at.getTime() || (a.row.id < b.row.id ? -1 : 1))[0];
  const earliest = new Date(clock.now().getTime() + dayMs);
  if (!due || due.at >= earliest) return undefined;
  await markDismissed(tx, due.row.id, clock.now());
  await effect(tx, context, clock, { ...due.work, runAt: earliest.toISOString() });
  return earliest.toISOString();
}
