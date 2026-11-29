// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray } from 'drizzle-orm';
import {
  forGym, householdUsers, invoices, members, payments, privateBookings, privateInstructors, privateLessonTypes, refunds, staffProfiles,
} from '@plaingym/db';
import { canMember, type Clock, type MemberRole } from '@plaingym/shared';
import {
  privateCancelEffect, refundReleased, returnedInvoiceOutcome, type PrivateCancelledByKind, type PrivateCancelOutcome,
} from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { logInfo } from '../../core/log.js';
import type { JobRegistration } from '../../core/registry.js';
import type { AccountService } from '../../infra/auth/accounts.js';
import { createEmailDeliveries, MemberEmail, type Email } from '../../infra/email/index.js';
import type { JobContext } from '../../infra/jobs/index.js';
import { renderPrivateCancellation, renderPrivateCancellationStaffNotice, type PrivateCancelEmailResult } from '../../emails/privates/cancel.js';
import { isManualPayment, manualPaymentsOwed } from '../billing/alerts/refund-owed.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import {
  privateBookingJobPayload, privateCancelNoticeJob, privateCancelNoticeKey, privateCancelNoticePayload, privateCancelReason, privateCancelTerms,
  privateRefundJob, privateVoidJob, runtimeCancellation, type PrivateCancellation,
} from './cancel.js';

export interface PrivateCancelNoticesOptions {
  accounts: Pick<AccountService, 'userEmail'>;
  /** The gym's SMTP transport (or the demo outbox) and name; null when the gym has no SMTP yet, which skips the notices. */
  prepare(gymId: string): Promise<{ email: Email; gymName: string } | null>;
  scope?: typeof forGym;
  clock?: Clock;
  settings?: GymSettingsAccessor;
}

/**
 * The two notices of one cancellation: the booker's email (the student's own address, through `MemberEmail`, so the
 * member-email switch and their preferences apply) and the instructor's staff notice (their login's address, outside
 * that switch, with the student's first name, "a student" once they're erased, and the time only; an instructor without
 * a login gets none). An erased student gets no email. Each
 * recipient has its own delivery key, so a retried job never sends one twice.
 */
