// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, isNull } from 'drizzle-orm';
import {
  auditActor, forGym, householdUsers, invoices, members, payments, privateBookingRefunds, privateBookings, refunds, RevisionConflictError,
  uuidv7, writeAudit, type Transaction,
} from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import {
  idSchema, privateCancelDecision, privateCancelOutcomeSchema, refundReleased, returnedInvoiceOutcome, type PrivateCancelledByKind,
  type PrivateCancelOutcome, type PrivateCancelRefusal,
} from '@plaingym/shared/contracts';
import { z } from 'zod';
import { clock as defaultClock } from '../../core/clock.js';
import { notFound, type MutationContext } from '../../core/interfaces/common.js';
import type { PortalIdentity } from '../../core/interfaces/member-household.js';
import { logError } from '../../core/log.js';
import { withJobTransaction, type Jobs, type JobTransaction } from '../../infra/jobs/index.js';
import { privateRefundOwedKey, refundOwedAlertMaxAttempts, sendAlertJob, type AlertPayload } from '../billing/alerts/index.js';
import { isManualPayment, manualPaymentsOwed } from '../billing/alerts/refund-owed.js';
import type { PaymentService } from '../billing/payments.js';
import { lockInvoice } from '../billing/transitions/store.js';
import { readPrivateLessonRules } from '../settings/private-lessons.js';
import { lockMemberPrivateCredits, returnPrivateCredit } from './credits.js';
import type { PrivateBookingRow } from './reserve.js';

export const privateBookingCancelled = 'privates.booking.cancelled';
export const privateRefundJob = 'privates.booking.refund';
export const privateVoidJob = 'privates.booking.void';
export const privateCancelNoticeJob = 'privates.booking.cancel_notice';
/** The audit of a cancelled booking's manual payment left for staff to hand back. */
export const privateRefundOwedAction = 'privates.booking.refund_owed';
/** The reason on the voided invoice and on each refund a cancellation makes. */
export const privateCancelReason = 'Private lesson cancelled';
export const privateRefundKey = (bookingId: string) => `privates.booking.refund:${bookingId}`;
export const privateVoidKey = (bookingId: string) => `privates.booking.void:${bookingId}`;
export const privateCancelNoticeKey = (bookingId: string) => `privates.booking.cancelled:${bookingId}`;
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
export interface PrivateCancelOptions {
  scope?: typeof forGym;
  clock?: Clock;
  jobs?: () => Jobs | undefined;
  /** The payment service: `voidInvoice` for an unpaid invoice, `refund` for each payment of a paid one. */
  payments?: () => Pick<PaymentService, 'voidInvoice' | 'refund'> | undefined;
}

const system = (gymId: string): MutationContext => ({ gymId, actor: { kind: 'system' } });
const auditOf = (actor: PrivateCancelActor) => auditActor(actor.kind === 'staff' ? { kind: 'user', userId: actor.userId }
  : actor.kind === 'portal' ? { kind: 'user', userId: actor.identity.userId } : { kind: 'system' });

/** Rechecks a portal login's grant to the booking's member inside the cancelling transaction; anything else is 404. */
async function requirePortalMember(tx: Transaction, actor: Extract<PrivateCancelActor, { kind: 'portal' }>, memberId: string) {
  if (!actor.memberIds.includes(memberId)) notFound();
  const [login] = await tx.select({ scope: householdUsers.scope, memberId: householdUsers.memberId }).from(householdUsers)
    .where(and(eq(householdUsers.userId, actor.identity.userId), eq(householdUsers.householdId, actor.identity.householdId))).for('share');
  if (!login || (login.scope !== 'payer' && (login.scope !== 'member' || login.memberId !== memberId))) notFound();
  const [member] = await tx.select({ id: members.id }).from(members)
    .where(and(eq(members.id, memberId), eq(members.householdId, actor.identity.householdId), isNull(members.anonymizedAt)));
  if (!member) notFound();
}

