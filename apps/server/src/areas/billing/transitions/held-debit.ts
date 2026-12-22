// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { invoicePaymentIntents, paymentAttempts, paymentMethods, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { localDate } from '@plaingym/shared/time';
import type { MutationContext } from '../../../core/interfaces/common.js';
import { readGymTimezone } from '../../settings/settings.js';
import type { JobRecovery, JobTransaction } from '../../../infra/jobs/index.js';
import { isAssignmentInvoice } from '../assignment-invoices.js';
import { retryAt } from '../runner/eligibility.js';
import { erasedSinceDebit } from './bank.js';
import { acknowledgeFailedJob, hasFailureNotice, listUnfinishedRetries, markDismissed } from './effect-rows.js';
import { abandonedAttempt, audit, canceledAttempt, effect, type InvoiceRow, type TransitionEffect } from './store.js';

const dayMs = 86_400_000;
export const heldNoticeQueued = 'billing.invoice.held_notice_queued';

/**
 * What marks the notice of a declined charge of an open invoice nothing retries: a staff charge of a saved method, or the
 * runner's own charge (`automatic` or `retry`) of an assignment invoice. None for any other, whose payer isn't told.
 */
export async function oneTimeNotice(tx: Transaction, invoiceId: string, attemptId: string):
  Promise<Pick<TransitionEffect, 'staffCharge' | 'assignmentCharge'> | undefined> {
  // The runner's reserve sets the mode; null without one.
  const [row] = await tx.select({ mode: paymentAttempts.reservedMode }).from(paymentAttempts).where(eq(paymentAttempts.id, attemptId));
  if (row?.mode === 'staff') return { staffCharge: true };
  return row?.mode && await isAssignmentInvoice(tx, invoiceId) ? { assignmentCharge: true } : undefined;
}

/**
 * Caller holds the invoice, just released from review. A failed bank debit in a household whose last member was erased
 * is held without a failure notice (`holdErasedDebit`), so the payer never heard of the failure, and any retries would
 * charge them all the same. Queues that notice now, to whoever the household's recipient is at delivery, unless one is
 * already queued for that debit, and moves the next retry to a day after `now` when it would run sooner.
 *
 * Stored state alone can't tell an erased-debit hold from another review hold, so this runs for any released hold on an
 * unpaid invoice whose latest debit failed without a queued notice and whose household's last member was erased after that
 * debit began (`erasedSinceDebit`, as the hold itself asks). Dunning needn't have started: an unusable method or used-up
 * bank attempts stop the retries before it does, and a one-off has none. A failure that would have sent no notice without
 * the hold sends none here either. A debit staff stopped waiting for sent no notice by design, so its hold's release
 * queues none and moves no retry. The decision reads the invoice, its lines, intents, attempts, methods and effects and
 * the household's members, never `audit_events`.
 */
