// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, count, desc, eq, exists, gte, inArray, isNull, lt, lte, notExists, or } from 'drizzle-orm';
import { assertRevised, attendances, displaySettings, forGym, householdUsers, members, RevisionConflictError, revisionGuard, uuidv7,
  writeAudit, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { defaultLeaderboardStyle, leaderboardStyleSchema, updateLeaderboardSettingsRequestSchema, type LeaderboardSettings }
  from '@plaingym/shared/contracts';
import { addDays, adultAge, latestBirthDateForAge, localDate, localMidnight, localTime, startOfWeek, zonedInstant } from '@plaingym/shared/time';
import type { MutationContext } from '../../core/interfaces/common.js';
import { clock as defaultClock } from '../../core/clock.js';
import { lastInitial } from '../kiosk/checkin.js';

/** The board shows this many members at most. */
export const leaderboardSize = 10;
/** Members with these statuses can appear; cancelled, prospect and visitor members never do. */
export const leaderboardStatuses = ['active', 'trial', 'frozen'] as const;
/** Check-ins recorded at the gym count; imported attendance history doesn't. */
export const leaderboardSources = ['kiosk', 'coach'] as const;

/** One place on the board: only these fields leave the server. */
export interface LeaderboardEntry {
  /** 1-based; members with the same count share a place (1, 2, 2, 4). */
  readonly place: number;
  readonly firstName: string;
  readonly lastInitial: string;
  /** The first letters of the first and last name, which the avatar shows while there is no photo. */
  readonly initials: string;
  /** The week's check-ins so far. */
  readonly count: number;
  /** The check-ins on each gym-local day of the week, Monday to Sunday; days still to come are 0. */
  readonly days: readonly number[];
  /** The member's photo on the board, as a path under the display link; null shows the initials. */
  readonly photo: string | null;
}
/**
 * The gym's own check-ins at the kiosk or by a coach, naming no one: every member counts, hidden and under-18 members
 * included, whatever their status.
 */
export interface LeaderboardTotals {
  /** Per gym-local day, Monday to Sunday: this week up to now (days still to come are 0), and the whole of last week. */
  readonly thisWeek: readonly number[];
  readonly lastWeek: readonly number[];
  /** Last week's check-ins up to the same weekday and gym-local time as now, to set against this week so far. */
  readonly lastWeekToDate: number;
}
export interface Leaderboard {
  /** The gym-local Monday the week started on, and the Sunday it ends on. */
  readonly weekStart: string;
  readonly weekEnd: string;
  /** The week's seven gym-local dates, Monday first, and today's date among them. */
  readonly days: readonly string[];
  readonly today: string;
  readonly entries: readonly LeaderboardEntry[];
  readonly totals: LeaderboardTotals;
}

/** A member's stored photo, which the board may show: it never leaves the server, only the path `photo` makes of it. */
export interface LeaderboardPhotoSource {
  readonly memberId: string;
  readonly photoKey: string;
}
export interface LeaderboardQueryInput {
  readonly includeMinors: boolean;
  readonly now?: Date;
  /**
   * The path the page shows for an entry's photo. Called only for an entry whose member has a photo and opted in;
   * without it every entry shows initials. The caller passes it only while the gym's photo switch is on.
   */
  readonly photo?: (source: LeaderboardPhotoSource) => string;
  /** Reads only the entries: per-day counts and the gym's totals stay 0 (for a photo request, which needs no more). */
  readonly entriesOnly?: boolean;
}

/** A name's first letter, as the board shows a last initial. */
const initial = (name: string) => lastInitial(name);
/** The week's seven dates from its Monday. */
export const weekDays = (weekStart: string): string[] => Array.from({ length: 7 }, (_, index) => addDays(weekStart, index));

/**
 * The instant on `date` at the gym-local wall-clock time `now` shows, so last week's same point stays the same time
 * of day across a daylight-saving change. A time the clocks skipped on `date` moves forward by the gap.
 */
export function sameTimeOn(date: string, now: Date, timezone: string): Date {
  return zonedInstant(date, localTime(now, timezone).time, timezone, { gap: 'shift' })!;
}

/** The latest birth date of an adult on `today` (a gym-local calendar date), by the same rule as waiver guardians. */
export function adultBornOnOrBefore(today: string): string {
  return latestBirthDateForAge(adultAge, today);
}

/** Places for counts sorted from most to fewest: equal counts share the place of the first of them. */
export function placesOf(counts: readonly number[]): number[] {
  return counts.map((value) => counts.indexOf(value) + 1);
}

/** Members the board may name: active, trial or frozen, neither erased nor hidden. */
const listedMember = () => and(inArray(members.status, [...leaderboardStatuses]), isNull(members.anonymizedAt), eq(members.leaderboardHidden, false));
/** The payer logins of a member's household that are linked to the member: they pay for themselves. */
const linkedPayer = (tx: Transaction) => tx.select({ id: householdUsers.id }).from(householdUsers).where(and(eq(householdUsers.gymId, members.gymId),
  eq(householdUsers.householdId, members.householdId), eq(householdUsers.memberId, members.id), eq(householdUsers.scope, 'payer')));

/**
 * The week's check-in leaderboard for one gym, through one `forGym` transaction on the attendance time index. The week
 * runs from Monday 00:00 in the gym's timezone to now; each kiosk or coach check-in counts once. A member counts when
 * their status is active, trial or frozen, they aren't erased or hidden, and, unless the gym includes members under
 * 18, they are an adult on the gym's local date: a birth date decides when set; without one, a member is an adult
 * only when a payer login of their household is linked to them. Each entry also gets its check-ins per gym-local day,
 * and its count is their sum (with `entriesOnly`, the count the members were chosen by); the gym's totals count every
 * check-in, naming no one. Only the first name, initials, counts and, for a member with a photo who opted in, the path
 * `input.photo` makes leave this function.
 */
export function createLeaderboardQuery(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  /** `now` is the request's clock where there is one; the query's own clock otherwise. */
  return async function weeklyLeaderboard(gymId: string, timezone: string, input: LeaderboardQueryInput): Promise<Leaderboard> {
    const now = input.now ?? clock.now(), today = localDate(now, timezone), weekStart = startOfWeek(today);
    const days = weekDays(weekStart), todayIndex = days.indexOf(today), lastWeek = weekDays(addDays(weekStart, -7));
    const from = localMidnight(weekStart, timezone), lastWeekPoint = sameTimeOn(addDays(today, -7), now, timezone);
    const { rows, checkins, totals } = await scope(gymId, async (tx) => {
      const counted = and(eq(attendances.gymId, gymId), inArray(attendances.source, [...leaderboardSources]));
      const adult = or(lte(members.dateOfBirth, adultBornOnOrBefore(today)), and(isNull(members.dateOfBirth), exists(linkedPayer(tx))));
      const listed = listedMember();
      // Count the week's check-ins per member first, so the member rules run once per member, not per check-in.
      const week = tx.select({ memberId: attendances.memberId, count: count(attendances.id).as('checkins') }).from(attendances)
        .where(and(counted, gte(attendances.occurredAt, from), lte(attendances.occurredAt, now)))
        .groupBy(attendances.memberId).as('week');
      const rows = await tx.select({ id: members.id, firstName: members.firstName, lastName: members.lastName, count: week.count,
        photoKey: members.photoKey, showPhoto: members.leaderboardPhoto })
        .from(week)
        .innerJoin(members, and(eq(members.gymId, gymId), eq(members.id, week.memberId)))
        .where(and(listed, input.includeMinors ? undefined : adult))
        .orderBy(desc(week.count), asc(members.firstName), asc(members.lastName), asc(members.id))
        .limit(leaderboardSize);
      if (input.entriesOnly) return { rows, checkins: [], totals: { thisWeek: days.map(() => 0), lastWeek: days.map(() => 0), lastWeekToDate: 0 } };
      /** The gym's check-ins from `start` up to `end`, and at `end` itself when `through`. */
      const between = (start: Date, end: Date, through = false) => tx.$count(attendances,
        and(counted, gte(attendances.occurredAt, start), through ? lte(attendances.occurredAt, end) : lt(attendances.occurredAt, end)));
      const day = (date: string) => between(localMidnight(date, timezone), localMidnight(addDays(date, 1), timezone));
      const [checkins, thisWeek, lastWeekDays, lastWeekToDate] = await Promise.all([
        // The entries' own check-ins, at most the top ten's week, to split by gym-local day, listed by their member's name.
        // The board prints the names this read lists them by, so it applies the member's own rules again.
        rows.length === 0 ? [] : tx.select({ memberId: attendances.memberId, occurredAt: attendances.occurredAt,
          firstName: members.firstName, lastName: members.lastName }).from(attendances)
          .innerJoin(members, and(eq(members.gymId, gymId), eq(members.id, attendances.memberId)))
          .where(and(listed, input.includeMinors ? undefined : adult, counted, gte(attendances.occurredAt, from),
            lte(attendances.occurredAt, now), inArray(attendances.memberId, rows.map((row) => row.id))))
          .orderBy(asc(members.firstName), asc(members.lastName), asc(members.id)),
        Promise.all(days.map((date, index) => index < todayIndex ? day(date)
          : index === todayIndex ? between(localMidnight(date, timezone), now, true) : 0)),
        Promise.all(lastWeek.map(day)),
        between(localMidnight(lastWeek[0]!, timezone), lastWeekPoint, true),
      ]);
      return { rows, checkins, totals: { thisWeek, lastWeek: lastWeekDays, lastWeekToDate } };
    });
    const perDay = new Map(rows.map((row) => [row.id, days.map(() => 0)]));
    for (const checkin of checkins) {
      const counts = perDay.get(checkin.memberId), index = days.indexOf(localDate(checkin.occurredAt, timezone));
      if (counts && index >= 0) counts[index]! += 1;
    }
    // A check-in can be recorded or undone between the two reads, so each count is the sum of the days from the second
    // one, and the order and places follow it. The check-ins come listed by name and the sort is stable, so equal
    // counts stay by name, as that read has it. A member with no check-in left, or whom the member rules no longer list
    // by then, drops off.
    const byId = new Map(rows.map((row) => [row.id, row]));
    const ranked = input.entriesOnly ? rows : [...new Map(checkins.map((checkin) => [checkin.memberId, checkin])).values()]
      .map(({ memberId, firstName, lastName }) => ({ ...byId.get(memberId)!, firstName, lastName,
        count: perDay.get(memberId)!.reduce((sum, value) => sum + value, 0) }))
      .sort((a, b) => b.count - a.count);
    const places = placesOf(ranked.map((row) => row.count));
    const photo = (row: typeof rows[number]) =>
      input.photo && row.showPhoto && row.photoKey ? input.photo({ memberId: row.id, photoKey: row.photoKey }) : null;
    return {
      weekStart, weekEnd: days[6]!, days, today, totals,
      entries: ranked.map((row, index) => ({ place: places[index]!, firstName: row.firstName, lastInitial: lastInitial(row.lastName),
        initials: initial(row.firstName) + initial(row.lastName), count: row.count, days: perDay.get(row.id)!, photo: photo(row) })),
    };
  };
}
export type WeeklyLeaderboard = ReturnType<typeof createLeaderboardQuery>;

type SettingsRow = typeof displaySettings.$inferSelect;
type Stored = Pick<SettingsRow, 'leaderboardEnabled' | 'leaderboardIncludeMinors' | 'leaderboardStyle' | 'leaderboardPhotos' | 'revision'>;
/**
 * A gym without a settings row reads the columns' defaults: off, adults only, Podium, photos on. A style this version
 * doesn't know (saved by a later one, before a rollback) reads as the default, so the board still draws.
 */
const present = (row: Stored | undefined): LeaderboardSettings => ({
  enabled: row?.leaderboardEnabled ?? false, includeMinors: row?.leaderboardIncludeMinors ?? false,
  style: leaderboardStyleSchema.safeParse(row?.leaderboardStyle).data ?? defaultLeaderboardStyle, showPhotos: row?.leaderboardPhotos ?? true,
  revision: row?.revision ?? 0,
});
const audited = (settings: Omit<LeaderboardSettings, 'revision'>) =>
  ({ enabled: settings.enabled, includeMinors: settings.includeMinors, style: settings.style, showPhotos: settings.showPhotos });
const same = (a: Omit<LeaderboardSettings, 'revision'>, b: Omit<LeaderboardSettings, 'revision'>) =>
  JSON.stringify(audited(a)) === JSON.stringify(audited(b));

/**
 * The leaderboard's settings in the gym's display settings row: on or off (off until a manager turns it on), whether
 * members under 18 show, the board's style and whether member photos show. They share the row's revision with the
 * display link; a change is audited.
 */
export function createLeaderboardSettingsService(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return {
    async read(gymId: string): Promise<LeaderboardSettings> {
      return present(await scope(gymId, async (tx) => (await tx.select().from(displaySettings).where(eq(displaySettings.gymId, gymId)))[0]));
    },
    /**
     * Members the board could name but leaves out while members under 18 aren't included, only because they have no birth
     * date and no payer login linked to them. The settings show it; the page never needs it, so `read` leaves it out.
     */
    async undatedMembers(gymId: string): Promise<number> {
      return scope(gymId, (tx) => tx.$count(members,
        and(eq(members.gymId, gymId), listedMember(), isNull(members.dateOfBirth), notExists(linkedPayer(tx)))));
    },
    async update(context: MutationContext, input: unknown): Promise<LeaderboardSettings> {
      const { revision, ...request } = updateLeaderboardSettingsRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
        const now = clock.now();
        const [before] = await tx.select().from(displaySettings).where(eq(displaySettings.gymId, context.gymId)).for('update');
        if ((before?.revision ?? 0) !== revision) throw new RevisionConflictError();
        const previous = present(before);
        const wanted = { enabled: request.enabled, includeMinors: request.includeMinors, style: request.style ?? previous.style,
          showPhotos: request.showPhotos ?? previous.showPhotos };
        if (same(previous, wanted)) return previous;
        const values = { leaderboardEnabled: wanted.enabled, leaderboardIncludeMinors: wanted.includeMinors, leaderboardStyle: wanted.style,
          leaderboardPhotos: wanted.showPhotos };
        let after: SettingsRow;
        if (!before) {
          const [row] = await tx.insert(displaySettings).values({ id: uuidv7(now.getTime()), gymId: context.gymId, createdAt: now, ...values })
            .onConflictDoNothing().returning();
          if (!row) throw new RevisionConflictError();
          after = row;
        } else {
          const guard = revisionGuard(displaySettings.revision, revision);
          after = assertRevised(await tx.update(displaySettings).set({ ...values, revision: guard.next })
            .where(and(eq(displaySettings.gymId, context.gymId), guard.matches)).returning());
        }
        const next = present(after);
        await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
          ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
          action: 'display.leaderboard.updated', targetType: 'display_settings', targetId: after.id,
          before: audited(previous), after: audited(next), occurredAt: now });
        return next;
      });
    },
  };
}
export type LeaderboardSettingsService = ReturnType<typeof createLeaderboardSettingsService>;