export function createPrivateCancelNotices(options: PrivateCancelNoticesOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const settings = options.settings ?? createGymSettingsAccessor({ scope });
  const deliveries = createEmailDeliveries({ scope, clock });
  /**
   * What the booker's email says happened. A student who can't read how the lesson was paid (`neutral`: a member since
   * moved to another household, or a member login of the paying household for a lesson an invoice paid) reads the
   * neutral `cancelled`, as the portal answers them: the email goes to the student's own address, and `voided` or
   * `refunded` would say whether the invoice was paid. A credit kept although the cancellation's terms gave it back (its pack was refunded) doesn't blame
   * the cutoff. A refund names what the gym hands back in person: what is still owed back on the invoice's cash, check or
   * other manual payments, which no processor refunds, so a refund staff already recorded isn't promised again. The card
   * or bank part is any processor payment with money left after the refunds made before this cancellation (its own
   * refunds may already be under way). With neither left of a payment taken, it was already handed back (`handed_back`).
   */
  async function emailResult(gymId: string, booking: typeof privateBookings.$inferSelect, outcome: PrivateCancelOutcome,
    invoiceStatus: string | null, neutral: boolean): Promise<PrivateCancelEmailResult> {
    if (neutral) return 'cancelled';
    const effect = privateCancelEffect(outcome, booking.payment, invoiceStatus);
    if (effect === 'kept_credit' && booking.cancelledAt && booking.cancelledByKind) {
      const terms = privateCancelTerms({ ...booking, status: 'confirmed' }, booking.cancelledByKind as PrivateCancelledByKind, booking.cancelledAt);
      return !terms.refused && terms.returns ? 'kept_credit_used' : effect;
    }
    if (effect !== 'refunded' || !booking.invoiceId) return effect;
    const invoiceId = booking.invoiceId, cancelledAt = booking.cancelledAt;
    const { owed, processorLeft, paid } = await scope(gymId, async tx => {
      const all = await tx.select().from(payments).where(eq(payments.invoiceId, invoiceId));
      const processor = all.filter(row => !isManualPayment(row.method));
      const earlier = processor.length ? (await tx.select().from(refunds).where(inArray(refunds.paymentId, processor.map(row => row.id))))
        .filter(refund => refund.reason !== privateCancelReason && !refundReleased(refund)
          && (!cancelledAt || refund.createdAt < cancelledAt)) : [];
      const processorLeft = processor.some(row => row.amountCents
        > earlier.filter(refund => refund.paymentId === row.id).reduce((sum, refund) => sum + refund.amountCents, 0));
      return { owed: (await manualPaymentsOwed(tx, invoiceId)).amountCents, processorLeft, paid: all.some(row => row.amountCents > 0) };
    });
    if (owed > 0) return processorLeft ? 'refunded_partly_in_person' : 'refunded_in_person';
    return processorLeft || !paid ? effect : 'handed_back';
  }
  /**
   * Whether the student's email says only that the lesson is cancelled, as the portal answers them: they're no longer in
   * the household that paid (whatever paid it), or an invoice paid it and their own portal login is a member's there. A
   * student without a login is told what their own household's invoice did.
   */
  const neutralResult = (row: { booking: typeof privateBookings.$inferSelect; studentHouseholdId: string; studentScope: string | null }) =>
    row.studentHouseholdId !== row.booking.householdId
    || (row.booking.payment !== 'credit' && row.studentScope !== null && !canMember(row.studentScope as MemberRole, 'billing.manage'));
  async function send(payload: unknown, context: JobContext) {
    const notice = privateCancelNoticePayload.parse(payload), gymId = context.gymId;
    const [row] = await scope(gymId, tx => tx.select({ booking: privateBookings, firstName: members.firstName, memberEmail: members.email,
      erased: members.anonymizedAt, lessonType: privateLessonTypes.name, instructor: staffProfiles.displayName,
      instructorUserId: staffProfiles.userId, invoiceStatus: invoices.status, studentHouseholdId: members.householdId,
      studentScope: householdUsers.scope }).from(privateBookings)
      .innerJoin(members, and(eq(members.gymId, privateBookings.gymId), eq(members.id, privateBookings.memberId)))
      // The student's own portal login, if any (at most one per member).
      .leftJoin(householdUsers, and(eq(householdUsers.gymId, privateBookings.gymId), eq(householdUsers.memberId, privateBookings.memberId)))
      .innerJoin(privateInstructors, and(eq(privateInstructors.gymId, privateBookings.gymId), eq(privateInstructors.id, privateBookings.instructorId)))
      .innerJoin(staffProfiles, and(eq(staffProfiles.gymId, privateInstructors.gymId), eq(staffProfiles.id, privateInstructors.staffProfileId)))
      .innerJoin(privateLessonTypes, and(eq(privateLessonTypes.gymId, privateBookings.gymId), eq(privateLessonTypes.id, privateBookings.lessonTypeId)))
      .leftJoin(invoices, and(eq(invoices.gymId, privateBookings.gymId), eq(invoices.id, privateBookings.invoiceId)))
      .where(and(eq(privateBookings.id, notice.bookingId), eq(privateBookings.status, 'cancelled'))));
    if (!row) return;
    const prepared = await options.prepare(gymId);
    if (!prepared) { logInfo('privates.cancel_notice_skipped', { gymId, bookingId: notice.bookingId, reason: 'no_mailer' }); return; }
    const { timezone } = await settings.get(gymId), key = privateCancelNoticeKey(notice.bookingId);
    // A returned payment reads from the invoice as it is now: a void left to its job becomes a refund when the invoice
    // was paid meanwhile, and a refund waiting on a bank debit becomes a void when the debit failed.
    const outcome = (notice.outcome === 'voided' || notice.outcome === 'refunded') && row.invoiceStatus
      ? returnedInvoiceOutcome(row.invoiceStatus) : notice.outcome;
    let failure: unknown;
    const attempt = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (error) { failure ??= error; } };
    // An erased student gets no email, whether or not the cancellation came from their erasure; their instructor is still told.
    if (notice.memberNotice === false || row.erased) logInfo('privates.cancel_notice_skipped', { gymId, bookingId: notice.bookingId, reason: 'erasure' });
    else if (row.memberEmail) {
      const to = row.memberEmail.trim();
      await attempt(async () => deliveries.send(gymId, key + ':booker',
        new MemberEmail({ gymId, memberId: row.booking.memberId, email: prepared.email, settings, forGym: scope }),
        { to, ...await renderPrivateCancellation({ gymName: prepared.gymName, lessonType: row.lessonType, instructor: row.instructor,
          startsAt: row.booking.startsAt, timezone, by: row.booking.cancelledByKind as PrivateCancelledByKind,
          result: await emailResult(gymId, row.booking, outcome, row.invoiceStatus, neutralResult(row)) }) }));
    } else logInfo('privates.cancel_notice_skipped', { gymId, bookingId: notice.bookingId, reason: 'no_member_email' });
    const instructorEmail = row.instructorUserId ? await options.accounts.userEmail(gymId, row.instructorUserId) : null;
    if (instructorEmail) await attempt(async () => deliveries.send(gymId, key + ':instructor', prepared.email,
      { to: instructorEmail.trim(), ...await renderPrivateCancellationStaffNotice({ gymName: prepared.gymName,
        firstName: row.erased ? null : row.firstName, startsAt: row.booking.startsAt, timezone }) }));
    if (failure !== undefined) throw failure;
  }
  return { send };
}
export type PrivateCancelNotices = ReturnType<typeof createPrivateCancelNotices>;

let notices: PrivateCancelNotices | undefined;
/** Composition supplies the notices before the worker starts. */
export function configurePrivateCancelNotices(value: PrivateCancelNotices) { notices = value; }
/**
 * The cancellation's jobs. They run whether or not the gym has private lessons on: staff can cancel while they're off,
 * and a cancellation's refund, void and notices still finish.
 */
export function createPrivateCancelJobs(options: {
  cancellation?: () => PrivateCancellation; notices?: () => PrivateCancelNotices | undefined;
} = {}): readonly JobRegistration[] {
  const cancellation = options.cancellation ?? runtimeCancellation, read = options.notices ?? (() => notices);
  return [
    { id: privateRefundJob, async handler(payload, context) {
      await cancellation().settleRefund(context.gymId, privateBookingJobPayload.parse(payload).bookingId);
    } },
    { id: privateVoidJob, async handler(payload, context) {
      await cancellation().settleVoid(context.gymId, privateBookingJobPayload.parse(payload).bookingId);
    } },
    { id: privateCancelNoticeJob, lane: 'notices', async handler(payload, context) {
      const configured = read();
      if (!configured) throw new Error('Private lesson cancellation notices are not configured');
      await configured.send(payload, context);
    } },
  ];
}
export const jobs: readonly JobRegistration[] = createPrivateCancelJobs();
