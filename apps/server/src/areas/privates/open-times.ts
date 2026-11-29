// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, gt, inArray, lt } from 'drizzle-orm';
import {
  classSessions, privateAvailabilityWindows, privateBookings, privateInstructorRates, privateInstructors, privateLessonTypes,
  privateTimeOff, staffProfiles, type Transaction,
} from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { addDays, isCalendarDate, localMidnight, weekday, zonedInstant } from '@plaingym/shared/time';
import { notFound } from '../../core/interfaces/common.js';
import type { PrivateLessonRules } from '../settings/private-lessons.js';

const minuteMs = 60_000, hourMs = 60 * minuteMs, dayMs = 24 * hourMs;
/** The widest range one call reads: `to` is at most this many days after `from`. */
export const openTimesMaxDays = 31;
/** A held private still holds its time after its hold expires, until the job releases it. */
export const blockingBookingStatuses = ['held', 'confirmed'] as const;

export interface OpenTimesInput {
  readonly gymId: string;
  readonly lessonTypeId: string;
  /** Local calendar dates in the gym's timezone, inclusive. */
  readonly from: string;
  readonly to: string;
  readonly now: Date;
  readonly rules: PrivateLessonRules;
  readonly instructorId?: string | undefined;
  /** Staff may book inside the notice and beyond the booking window. */
  readonly skipNotice?: boolean | undefined;
}
export interface OpenTimeInstructor {
  readonly instructorId: string;
  readonly displayName: string;
  readonly amountCents: number;
  readonly currency: string;
}
export interface OpenTime { readonly startsAt: Date; readonly instructors: readonly OpenTimeInstructor[] }

const wallTime = (minute: number) => String(Math.floor(minute / 60)).padStart(2, '0') + ':' + String(minute % 60).padStart(2, '0');
const overlaps = (a: { startsAt: Date; endsAt: Date }, startsAt: Date, endsAt: Date) => a.startsAt < endsAt && a.endsAt > startsAt;

/**
 * The starts a lesson type can be booked at, each with the instructors free then, read in the caller's transaction.
 * A start is offered for an active instructor with a rate for the active type, on a weekly window of its weekday,
 * at the window's start plus a whole number of steps, when the whole lesson fits before the window ends (by elapsed
 * time, so it also fits on the day clocks change), and when it overlaps none of the instructor's held or confirmed
 * privates, time off, or scheduled class sessions they coach. A wall time the clocks skip is not offered; a repeated
 * one is its earlier instant. Times outside the notice and booking window are left out unless `skipNotice` is set.
 * An unavailable time is only ever absent: nothing says why.
 */
