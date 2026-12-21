// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray } from 'drizzle-orm';
import {
  forGym, households, householdUsers, invoices, members, payments, privateBookings, privateInstructors, privateLessonTypes, refunds,
  staffProfiles,
} from '@plaingym/db';
import { canMember, type Clock, type MemberRole } from '@plaingym/shared';
import {
  privateCancelEffect, refundReleased, returnedInvoiceOutcome, type PrivateCancelledByKind, type PrivateCancelOutcome,
} from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { personLocale, withLocale } from '../../core/language.js';
import { logInfo } from '../../core/log.js';
import type { JobRegistration } from '../../core/registry.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import type { AccountService } from '../../infra/auth/accounts.js';
import { createPortalInvitationStore } from '../../infra/auth/portal-invitations.js';
import { createEmailDeliveries, MemberEmail, type Email } from '../../infra/email/index.js';
import type { JobContext } from '../../infra/jobs/index.js';
import { renderPrivateCancellation, renderPrivateCancellationStaffNotice, type PrivateCancelEmailResult } from '../../emails/privates/cancel.js';
import { isManualPayment, lostToDispute, manualPaymentsOwed } from '../billing/alerts/refund-owed.js';
import { chargedAmounts } from '../billing/refused-checkout.js';
import { byInvoice, saleInvoices } from '../billing/sale-invoices.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import {
  isTestPayment, privateBookingJobPayload, privateCancelNoticeJob, privateCancelNoticeKey, privateCancelNoticePayload, privateCancelReason, privateCancelTerms,
  privateRefundJob, privateRefundResumeJob, privateVoidJob, refundLeftToStaff, runtimeCancellation, stripeOnlyOf, type PrivateCancellation,
} from './cancel.js';

export interface PrivateCancelNoticesOptions {
  accounts: Pick<AccountService, 'userEmail'>;
  /** The account email and scope of each of a household's portal logins, by login ID (the household user row). */
  loginEmails?: ReturnType<typeof createPortalInvitationStore>['loginEmails'];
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
 * a login gets none). An erased student gets no email. Each is in its recipient's own language, else the gym's. Each
 * recipient has its own delivery key, so a retried job never sends one twice.
 */
