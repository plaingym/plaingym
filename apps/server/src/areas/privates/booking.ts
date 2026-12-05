// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, isNull, lte } from 'drizzle-orm';
import {
  forGym, households, invoices, members, payments as paymentRows, privateBookings, privateInstructorRates, privateInstructors,
  privateLessonTypes, privateLessonTypeTaxRates, signedLinks, staffProfiles, writeAudit, type Transaction,
} from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../core/clock.js';
import { personLocale, withLocale } from '../../core/language.js';
import { logError } from '../../core/log.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import { notFound, type MutationContext } from '../../core/interfaces/common.js';
import type { InvoiceTransitions } from '../../core/interfaces/invoice-transitions.js';
import type { PortalIdentity } from '../../core/interfaces/member-household.js';
import { withJobTransaction, type JobTransaction } from '../../infra/jobs/index.js';
import { privateLessonDescription } from '../../emails/privates/booking.js';
import { issueOneOff, type PaymentService } from '../billing/payments.js';
import type { CheckoutReturn, createSignedLinkCheckout } from '../billing/signed-link-checkout.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { createSignedLinksIn } from '../links/service.js';
import { memberWriteScope } from '../members/member-write.js';
import { readPrivateLessonRules, type PrivateLessonRules } from '../settings/private-lessons.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createPrivateBookingNotices, type PrivateBookingNoticesOptions } from './booking.notices.js';
import { lockMemberPrivateCredits, spendPrivateCredit, usablePrivateLots } from './credits.js';
import { listOpenTimes } from './open-times.js';
import { requirePortalStudent } from './portal-grant.js';
import { reservePrivateTime, type PrivateBookingRow } from './reserve.js';

/** A hold lasts as long as its Checkout session: the shortest a signed-link Checkout allows. */
export const privateHoldMs = 35 * 60_000;
export const holdReleaseJob = 'privates.hold.release';
export const holdSweepJob = 'privates.hold.sweep';
export const privateBookingConfirmed = 'privates.booking.confirmed';
export const privateBookingReleased = 'privates.booking.released';
export const privateBookingHoldExtended = 'privates.booking.hold_extended';
export const holdReleaseReason = 'Private lesson hold expired';
/** The hold's pay link is never shown; it only binds the Checkout and its webhook to the invoice, so it may outlast the hold. */
const payLinkLifetimeMs = 24 * 60 * 60_000;
const hourMs = 60 * 60_000;
const sweepBatch = 100;

/** The return pages of the caller's own surface (the portal, the public page): its constants, never request values. */
export type PrivateCheckoutPaths = Pick<CheckoutReturn, 'successPath' | 'cancelPath'>;
/**
 * Who is booking. Staff book for anyone, with a credit or at the gym; members and visitors also pay online. A portal
 * login books as a `member` with its `portal` identity: its grant to the student is checked again with the member locked.
 */
export type PrivateBooker = { readonly kind: 'staff' }
  | { readonly kind: 'member'; readonly checkout: PrivateCheckoutPaths; readonly portal?: PortalIdentity }
  | { readonly kind: 'public'; readonly checkout: PrivateCheckoutPaths };
export interface PrivateBookingResult {
  readonly booking: c.PrivateBooking;
  /** True when the request ID was already used for this same request: the first booking comes back. */
  readonly replayed: boolean;
  /** The Checkout to send the booker to while the time is held; null otherwise. */
  readonly checkoutUrl: string | null;
}
export interface PrivateBookingOptions extends PrivateBookingNoticesOptions {
  /** The runtime's signed-link Checkout; only an online booking calls it. */
  readonly checkout?: Pick<ReturnType<typeof createSignedLinkCheckout>, 'start'>;
  /** The runtime's payment service: a hold's invoice is voided through it, which releases its Checkout at the provider first. */
  readonly payments?: Pick<PaymentService, 'voidInvoice'>;
  /** Whether the gym has payment keys. Without them (or with billing off) an online booking is paid at the gym. */
  readonly paymentsConfigured?: (gymId: string) => Promise<boolean>;
  /** Settles a zero-total invoice once its booking commits. */
  readonly transitions?: Pick<InvoiceTransitions, 'settleZero'>;
}

