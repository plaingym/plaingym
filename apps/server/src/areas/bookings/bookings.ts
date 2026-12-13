// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, gt, inArray, lt, ne } from 'drizzle-orm';
import { classBookings, classSessions, forGym, householdUsers, members, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { localDate } from '@plaingym/shared/time';
import { attendanceSchema, bookingListQuerySchema, bookingRosterQuerySchema, classBookingSchema, createBookingRequestSchema,
  type BookingListQuery, type BookingRosterQuery, type ClassBooking, type CreateBookingRequest, type Pagination } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import { logError } from '../../core/log.js';
import { notFound, type MutationContext } from '../../core/interfaces/common.js';
import type { PortalIdentity } from '../../core/interfaces/member-household.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { isBirthdayOn } from '../members/birthdays.js';
import { lockMemberForWrite, memberWriteScope } from '../members/member-write.js';
import { createGymSettingsAccessor, readBookingRules, readGymTimezone } from '../settings/settings.js';
import { lacksClassEligibility } from '../billing/packs/index.js';
import { withJobTransaction, type JobTransaction } from '../../infra/jobs/index.js';
import { activeBookings, assertBookable, assertCancellable, bookablePlaces, bookingAudit, bookingConflict, cutoffPassed, openPlaces,
  portalMayBook, reconcileSessionBookings, type BookingRow } from './bookings.rules.js';
import { readRosterPage } from './bookings.roster.query.js';

export interface BookingOptions { scope?: typeof forGym; clock?: Clock; settings?: GymSettingsAccessor; }
export type BookingNoticeChannel = 'email' | 'sms';
/** A staff cancellation's notice to the member, queued in the cancelling transaction so it commits or rolls back with it. */
export interface BookingCancelNoticeRequest {
  channels: readonly BookingNoticeChannel[];
  /** Sent in the email only; empty without one. */
  note: string;
  enqueue(transaction: JobTransaction, notice: { bookingId: string; sessionId: string; channels: BookingNoticeChannel[]; note: string }, timezone: string): Promise<void>;
}
export type BookingActor = MutationContext & { actor: { kind: 'user'; userId: string }; portal?: PortalIdentity };

export async function bookingView(tx: Transaction, row: BookingRow): Promise<ClassBooking> {
  const queueRank = row.status === 'waitlisted' ? 1 + await tx.$count(classBookings, and(
    eq(classBookings.sessionId, row.sessionId), eq(classBookings.status, 'waitlisted'), lt(classBookings.waitlistPosition, row.waitlistPosition!))) : null;
  return bookingRecord(row, queueRank);
}
function bookingRecord(row: BookingRow, queueRank: number | null): ClassBooking {
  return classBookingSchema.parse({ id: row.id, memberId: row.memberId, sessionId: row.sessionId, status: row.status,
    waitlistPosition: row.waitlistPosition, queueRank, bookedBy: row.bookedBy, bookedByKind: row.bookedByKind,
    createdAt: row.createdAt.toISOString(), cancelledAt: row.cancelledAt?.toISOString() ?? null });
}
/** Rechecks the grant in the mutation transaction; the portal first reads the target through forHousehold. */
async function requireMember(tx: Transaction, context: BookingActor, memberId: string) {
  if (context.portal) {
    const identity = context.portal;
    if (identity.gymId !== context.gymId || identity.userId !== context.actor.userId) notFound();
    const [login] = await tx.select().from(householdUsers).where(and(eq(householdUsers.userId, identity.userId),
      eq(householdUsers.householdId, identity.householdId))).for('share');
    if (!login || (login.scope !== 'payer' && (login.scope !== 'member' || login.memberId !== memberId))) notFound();
  }
  const [member] = await tx.select({ id: members.id, anonymizedAt: members.anonymizedAt }).from(members).where(and(
    eq(members.id, memberId), context.portal ? eq(members.householdId, context.portal.householdId) : undefined));
  if (!member) notFound();
  if (member.anonymizedAt) { if (context.portal) notFound(); bookingConflict('erasedMember'); }
}
/** The latest booking time among a session's bookings, cancelled ones included; booking reads it under the session lock. */
export function latestBookingTimeQuery(tx: Transaction, sessionId: string) {
  return tx.select({ createdAt: classBookings.createdAt }).from(classBookings)
    .where(eq(classBookings.sessionId, sessionId)).orderBy(desc(classBookings.createdAt)).limit(1);
}
/**
 * The creation time of a booking written while its session row is locked: the clock's now, or 1 ms after the
 * session's latest booking when that is not earlier. Several app processes can share one database with clocks
 * that disagree, so this keeps a session's bookings in the order its lock let them in; the latest-booking rule of
 * the staff cancellation notice reads that order. A single process whose clock moves records the clock's now; once
 * another process with a clock ahead has booked the session, later bookings there follow that time.
 */
async function lockedBookingTime(tx: Transaction, sessionId: string, now: Date): Promise<Date> {
  const [latest] = await latestBookingTimeQuery(tx, sessionId);
  // A stored time finer than the millisecond reads back rounded down, so 1 ms after the read value is still later.
  return latest && latest.createdAt.getTime() >= now.getTime() ? new Date(latest.createdAt.getTime() + 1) : now;
}
async function references(tx: Transaction, query: { memberId?: string | undefined; sessionId?: string | undefined }) {
  if (query.memberId && !(await tx.select({ id: members.id }).from(members).where(eq(members.id, query.memberId)))[0]) notFound();
  if (query.sessionId && !(await tx.select({ id: classSessions.id }).from(classSessions).where(eq(classSessions.id, query.sessionId)))[0]) notFound();
}

/** After-commit entry point for cancellation, jobs and member erasure; safe to call repeatedly. */
export async function promoteWaitlist(gymId: string, sessionId: string, options: BookingOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return scope(gymId, async tx => {
    const [session] = await tx.select().from(classSessions).where(eq(classSessions.id, sessionId)).for('update');
    if (!session) notFound();
    return reconcileSessionBookings(tx, session, { gymId, actor: { kind: 'system' } }, clock.now());
  });
}
/**
 * Queues the notices of committed promotions; the booking delivery (`bookings.delivery.ts`) is one. Each notice job
 * has one key per booking, so a notice queued here, by a retry or by the recovery sweep is sent once.
 */
export interface PromotionNotices { enqueueNotices(gymId: string, bookingIds: readonly string[]): Promise<void>; }
/** The services that make a member bookable again take the booking delivery as this option. */
export interface PromotionNoticeOptions { promotionNotices?: PromotionNotices | undefined; }
export interface MemberPromotionOptions extends BookingOptions { notices?: PromotionNotices | undefined; }
/**
 * After commit, once a member may book in the portal again (a membership activates or resumes, staff change their
 * status, credits are granted): reconciles every upcoming scheduled session where they hold a portal waitlist entry,
 * in start order, so a skipped entry need not wait for that session's next booking change. A failure is logged and
 * never fails the caller. With `notices`, the promotions' notices are queued at once; without it, or when queueing
 * fails, the delivery's recovery sweep queues them.
 */
export async function promoteWaitlistForMember(gymId: string, memberId: string, options: MemberPromotionOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock, promoted: BookingRow[] = [];
  let sessionIds: string[];
  try {
    sessionIds = (await scope(gymId, tx => tx.selectDistinct({ id: classSessions.id, startsAt: classSessions.startsAt }).from(classBookings)
      .innerJoin(classSessions, eq(classSessions.id, classBookings.sessionId)).where(and(eq(classBookings.memberId, memberId),
        eq(classBookings.status, 'waitlisted'), eq(classBookings.bookedByKind, 'member'),
        eq(classSessions.status, 'scheduled'), gt(classSessions.startsAt, clock.now())))
      .orderBy(asc(classSessions.startsAt), asc(classSessions.id)))).map(row => row.id);
  } catch (error) { logError('bookings.member_promotion_failed', { gymId, memberId }, error); return promoted; }
  for (const sessionId of sessionIds) {
    try { promoted.push(...await promoteWaitlist(gymId, sessionId, { scope, clock })); }
    catch (error) { logError('bookings.member_promotion_failed', { gymId, memberId, sessionId }, error); }
  }
  if (promoted.length && options.notices) {
    try { await options.notices.enqueueNotices(gymId, promoted.map(row => row.id)); }
    catch (error) { logError('bookings.notice_enqueue_failed', { gymId, memberId }, error); }
  }
  return promoted;
}

export function createBookingService(options: BookingOptions = {}) {
  const scope = memberWriteScope(options.scope ?? forGym), clock = options.clock ?? defaultClock;
  const settings = options.settings ?? createGymSettingsAccessor({ scope });
  return {
    requireSession: (gymId: string, sessionId: string) => scope(gymId, tx => references(tx, { sessionId })),
    async book(context: BookingActor, input: CreateBookingRequest) {
      const value = createBookingRequestSchema.parse(input), gym = await settings.get(context.gymId);
      return scope(context.gymId, async tx => {
        // Lock member before session, matching erasure's order, so an erasure cannot leave a new booking behind.
        const locked = await lockMemberForWrite(tx, value.memberId, 'share');
        const [session] = await tx.select().from(classSessions).where(eq(classSessions.id, value.sessionId)).for('update');
        if (!session) notFound();
        await requireMember(tx, context, value.memberId);
        let active = await activeBookings(tx, session.id);
        const existing = active.find(row => row.memberId === value.memberId);
        if (existing) return { booking: await bookingView(tx, existing), promoted: [] };
        const now = clock.now(), rules = await readBookingRules(tx, context.gymId);
        assertBookable(session, { ...gym, ...rules }, now);
        // Read under the member lock so a spent credit is seen.
        if (context.portal && !await portalMayBook(tx, { id: value.memberId, status: locked.status }, now)) bookingConflict('inactiveMember');
        if (context.portal && await lacksClassEligibility(tx, value.memberId, now)) bookingConflict('noCredits');
        const promoted = await reconcileSessionBookings(tx, session, { gymId: context.gymId, actor: { kind: 'system' } }, now, rules);
        active = await activeBookings(tx, session.id);
        const waiting = active.filter(row => row.status === 'waitlisted');
        // Reconciliation has filled every place the queue can take under this lock.
        const waitlisted = openPlaces(session.capacity!, active, 0) === 0;
        if (waitlisted && value.allowWaitlist && cutoffPassed(session, rules, now)) bookingConflict('waitlistClosed');
        if (waitlisted && !value.allowWaitlist) bookingConflict('full');
        const position = waitlisted ? Math.max(0, ...waiting.map(row => row.waitlistPosition!)) + 1 : null;
        if (position !== null && position > 2_147_483_647) bookingConflict('full');
        const [row] = await tx.insert(classBookings).values({ gymId: context.gymId, memberId: value.memberId,
          sessionId: session.id, status: waitlisted ? 'waitlisted' : 'booked', waitlistPosition: position,
          bookedBy: context.actor.userId, bookedByKind: context.portal ? 'member' : 'staff',
          createdAt: await lockedBookingTime(tx, session.id, clock.now()) }).returning();
        await bookingAudit(tx, context, clock.now(), waitlisted ? 'waitlisted' : 'booked', row!);
        return { booking: await bookingView(tx, row!), promoted };
      });
    },
    async cancel(context: BookingActor, id: string, memberId?: string, notice?: BookingCancelNoticeRequest) {
      const gym = await settings.get(context.gymId);
      return withJobTransaction(scope, context.gymId, async transaction => {
        const { tx } = transaction;
        const [target] = await tx.select().from(classBookings).where(and(eq(classBookings.id, id), memberId ? eq(classBookings.memberId, memberId) : undefined));
        if (!target) notFound();
        const [session] = await tx.select().from(classSessions).where(eq(classSessions.id, target.sessionId)).for('update');
        if (!session) notFound();
        await requireMember(tx, context, target.memberId);
        const active = await activeBookings(tx, session.id);
        const row = active.find(row => row.id === id);
        if (!row) return bookingView(tx, (await tx.select().from(classBookings).where(eq(classBookings.id, id)))[0]!);
        assertCancellable(session, gym, clock.now());
        const [cancelled] = await tx.update(classBookings).set({ status: 'cancelled', waitlistPosition: null, cancelledAt: clock.now() })
          .where(eq(classBookings.id, id)).returning();
        await bookingAudit(tx, context, clock.now(), 'cancelled', cancelled!,
          notice ? { noticeChannels: [...notice.channels] } : undefined);
        // Only this transition queues a notice: an already-cancelled booking returned above, and a rollback drops the job.
        if (notice) await notice.enqueue(transaction, { bookingId: id, sessionId: cancelled!.sessionId, channels: [...notice.channels], note: notice.note }, gym.timezone);
        return bookingView(tx, cancelled!);
      });
    },
    async list(gymId: string, input: BookingListQuery) {
      const query = bookingListQuerySchema.parse(input);
      return scope(gymId, async tx => {
        await references(tx, query);
        const where = and(query.memberId ? eq(classBookings.memberId, query.memberId) : undefined,
          query.sessionId ? eq(classBookings.sessionId, query.sessionId) : undefined, query.status ? eq(classBookings.status, query.status) : undefined);
        const rows = await tx.select().from(classBookings).where(where).orderBy(desc(classBookings.createdAt), desc(classBookings.id)).limit(query.limit).offset(query.offset);
        return { data: await Promise.all(rows.map(row => bookingView(tx, row))), pagination: { ...queryPage(query), total: await tx.$count(classBookings, where) } };
      });
    },
    /** Only queue counts escape this helper; portal-owned booking rows came from forHousehold. */
    async project(gymId: string, rows: BookingRow[]) {
      return scope(gymId, tx => Promise.all(rows.map(row => bookingView(tx, row))));
    },
    async roster(gymId: string, sessionId: string, input: BookingRosterQuery) {
      const { checkInEligible, ...page } = bookingRosterQuerySchema.parse(input);
      return scope(gymId, async tx => {
        const [session] = await tx.select({ id: classSessions.id, startsAt: classSessions.startsAt })
          .from(classSessions).where(eq(classSessions.id, sessionId));
        if (!session) notFound();
        const sessionDate = localDate(session.startsAt, await readGymTimezone(tx, gymId));
        // One statement: the page's rows, places in line, the total and the whole-session counts share one snapshot.
        const rows = await readRosterPage(tx, sessionId, { ...page, checkInEligible: checkInEligible === true });
        const { total, booked, waitlisted, checkedIn } = rows[0]!;
        const data = rows.flatMap(({ memberId, queueRank, firstName, lastName, dateOfBirth, booking, attendance }) => memberId === null ? [] : [{
          displayName: `${firstName} ${lastName}`, birthday: isBirthdayOn(dateOfBirth, sessionDate),
          booking: booking ? bookingRecord(booking, queueRank) : null,
          attendance: attendance ? attendanceSchema.parse({ id: attendance.id, memberId, sessionId, programId: attendance.programId,
            source: attendance.source, occurredAt: attendance.occurredAt.toISOString(), createdAt: attendance.createdAt.toISOString() }) : null,
        }]);
        return { data, pagination: { ...page, total }, counts: { booked, waitlisted, checkedIn } };
      });
    },
    /** Counts only: open places for each reservable session, never who holds them. Sessions without capacity are omitted. */
    async openPlaces(gymId: string, sessionIds: readonly string[]) {
      if (!sessionIds.length) return new Map<string, number>();
      return scope(gymId, async tx => {
        const sessions = await tx.select({ id: classSessions.id, status: classSessions.status, startsAt: classSessions.startsAt, capacity: classSessions.capacity })
          .from(classSessions).where(inArray(classSessions.id, [...sessionIds]));
        const rows = await tx.select({ sessionId: classBookings.sessionId, memberId: classBookings.memberId, status: classBookings.status, bookedByKind: classBookings.bookedByKind }).from(classBookings)
          .where(and(inArray(classBookings.sessionId, [...sessionIds]), ne(classBookings.status, 'cancelled')));
        const rules = await readBookingRules(tx, gymId), now = clock.now(), places = new Map<string, number>();
        for (const session of sessions.filter(session => session.capacity !== null)) {
          places.set(session.id, await bookablePlaces(tx, session, rows.filter(row => row.sessionId === session.id), rules, now));
        }
        return places;
      });
    },
    promote: (gymId: string, sessionId: string) => promoteWaitlist(gymId, sessionId, { scope, clock, settings }),
  };
}
function queryPage(query: Pagination) { return { limit: query.limit, offset: query.offset }; }
export type BookingService = ReturnType<typeof createBookingService>;
