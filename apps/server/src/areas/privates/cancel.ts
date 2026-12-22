// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, isNotNull, isNull, ne, notInArray, or } from 'drizzle-orm';
import {
  auditActor, forGym, invoicePaymentIntents, invoices, payments, privateBookingRefunds, privateBookings, refunds, RevisionConflictError, uuidv7, writeAudit,
  type Transaction,
} from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import {
  idSchema, privateCancelDecision, privateCancelOutcomeSchema, refundReleased, returnedInvoiceOutcome, type PrivateCancelledByKind,
  stripeTestPaymentReference, type PrivateCancelOutcome, type PrivateCancelRefusal,
} from '@plaingym/shared/contracts';
import { z } from 'zod';
import { clock as defaultClock } from '../../core/clock.js';
import { notFound, type MutationContext } from '../../core/interfaces/common.js';
import type { PortalIdentity } from '../../core/interfaces/member-household.js';
import { logError } from '../../core/log.js';
import { withJobTransaction, type JobRecovery, type Jobs, type JobTransaction } from '../../infra/jobs/index.js';
import { privateRefundOwedKey, refundOwedAlertMaxAttempts, sendAlertJob, type AlertPayload } from '../billing/alerts/index.js';
import {
  isManualPayment, lostDisputePayment, lostToDispute, manualPaymentsOwed, privateRefundOwedAction, processorPaymentsHeld, processorPaymentsOwed,
  processorRefundLeftToStaff, refundOwedRoles, unansweredRefunds,
} from '../billing/alerts/refund-owed.js';
import { staffLanguagesIn } from '../billing/recipient-locale.js';
import { paidByHand } from '../billing/paid-by-hand.js';
import type { PaymentService } from '../billing/payments.js';
import { chargedAmounts, checkoutReviewReason, openCheckoutReview, recordedCheckouts, unrefundable } from '../billing/refused-checkout.js';
import { refundsSending } from '../billing/transitions/lapsed-refunds.js';
import { applyRefund } from '../billing/transitions/refunds.js';
import { byInvoice, lockSaleInvoices, saleInvoices } from '../billing/sale-invoices.js';
import { lockInvoice, type InvoiceRow } from '../billing/transitions/store.js';
import { readPrivateLessonRules } from '../settings/private-lessons.js';
import { lastStripeDisconnect, stripeDisconnectedSince } from '../settings/stripe-disconnected.js';
import { lockMemberPrivateCredits, returnPrivateCredit } from './credits.js';
import { requirePortalStudent } from './portal-grant.js';
import type { PrivateBookingRow } from './reserve.js';

export const privateBookingCancelled = 'privates.booking.cancelled';
export const privateRefundJob = 'privates.booking.refund';
export const privateRefundResumeJob = 'privates.booking.refund_resume';
export const privateVoidJob = 'privates.booking.void';
export const privateCancelNoticeJob = 'privates.booking.cancel_notice';
export { privateRefundOwedAction };
/** The reason on the voided invoice and on each refund a cancellation makes. */
export const privateCancelReason = 'Private lesson cancelled';
export const privateRefundKey = (bookingId: string) => `privates.booking.refund:${bookingId}`;
export const privateVoidKey = (bookingId: string) => `privates.booking.void:${bookingId}`;
export const privateCancelNoticeKey = (bookingId: string) => `privates.booking.cancelled:${bookingId}`;
/** How long a refund job that failed after the latest Stripe disconnect stays failed before `resumeRefunds` queues it again. */
const refundResumeWaitMs = 24 * 3_600_000;
/** Job payloads carry identifiers only. Read from stored jobs: a newer release may add keys, which this one ignores. */
export const privateBookingJobPayload = z.object({ bookingId: idSchema });
/** `memberNotice: false` (a member's erasure) sends the student nothing; absent, the student's email goes as usual. */
export const privateCancelNoticePayload = z.object({ bookingId: idSchema, outcome: privateCancelOutcomeSchema, memberNotice: z.literal(false).optional() });

type Terms = Pick<PrivateBookingRow, 'status' | 'startsAt' | 'endsAt' | 'ruleCutoffHours' | 'ruleLateCancelKeeps'>;

/** The last instant the booker may cancel: the start less the cutoff the booking kept. */
export const privateCutoffAt = (booking: Pick<PrivateBookingRow, 'startsAt' | 'ruleCutoffHours'>) =>
  new Date(booking.startsAt.getTime() - booking.ruleCutoffHours * 3_600_000);

/**
 * The cancellation outcome for a stored booking, from the rules it kept (`privateCancelDecision`): whether `by` may cancel
 * now and whether the credit or payment comes back.
 */
export function privateCancelTerms(booking: Terms, by: PrivateCancelledByKind, now: Date) {
  return privateCancelDecision({ status: booking.status, startsAt: booking.startsAt, endsAt: booking.endsAt,
    cutoffAt: privateCutoffAt(booking), lateCancelKeeps: booking.ruleLateCancelKeeps }, by, now);
}

