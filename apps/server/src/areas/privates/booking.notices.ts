// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { forGym, households, invoices, members, privateBookings, privateInstructors, privateLessonTypes, staffProfiles,
  type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { idSchema } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { personLocale, withLocale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import type { AccountService } from '../../infra/auth/accounts.js';
import { createEmailDeliveries, MemberEmail, type Email, type EmailSuppression } from '../../infra/email/index.js';
import type { JobTransaction, Jobs } from '../../infra/jobs/index.js';
import { renderPrivateBookingConfirmation, renderPrivateInstructorNotice, renderPrivateLateRefund,
  type PrivateLessonPaymentNote } from '../../emails/privates/booking.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import type { PrivateCancelLinks } from './cancel-link.js';

export const confirmedNoticeJob = 'privates.booking.confirmed';
export const lateRefundNoticeJob = 'privates.booking.late_refund';
const noticePayload = z.strictObject({ bookingId: idSchema });
/** Read from a stored job: a newer release may add keys, which this one ignores after a rollback. */
export const storedNoticePayload = z.object(noticePayload.shape);

/** The gym's mail transport (or the demo outbox), name and own origin; null when an ordinary install has no SMTP yet. */
export interface PrivateBookingMail { readonly email: Email; readonly gymName: string; readonly origin: string }
export interface PrivateBookingNoticesOptions {
  readonly jobs: Jobs;
  /** The instructor's login email; an instructor without a login gets no notice. */
  readonly accounts?: Pick<AccountService, 'userEmail'>;
  readonly mail?: (gymId: string) => Promise<PrivateBookingMail | null>;
  /** Signs the cancel link a visitor's confirmation carries. */
  readonly cancelLinks?: PrivateCancelLinks;
  readonly scope?: typeof forGym;
  readonly clock?: Clock;
  readonly settings?: GymSettingsAccessor;
  readonly logSuppression?: (event: EmailSuppression) => void;
}

/**
 * Who a booking's email goes to: the student at their own address, or else the household member at the household's
 * billing address (a parent booking for a child). The member-email switch and the member's own opt-out apply to both.
 */
async function bookerRecipient(tx: Transaction, booking: { memberId: string; householdId: string }) {
  const fields = { id: members.id, email: members.email, language: members.language };
  const [student] = await tx.select(fields).from(members)
    .where(and(eq(members.id, booking.memberId), isNull(members.anonymizedAt)));
  if (!student) return null;
  if (student.email?.trim()) return { memberId: student.id, address: student.email.trim(), language: student.language };
  const [home] = await tx.select({ email: households.email }).from(households).where(eq(households.id, booking.householdId));
  const address = home?.email?.trim().toLowerCase();
  if (!address) return null;
  const family = await tx.select(fields).from(members)
    .where(and(eq(members.householdId, booking.householdId), isNull(members.anonymizedAt))).orderBy(asc(members.id));
  const payer = family.find(person => person.email?.trim().toLowerCase() === address);
  return payer ? { memberId: payer.id, address: payer.email!.trim(), language: payer.language } : null;
}

/**
 * A booking's emails, each sent by its own job after the change that causes it commits, in the recipient's own language,
 * else the gym's. Every recipient has its own send state under the job's key, so a retried job resends only to a
 * recipient the message provably didn't reach.
 */
export function createPrivateBookingNotices(options: PrivateBookingNoticesOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const settings = options.settings ?? createGymSettingsAccessor({ scope });
  const deliveries = createEmailDeliveries({ scope, clock });
  const confirmedKey = (bookingId: string) => `${confirmedNoticeJob}:${bookingId}`;
  const lateRefundKey = (bookingId: string) => `${lateRefundNoticeJob}:${bookingId}`;

  async function load(gymId: string, bookingId: string) {
    return scope(gymId, async tx => {
      const [row] = await tx.select({ booking: privateBookings, type: privateLessonTypes.name, instructor: staffProfiles.displayName,
        instructorUserId: staffProfiles.userId, instructorLanguage: staffProfiles.language, firstName: members.firstName })
        .from(privateBookings).innerJoin(privateLessonTypes, eq(privateLessonTypes.id, privateBookings.lessonTypeId))
        .innerJoin(privateInstructors, eq(privateInstructors.id, privateBookings.instructorId))
        .innerJoin(staffProfiles, eq(staffProfiles.id, privateInstructors.staffProfileId))
        .innerJoin(members, eq(members.id, privateBookings.memberId))
        .where(and(eq(privateBookings.id, bookingId), isNull(members.anonymizedAt)));
      // An erased student has nothing left to tell.
      if (!row) return null;
      const [bill] = row.booking.invoiceId
        ? await tx.select({ status: invoices.status }).from(invoices).where(eq(invoices.id, row.booking.invoiceId)) : [];
      return { ...row, invoiceStatus: bill?.status ?? null, recipient: await bookerRecipient(tx, row.booking),
        gym: await readGymLocale(tx, gymId) };
    });
  }
  async function toBooker(gymId: string, key: string, email: Email, recipient: { memberId: string; address: string },
    message: { subject: string; html: string; text: string }) {
    const sender = new MemberEmail({ gymId, memberId: recipient.memberId, email, settings, forGym: scope,
      ...(options.logSuppression ? { logSuppression: options.logSuppression } : {}) });
    return deliveries.send(gymId, key + ':booker', sender, { to: recipient.address, ...message });
  }

  return {
    /** Queues the confirmation emails with the change that confirmed the booking, in its transaction. */
    async enqueueConfirmation(transaction: JobTransaction, booking: { gymId: string; id: string }, timezone: string) {
      await options.jobs.enqueue(confirmedNoticeJob, noticePayload.parse({ bookingId: booking.id }),
        { gymId: booking.gymId, timezone, idempotencyKey: confirmedKey(booking.id), maxAttempts: 18 }, transaction);
    },
    /** Queues the one email telling the booker a payment that came after the release was refunded. */
    async enqueueLateRefund(gymId: string, bookingId: string, timezone: string, transaction?: JobTransaction) {
      await options.jobs.enqueue(lateRefundNoticeJob, noticePayload.parse({ bookingId }),
        { gymId, timezone, idempotencyKey: lateRefundKey(bookingId), maxAttempts: 18 }, transaction);
    },
    /**
     * The booker's confirmation (through the member-email switch) and the instructor's notice (a staff notice, outside
     * it, naming only the student's first name and the time). Nothing is sent once the booking is no longer confirmed.
     */
    async sendConfirmation(gymId: string, payload: unknown) {
      const { bookingId } = storedNoticePayload.parse(payload);
      const prepared = await options.mail?.(gymId) ?? null;
      if (!prepared) return;
      const loaded = await load(gymId, bookingId);
      if (!loaded || loaded.booking.status !== 'confirmed') return;
      const { booking } = loaded, { timezone } = await settings.get(gymId);
      // A free lesson owes nothing, even while its zero invoice waits to be settled after the booking committed.
      const payment: PrivateLessonPaymentNote = booking.payment === 'credit' ? 'credit'
        : booking.payment === 'checkout' || loaded.invoiceStatus === 'paid' || booking.amountCents === 0 ? 'paid' : 'gym';
      let cancelUrl: string | undefined;
      if (booking.bookedByKind === 'public') {
        if (!options.cancelLinks) throw new Error('Private lesson cancel links are not configured');
        cancelUrl = new URL('/privates/cancel/' + options.cancelLinks.sign(gymId, booking.id), prepared.origin).href;
      }
      let failure: unknown;
      if (loaded.recipient) {
        const message = await withLocale(personLocale(loaded.recipient.language, loaded.gym), () => renderPrivateBookingConfirmation({
          gymName: prepared.gymName, type: loaded.type, instructor: loaded.instructor, startsAt: booking.startsAt, timezone, payment, cancelUrl }));
        try { await toBooker(gymId, confirmedKey(booking.id), prepared.email, loaded.recipient, message); }
        catch (error) { failure ??= error; }
      }
      const address = loaded.instructorUserId && options.accounts ? await options.accounts.userEmail(gymId, loaded.instructorUserId) : null;
      if (address) {
        const notice = await withLocale(personLocale(loaded.instructorLanguage, loaded.gym), () => renderPrivateInstructorNotice({
          gymName: prepared.gymName, firstName: loaded.firstName, startsAt: booking.startsAt, timezone }));
        try { await deliveries.send(gymId, confirmedKey(booking.id) + ':instructor', prepared.email, { to: address.trim(), ...notice }); }
        catch (error) { failure ??= error; }
      }
      if (failure !== undefined) throw failure;
    },
    /** The late-payment email, once per booking, through the member-email switch. */
    async sendLateRefund(gymId: string, payload: unknown) {
      const { bookingId } = storedNoticePayload.parse(payload);
      const prepared = await options.mail?.(gymId) ?? null;
      if (!prepared) return;
      const loaded = await load(gymId, bookingId);
      if (!loaded?.recipient || loaded.booking.status !== 'released') return;
      const { timezone } = await settings.get(gymId);
      const message = await withLocale(personLocale(loaded.recipient.language, loaded.gym), () => renderPrivateLateRefund({
        gymName: prepared.gymName, type: loaded.type, instructor: loaded.instructor, startsAt: loaded.booking.startsAt, timezone }));
      await toBooker(gymId, lateRefundKey(bookingId), prepared.email, loaded.recipient, message);
    },
  };
}
export type PrivateBookingNotices = ReturnType<typeof createPrivateBookingNotices>;