export async function listOpenTimes(tx: Transaction, input: OpenTimesInput): Promise<OpenTime[]> {
  if (!isCalendarDate(input.from) || !isCalendarDate(input.to) || input.to < input.from || addDays(input.from, openTimesMaxDays) < input.to)
    throw new AppError('invalid_request', `Choose dates at most ${openTimesMaxDays} days apart`);
  const [type] = await tx.select({ id: privateLessonTypes.id, durationMinutes: privateLessonTypes.durationMinutes,
    currency: privateLessonTypes.currency, active: privateLessonTypes.active })
    .from(privateLessonTypes).where(eq(privateLessonTypes.id, input.lessonTypeId));
  if (!type) notFound();
  if (!type.active) return [];
  const instructors = (await tx.select({ instructorId: privateInstructors.id, staffProfileId: privateInstructors.staffProfileId,
    displayName: staffProfiles.displayName, amountCents: privateInstructorRates.amountCents })
    .from(privateInstructors)
    .innerJoin(privateInstructorRates, and(eq(privateInstructorRates.gymId, privateInstructors.gymId),
      eq(privateInstructorRates.instructorId, privateInstructors.id), eq(privateInstructorRates.lessonTypeId, type.id)))
    .innerJoin(staffProfiles, and(eq(staffProfiles.gymId, privateInstructors.gymId), eq(staffProfiles.id, privateInstructors.staffProfileId)))
    .where(and(eq(privateInstructors.active, true), input.instructorId ? eq(privateInstructors.id, input.instructorId) : undefined)))
    .map(row => ({ ...row, currency: type.currency }));
  if (!instructors.length) return [];
  const ids = instructors.map(row => row.instructorId);
  const windows = await tx.select().from(privateAvailabilityWindows).where(inArray(privateAvailabilityWindows.instructorId, ids));
  const { timezone, stepMinutes } = input.rules, durationMs = type.durationMinutes * minuteMs;
  const earliest = input.skipNotice ? null : input.now.getTime() + input.rules.minNoticeHours * hourMs;
  const latest = input.skipNotice ? null : input.now.getTime() + input.rules.windowDays * dayMs;
  const candidates: { instructorId: string; startsAt: Date; endsAt: Date }[] = [], seen = new Set<string>();
  for (let date = input.from; date <= input.to; date = addDays(date, 1)) {
    const day = weekday(date);
    for (const window of windows) {
      if (window.weekday !== day) continue;
      const windowEnd = window.endMinute === 1440 ? localMidnight(addDays(date, 1), timezone)
        : zonedInstant(date, wallTime(window.endMinute), timezone, { gap: 'shift' })!;
      for (let minute = window.startMinute; minute < window.endMinute; minute += stepMinutes) {
        const startsAt = zonedInstant(date, wallTime(minute), timezone, { gap: 'skip' });
        if (!startsAt) continue;
        const endsAt = new Date(startsAt.getTime() + durationMs);
        if (endsAt > windowEnd) continue;
        if (earliest !== null && startsAt.getTime() < earliest) continue;
        if (latest !== null && startsAt.getTime() > latest) continue;
        const key = window.instructorId + '@' + startsAt.getTime();
        if (seen.has(key)) continue;
        seen.add(key);
        candidates.push({ instructorId: window.instructorId, startsAt, endsAt });
      }
    }
  }
  if (!candidates.length) return [];
  // A loop, not Math.min(...), so a month of 15-minute starts for many instructors can't overflow the argument list.
  let first = Infinity, last = -Infinity;
  for (const row of candidates) {
    first = Math.min(first, row.startsAt.getTime());
    last = Math.max(last, row.endsAt.getTime());
  }
  const from = new Date(first), to = new Date(last);
  const blocks = new Map<string, { startsAt: Date; endsAt: Date }[]>();
  const block = (instructorId: string, row: { startsAt: Date; endsAt: Date }) => {
    blocks.set(instructorId, [...blocks.get(instructorId) ?? [], row]);
  };
  for (const row of await tx.select({ instructorId: privateBookings.instructorId, startsAt: privateBookings.startsAt, endsAt: privateBookings.endsAt })
    .from(privateBookings).where(and(inArray(privateBookings.instructorId, ids), inArray(privateBookings.status, [...blockingBookingStatuses]),
      lt(privateBookings.startsAt, to), gt(privateBookings.endsAt, from)))) block(row.instructorId, row);
  for (const row of await tx.select({ instructorId: privateTimeOff.instructorId, startsAt: privateTimeOff.startsAt, endsAt: privateTimeOff.endsAt })
    .from(privateTimeOff).where(and(inArray(privateTimeOff.instructorId, ids), lt(privateTimeOff.startsAt, to), gt(privateTimeOff.endsAt, from))))
    block(row.instructorId, row);
  const byProfile = new Map(instructors.map(row => [row.staffProfileId, row.instructorId]));
  for (const row of await tx.select({ coachId: classSessions.coachId, startsAt: classSessions.startsAt, endsAt: classSessions.endsAt })
    .from(classSessions).where(and(inArray(classSessions.coachId, [...byProfile.keys()]), eq(classSessions.status, 'scheduled'),
      lt(classSessions.startsAt, to), gt(classSessions.endsAt, from))))
    block(byProfile.get(row.coachId!)!, row);
  const byStart = new Map<number, OpenTimeInstructor[]>();
  const details = new Map(instructors.map(row => [row.instructorId, row]));
  for (const candidate of candidates) {
    if (blocks.get(candidate.instructorId)?.some(row => overlaps(row, candidate.startsAt, candidate.endsAt))) continue;
    const { instructorId, displayName, amountCents, currency } = details.get(candidate.instructorId)!;
    const key = candidate.startsAt.getTime();
    byStart.set(key, [...byStart.get(key) ?? [], { instructorId, displayName, amountCents, currency }]);
  }
  return [...byStart.entries()].sort(([a], [b]) => a - b).map(([time, list]) => ({ startsAt: new Date(time),
    instructors: list.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.instructorId.localeCompare(b.instructorId)) }));
}