const refusalMessages: Record<PrivateCancelRefusal, string> = {
  held: 'This booking is waiting for its payment; it is released when the hold ends',
  not_cancellable: 'Only a confirmed private lesson can be cancelled',
  past_cutoff: 'The cancellation cutoff for this lesson has passed',
  ended: 'This lesson has already ended',
};
function refuse(reason: PrivateCancelRefusal): never {
  throw new AppError('conflict', refusalMessages[reason], { reason: [reason] });
}

/**
 * Who cancels. Staff reach every booking (the route requires `privates.book`). A portal login reaches its household's
 * visible members only (`memberIds`, read through the household scope first); the grant is checked again in the
 * cancelling transaction. A signed link has already been verified for this one booking. The system cancels only for a
 * member's erasure that no staff user made, as the gym.
 */
export type PrivateCancelActor =
  | { readonly kind: 'staff'; readonly userId: string }
  | { readonly kind: 'portal'; readonly identity: PortalIdentity; readonly memberIds: readonly string[] }
  | { readonly kind: 'link' }
  | { readonly kind: 'system' };
export interface PrivateCancelInput {
  readonly bookingId: string;
  /** `booker` for the portal and signed link; `staff` or `gym` for staff; `gym` for the system (an erasure only). */
  readonly by: PrivateCancelledByKind;
  readonly actor: PrivateCancelActor;
  /** Staff send the revision they read; a stale one is a conflict. */
  readonly revision?: number | undefined;
  /**
   * The member's erasure: the gym's cancellation by staff or the system, which also takes a booking still held for its payment (its
   * invoice is voided, or refunded when it was paid meanwhile), and sends the student no email.
   */
  readonly erasure?: boolean | undefined;
}
export interface PrivateCancelResult { readonly booking: PrivateBookingRow; readonly outcome: PrivateCancelOutcome }
type RefundRecovery = Pick<JobRecovery, 'failedJobs' | 'retryFailed'>;
export interface PrivateCancelOptions {
  scope?: typeof forGym;
  clock?: Clock;
  /** The queue; `resumeRefunds` also resets its used-up refund and void jobs. */
  jobs?: () => Jobs & Partial<RefundRecovery> | undefined;
  /** The payment service: `voidInvoice` for an unpaid invoice, `refund` for each payment of a paid one. */
  payments?: () => Pick<PaymentService, 'voidInvoice' | 'refund'> | undefined;
}

/** A card or bank-debit payment a switch to a live key marked as made in Stripe test mode: it moved no money, so nothing comes back. */
export const isTestPayment = (payment: Pick<typeof payments.$inferSelect, 'method' | 'reference'>) =>
  !isManualPayment(payment.method) && payment.reference === stripeTestPaymentReference;
/** One a cancellation leaves out: a test payment, or one staff had recorded by hand, whose own payment they hand back. */
export const leftOut = (payment: Pick<typeof payments.$inferSelect, 'method' | 'reference' | 'accepted'>) =>
  isTestPayment(payment) || paidByHand(payment);

/**
 * Whether the invoice has card or bank-debit payments and the app refunds none of them: each was made in Stripe test mode,
 * or recorded by hand before the app learned of it, or the bank repaid all of it through a lost dispute, or its refunds and
 * what a lost dispute took leave none of it and no refund of it is pending (staff refunded the rest of a
 * payment a dispute took part of), or Stripe took it in another currency, so staff refund it there. The
 * payments of the invoices that collected a lost one again count too, and while one of those is unpaid the job still has it to void.
 */
async function nothingToSend(tx: Transaction, sale: readonly InvoiceRow[]) {
  if (sale.slice(1).some(row => unsettled(row.status))) return false;
  const ids = sale.map(row => row.id);
  const processor = (await tx.select().from(payments).where(inArray(payments.invoiceId, ids))).filter(row => !isManualPayment(row.method));
  const lost = await byInvoice(tx, ids, lostToDispute), charged = await byInvoice(tx, ids, chargedAmounts), onlyStripe = await byInvoice(tx, ids, stripeOnlyOf);
  const made = processor.length ? (await tx.select().from(refunds).where(inArray(refunds.paymentId, processor.map(row => row.id))))
    .filter(refund => !refundReleased(refund)) : [];
  const settled = (row: typeof processor[number]) => {
    const own = made.filter(refund => refund.paymentId === row.id);
    return !own.some(refund => refund.status === 'pending')
      && charged(row) - lost(row) - own.reduce((sum, refund) => sum + refund.amountCents, 0) <= 0;
  };
  return processor.length > 0 && processor.every(row => leftOut(row) || onlyStripe(row) || lost(row) >= charged(row) || settled(row));
}
/** Which of an invoice's payments Stripe took in another currency than the invoice's, so the app can't refund them (`unrefundable`). */
export async function stripeOnlyOf(tx: Transaction, invoiceId: string) {
  const checkouts = await recordedCheckouts(tx, invoiceId);
  return (payment: typeof payments.$inferSelect) => unrefundable(payment, checkouts.get(payment.paymentIntentId ?? '')).stripeOnly;
}
const unpaidStatuses = ['open', 'past_due', 'draft'];
const unpaid = (status: string) => unpaidStatuses.includes(status);
/** An invoice that can still be paid: unpaid, or its bank debit is under way. */
const unsettled = (status: string) => unpaid(status) || status === 'processing';
/** Whether handing the refund to staff now would leave them something: card or bank money these invoices hold, or a refund Stripe never answered for. */
async function leavesToStaff(tx: Transaction, sale: readonly InvoiceRow[]) {
  for (const { id } of sale)
    if ((await processorPaymentsHeld(tx, id)).some(row => row.amountCents > 0) || (await unansweredRefunds(tx, id)).length) return true;
  return false;
}

