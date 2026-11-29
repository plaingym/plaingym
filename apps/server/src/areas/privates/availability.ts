// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, gt, inArray, lt, ne } from 'drizzle-orm';
import {
  assertRevised, forGym, privateAvailabilityWindows, privateBookings, privateInstructors, privateTimeOff, RevisionConflictError,
  revisionGuard, staffProfiles, uuidv7, writeAudit, type Transaction,
} from '@plaingym/db';
import { AppError, canStaff, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { addDays, localMidnight, zonedInstant } from '@plaingym/shared/time';
import { clock as defaultClock, type Clock } from '../../core/clock.js';
import { notFound } from '../../core/interfaces/common.js';
import { blockingBookingStatuses } from './open-times.js';

/** The staff member making the call: their gym, user and roles. */
export interface AvailabilityActor {
  readonly gymId: string;
  readonly userId: string;
  readonly roles: readonly StaffRole[];
}
export interface AvailabilityOptions { readonly scope?: typeof forGym; readonly clock?: Clock }

type WindowRow = typeof privateAvailabilityWindows.$inferSelect;
type TimeOffRow = typeof privateTimeOff.$inferSelect;
const wallTime = (minute: number) => minute === 1440 ? '24:00'
  : String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
const presentWindow = (row: WindowRow): c.PrivateAvailabilityWindow => c.privateAvailabilityWindowSchema.parse({
  id: row.id, instructorId: row.instructorId, weekday: row.weekday, startTime: wallTime(row.startMinute), endTime: wallTime(row.endMinute),
  revision: row.revision });
const presentTimeOff = (row: TimeOffRow): c.PrivateTimeOff => c.privateTimeOffSchema.parse({
  id: row.id, instructorId: row.instructorId, startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(), revision: row.revision });
const forbidden = (): never => { throw new AppError('forbidden', 'You can change only your own availability'); };
/** Why a change was refused (`details.reason`), so the screen can word it. */
type InvalidReason = 'end_before_start' | 'range_skipped' | 'ended';
const invalid = (message: string, reason: InvalidReason): never => {
  throw new AppError('invalid_request', message, { reason: [reason] });
};

/** The local instant a wall time names on a date; 24:00 is the next midnight. A skipped wall time moves past the gap. */
function localInstant(date: string, time: string, timezone: string): Date {
  return time === '24:00' ? localMidnight(addDays(date, 1), timezone) : zonedInstant(date, time, timezone, { gap: 'shift' })!;
}

/**
 * Instructors' weekly windows and time off. Routes need `privates.teach`; here a change to instructor X needs
 * `privates.manage` or X's own staff profile, and a read needs `privates.manage`, `privates.book` or X's own profile.
 * An instructor marked inactive still reads and changes their own. Every change locks the instructor row first (the private lesson lock order), checks the revision where a row is
 * changed, and writes its audit in the same transaction. Nothing here changes a booking: time off over a held or
 * confirmed booking is saved and the booking is only named in `conflicts`.
 */
export function createAvailabilityService(options: AvailabilityOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const manages = (actor: AvailabilityActor) => canStaff(actor.roles, 'privates.manage');
  const readsAnyone = (actor: AvailabilityActor) => manages(actor) || canStaff(actor.roles, 'privates.book');
  async function ownInstructor(tx: Transaction, actor: AvailabilityActor) {
    const [row] = await tx.select({ id: privateInstructors.id }).from(privateInstructors)
      .innerJoin(staffProfiles, and(eq(staffProfiles.gymId, privateInstructors.gymId), eq(staffProfiles.id, privateInstructors.staffProfileId)))
      .where(eq(staffProfiles.userId, actor.userId));
    return row?.id ?? null;
  }
  /** The instructor (404 when not in this gym), after checking the caller may read or change them (403). */
  async function instructor(tx: Transaction, actor: AvailabilityActor, instructorId: string, kind: 'read' | 'change') {
    const query = tx.select({ id: privateInstructors.id, active: privateInstructors.active }).from(privateInstructors)
      .where(eq(privateInstructors.id, instructorId));
    const [row] = kind === 'change' ? await query.for('update') : await query;
    if (!row) notFound();
    if (!(kind === 'read' ? readsAnyone(actor) : manages(actor)) && await ownInstructor(tx, actor) !== row.id) forbidden();
    return row;
  }
  function audit(tx: Transaction, actor: AvailabilityActor, action: string, targetType: string, targetId: string, before?: unknown, after?: unknown) {
    return writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action, targetType, targetId,
      occurredAt: clock.now(), before, after });
  }
  /** 409 `window_overlaps` when another window of the instructor on that weekday overlaps the minutes. */
  async function checkOverlap(tx: Transaction, instructorId: string, window: { weekday: number; startMinute: number; endMinute: number },
    except?: string) {
    const [other] = await tx.select({ id: privateAvailabilityWindows.id }).from(privateAvailabilityWindows).where(and(
      eq(privateAvailabilityWindows.instructorId, instructorId), eq(privateAvailabilityWindows.weekday, window.weekday),
      lt(privateAvailabilityWindows.startMinute, window.endMinute), gt(privateAvailabilityWindows.endMinute, window.startMinute),
      except ? ne(privateAvailabilityWindows.id, except) : undefined)).limit(1);
    if (other) throw new AppError('conflict', 'This window overlaps another window on the same day', { reason: ['window_overlaps'] });
  }
  async function windowRow(tx: Transaction, actor: AvailabilityActor, windowId: string) {
    const [found] = await tx.select({ instructorId: privateAvailabilityWindows.instructorId }).from(privateAvailabilityWindows)
      .where(eq(privateAvailabilityWindows.id, windowId));
    if (!found) notFound();
    await instructor(tx, actor, found.instructorId, 'change');
    const [row] = await tx.select().from(privateAvailabilityWindows).where(eq(privateAvailabilityWindows.id, windowId));
    return row ?? notFound();
  }
  return {
    async read(actor: AvailabilityActor, instructorId: string): Promise<c.PrivateAvailability> {
      return scope(actor.gymId, async tx => {
        await instructor(tx, actor, instructorId, 'read');
        const [profile] = await tx.select({ id: privateInstructors.id, displayName: staffProfiles.displayName, active: privateInstructors.active })
          .from(privateInstructors)
          .innerJoin(staffProfiles, and(eq(staffProfiles.gymId, privateInstructors.gymId), eq(staffProfiles.id, privateInstructors.staffProfileId)))
          .where(eq(privateInstructors.id, instructorId));
        const windows = await tx.select().from(privateAvailabilityWindows).where(eq(privateAvailabilityWindows.instructorId, instructorId))
          .orderBy(asc(privateAvailabilityWindows.weekday), asc(privateAvailabilityWindows.startMinute), asc(privateAvailabilityWindows.id));
        const timeOff = await tx.select().from(privateTimeOff)
          .where(and(eq(privateTimeOff.instructorId, instructorId), gt(privateTimeOff.endsAt, clock.now())))
          .orderBy(asc(privateTimeOff.startsAt), asc(privateTimeOff.id));
        return { instructor: profile ?? notFound(), windows: windows.map(presentWindow), timeOff: timeOff.map(presentTimeOff) };
      });
    },
    async createWindow(actor: AvailabilityActor, instructorId: string, input: c.CreatePrivateWindowRequest) {
      const body = c.createPrivateWindowRequestSchema.parse(input);
      const window = { weekday: body.weekday, startMinute: c.privateWallMinutes(body.startTime), endMinute: c.privateWallMinutes(body.endTime) };
      return scope(actor.gymId, async tx => {
        await instructor(tx, actor, instructorId, 'change');
        if (window.endMinute <= window.startMinute) invalid('The end must be after the start', 'end_before_start');
        await checkOverlap(tx, instructorId, window);
        const [row] = await tx.insert(privateAvailabilityWindows).values({ id: uuidv7(), gymId: actor.gymId, instructorId, ...window,
          createdAt: clock.now() }).returning();
        const result = presentWindow(row!);
        await audit(tx, actor, 'privates.window.created', 'private_availability_window', result.id, undefined, result);
        return result;
      });
    },
    async updateWindow(actor: AvailabilityActor, windowId: string, input: c.UpdatePrivateWindowRequest) {
      const { revision, ...changes } = c.updatePrivateWindowRequestSchema.parse(input);
      return scope(actor.gymId, async tx => {
        const before = await windowRow(tx, actor, windowId);
        const window = { weekday: changes.weekday ?? before.weekday,
          startMinute: changes.startTime === undefined ? before.startMinute : c.privateWallMinutes(changes.startTime),
          endMinute: changes.endTime === undefined ? before.endMinute : c.privateWallMinutes(changes.endTime) };
        const guard = revisionGuard(privateAvailabilityWindows.revision, revision);
        // The revision is checked before the times and the overlap, so a stale edit is a conflict on the row, not about
        // stored times it was never shown or other windows.
        if (before.revision !== revision) throw new RevisionConflictError();
        if (window.endMinute <= window.startMinute) invalid('The end must be after the start', 'end_before_start');
        await checkOverlap(tx, before.instructorId, window, windowId);
        const result = presentWindow(assertRevised(await tx.update(privateAvailabilityWindows).set({ ...window, revision: guard.next })
          .where(and(eq(privateAvailabilityWindows.id, windowId), guard.matches)).returning()));
        await audit(tx, actor, 'privates.window.updated', 'private_availability_window', windowId, presentWindow(before), result);
        return result;
      });
    },
    async deleteWindow(actor: AvailabilityActor, windowId: string, input: c.DeletePrivateAvailabilityRequest) {
      const { revision } = c.deletePrivateAvailabilityRequestSchema.parse(input);
      return scope(actor.gymId, async tx => {
        const before = await windowRow(tx, actor, windowId);
        assertRevised(await tx.delete(privateAvailabilityWindows)
          .where(and(eq(privateAvailabilityWindows.id, windowId), eq(privateAvailabilityWindows.revision, revision))).returning());
        await audit(tx, actor, 'privates.window.deleted', 'private_availability_window', windowId, presentWindow(before));
        return null;
      });
    },
    /**
     * Time off in the gym's timezone: a whole day runs midnight to midnight, so it lasts 23 or 25 hours when clocks
     * change. 400 `end_before_start` when the end's wall time is at or before the start's, `range_skipped` when a
     * skipped hour leaves the range no time (02:00 to 03:00 on the day clocks go forward), and `ended` when it ends at
     * or before now: such time off would never be shown or offered for deletion.
     */
    async createTimeOff(actor: AvailabilityActor, instructorId: string, input: c.CreatePrivateTimeOffRequest, timezone: string) {
      const body = c.createPrivateTimeOffRequestSchema.parse(input);
      const [startsAt, endsAt] = 'wholeDay' in body
        ? [localMidnight(body.date, timezone), localMidnight(addDays(body.date, 1), timezone)]
        : [localInstant(body.date, body.startTime, timezone), localInstant(body.date, body.endTime, timezone)];
      const backwards = !('wholeDay' in body) && c.privateWallMinutes(body.endTime) <= c.privateWallMinutes(body.startTime);
      return scope(actor.gymId, async tx => {
        await instructor(tx, actor, instructorId, 'change');
        if (backwards) invalid('The end must be after the start', 'end_before_start');
        // A start moved forward past a skipped hour that reaches the end: such a range covers no time.
        if (endsAt <= startsAt) invalid('A skipped hour leaves this range no time', 'range_skipped');
        if (endsAt <= clock.now()) invalid('This time off has already ended', 'ended');
        const [row] = await tx.insert(privateTimeOff).values({ id: uuidv7(), gymId: actor.gymId, instructorId, startsAt, endsAt,
          createdAt: clock.now() }).returning();
        const timeOff = presentTimeOff(row!);
        const conflicts = (await tx.select({ id: privateBookings.id }).from(privateBookings).where(and(
          eq(privateBookings.instructorId, instructorId), inArray(privateBookings.status, [...blockingBookingStatuses]),
          lt(privateBookings.startsAt, endsAt), gt(privateBookings.endsAt, startsAt)))
          .orderBy(asc(privateBookings.startsAt), asc(privateBookings.id))).map(booking => booking.id);
        await audit(tx, actor, 'privates.time_off.created', 'private_time_off', timeOff.id, undefined, { ...timeOff, conflicts });
        return { timeOff, conflicts };
      });
    },
    async deleteTimeOff(actor: AvailabilityActor, timeOffId: string, input: c.DeletePrivateAvailabilityRequest) {
      const { revision } = c.deletePrivateAvailabilityRequestSchema.parse(input);
      return scope(actor.gymId, async tx => {
        const [found] = await tx.select({ instructorId: privateTimeOff.instructorId }).from(privateTimeOff).where(eq(privateTimeOff.id, timeOffId));
        if (!found) notFound();
        await instructor(tx, actor, found.instructorId, 'change');
        const before = assertRevised(await tx.delete(privateTimeOff)
          .where(and(eq(privateTimeOff.id, timeOffId), eq(privateTimeOff.revision, revision))).returning());
        await audit(tx, actor, 'privates.time_off.deleted', 'private_time_off', timeOffId, presentTimeOff(before));
        return null;
      });
    },
  };
}
export type AvailabilityService = ReturnType<typeof createAvailabilityService>;
