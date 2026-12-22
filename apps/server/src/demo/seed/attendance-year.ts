// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, min } from 'drizzle-orm';
import { attendances, forGym, uuidv7, writeAudit } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { addDays, localDate, localMidnight, startOfWeek, zonedInstant } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../core/clock.js';
import { yearStart } from '../../areas/attendance/activity.js';
import { createMembersService } from '../../areas/members/members.js';
import { classPrograms, flavourOf } from './flavours/index.js';
import type { DemoTrack } from './flavours/types.js';
import { hash, matProfiles } from './mat.js';
import { findDemoMembers } from './members.js';
import { findStudent } from './portal.js';
import type { SeedStep } from './index.js';

const attendanceYearSeeded = 'demo.attendance_year_seeded';
/** A member trains at most this often a week in the older history. */
const mostPerWeek = 4;
interface YearProfile {
  readonly track: DemoTrack; readonly perWeek: number; readonly openMat?: boolean;
  /** Their other visits are the current week's alone, so the history runs up to its Monday. */
  readonly untilThisWeek?: boolean;
}
/** The adults who only fill the weekly leaderboard; the displays seed records their current week. */
const leaderboardProfiles: Readonly<Record<string, YearProfile>> = {
  'Rosa Delgado': { track: 'adult', perWeek: 2, untilThisWeek: true },
  'Jonas Weber': { track: 'adult', perWeek: 2, untilThisWeek: true },
  'Maya Lindqvist': { track: 'adult', perWeek: 2, untilThisWeek: true },
};
/** The one-click student trains about as often as the portal seed has them train now. */
const studentProfile: YearProfile = { track: 'adult', perWeek: 3 };

/**
 * A year of older visits, so a member's attendance reads as one who has trained here a while. They come before the visits
 * the mat and portal seeds record in real classes, as history imported from an earlier system: they belong to no class or
 * program, so they count toward no promotion, credit or display milestone. They are written together, as an import writes
 * them, with one audit row. Runs after the steps that record the classes.
 */
export function attendanceYearSeed(options: { scope?: typeof forGym; clock?: Clock } = {}): SeedStep {
  const scope = options.scope ?? forGym;
  return { id: 'attendance-year', kind: 'flavour', async run(context) {
    const flavour = flavourOf(context), gymId = context.gymId, timezone = context.timezone;
    const now = (options.clock ?? defaultClock).now(), today = localDate(now, timezone);
    const people = createMembersService({ scope, clock: { now: () => new Date(now) } });
    const members = await findDemoMembers(people, gymId), student = await findStudent(scope, people, gymId);
    const roster = Object.entries({ ...matProfiles, ...leaderboardProfiles }).flatMap(([name, profile]: [string, YearProfile]) => {
      const member = members.get(name);
      return member && profile.perWeek ? [{ name, profile, memberId: member.id, joined: Date.parse(member.createdAt) }] : [];
    });
    // The student's account is as new as the sandbox, though their promotions go back most of a year.
    if (student) roster.push({ name: 'student', profile: studentProfile, memberId: student.member.id, joined: 0 });
    if (!roster.length) return;

    // Whole weeks from the first Monday of the last twelve months; each week's choice depends on its own dates alone.
    const start = yearStart(today), monday = startOfWeek(start) === start ? start : addDays(startOfWeek(start), 7);
    await scope(gymId, async (tx) => {
      // The history ends where the recorded classes begin, whenever this step runs again.
      const first = new Map((await tx.select({ memberId: attendances.memberId, at: min(attendances.occurredAt) }).from(attendances)
        .where(and(eq(attendances.gymId, gymId), inArray(attendances.memberId, roster.map((row) => row.memberId)),
          inArray(attendances.source, ['kiosk', 'coach']))).groupBy(attendances.memberId)).map((row) => [row.memberId, row.at!.getTime()]));
      const visits = roster.flatMap(({ name, profile, memberId, joined }) => {
        const classes = Math.min(first.get(memberId) ?? Infinity, now.getTime());
        const until = profile.untilThisWeek ? localMidnight(startOfWeek(localDate(new Date(classes), timezone)), timezone).getTime() : classes;
        const slots = flavour.templates.filter((item) => item.track === profile.track && (profile.openMat || classPrograms(flavour, item).length))
          .flatMap((item) => item.weekdays.map((day) => ({ name: item.name, time: item.time, day })));
        const times: number[] = [];
        for (let week = monday; week <= today; week = addDays(week, 7)) {
          // Now and then someone is away for a week.
          if (hash(name + week) % 11 === 0) continue;
          const count = Math.max(1, Math.min(profile.perWeek, mostPerWeek) - hash(week + name) % 2);
          times.push(...slots.map((slot) => {
            const date = addDays(week, (slot.day + 6) % 7), seed = hash(name + date + slot.time + slot.name);
            return { seed, starts: zonedInstant(date, slot.time, timezone, { gap: 'shift' })!.getTime() };
          }).sort((a, b) => a.seed - b.seed).slice(0, count).map(({ seed, starts }) => starts - seed % 600_000));
        }
        return times.filter((time) => time >= joined && time < until).map((time) => ({ id: uuidv7(now.getTime()), gymId, memberId, sessionId: null,
          programId: null, occurredAt: new Date(time), source: 'import', sourceKey: `demo-year:${memberId}:${time}`, createdAt: now }));
      });
      if (!visits.length) return;
      // A visit's key is its member and time, so running again adds only what is missing.
      const added = await tx.insert(attendances).values(visits)
        .onConflictDoNothing({ target: [attendances.gymId, attendances.sourceKey] }).returning({ id: attendances.id });
      if (added.length) await writeAudit(tx, { gymId, actorKind: 'system', action: attendanceYearSeeded, targetType: 'gym', targetId: gymId,
        after: { visits: added.length }, occurredAt: now });
    });
  } };
}