export async function queueHeldDebitNotice(transaction: JobTransaction, context: MutationContext, clock: Clock, invoice: InvoiceRow,
  recovery?: JobRecovery) {
  const { tx } = transaction;
  if (!['open', 'past_due'].includes(invoice.status)) return false;
  // A failure that makes an invoice past due either starts its dunning or stops its retries, and always sends a notice.
  const recurring = !!invoice.dunningStartedAt || invoice.status === 'past_due' && !!invoice.retriesStoppedAt;
  const [debit] = await tx.select({ intentId: invoicePaymentIntents.paymentIntentId, recordedAt: invoicePaymentIntents.recordedAt,
    failureCode: invoicePaymentIntents.failureCode, staffReleased: invoicePaymentIntents.staffReleased })
    .from(invoicePaymentIntents).where(and(eq(invoicePaymentIntents.invoiceId, invoice.id), eq(invoicePaymentIntents.kind, 'processing')))
    .orderBy(desc(invoicePaymentIntents.sequence)).limit(1);
  if (debit?.staffReleased) return false;
  const attempts = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.invoiceId, invoice.id))
    .orderBy(asc(paymentAttempts.attemptNumber));
  // The debit's own attempt when the intent names one, else the latest attempt that reached the processor.
  const latest = attempts.filter(row => !abandonedAttempt(row)).at(-1);
  const attempt = debit ? attempts.find(row => row.paymentIntentId === debit.intentId) : latest;
  if (!await erasedSinceDebit(tx, invoice, attempt?.id)) return false;
  let notice: TransitionEffect;
  if (attempt) {
    // The dunning job drops a notice for an attempt a later one replaced, so none is queued and no retry moves for it.
    if (attempt.id !== latest?.id) return false;
    if (attempt.status !== 'failed' || canceledAttempt(attempt) || await hasFailureNotice(tx, invoice.id, { attemptId: attempt.id })) return false;
    const failure = bankFailure(attempt.declineCode);
    const oneTime = recurring || failure ? undefined : await oneTimeNotice(tx, invoice.id, attempt.id);
    if (!recurring && failure !== 'payment_method_unusable' && !oneTime) return false;
    // A card declines with the same codes; only a bank debit's notice has the bank wording.
    const bankCode = failure && await savedBankMethod(tx, invoice, attempt.savedPaymentMethod) ? failure : undefined;
    notice = { kind: 'dunning', invoiceId: invoice.id, attemptId: attempt.id, ...(bankCode ? { bankCode } : {}), ...oneTime };
  } else {
    // A Checkout debit has no attempt row: its failure notice is any one queued since the debit began. The intent holds
    // the bank's code, worded as the failure itself would have; a failure from before that column has the general wording.
    if (!debit) return false;
    const bankCode = bankFailure(debit.failureCode);
    // Without dunning, a debit with no stored code may be one staff released before releases were stored.
    if (!invoice.dunningStartedAt && !(recurring && debit.failureCode) && bankCode !== 'payment_method_unusable') return false;
    if (await hasFailureNotice(tx, invoice.id, { since: debit.recordedAt })) return false;
    notice = { kind: 'dunning', invoiceId: invoice.id, ...(bankCode ? { bankCode } : { checkoutBankFailure: true }) };
  }
  await effect(tx, context, clock, notice);
  const moved = await moveNextRetry(transaction, context, clock, invoice, recovery);
  await audit(tx, context, clock, heldNoticeQueued, 'invoice', invoice.id,
    { ...(notice.attemptId ? { attemptId: notice.attemptId } : {}), ...(moved ? { retryRunAt: moved } : {}) });
  return true;
}

/** The stored failure code, when it is one with its own bank wording. */
const bankFailure = (code: string | null) => code === 'insufficient_funds' || code === 'payment_method_unusable' ? code : undefined;

/** Whether the processor ID is one of the household's saved bank methods, revoked or not. */
async function savedBankMethod(tx: Transaction, invoice: InvoiceRow, processorId: string) {
  return (await tx.select({ id: paymentMethods.id }).from(paymentMethods).where(and(eq(paymentMethods.householdId, invoice.householdId),
    eq(paymentMethods.processorId, processorId), inArray(paymentMethods.type, ['us_bank_account', 'acss_debit']))).limit(1)).length > 0;
}

/**
 * Moves the earliest unfinished retry to a day after now when it is due sooner: the dismissed row is replaced by one at
 * the new time. One whose job failed and waits for automatic recovery moves too, or recovery would run it before the
 * payer has had the notice for a day; its failed job is acknowledged here, since nothing runs it again. An exhausted
 * retry runs again only when staff retry it, so it stays theirs to retry or dismiss, which also acknowledges its failed job.
 */
async function moveNextRetry(transaction: JobTransaction, context: MutationContext, clock: Clock, invoice: InvoiceRow, recovery?: JobRecovery) {
  const { tx } = transaction;
  if (invoice.retriesStoppedAt) return undefined;
  const timezone = await readGymTimezone(tx, context.gymId);
  const due = (await listUnfinishedRetries(tx, invoice.id)).filter(row => !row.exhaustedAt).map(row => {
    const work = row.work as TransitionEffect;
    return { row, work, at: work.runAt ? new Date(work.runAt) : retryAt(localDate(row.createdAt, timezone), work.retryDay!, timezone) };
  }).sort((a, b) => a.at.getTime() - b.at.getTime() || (a.row.id < b.row.id ? -1 : 1))[0];
  const earliest = new Date(clock.now().getTime() + dayMs);
  if (!due || due.at >= earliest) return undefined;
  await acknowledgeFailedJob(recovery, transaction, due.row.id, clock.now());
  await markDismissed(tx, due.row.id, clock.now());
  await effect(tx, context, clock, { ...due.work, runAt: earliest.toISOString() });
  return earliest.toISOString();
}