type RefundCommand = typeof privateBookingRefunds.$inferSelect;
/**
 * Whether staff, not the app, refund the cancelled booking's card and bank-debit payments: a Stripe disconnect left them
 * the refund, or will at the refund job's next run.
 */
export async function refundLeftToStaff(tx: Transaction, gymId: string, bookingId: string) {
  const [command] = await tx.select().from(privateBookingRefunds).where(eq(privateBookingRefunds.bookingId, bookingId));
  return command?.completedAt ? processorRefundLeftToStaff(tx, bookingId) : stripeDisconnectedSince(tx, gymId, command?.createdAt);
}

const system = (gymId: string): MutationContext => ({ gymId, actor: { kind: 'system' } });
const auditOf = (actor: PrivateCancelActor) => auditActor(actor.kind === 'staff' ? { kind: 'user', userId: actor.userId }
  : actor.kind === 'portal' ? { kind: 'user', userId: actor.identity.userId } : { kind: 'system' });

const settleJobs = { void: { name: privateVoidJob, key: privateVoidKey }, refund: { name: privateRefundJob, key: privateRefundKey } };
const enqueueSettle = (jobs: Pick<Jobs, 'enqueue'>, transaction: JobTransaction, kind: keyof typeof settleJobs, bookingId: string, timezone: string) =>
  jobs.enqueue(settleJobs[kind].name, { bookingId },
    { gymId: transaction.gymId, timezone, idempotencyKey: settleJobs[kind].key(bookingId), maxAttempts: 25 }, transaction);
/** What stopped a void or refund job, as the `code` the queue stores of its last error: a bank debit under way, or a Checkout staff must settle. */
const debitWait = 'bank_debit', waits: readonly (string | undefined)[] = [debitWait, checkoutReviewReason];
const debitError = (message: string) => Object.assign(new Error(message), { code: debitWait });
/** A void refused for a Checkout that waits for staff, with that as its code; any other error as it is. */
function voidError(error: unknown): unknown {
  const reason = error instanceof AppError ? (error.details as { reason?: string[] } | undefined)?.reason?.[0] : undefined;
  return reason === checkoutReviewReason ? Object.assign(new Error('A completed Checkout of the invoice waits for staff', { cause: error }), { code: checkoutReviewReason }) : error;
}
/** Whether a bank debit is still paying one of the lesson's invoices, or a completed Checkout of one waits for staff. */
async function stillWaiting(tx: Transaction, invoiceId: string) {
  for (const row of await saleInvoices(tx, invoiceId)) if (row.status === 'processing' || await openCheckoutReview(tx, row.id)) return true;
  return false;
}
/**
 * Queues again the void of each cancelled booking whose invoice had a completed Checkout waiting for staff
 * (`refused-checkout.ts`), once that review ended, whichever way: until then `settleVoid` can't finish, and staff may take
 * longer than its attempts last. The job then voids the invoice, or refunds a payment staff recorded. When the invoice was one
 * that collects the lesson's lost payment again (`saleInvoices`), that is its refund job, which voids or refunds those too. A
 * job still waiting or running is left alone. So is one that used up its attempts after the review ended, unless its last
 * attempt still failed on that review, or on the bank debit the review ended with, and nothing of the kind is left
 * (`stillWaiting`): each such wait queues it at most once, since the next failure has another reason. Runs hourly, and for one
 * invoice (`invoiceId`) as staff settle it.
 */