function refuse(reason: string, message: string): never { throw new AppError('conflict', message, { reason: [reason] }); }
/** The student's household changed while booking: a conflict for staff, 404 for a portal login (`householdId`) it no longer reaches. */
function moved(householdId: string | undefined, message: string): never {
  if (householdId !== undefined) notFound();
  throw new AppError('conflict', message);
}
/** The payments a request may have been booked with: an online request is paid at the gym while billing isn't live. */
const bookedPayments: Record<c.PrivateBookingPay, readonly c.PrivatePayment[]> = {
  credit: ['credit'], gym: ['invoice'], online: ['invoice', 'checkout'],
};
/** The same request committed while this one waited for the instructor: roll back and answer with its booking. */
class SameRequest extends Error { constructor(readonly bookingId: string) { super('The same booking request committed first'); } }
const system = (gymId: string): MutationContext => ({ gymId, actor: { kind: 'system' } });

/** Staff and the booker's household see a booking like this; it never names another household's bookings. */
export async function presentPrivateBookings(tx: Transaction, rows: readonly PrivateBookingRow[]): Promise<c.PrivateBooking[]> {
  if (!rows.length) return [];
  const people = new Map((await tx.select({ id: members.id, firstName: members.firstName, lastName: members.lastName }).from(members)
    .where(inArray(members.id, [...new Set(rows.map(row => row.memberId))]))).map(row => [row.id, row]));
  const teachers = new Map((await tx.select({ id: privateInstructors.id, displayName: staffProfiles.displayName }).from(privateInstructors)
    .innerJoin(staffProfiles, eq(staffProfiles.id, privateInstructors.staffProfileId))
    .where(inArray(privateInstructors.id, [...new Set(rows.map(row => row.instructorId))]))).map(row => [row.id, row.displayName]));
  const types = new Map((await tx.select({ id: privateLessonTypes.id, name: privateLessonTypes.name }).from(privateLessonTypes)
    .where(inArray(privateLessonTypes.id, [...new Set(rows.map(row => row.lessonTypeId))]))).map(row => [row.id, row.name]));
  return rows.map(row => c.privateBookingSchema.parse({
    id: row.id, memberId: row.memberId, memberFirstName: people.get(row.memberId)?.firstName ?? '',
    memberLastName: people.get(row.memberId)?.lastName ?? '', instructorId: row.instructorId,
    instructorDisplayName: teachers.get(row.instructorId) ?? '', lessonTypeId: row.lessonTypeId, lessonTypeName: types.get(row.lessonTypeId) ?? '',
    startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(), status: row.status, payment: row.payment,
    amountCents: row.amountCents, currency: row.currency, invoiceId: row.invoiceId, holdExpiresAt: row.holdExpiresAt?.toISOString() ?? null,
    cutoffAt: new Date(row.startsAt.getTime() - row.ruleCutoffHours * hourMs).toISOString(), cancelReturned: row.cancelReturned,
    revision: row.revision,
  }));
}

/** Held bookings whose hold has ended, oldest first, for the sweep. */
export async function dueHolds(scope: typeof forGym, gymId: string, now: Date, limit = sweepBatch) {
  return scope(gymId, tx => tx.select({ id: privateBookings.id }).from(privateBookings)
    .where(and(eq(privateBookings.status, 'held'), lte(privateBookings.holdExpiresAt, now)))
    .orderBy(asc(privateBookings.holdExpiresAt), asc(privateBookings.id)).limit(limit));
}