export function createPrivateCancellation(options: PrivateCancelOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const jobs = () => options.jobs?.() ?? (() => { throw new Error('Private lesson cancellation jobs are not configured'); })();
  const paymentService = () => options.payments?.() ?? (() => { throw new Error('Private lesson payments are not configured'); })();

  /** Writes the one refund command per booking and queues its job, in the caller's job transaction. */
  async function commandRefund(transaction: JobTransaction, booking: PrivateBookingRow, timezone: string) {
    const { tx, gymId } = transaction;
    await tx.insert(privateBookingRefunds).values({ id: uuidv7(clock.now().getTime()), gymId, bookingId: booking.id,
      invoiceId: booking.invoiceId!, createdAt: clock.now() }).onConflictDoNothing();
    await jobs().enqueue(privateRefundJob, { bookingId: booking.id }, { gymId, timezone, idempotencyKey: privateRefundKey(booking.id), maxAttempts: 25 }, transaction);
  }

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
      // Lock order for private lesson writes: invoice, household, member, instructor, booking.
      const invoice = found.invoiceId ? await lockInvoice(tx, found.invoiceId) : null;
      await lockMemberPrivateCredits(tx, found.memberId);
      // After the member lock, as a class booking checks it, so a member erasure can't interleave.
      if (actor.kind === 'portal') await requirePortalMember(tx, actor, found.memberId);
      const [booking] = await tx.select().from(privateBookings).where(eq(privateBookings.id, found.id)).for('update');
      if (!booking) notFound();
      if (input.revision !== undefined && booking.revision !== input.revision) throw new RevisionConflictError();
      // An erasure doesn't wait for a held booking's hold to end: it cancels it as if confirmed.
      const now = clock.now(), terms = privateCancelTerms(input.erasure && booking.status === 'held' ? { ...booking, status: 'confirmed' } : booking, by, now);
      if (terms.refused) refuse(terms.refused);
      // Only a cancellation that will write needs the queue: a missing or refused booking answers as such first.
      const queue = jobs();
      let outcome: PrivateCancelOutcome = 'kept', returned = false;
      if (terms.returns && booking.payment === 'credit') {
        // A booking that spent no credit has nothing to give back and is whole. A credit whose lot has expired isn't
        // returned: it could never be used again.
        const answer = await returnPrivateCredit(tx, { gymId, bookingId: booking.id, now });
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
      const { timezone } = await readPrivateLessonRules(tx, gymId);
      if (outcome === 'refunded') await commandRefund(transaction, cancelled!, timezone);
      if (outcome === 'voided' && invoice!.status !== 'void')
        await queue.enqueue(privateVoidJob, { bookingId: booking.id }, { gymId, timezone, idempotencyKey: privateVoidKey(booking.id), maxAttempts: 25 }, transaction);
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
    if (row.status === 'processing') throw new Error('The invoice is waiting for a bank debit');
    if (['open', 'past_due', 'draft'].includes(row.status)) {
      try { await paymentService().voidInvoice(system(gymId), row.booking.invoiceId!, { reason: privateCancelReason }); return; }
      catch (error) {
        // Paid meanwhile (a card or Checkout payment that completed): refunded below instead.
        if (!(error instanceof AppError && error.code === 'conflict' && (error.details as { reason?: string[] } | undefined)?.reason?.[0] === 'not_payable')) throw error;
      }
    }
    const paid = await read();
    if (!paid || paid.status === 'void') return;
    if (returnedInvoiceOutcome(paid.status) !== 'refunded') throw new Error('The invoice could not be voided');
    await withJobTransaction(scope, gymId, async transaction => {
      const { timezone } = await readPrivateLessonRules(transaction.tx, gymId);
      await commandRefund(transaction, paid.booking, timezone);
    });
  }

  /**
   * Refunds every card and bank-debit payment of a cancelled booking's invoice in full through the processor, once: each
   * payment's refund is what is still unrefunded after the invoice's existing refunds, so a retry after a crash refunds
   * only what's left. A refund of ours still pending (its reservation committed, the processor call unanswered) is sent
   * again under its own key first. A cash, check or other manual payment is left as paid, since no money would move:
   * completing the command queues one billing alert telling staff what to hand back.
   */
  async function settleRefund(gymId: string, bookingId: string) {
    const [command] = await scope(gymId, tx => tx.select().from(privateBookingRefunds).where(eq(privateBookingRefunds.bookingId, bookingId)));
    if (!command || command.completedAt) return;
    const service = paymentService(), context = system(gymId);
    // The command's foreign key keeps its invoice.
    const [invoice] = await scope(gymId, tx => tx.select({ status: invoices.status }).from(invoices).where(eq(invoices.id, command.invoiceId)));
    if (!invoice) notFound();
    if (invoice.status === 'processing') throw new Error('The invoice is waiting for a bank debit');
    // A bank debit that failed leaves the invoice unpaid: nothing to refund, so it is voided.
    if (['open', 'past_due', 'draft'].includes(invoice.status)) await service.voidInvoice(context, command.invoiceId, { reason: privateCancelReason });
    const paidRows = await scope(gymId, tx => tx.select().from(payments).where(eq(payments.invoiceId, command.invoiceId)).orderBy(asc(payments.id)));
    for (const payment of paidRows.filter(row => !isManualPayment(row.method))) {
      const existing = () => scope(gymId, tx => tx.select().from(refunds).where(eq(refunds.paymentId, payment.id)).orderBy(asc(refunds.id)));
      // Only one the processor never answered for: a refund it holds as pending settles through its webhook.
      for (const pending of (await existing()).filter(row => row.status === 'pending' && row.processorId === null && row.reason === privateCancelReason))
        await service.refund(context, payment.id, { amountCents: pending.amountCents, currency: payment.currency, reason: privateCancelReason });
      const kept = (await existing()).filter(row => !refundReleased(row)).reduce((sum, row) => sum + row.amountCents, 0);
      const left = payment.amountCents - kept;
      if (left > 0) await service.refund(context, payment.id, { amountCents: left, currency: payment.currency, reason: privateCancelReason });
    }
    await withJobTransaction(scope, gymId, async transaction => {
      const { tx } = transaction;
      const [completed] = await tx.update(privateBookingRefunds).set({ completedAt: clock.now() })
        .where(and(eq(privateBookingRefunds.id, command.id), isNull(privateBookingRefunds.completedAt))).returning({ id: privateBookingRefunds.id });
      if (!completed) return;
      const owed = await manualPaymentsOwed(tx, command.invoiceId);
      if (owed.amountCents <= 0) return;
      const { timezone } = await readPrivateLessonRules(tx, gymId);
      await writeAudit(tx, { gymId, actorKind: 'system', action: privateRefundOwedAction, targetType: 'private_booking', targetId: bookingId,
        after: { invoiceId: command.invoiceId, amountCents: owed.amountCents, currency: owed.currency }, occurredAt: clock.now() });
      await jobs().enqueue(sendAlertJob, { kind: 'private_refund_owed', bookingId } satisfies AlertPayload, { gymId, timezone,
        idempotencyKey: privateRefundOwedKey(bookingId), maxAttempts: refundOwedAlertMaxAttempts }, transaction);
    });
  }

  return { cancel, settleVoid, settleRefund };
}
export type PrivateCancellation = ReturnType<typeof createPrivateCancellation>;

let configured: Omit<PrivateCancelOptions, 'scope'> & { scope?: typeof forGym } = {};
/** Composition supplies the job queue and payment service before routes or the worker run. */
export function configurePrivateCancellation(options: { jobs: Jobs; payments: Pick<PaymentService, 'voidInvoice' | 'refund'>; clock?: Clock }) {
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