export async function queueReviewedVoids({ scope, clock, jobs, recovery }: { scope: typeof forGym; clock: Clock; jobs: Pick<Jobs, 'enqueue'>;
  recovery?: Partial<RefundRecovery> | undefined }, gymId: string, invoiceId?: string) {
  const ended = await scope(gymId, async tx => {
    const command = privateBookingRefunds;
    const rows = await tx.select({ bookingId: privateBookings.id, ownInvoiceId: privateBookings.invoiceId, commandId: command.id,
      resolvedAt: invoicePaymentIntents.resolvedAt }).from(privateBookings)
      .innerJoin(invoices, or(eq(invoices.id, privateBookings.invoiceId), eq(invoices.collectsInvoiceId, privateBookings.invoiceId)))
      .innerJoin(invoicePaymentIntents, and(eq(invoicePaymentIntents.invoiceId, invoices.id), eq(invoicePaymentIntents.reviewReason, 'checkout_refused')))
      .leftJoin(command, eq(command.bookingId, privateBookings.id))
      .where(and(eq(privateBookings.status, 'cancelled'), eq(privateBookings.cancelReturned, true),
        notInArray(invoices.status, ['void', 'processing']), or(and(isNull(command.id), isNull(invoices.collectsInvoiceId)),
          // A finished refund still has the invoice to void.
          and(isNotNull(command.id), isNotNull(invoices.collectsInvoiceId), or(isNull(command.completedAt), inArray(invoices.status, unpaidStatuses)))),
        ...(invoiceId ? [eq(invoices.id, invoiceId)] : [])))
      .orderBy(asc(privateBookings.id));
    // The latest of a booking's reviews, or null while one of them is still open.
    const latest = new Map<string, { kind: keyof typeof settleJobs; ownInvoiceId: string; endedAt: Date | null }>();
    for (const { bookingId, ownInvoiceId, commandId, resolvedAt } of rows) {
      const other = latest.get(bookingId)?.endedAt;
      latest.set(bookingId, { kind: commandId ? 'refund' : 'void', ownInvoiceId: ownInvoiceId!,
        endedAt: other === null || !resolvedAt ? null : other && other > resolvedAt ? other : resolvedAt });
    }
    return latest;
  });
  for (const [bookingId, { kind, ownInvoiceId, endedAt }] of ended) if (endedAt) await withJobTransaction(scope, gymId, async transaction => {
    const { name, key } = settleJobs[kind];
    const [failed] = await recovery?.failedJobs?.(name, [key(bookingId)], { gymId }, transaction) ?? [];
    if (failed && failed.failedAt > endedAt && (!waits.includes(failed.errorCode) || await stillWaiting(transaction.tx, ownInvoiceId))) return;
    if (failed && await recovery?.retryFailed?.(failed.jobId, { gymId, runAt: clock.now() }, transaction)) return;
    // The key keeps a waiting or running job as it is; a failed one the queue has since deleted is written again.
    const { timezone } = await readPrivateLessonRules(transaction.tx, gymId);
    await enqueueSettle(jobs, transaction, kind, bookingId, timezone);
  });
}