/**
 * The one booking service every surface calls, so each money rule lives here. A booking is paid with a private lesson
 * credit, at the gym (an open invoice) or online, through a Checkout that holds the time for as long as its session
 * lasts. No call here reaches the network inside a transaction: the Checkout starts after the hold commits, and an
 * expired hold's invoice is voided (releasing the Checkout at the provider) before the time is freed.
 */
export function createPrivateBookingService(options: PrivateBookingOptions) {
  const scope = memberWriteScope(options.scope ?? forGym), clock = options.clock ?? defaultClock;
  const settings = options.settings ?? createGymSettingsAccessor({ scope });
  const transitions = options.transitions ?? createInvoiceTransitions({ scope, clock });
  const notices = createPrivateBookingNotices({ ...options, scope, clock, settings });

  async function billingLive(gymId: string) {
    if (!(await settings.get(gymId)).billingEnabled) return false;
    return options.paymentsConfigured ? options.paymentsConfigured(gymId) : false;
  }
  async function findReplay(tx: Transaction, request: c.PrivateBookingRequest, booker: PrivateBooker) {
    const [row] = await tx.select().from(privateBookings).where(eq(privateBookings.requestId, request.requestId));
    if (!row) return null;
    if (row.memberId !== request.memberId || row.lessonTypeId !== request.lessonTypeId || row.instructorId !== request.instructorId
      || row.startsAt.getTime() !== Date.parse(request.startsAt) || row.bookedByKind !== booker.kind
      || !bookedPayments[request.pay].includes(row.payment as c.PrivatePayment))
      refuse('request_id_reused', 'This request was already used for another booking');
    return row;
  }
  /** What pays for the booking under the gym's rules; `live` is billing on with payment keys. */
  function choosePayment(pay: c.PrivateBookingPay, booker: PrivateBooker, rules: PrivateLessonRules, live: boolean): c.PrivatePayment {
    if (pay === 'credit') return 'credit';
    if (pay === 'online') {
      if (booker.kind === 'staff' || rules.paymentMode === 'gym') refuse('payment_mode', 'This booking can\'t be paid online');
      return live ? 'checkout' : 'invoice';
    }
    if (booker.kind !== 'staff' && rules.paymentMode === 'online' && live) refuse('payment_mode', 'This booking is paid online');
    return 'invoice';
  }
  /**
   * Lock order: household, then the member (and their private credits). With `householdId` (a portal login's household),
   * a member outside it is 404 before any lock, and so is one that moved out while this waited for the member's lock:
   * the login no longer reaches them. Staff are told of the move as a conflict.
   */
  async function lockStudent(tx: Transaction, memberId: string, householdId?: string) {
    const [found] = await tx.select({ householdId: members.householdId }).from(members).where(eq(members.id, memberId));
    if (!found || (householdId !== undefined && found.householdId !== householdId)) notFound();
    const [home] = await tx.select({ id: households.id }).from(households).where(eq(households.id, found.householdId)).for('share');
    if (!home) moved(householdId, 'The household changed while booking');
    const member = await lockMemberPrivateCredits(tx, memberId);
    if (member.anonymizedAt) notFound();
    if (member.householdId !== home.id) moved(householdId, 'The member moved to another household while booking');
    return member;
  }
  /**
   * The student of a portal login, locked, with the login's grant checked again after the member lock by the check a
   * portal cancel makes too (`requirePortalStudent`), so a grant removed while booking books nothing. Anything else is 404.
   */
  async function lockPortalStudent(tx: Transaction, context: MutationContext, memberId: string, portal: PortalIdentity) {
    const member = await lockStudent(tx, memberId, portal.householdId);
    await requirePortalStudent(tx, { gymId: context.gymId, userId: context.actor.kind === 'user' ? context.actor.userId : null }, portal, member, 'book');
    return member;
  }
  async function reserve(transaction: JobTransaction, context: MutationContext, request: c.PrivateBookingRequest, booker: PrivateBooker,
    live: boolean) {
    const { tx } = transaction, gymId = context.gymId, now = clock.now(), startsAt = new Date(request.startsAt);
    // A portal login's grant is checked before even a replay answers, so a login that lost it gets nothing back.
    const portal = booker.kind === 'member' ? booker.portal : undefined;
    const locked = portal ? await lockPortalStudent(tx, context, request.memberId, portal) : null;
    const early = await findReplay(tx, request, booker);
    if (early) throw new SameRequest(early.id);
    const rules = await readPrivateLessonRules(tx, gymId);
    if (!rules.enabled) refuse('private_lessons_off', 'Private lessons are turned off');
    let payment = choosePayment(request.pay, booker, rules, live && rules.billingEnabled);
    // Even staff, who may book inside the notice, book only times still to come.
    if (startsAt <= now) refuse('time_unavailable', 'This time is not available');
    const member = locked ?? await lockStudent(tx, request.memberId);
    // The lock every booking of the instructor takes, taken before pricing: the same request waiting here sees the first commit.
    const [instructor] = await tx.select({ id: privateInstructors.id, staffProfileId: privateInstructors.staffProfileId })
      .from(privateInstructors).where(eq(privateInstructors.id, request.instructorId)).for('update');
    if (!instructor) notFound();
    const raced = await findReplay(tx, request, booker);
    if (raced) throw new SameRequest(raced.id);
    let invoice: { id: string; amountCents: number } | null = null;
    if (payment !== 'credit') {
      const [type] = await tx.select().from(privateLessonTypes).where(eq(privateLessonTypes.id, request.lessonTypeId)).for('share');
      if (!type) notFound();
      const [rate] = await tx.select({ amountCents: privateInstructorRates.amountCents }).from(privateInstructorRates)
        .where(and(eq(privateInstructorRates.instructorId, instructor.id), eq(privateInstructorRates.lessonTypeId, type.id))).for('share');
      if (!rate) refuse('not_taught', 'This instructor does not teach this lesson type');
      // Nothing to pay online: the invoice settles at once.
      if (payment === 'checkout' && rate.amountCents === 0) payment = 'invoice';
      const [profile] = await tx.select({ displayName: staffProfiles.displayName }).from(staffProfiles).where(eq(staffProfiles.id, instructor.staffProfileId));
      const taxes = async () => (await tx.select({ id: privateLessonTypeTaxRates.taxRateId }).from(privateLessonTypeTaxRates)
        .where(eq(privateLessonTypeTaxRates.lessonTypeId, type.id))).map(row => row.id);
      // The line is stored: it is written in the student's own language, else the gym's, whoever books.
      const description = withLocale(personLocale(member.language, await readGymLocale(tx, gymId)),
        () => privateLessonDescription({ type: type.name, instructor: profile?.displayName ?? '', startsAt, timezone: rules.timezone }));
      invoice = await issueOneOff(tx, context, clock, { householdId: member.householdId, dueOn: localDate(now, rules.timezone),
        description,
        amountCents: rate.amountCents, currency: c.currencySchema.parse(type.currency) }, await taxes(), taxes);
    }
    const reserved = await reservePrivateTime(tx, { gymId, requestId: request.requestId, instructorId: instructor.id,
      lessonTypeId: request.lessonTypeId, memberId: member.id, householdId: member.householdId, startsAt, now, payment,
      bookedByKind: booker.kind, bookedBy: context.actor.kind === 'user' ? context.actor.userId : null,
      skipNotice: booker.kind === 'staff', ...(invoice ? { invoiceId: invoice.id } : {}),
      ...(payment === 'checkout' ? { holdExpiresAt: new Date(now.getTime() + privateHoldMs) } : {}) });
    if (reserved.replayed) throw new SameRequest(reserved.booking.id);
    const booking = reserved.booking;
    if (payment === 'credit') {
      const spent = await spendPrivateCredit(tx, { gymId, memberId: member.id, lessonTypeId: booking.lessonTypeId, bookingId: booking.id, now });
      if (spent.outcome === 'insufficient_credits') refuse('insufficient_credits', 'The member has no private lesson credit of this type');
    }
    if (payment !== 'checkout') {
      await notices.enqueueConfirmation(transaction, booking, rules.timezone);
      return { booking, invoice };
    }
    await createSignedLinksIn(tx, context, [{ purpose: 'pay_invoice', invoiceId: invoice!.id, householdId: member.householdId,
      expiresAt: new Date(now.getTime() + payLinkLifetimeMs).toISOString() }], now);
    return { booking, invoice };
  }
  async function present(gymId: string, row: PrivateBookingRow) {
    return (await scope(gymId, tx => presentPrivateBookings(tx, [row])))[0]!;
  }
  async function replayed(gymId: string, bookingId: string, booker: PrivateBooker): Promise<PrivateBookingResult> {
    const [row] = await scope(gymId, tx => tx.select().from(privateBookings).where(eq(privateBookings.id, bookingId)));
    if (!row) notFound();
    // A retried online booking still being paid gets its Checkout back; one that can't resume keeps its hold, since the
    // booker may be paying in the session the first request opened.
    if (row.status === 'held' && booker.kind !== 'staff')
      return { ...await service.startCheckout(gymId, row.id, booker.checkout, { resumed: true }), replayed: true };
    return { booking: await present(gymId, row), replayed: true, checkoutUrl: null };
  }
  /** Confirms a held booking once its invoice is paid, with its notices; any other booking is left as it is. */
  async function confirm(gymId: string, invoiceId: string) {
    // Every paid invoice of the gym comes through here: one indexed read answers for all but a held booking's.
    await withJobTransaction(scope, gymId, async transaction => {
      const { tx } = transaction;
      const [row] = await tx.select().from(privateBookings).where(eq(privateBookings.invoiceId, invoiceId)).for('update');
      if (!row || row.status !== 'held') return;
      const [bill] = await tx.select({ status: invoices.status }).from(invoices).where(eq(invoices.id, invoiceId));
      if (bill?.status !== 'paid') return;
      const { timezone } = await readPrivateLessonRules(tx, gymId);
      const [confirmed] = await tx.update(privateBookings).set({ status: 'confirmed', holdExpiresAt: null, revision: row.revision + 1 })
        .where(eq(privateBookings.id, row.id)).returning();
      await writeAudit(tx, { gymId, actorKind: 'system', action: privateBookingConfirmed, targetType: 'private_booking', targetId: row.id,
        before: row, after: confirmed!, occurredAt: clock.now() });
      await notices.enqueueConfirmation(transaction, confirmed!, timezone);
    });
  }

  const service = {
    notices,
    /**
     * Books one private lesson. `credit` spends one private credit of the type; `gym` issues an open invoice (staff always,
     * others when the gym allows it or billing isn't live); `online` holds the time and starts a Checkout (never for staff,
     * refused while the gym takes payment only at the gym, and paid at the gym while billing isn't live).
     */
    async book(context: MutationContext, input: unknown, booker: PrivateBooker): Promise<PrivateBookingResult> {
      const request = c.privateBookingRequestSchema.parse(input), gymId = context.gymId;
      if (request.pay === 'online' && booker.kind === 'staff') refuse('payment_mode', 'Staff book with a credit or at the gym');
      const live = request.pay === 'credit' ? false : await billingLive(gymId);
      let reserved: Awaited<ReturnType<typeof reserve>>;
      try { reserved = await withJobTransaction(scope, gymId, transaction => reserve(transaction, context, request, booker, live)); }
      catch (error) {
        if (error instanceof SameRequest) return replayed(gymId, error.bookingId, booker);
        throw error;
      }
      const { booking, invoice } = reserved;
      if (booking.status === 'held') return { ...await service.startCheckout(gymId, booking.id, (booker as Extract<PrivateBooker, { checkout: unknown }>).checkout), replayed: false };
      // The booking commits before its zero invoice settles; the transitions' hourly sweep settles one that fails here.
      if (invoice && invoice.amountCents === 0) {
        try { await transitions.settleZero(context, { invoiceId: invoice.id }); }
        catch (error) { logError('privates.booking.settle_failed', { gymId, invoiceId: invoice.id }, error); }
      }
      return { booking: await present(gymId, booking), replayed: false, checkoutUrl: null };
    },
    /**
     * Starts (or resumes) the Checkout of a held booking, outside any transaction, with the session's expiry as the hold's
     * end, and queues the release at that end. If the Checkout can't start, the hold is released at once and the answer is
     * 503 `checkout_unavailable`; a `resumed` one is left to its release job and the sweep, as a session may already be
     * open. A booking no longer held has no Checkout.
     */
    async startCheckout(gymId: string, bookingId: string, paths: PrivateCheckoutPaths, { resumed = false } = {}):
      Promise<Omit<PrivateBookingResult, 'replayed'>> {
      const held = await scope(gymId, async tx => {
        const [row] = await tx.select().from(privateBookings).where(eq(privateBookings.id, bookingId));
        if (!row) notFound();
        if (row.status !== 'held') return { row, linkId: null };
        const [link] = await tx.select({ id: signedLinks.id }).from(signedLinks).where(and(eq(signedLinks.invoiceId, row.invoiceId!),
          eq(signedLinks.householdId, row.householdId), eq(signedLinks.purpose, 'pay_invoice'), isNull(signedLinks.revokedAt)))
          .orderBy(asc(signedLinks.id)).limit(1);
        return { row, linkId: link?.id ?? null };
      });
      if (held.row.status !== 'held') return { booking: await present(gymId, held.row), checkoutUrl: null };
      let started: Awaited<ReturnType<NonNullable<PrivateBookingOptions['checkout']>['start']>>;
      try {
        if (!options.checkout || !held.linkId) throw new Error('Private lesson Checkout is not configured');
        started = await options.checkout.start(gymId, held.linkId, false, { ...paths, lifetimeMs: privateHoldMs });
      } catch (error) {
        logError('privates.booking.checkout_failed', { gymId, bookingId }, error);
        if (!resumed) {
          try { await service.releaseHold(gymId, bookingId); }
          catch (failure) { logError('privates.hold.release_failed', { gymId, bookingId }, failure); }
        }
        throw new AppError('unavailable', 'Online payment is not available right now', { reason: ['checkout_unavailable'] });
      }
      const sessionEnds = new Date(started.expiresAt), { timezone } = await settings.get(gymId);
      const row = await withJobTransaction(scope, gymId, async transaction => {
        const { tx } = transaction;
        const [current] = await tx.select().from(privateBookings).where(eq(privateBookings.id, bookingId)).for('update');
        if (!current || current.status !== 'held') return current;
        let kept = current;
        if (sessionEnds > current.holdExpiresAt!) {
          [kept] = await tx.update(privateBookings).set({ holdExpiresAt: sessionEnds, revision: current.revision + 1 })
            .where(eq(privateBookings.id, current.id)).returning() as [PrivateBookingRow];
          await writeAudit(tx, { gymId, actorKind: 'system', action: privateBookingHoldExtended, targetType: 'private_booking',
            targetId: current.id, before: { holdExpiresAt: current.holdExpiresAt!.toISOString() },
            after: { holdExpiresAt: sessionEnds.toISOString() }, occurredAt: clock.now() });
        }
        await options.jobs.enqueue(holdReleaseJob, { bookingId }, { gymId, timezone, runAt: kept.holdExpiresAt!,
          idempotencyKey: `${holdReleaseJob}:${bookingId}` }, transaction);
        return kept;
      });
      if (!row) notFound();
      return { booking: await present(gymId, row), checkoutUrl: row.status === 'held' ? started.session.url : null };
    },
    /**
     * Frees a held booking's time: its invoice is voided first (which releases its Checkout at the provider), then a booking
     * still held becomes `released`. Nothing else is written. A void refused because the Checkout completed or a payment is
     * processing keeps the time held for the paid hook; a paid invoice confirms the booking instead.
     */
    async releaseHold(gymId: string, bookingId: string): Promise<'released' | 'held' | 'confirmed' | 'ignored'> {
      const found = await scope(gymId, async tx => {
        const [row] = await tx.select({ status: privateBookings.status, invoiceId: privateBookings.invoiceId }).from(privateBookings)
          .where(eq(privateBookings.id, bookingId));
        if (row?.status !== 'held' || !row.invoiceId) return null;
        const [bill] = await tx.select({ status: invoices.status }).from(invoices).where(eq(invoices.id, row.invoiceId));
        return { invoiceId: row.invoiceId, invoiceStatus: bill?.status ?? null };
      });
      if (!found) return 'ignored';
      if (found.invoiceStatus === 'paid') { await confirm(gymId, found.invoiceId); return 'confirmed'; }
      if (found.invoiceStatus !== 'void') {
        if (!options.payments) throw new Error('Private lesson holds are not configured');
        try { await options.payments.voidInvoice(system(gymId), found.invoiceId, { reason: holdReleaseReason }); }
        catch (error) {
          if (error instanceof AppError && error.code === 'conflict') return 'held';
          throw error;
        }
      }
      const { timezone } = await settings.get(gymId);
      return withJobTransaction(scope, gymId, async transaction => {
        const { tx } = transaction;
        const [row] = await tx.select().from(privateBookings).where(eq(privateBookings.id, bookingId)).for('update');
        if (!row || row.status !== 'held') return 'ignored' as const;
        const [bill] = await tx.select({ status: invoices.status }).from(invoices).where(eq(invoices.id, row.invoiceId!));
        if (bill?.status !== 'void') return 'held' as const;
        const [released] = await tx.update(privateBookings).set({ status: 'released', holdExpiresAt: null, revision: row.revision + 1 })
          .where(eq(privateBookings.id, row.id)).returning();
        await writeAudit(tx, { gymId, actorKind: 'system', action: privateBookingReleased, targetType: 'private_booking', targetId: row.id,
          before: row, after: released!, occurredAt: clock.now() });
        // A payment that reached the void invoice before this release committed was refunded by the transitions.
        const [late] = await tx.select({ id: paymentRows.id }).from(paymentRows).where(eq(paymentRows.invoiceId, row.invoiceId!)).limit(1);
        if (late) await notices.enqueueLateRefund(gymId, row.id, timezone, transaction);
        return 'released' as const;
      });
    },
    /** The release job: a hold the Checkout's renewal extended past this job waits for the sweep. */
    async releaseDue(gymId: string, bookingId: string) {
      const [row] = await scope(gymId, tx => tx.select({ status: privateBookings.status, holdExpiresAt: privateBookings.holdExpiresAt })
        .from(privateBookings).where(eq(privateBookings.id, bookingId)));
      if (row?.status !== 'held' || row.holdExpiresAt! > clock.now()) return;
      await service.releaseHold(gymId, bookingId);
    },
    /** Every few minutes: releases each held booking past its hold. One that fails is logged and tried again next time. */
    async sweepHolds(gymId: string) {
      for (const { id } of await dueHolds(scope, gymId, clock.now())) {
        try { await service.releaseHold(gymId, id); }
        catch (error) { logError('privates.hold.release_failed', { gymId, bookingId: id }, error); }
      }
    },
    /** The invoice transitions' paid-invoice hook: a held booking whose invoice was paid is confirmed, once. */
    afterInvoicePaid: confirm,
    /**
     * The signed-link Checkout's completion hook. When the session paid a booking already released, the transitions record
     * the payment on the void invoice as a duplicate and refund it in full; this queues the one email telling the booker.
     */
    async afterCheckout(gymId: string, linkId: string) {
      const bookingId = await scope(gymId, async tx => {
        const [link] = await tx.select({ invoiceId: signedLinks.invoiceId }).from(signedLinks)
          .where(and(eq(signedLinks.id, linkId), eq(signedLinks.purpose, 'pay_invoice')));
        if (!link?.invoiceId) return null;
        const [row] = await tx.select({ id: privateBookings.id, status: privateBookings.status }).from(privateBookings)
          .where(eq(privateBookings.invoiceId, link.invoiceId));
        if (row?.status !== 'released') return null;
        const [late] = await tx.select({ id: paymentRows.id }).from(paymentRows).where(eq(paymentRows.invoiceId, link.invoiceId)).limit(1);
        return late ? row.id : null;
      });
      if (!bookingId) return;
      const { timezone } = await settings.get(gymId);
      await notices.enqueueLateRefund(gymId, bookingId, timezone);
    },
    /** What the staff screen offers one member: active lesson types, their active instructors' prices, and the member's credits. */
    async options(gymId: string, memberId: string): Promise<c.PrivateBookingOptions> {
      return scope(gymId, async tx => {
        const [member] = await tx.select({ id: members.id }).from(members).where(and(eq(members.id, memberId), isNull(members.anonymizedAt)));
        if (!member) notFound();
        const types = await tx.select().from(privateLessonTypes).where(eq(privateLessonTypes.active, true))
          .orderBy(asc(privateLessonTypes.name), asc(privateLessonTypes.id));
        const rates = types.length ? await tx.select({ lessonTypeId: privateInstructorRates.lessonTypeId, instructorId: privateInstructors.id,
          displayName: staffProfiles.displayName, amountCents: privateInstructorRates.amountCents }).from(privateInstructorRates)
          .innerJoin(privateInstructors, eq(privateInstructors.id, privateInstructorRates.instructorId))
          .innerJoin(staffProfiles, eq(staffProfiles.id, privateInstructors.staffProfileId))
          .where(and(eq(privateInstructors.active, true), inArray(privateInstructorRates.lessonTypeId, types.map(type => type.id)))) : [];
        const now = clock.now(), lessonTypes = [];
        for (const type of types) {
          const credits = (await usablePrivateLots(tx, member.id, type.id, now)).reduce((total, lot) => total + lot.remaining, 0);
          lessonTypes.push({ id: type.id, name: type.name, description: type.description, durationMinutes: type.durationMinutes,
            currency: type.currency, credits, instructors: rates.filter(rate => rate.lessonTypeId === type.id)
              .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.instructorId.localeCompare(b.instructorId))
              .map(({ instructorId, displayName, amountCents }) => ({ instructorId, displayName, amountCents })) });
        }
        return c.privateBookingOptionsResponseSchema.shape.data.parse({ memberId: member.id, lessonTypes });
      });
    },
    /** The open starts staff may book: inside the notice and beyond the booking window too, but never in the past. */
    async staffOpenTimes(gymId: string, query: c.PrivateOpenTimesQuery): Promise<c.PrivateOpenTime[]> {
      return scope(gymId, async tx => {
        const rules = await readPrivateLessonRules(tx, gymId), now = clock.now();
        const open = await listOpenTimes(tx, { gymId, lessonTypeId: query.lessonTypeId, from: query.from, to: query.to, now, rules,
          instructorId: query.instructorId, skipNotice: true });
        return open.filter(time => time.startsAt > now).map(time => ({ startsAt: time.startsAt.toISOString(), instructors: [...time.instructors] }));
      });
    },
  };
  return service;
}
export type PrivateBookingService = ReturnType<typeof createPrivateBookingService>;

let configured: PrivateBookingService | undefined;
/** The runtime's booking service, which the staff routes, the jobs and the portal and public pages share. */
export function configurePrivateBookings(service: PrivateBookingService | undefined) { configured = service; }
export function configuredPrivateBookings(): PrivateBookingService | undefined { return configured; }