export function createPrivateCancelNotices(options: PrivateCancelNoticesOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const settings = options.settings ?? createGymSettingsAccessor({ scope });
  const deliveries = createEmailDeliveries({ scope, clock });
  const loginEmails = options.loginEmails ?? createPortalInvitationStore().loginEmails;
  /**
   * What the booker's email says happened. A student who can't read how the lesson was paid (`neutral`, `neutralResult`)
   * reads the neutral `cancelled`, as the portal answers them: the email goes to the student's own address, and `voided`
   * or `refunded` would say whether the invoice was paid. A credit kept although the cancellation's terms gave it back (its pack was refunded) doesn't blame
   * the cutoff. A refund names what the gym hands back in person: what is still owed back on the invoice's cash, check or
   * other manual payments, which no processor refunds, so a refund staff already recorded isn't promised again. The card
   * or bank part is any processor payment with money left after the refunds made before this cancellation (its own
   * refunds may already be under way): only what's left (`refunded_rest`) when such a refund took part of the payments. With
   * neither left of a payment taken, it was already handed back (`handed_back`), or is being handed back while one of
   * those refunds is still pending (`refund_under_way`). A card or bank part left to staff by a Stripe disconnect
   * (`refundLeftToStaff`), or taken by Stripe in another currency (`stripeOnlyOf`), promises no automatic refund: the gym
   * refunds it, and any manual part, itself (`refunded_by_gym`, `refunded_rest_by_gym`). What the bank repaid through a lost dispute counts as handed back: the email promises only
   * what's left, with Stripe connected or not. A payment made in Stripe test mode moved no money and counts for none of this; a lesson paid
   * only that way has nothing to refund (`nothing_taken`).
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
    const { owed, processorLeft, partlyRefunded, pending, paid, tested, byStaff, manualRefunded } = await scope(gymId, async tx => {
      // A lost payment that staff collected again on another invoice was for this lesson too, also while a bank debit is
      // still paying it: it comes back once that arrives.
      const sale = await saleInvoices(tx, invoiceId), ids = sale.map(row => row.id), debit = sale.slice(1).some(row => row.status === 'processing');
      const recorded = await tx.select().from(payments).where(inArray(payments.invoiceId, ids));
      const all = recorded.filter(row => !isTestPayment(row));
      const cards = all.filter(row => !isManualPayment(row.method));
      const made = cards.length ? (await tx.select().from(refunds).where(inArray(refunds.paymentId, cards.map(row => row.id))))
        .filter(refund => !refundReleased(refund)) : [];
      // Nobody refunds what the bank repaid through a lost dispute, unless Stripe took this cancellation's refund first.
      // Every amount here is out of what Stripe took, which for a payment staff recorded by hand can be less than its row.
      const lost = await byInvoice(tx, ids, lostToDispute), charged = await byInvoice(tx, ids, chargedAmounts);
      const repaid = (row: typeof cards[number]) => made.some(refund => refund.paymentId === row.id && refund.reason === privateCancelReason
        && refund.processorId !== null) ? 0 : lost(row);
      // Stripe took this cancellation's refund of the whole payment: a dispute lost since then isn't left out of what was refunded.
      const covered = (row: typeof cards[number]) => made.filter(refund => refund.paymentId === row.id && refund.reason === privateCancelReason
        && refund.processorId !== null).reduce((sum, refund) => sum + refund.amountCents, 0) >= charged(row);
      const processor = cards.filter(row => repaid(row) < charged(row));
      const onlyStripe = await byInvoice(tx, ids, stripeOnlyOf);
      const byStaff = processor.some(onlyStripe) || (processor.length > 0 || debit) && await refundLeftToStaff(tx, gymId, booking.id);
      // Left to staff, every refund counts: the cancellation makes none after it.
      const earlier = made.filter(refund => processor.some(row => row.id === refund.paymentId)
        && (byStaff || (refund.reason !== privateCancelReason && (!cancelledAt || refund.createdAt < cancelledAt))));
      const left = processor.filter(row => charged(row) > (byStaff ? lost(row) : repaid(row))
        + earlier.filter(refund => refund.paymentId === row.id).reduce((sum, refund) => sum + refund.amountCents, 0));
      const owed = (await manualPaymentsOwed(tx, invoiceId)).amountCents;
      return { owed, processorLeft: left.length > 0 || debit,
        partlyRefunded: earlier.some(refund => refund.amountCents > 0) || cards.some(row => lost(row) > 0 && !covered(row)),
        pending: earlier.some(refund => refund.status === 'pending'),
        paid: all.some(row => row.amountCents > 0), tested: all.length < recorded.length, byStaff,
        manualRefunded: owed < all.filter(row => isManualPayment(row.method)).reduce((sum, row) => sum + row.amountCents, 0) };
    });
    if (byStaff && processorLeft) return partlyRefunded || manualRefunded ? 'refunded_rest_by_gym' : 'refunded_by_gym';
    if (owed > 0) return processorLeft ? 'refunded_partly_in_person' : 'refunded_in_person';
    if (processorLeft) return partlyRefunded ? 'refunded_rest' : effect;
    if (!paid) return tested ? 'nothing_taken' : effect;
    return pending ? 'refund_under_way' : 'handed_back';
  }
  /**
   * Whether the student's email says only that the lesson is cancelled, as the portal answers them: they're no longer in
   * the household that paid (whatever paid it), or a lesson not paid with a credit and they aren't its payer. A student
   * with their own portal login is the payer when that login may manage billing. One without a login is known not to be
   * when the household has a login that may manage billing and the student's email is neither one of those logins'
   * account emails nor the household's billing address (trimmed, any case); the billing address already receives the
   * household's invoice emails. With no such login, or one of those addresses (a payer login's is often a child's), they
   * read the real result. The household's logins, their scopes and account emails, are read once.
   */
  async function neutralResult(gymId: string, row: { booking: typeof privateBookings.$inferSelect; studentHouseholdId: string;
    studentScope: string | null; memberEmail: string | null; householdEmail: string | null }) {
    if (row.studentHouseholdId !== row.booking.householdId) return true;
    if (row.booking.payment === 'credit') return false;
    if (row.studentScope !== null) return !canMember(row.studentScope as MemberRole, 'billing.manage');
    const householdId = row.booking.householdId;
    const payers = (await loginEmails(gymId, householdId)).filter(login => canMember(login.scope as MemberRole, 'billing.manage'));
    if (!payers.length) return false;
    const own = row.memberEmail?.trim().toLowerCase();
    if (!own) return true;
    if (own === row.householdEmail?.trim().toLowerCase()) return false;
    return !payers.some(login => login.email.trim().toLowerCase() === own);
  }
  async function send(payload: unknown, context: JobContext) {
    const notice = privateCancelNoticePayload.parse(payload), gymId = context.gymId;
    const row = await scope(gymId, async tx => {
      const [found] = await tx.select({ booking: privateBookings, firstName: members.firstName, memberEmail: members.email,
        erased: members.anonymizedAt, lessonType: privateLessonTypes.name, instructor: staffProfiles.displayName,
        instructorUserId: staffProfiles.userId, invoiceStatus: invoices.status, studentHouseholdId: members.householdId,
        studentScope: householdUsers.scope, householdEmail: households.email, memberLanguage: members.language,
        instructorLanguage: staffProfiles.language }).from(privateBookings)
        .innerJoin(members, and(eq(members.gymId, privateBookings.gymId), eq(members.id, privateBookings.memberId)))
        // The student's own portal login, if any (at most one per member).
        .leftJoin(householdUsers, and(eq(householdUsers.gymId, privateBookings.gymId), eq(householdUsers.memberId, privateBookings.memberId)))
        .innerJoin(privateInstructors, and(eq(privateInstructors.gymId, privateBookings.gymId), eq(privateInstructors.id, privateBookings.instructorId)))
        .innerJoin(staffProfiles, and(eq(staffProfiles.gymId, privateInstructors.gymId), eq(staffProfiles.id, privateInstructors.staffProfileId)))
        .innerJoin(privateLessonTypes, and(eq(privateLessonTypes.gymId, privateBookings.gymId), eq(privateLessonTypes.id, privateBookings.lessonTypeId)))
        .leftJoin(invoices, and(eq(invoices.gymId, privateBookings.gymId), eq(invoices.id, privateBookings.invoiceId)))
        .leftJoin(households, and(eq(households.gymId, privateBookings.gymId), eq(households.id, privateBookings.householdId)))
        .where(and(eq(privateBookings.id, notice.bookingId), eq(privateBookings.status, 'cancelled')));
      return found && { ...found, gym: await readGymLocale(tx, gymId) };
    });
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
      await attempt(async () => {
        const result = await emailResult(gymId, row.booking, outcome, row.invoiceStatus, await neutralResult(gymId, row));
        const message = await withLocale(personLocale(row.memberLanguage, row.gym), () => renderPrivateCancellation({
          gymName: prepared.gymName, lessonType: row.lessonType, instructor: row.instructor, startsAt: row.booking.startsAt,
          timezone, by: row.booking.cancelledByKind as PrivateCancelledByKind, result }));
        await deliveries.send(gymId, key + ':booker',
          new MemberEmail({ gymId, memberId: row.booking.memberId, email: prepared.email, settings, forGym: scope }),
          { to, ...message });
      });
    } else logInfo('privates.cancel_notice_skipped', { gymId, bookingId: notice.bookingId, reason: 'no_member_email' });
    const instructorEmail = row.instructorUserId ? await options.accounts.userEmail(gymId, row.instructorUserId) : null;
    if (instructorEmail) await attempt(async () => {
      const message = await withLocale(personLocale(row.instructorLanguage, row.gym), () => renderPrivateCancellationStaffNotice({
        gymName: prepared.gymName, firstName: row.erased ? null : row.firstName, startsAt: row.booking.startsAt, timezone }));
      await deliveries.send(gymId, key + ':instructor', prepared.email, { to: instructorEmail.trim(), ...message });
    });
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
    { id: privateRefundResumeJob, cron: '37 * * * *', async handler(_payload, context) { await cancellation().resumeRefunds(context.gymId); } },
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