export function createPrivateCancellation(options: PrivateCancelOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const jobs = () => options.jobs?.() ?? (() => { throw new Error('Private lesson cancellation jobs are not configured'); })();
  const paymentService = () => options.payments?.() ?? (() => { throw new Error('Private lesson payments are not configured'); })();

  /**
   * Completes a refund command once and, in the same transaction, audits what is left for staff to give back and queues
   * their one alert: the manual payments, those only Stripe can refund (it took them in another currency), and with
   * `stripe` every other card and bank-debit payment too, `unansweredCents` of which Stripe was asked to refund and never
   * answered for.
   */
  async function completeRefund(transaction: JobTransaction, command: RefundCommand, stripe: boolean, unansweredCents = 0) {
    const { tx, gymId } = transaction, { bookingId, invoiceId } = command;
    const [completed] = await tx.update(privateBookingRefunds).set({ completedAt: clock.now() })
      .where(and(eq(privateBookingRefunds.id, command.id), isNull(privateBookingRefunds.completedAt))).returning({ id: privateBookingRefunds.id });
    if (!completed) return;
    const manual = await manualPaymentsOwed(tx, invoiceId), processor = await processorPaymentsOwed(tx, invoiceId, stripe);
    const amountCents = manual.amountCents + processor.amountCents;
    if (amountCents <= 0) return;
    const { timezone } = await readPrivateLessonRules(tx, gymId);
    await writeAudit(tx, { gymId, actorKind: 'system', action: privateRefundOwedAction, targetType: 'private_booking', targetId: bookingId,
      after: { invoiceId, amountCents, currency: manual.currency ?? processor.currency, ...(stripe ? { stripeDisconnected: true } : {}),
        ...(unansweredCents ? { unansweredCents } : {}) }, occurredAt: clock.now() });
    const languages = await staffLanguagesIn(tx, gymId, refundOwedRoles);
    await jobs().enqueue(sendAlertJob, { kind: 'private_refund_owed', bookingId, ...(languages ? { languages } : {}) } satisfies AlertPayload, { gymId, timezone,
      idempotencyKey: privateRefundOwedKey(bookingId), maxAttempts: refundOwedAlertMaxAttempts }, transaction);
  }
  /**
   * Leaves a command's card and bank-debit refund to staff when Stripe is disconnected, or was since the command was
   * written: the gym may have refunded it in Stripe meanwhile, so connecting again never sends it. A refund Stripe never
   * answered for is still owed: its row is released as missing, so nothing sends it again, and a refund Stripe reports
   * later is still recorded. One a request may be sending right now can't be released yet: the job (`inJob`) throws and
   * tries again. With no such payment left to repay, the job completes the command for the manual payments alone, or the
   * cancellation does when a dispute was lost. False when Stripe stayed connected, or when the command is left to the job:
   * also when nothing is held yet and an invoice that collects the lost payment again can still be paid.
   */
  async function leaveToStaff(transaction: JobTransaction, command: RefundCommand, inJob = false) {
    const { tx, gymId } = transaction;
    if (!await stripeDisconnectedSince(tx, gymId, command.createdAt)) return false;
    const sale = await lockSaleInvoices(tx, command.invoiceId), [invoice, ...collecting] = sale;
    // Another run may have handed it over while this one waited: a refund staff started since then isn't this one's.
    const [current] = await tx.select({ completedAt: privateBookingRefunds.completedAt }).from(privateBookingRefunds).where(eq(privateBookingRefunds.id, command.id));
    if (current?.completedAt) return true;
    const unanswered: (Awaited<ReturnType<typeof unansweredRefunds>>[number] & { of: InvoiceRow })[] = [];
    for (const of of sale) for (const row of await unansweredRefunds(tx, of.id)) unanswered.push({ ...row, of });
    if ((await refundsSending(tx, clock, unanswered.map(row => row.id))).size) {
      if (inJob) throw new Error('A refund request for this payment is still being sent to Stripe');
      return false;
    }
    for (const row of unanswered) await applyRefund(tx, system(gymId), clock, row.of, { invoiceId: row.of.id, paymentId: row.paymentId,
      refundId: row.id, amountCents: row.amountCents, currency: row.currency, status: 'failed' }, { handedOver: true }, []);
    const held: Awaited<ReturnType<typeof processorPaymentsHeld>> = [];
    for (const { id } of sale) held.push(...await processorPaymentsHeld(tx, id));
    if (held.every(row => row.amountCents <= 0)) {
      if (collecting.some(row => unsettled(row.status))) return false;
      // Nothing may be sent here either: a payment whose dispute was lost still holds its money, but the bank repaid it.
      // So that one isn't left to the job, which a reconnect could come before. A bank debit in progress still is.
      let lost = false;
      for (const { id } of sale) lost ||= await lostDisputePayment(tx, id) !== null;
      if (!inJob && (!lost || invoice.status === 'processing')) return false;
      await completeRefund(transaction, command, false);
      return true;
    }
    // Of a refund asked for before a dispute was lost, only what the dispute left can still be owed.
    const unansweredCents = held.map(({ payment, amountCents }) => Math.min(amountCents, unanswered.filter(row => row.paymentId === payment.id)
      .reduce((sum, row) => sum + row.amountCents, 0))).reduce((sum, cents) => sum + cents, 0);
    await completeRefund(transaction, command, true, unansweredCents);
    return true;
  }
  /**
   * Writes the one refund command per booking and queues its job, in the caller's job transaction. With Stripe
   * disconnected the refund is left to staff here, so a reconnect before the job runs changes nothing.
   */
  async function commandRefund(transaction: JobTransaction, booking: PrivateBookingRow, timezone: string) {
    const { tx, gymId } = transaction;
    const [command] = await tx.insert(privateBookingRefunds).values({ id: uuidv7(clock.now().getTime()), gymId, bookingId: booking.id,
      invoiceId: booking.invoiceId!, createdAt: clock.now() }).onConflictDoNothing().returning();
    if (command) await leaveToStaff(transaction, command);
    await enqueueRefund(transaction, booking.id, timezone);
  }
  const enqueueRefund = (transaction: JobTransaction, bookingId: string, timezone: string) => enqueueSettle(jobs(), transaction, 'refund', bookingId, timezone);

  async function cancel(context: { gymId: string }, input: PrivateCancelInput): Promise<PrivateCancelResult> {
    const { gymId } = context, { actor, by } = input;
    const gymSide = actor.kind === 'staff' || actor.kind === 'system';
    if (gymSide === (by === 'booker')) throw new Error('Staff cancel as staff or the gym; the portal and links as the booker');
    if (input.erasure && (!gymSide || by !== 'gym')) throw new Error('An erasure cancels as the gym, by staff or the system');
    if (actor.kind === 'system' && !input.erasure) throw new Error('The system cancels only for an erasure, as the gym');
    const result = await withJobTransaction(scope, gymId, async transaction => {
      const { tx } = transaction;
      const [found] = await tx.select().from(privateBookings).where(eq(privateBookings.id, input.bookingId));
      if (!found || (actor.kind === 'portal' && !actor.memberIds.includes(found.memberId))) notFound();
      // Lock order for private lesson writes: invoice (with those that collect its lost payment again), household, member,
      // instructor, booking.
      const invoice = found.invoiceId ? (await lockSaleInvoices(tx, found.invoiceId))[0] : null;
      const member = await lockMemberPrivateCredits(tx, found.memberId);
      // After the member lock, as a portal booking checks it, so a member erasure can't interleave.
      if (actor.kind === 'portal') await requirePortalStudent(tx, { gymId, userId: actor.identity.userId }, actor.identity, member, 'cancel');
      const [booking] = await tx.select().from(privateBookings).where(eq(privateBookings.id, found.id)).for('update');
      if (!booking) notFound();
      if (input.revision !== undefined && booking.revision !== input.revision) throw new RevisionConflictError();
      // An erasure doesn't wait for a held booking's hold to end: it cancels it as if confirmed.
      const now = clock.now(), terms = privateCancelTerms(input.erasure && booking.status === 'held' ? { ...booking, status: 'confirmed' } : booking, by, now);
      if (terms.refused) refuse(terms.refused);
      // Only a cancellation that will write needs the queue: a missing or refused booking answers as such first.
      const queue = jobs();
      const { timezone } = await readPrivateLessonRules(tx, gymId);
      let outcome: PrivateCancelOutcome = 'kept', returned = false;
      if (terms.returns && booking.payment === 'credit') {
        // A booking that spent no credit has nothing to give back and is whole. A credit whose lot has expired isn't
        // returned to it, since it could never be used again: the gym's cancellation grants a fresh one instead, and the
        // booker's gives none.
        const answer = await returnPrivateCredit(tx, { gymId, bookingId: booking.id, now, ...(by === 'gym' ? { by, timezone, actor: auditOf(actor) } : { by }) });
        returned = answer === true || answer === null;
        outcome = answer === 'expired' ? 'expired' : returned ? 'returned' : 'kept';
      } else if (terms.returns && invoice) {
        returned = true;
        outcome = invoice.status === 'void' ? 'voided' : returnedInvoiceOutcome(invoice.status);
      }
      const [cancelled] = await tx.update(privateBookings).set({ status: 'cancelled', cancelledAt: now, cancelledByKind: by,
        cancelReturned: returned, revision: booking.revision + 1, ...(booking.status === 'held' ? { holdExpiresAt: null } : {}) }).where(eq(privateBookings.id, booking.id)).returning();
      await writeAudit(tx, { gymId, ...auditOf(actor), action: privateBookingCancelled, targetType: 'private_booking', targetId: booking.id,
        before: { status: booking.status }, after: { status: 'cancelled', by, outcome }, occurredAt: now });
      if (outcome === 'refunded') await commandRefund(transaction, cancelled!, timezone);
      if (outcome === 'voided' && invoice!.status !== 'void')
        await enqueueSettle(queue, transaction, 'void', booking.id, timezone);
      await queue.enqueue(privateCancelNoticeJob, { bookingId: booking.id, outcome, ...(input.erasure ? { memberNotice: false } : {}) }, { gymId, timezone,
        idempotencyKey: privateCancelNoticeKey(booking.id), maxAttempts: 18 }, transaction);
      return { booking: cancelled!, outcome, voidNow: outcome === 'voided' && invoice!.status !== 'void' };
    });
    // After commit, outside any transaction. A failure here is left to the queued job, which tries again.
    if (result.voidNow) {
      try { await settleVoid(gymId, result.booking.id); }
      catch (error) { logError('privates.booking.void_failed', { gymId, bookingId: result.booking.id }, error); }
    }
    return { booking: result.booking, outcome: result.outcome };
  }

  /**
   * Cancels the invoice of a cancelled booking whose payment comes back. An invoice paid meanwhile is refunded instead;
   * one still being paid by bank debit waits (the job retries).
   */
  async function settleVoid(gymId: string, bookingId: string) {
    const read = () => scope(gymId, async tx => (await tx.select({ booking: privateBookings, status: invoices.status }).from(privateBookings)
      .innerJoin(invoices, eq(invoices.id, privateBookings.invoiceId))
      .where(and(eq(privateBookings.id, bookingId), eq(privateBookings.status, 'cancelled'), eq(privateBookings.cancelReturned, true))))[0]);
    const row = await read();
    if (!row || row.status === 'void') return;
    if (row.status === 'processing') throw debitError('The invoice is waiting for a bank debit');
    if (['open', 'past_due', 'draft'].includes(row.status)) {
      try { await paymentService().voidInvoice(system(gymId), row.booking.invoiceId!, { reason: privateCancelReason }); return; }
      catch (error) {
        // Paid meanwhile (a card or Checkout payment that completed): refunded below instead.
        if (!(error instanceof AppError && error.code === 'conflict' && (error.details as { reason?: string[] } | undefined)?.reason?.[0] === 'not_payable')) throw voidError(error);
      }
    }
    const paid = await read();
    if (!paid || paid.status === 'void') return;
    if (returnedInvoiceOutcome(paid.status) !== 'refunded') throw new Error('The invoice could not be voided');
    await withJobTransaction(scope, gymId, async transaction => {
      // The invoice lock comes first, as in `cancel`: handing the refund to staff may release a refund of it.
      await lockInvoice(transaction.tx, paid.booking.invoiceId!);
      const { timezone } = await readPrivateLessonRules(transaction.tx, gymId);
      await commandRefund(transaction, paid.booking, timezone);
    });
  }

  /**
   * Refunds every card and bank-debit payment of a cancelled booking's invoice in full through the processor, once: each
   * payment's refund is what is still unrefunded after the invoice's existing refunds and what the bank repaid through a
   * lost dispute, so a retry after a crash refunds only what's left. A refund of ours still pending (its reservation
   * committed, the processor call unanswered) is sent again under its own key first, unless a dispute lost since then
   * leaves less than it. A payment marked as made in Stripe test mode moved no money and is skipped.
   * A cash, check or other manual payment is left as paid, since no money would move, and so is one Stripe took in another
   * currency, which only Stripe can refund: completing the command queues one billing alert telling staff what to give
   * back. After a Stripe disconnect nothing is sent and that alert covers the other card and bank-debit payments too
   * (`leaveToStaff`); an outage or a refused key is retried.
   *
   * The invoices staff made to collect a lost payment again (`saleInvoices`) paid for the same lesson: their payments are
   * refunded the same way, and one still unpaid is voided, also when the refund was already left to staff. One that can't
   * be voided yet, or that a bank debit is paying, fails the job after everything else is done, so it tries again, and so
   * does a payment whose refund fails.
   */
  async function settleRefund(gymId: string, bookingId: string) {
    const [command] = await scope(gymId, tx => tx.select().from(privateBookingRefunds).where(eq(privateBookingRefunds.bookingId, bookingId)));
    if (!command) return;
    const service = paymentService(), context = system(gymId);
    // The command's foreign key keeps its invoice.
    const [invoice, ...collecting] = await scope(gymId, tx => saleInvoices(tx, command.invoiceId));
    if (!invoice) notFound();
    let waiting: unknown;
    for (const row of collecting) {
      if (row.status === 'processing') waiting ??= debitError('An invoice that collects the payment again is waiting for a bank debit');
      if (unpaid(row.status)) {
        try { await service.voidInvoice(context, row.id, { reason: privateCancelReason }); } catch (error) { waiting ??= voidError(error); }
      }
    }
    const settled = () => { if (waiting !== undefined) throw waiting; };
    if (command.completedAt) return settled();
    if (invoice.status === 'processing') throw new Error('The invoice is waiting for a bank debit');
    // A bank debit that failed leaves the invoice unpaid: nothing to refund, so it is voided.
    if (unpaid(invoice.status)) await service.voidInvoice(context, command.invoiceId, { reason: privateCancelReason });
    // Under the invoice lock, so a staff refund being reserved is either counted or not yet made.
    if (await withJobTransaction(scope, gymId, async transaction => {
      await lockInvoice(transaction.tx, command.invoiceId);
      return leaveToStaff(transaction, command, true);
    })) return settled();
    const paidRows = await scope(gymId, async tx => {
      const ids = [invoice, ...collecting].map(row => row.id), onlyStripe = await byInvoice(tx, ids, stripeOnlyOf);
      return (await tx.select().from(payments).where(inArray(payments.invoiceId, ids)).orderBy(asc(payments.id)))
        .filter(row => !isManualPayment(row.method) && !leftOut(row) && !onlyStripe(row));
    });
    const refundRest = async (payment: typeof paidRows[number]) => {
      const existing = () => scope(gymId, async tx => {
        const rows = await tx.select().from(refunds).where(eq(refunds.paymentId, payment.id)).orderBy(asc(refunds.id));
        const lost = (await lostToDispute(tx, payment.invoiceId))(payment), charged = (await chargedAmounts(tx, payment.invoiceId))(payment);
        return { rows, lost, charged,
          left: charged - lost - rows.filter(row => !refundReleased(row)).reduce((sum, row) => sum + row.amountCents, 0) };
      });
      const before = await existing();
      // The bank repaid it all, and a refund of it still unanswered isn't sent again: the hourly check settles it.
      if (before.lost >= before.charged) return;
      // Only one the processor never answered for: a refund it holds as pending settles through its webhook.
      const unanswered = before.rows.filter(row => row.status === 'pending' && row.processorId === null && row.reason === privateCancelReason);
      // Reserved before the dispute was lost, for more than it left: the job tries again once the hourly check has settled it.
      if (unanswered.length && before.lost > 0 && before.left < 0) throw new Error('A refund asked for before the dispute was lost is waiting to be settled');
      for (const pending of unanswered)
        await service.refund(context, payment.id, { amountCents: pending.amountCents, currency: payment.currency, reason: privateCancelReason });
      const { left } = await existing();
      if (left > 0) await service.refund(context, payment.id, { amountCents: left, currency: payment.currency, reason: privateCancelReason });
    };
    // One Stripe refuses must not hold back the others: the job fails after them, and tries only what's left again.
    for (const payment of paidRows) try { await refundRest(payment); } catch (error) { waiting ??= error; }
    settled();
    await withJobTransaction(scope, gymId, async transaction => {
      // Under the lock no new one can be made: one an older release let staff make while this ran is settled by the next run.
      const [, ...now] = await lockSaleInvoices(transaction.tx, command.invoiceId);
      if (now.some(row => unsettled(row.status) || !collecting.some(({ id }) => id === row.id)))
        throw new Error('The payment is being collected again on a new invoice');
      await completeRefund(transaction, command, false);
    });
  }

  /**
   * Queues again the job of each refund not finished although Stripe is disconnected, or was since the cancellation: one
   * that used up its attempts before the disconnect would never run, and so never hand its refund to staff. A job still
   * waiting or running is left alone. While Stripe stayed connected, a used-up job stays failed, except where every card
   * and bank-debit payment was made in Stripe test mode, which an older release gave up on, or has nothing left to refund
   * (`nothingToSend`: lost whole in a dispute, perhaps after Stripe had refused its refund until then, or refunded, with what a
   * lost dispute took, in full and with no refund pending): the cash beside them was never reported, and finishing the job sends nothing.
   *
   * Queueing a failed job again takes it, and its acknowledgement, out of System health. So one whose invoice still waits
   * for a bank debit, which can't finish, is left alone, and one that failed after the latest disconnect waits a day. While
   * the debit pays an invoice that collects a lost payment again, a disconnect still hands staff what the others hold.
   *
   * The same hourly run first does so for the voids a settled Checkout had stopped (`queueReviewedVoids`).
   */
  async function resumeRefunds(gymId: string) {
    await queueReviewedVoids({ scope, clock, jobs: jobs(), recovery: jobs() }, gymId);
    const { bookingIds, disconnectedAt } = await scope(gymId, async tx => {
      const open = await tx.select({ command: privateBookingRefunds }).from(privateBookingRefunds)
        .innerJoin(invoices, eq(invoices.id, privateBookingRefunds.invoiceId))
        .where(and(isNull(privateBookingRefunds.completedAt), ne(invoices.status, 'processing'))).orderBy(asc(privateBookingRefunds.id));
      const left: string[] = [];
      for (const { command } of open) {
        const sale = await saleInvoices(tx, command.invoiceId);
        const disconnected = await stripeDisconnectedSince(tx, gymId, command.createdAt);
        if (sale.some(row => row.status === 'processing') && !(disconnected && await leavesToStaff(tx, sale))) continue;
        if (disconnected || await nothingToSend(tx, sale)) left.push(command.bookingId);
      }
      return { bookingIds: left, disconnectedAt: left.length ? await lastStripeDisconnect(tx, gymId) : undefined };
    });
    for (const bookingId of bookingIds) await withJobTransaction(scope, gymId, async transaction => {
      const queue = jobs(), key = privateRefundKey(bookingId);
      const [failed] = await queue.failedJobs?.(privateRefundJob, [key], { gymId }, transaction) ?? [];
      if (failed && !(disconnectedAt && failed.failedAt <= disconnectedAt)
        && clock.now().getTime() - failed.failedAt.getTime() < refundResumeWaitMs) return;
      if (failed && await queue.retryFailed?.(failed.jobId, { gymId, runAt: clock.now() }, transaction)) return;
      // The key keeps a waiting or running job as it is; a failed one the queue has since deleted is written again.
      const { timezone } = await readPrivateLessonRules(transaction.tx, gymId);
      await enqueueRefund(transaction, bookingId, timezone);
    });
  }

  return { cancel, settleVoid, settleRefund, resumeRefunds };
}
export type PrivateCancellation = ReturnType<typeof createPrivateCancellation>;

let configured: Omit<PrivateCancelOptions, 'scope'> & { scope?: typeof forGym } = {};
/** Composition supplies the job queue and payment service before routes or the worker run. */
export function configurePrivateCancellation(options: { jobs: Jobs & RefundRecovery; payments: Pick<PaymentService, 'voidInvoice' | 'refund'>; clock?: Clock }) {
  configured = { jobs: () => options.jobs, payments: () => options.payments, ...(options.clock ? { clock: options.clock } : {}) };
}
/** The runtime's cancellation, as configured; for the routes, jobs and the signed cancel link. */
export const runtimeCancellation = (): PrivateCancellation => createPrivateCancellation({
  jobs: () => configured.jobs?.(), payments: () => configured.payments?.(), ...(configured.clock ? { clock: configured.clock } : {}),
});
/**
 * Cancels one private lesson booking with its own rules: the credit comes back, the unpaid invoice is voided or the
 * payment refunded in full, or nothing comes back (see `privateCancelTerms`). Exported for the signed cancel link.
 */
export function cancelPrivateBooking(context: { gymId: string }, input: PrivateCancelInput) {
  return runtimeCancellation().cancel(context, input);
}
