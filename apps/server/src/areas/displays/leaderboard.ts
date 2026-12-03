// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, count, desc, eq, exists, gte, inArray, isNull, lte, ne, notExists, or } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Self-join alias of members for a correlated "household's only member" check; no raw SQL.
import { alias } from 'drizzle-orm/pg-core';
import { assertRevised, attendances, displaySettings, forGym, householdUsers, members, RevisionConflictError, revisionGuard, uuidv7,
  writeAudit } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { updateLeaderboardSettingsRequestSchema, type LeaderboardSettings } from '@plaingym/shared/contracts';
import { addDays, localDate, localMidnight, startOfWeek } from '@plaingym/shared/time';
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
  readonly count: number;
}
export interface Leaderboard {
  /** The gym-local Monday the week started on, and the Sunday it ends on. */
  readonly weekStart: string;
  readonly weekEnd: string;
  readonly entries: readonly LeaderboardEntry[];
}

/**
 * The latest birth date of someone who is 18 on `today` (a gym-local calendar date), by the waiver's rule: the
 * birthday has come this year. In a year without 29 February the cutoff for that day is 28 February.
 */
export function adultBornOnOrBefore(today: string): string {
  const year = Number(today.slice(0, 4)) - 18, monthDay = today.slice(5);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return String(year).padStart(4, '0') + '-' + (monthDay === '02-29' && !leap ? '02-28' : monthDay);
}

/** Places for counts sorted from most to fewest: equal counts share the place of the first of them. */
export function placesOf(counts: readonly number[]): number[] {
  return counts.map((value) => counts.indexOf(value) + 1);
}

/**
 * The week's check-in leaderboard for one gym, in one query through `forGym` on the attendance time index. The week
 * runs from Monday 00:00 in the gym's timezone to now; each kiosk or coach check-in counts once. A member counts when
 * their status is active, trial or frozen, they aren't erased or hidden, and, unless the gym includes members under
 * 18, they are an adult on the gym's local date: a birth date decides when set; without one, a member is an adult
 * only when a payer login of their household is linked to them, or they are their household's only member. Only the
 * first name, last initial and count leave this function.
 */
export function createLeaderboardQuery(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  /** `now` is the request's clock where there is one; the query's own clock otherwise. */
  return async function weeklyLeaderboard(gymId: string, timezone: string, input: { includeMinors: boolean; now?: Date }): Promise<Leaderboard> {
    const now = input.now ?? clock.now(), today = localDate(now, timezone), weekStart = startOfWeek(today);
    const from = localMidnight(weekStart, timezone);
    const rows = await scope(gymId, (tx) => {
      const housemate = alias(members, 'housemate');
      const linkedPayer = tx.select({ id: householdUsers.id }).from(householdUsers).where(and(eq(householdUsers.gymId, members.gymId),
        eq(householdUsers.householdId, members.householdId), eq(householdUsers.memberId, members.id), eq(householdUsers.scope, 'payer')));
      const otherMember = tx.select({ id: housemate.id }).from(housemate).where(and(eq(housemate.gymId, members.gymId),
        eq(housemate.householdId, members.householdId), ne(housemate.id, members.id), isNull(housemate.anonymizedAt)));
      const adult = or(lte(members.dateOfBirth, adultBornOnOrBefore(today)),
        and(isNull(members.dateOfBirth), or(exists(linkedPayer), notExists(otherMember))));
      // Count the week's check-ins per member first, so the member rules run once per member, not per check-in.
      const week = tx.select({ memberId: attendances.memberId, count: count(attendances.id).as('checkins') }).from(attendances)
        .where(and(eq(attendances.gymId, gymId), gte(attendances.occurredAt, from), lte(attendances.occurredAt, now),
          inArray(attendances.source, [...leaderboardSources])))
        .groupBy(attendances.memberId).as('week');
      return tx.select({ firstName: members.firstName, lastName: members.lastName, count: week.count })
        .from(week)
        .innerJoin(members, and(eq(members.gymId, gymId), eq(members.id, week.memberId)))
        .where(and(inArray(members.status, [...leaderboardStatuses]), isNull(members.anonymizedAt), eq(members.leaderboardHidden, false),
          input.includeMinors ? undefined : adult))
        .orderBy(desc(week.count), asc(members.firstName), asc(members.lastName), asc(members.id))
        .limit(leaderboardSize);
    });
    const places = placesOf(rows.map((row) => row.count));
    return {
      weekStart, weekEnd: addDays(weekStart, 6),
      entries: rows.map((row, index) => ({ place: places[index]!, firstName: row.firstName, lastInitial: lastInitial(row.lastName), count: row.count })),
    };
  };
}
export type WeeklyLeaderboard = ReturnType<typeof createLeaderboardQuery>;

type SettingsRow = typeof displaySettings.$inferSelect;
const present = (row: Pick<SettingsRow, 'leaderboardEnabled' | 'leaderboardIncludeMinors' | 'revision'> | undefined): LeaderboardSettings =>
  ({ enabled: row?.leaderboardEnabled ?? false, includeMinors: row?.leaderboardIncludeMinors ?? false, revision: row?.revision ?? 0 });
const audited = (settings: LeaderboardSettings) => ({ enabled: settings.enabled, includeMinors: settings.includeMinors });

/**
 * The leaderboard's switches in the gym's display settings row: on or off (off until a manager turns it on) and
 * whether members under 18 show. They share the row's revision with the display link; a change is audited.
 */
export function createLeaderboardSettingsService(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return {
    async read(gymId: string): Promise<LeaderboardSettings> {
      return present(await scope(gymId, async (tx) => (await tx.select().from(displaySettings).where(eq(displaySettings.gymId, gymId)))[0]));
    },
    async update(context: MutationContext, input: unknown): Promise<LeaderboardSettings> {
      const { enabled, includeMinors, revision } = updateLeaderboardSettingsRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
        const now = clock.now();
        const [before] = await tx.select().from(displaySettings).where(eq(displaySettings.gymId, context.gymId)).for('update');
        if ((before?.revision ?? 0) !== revision) throw new RevisionConflictError();
        const previous = present(before);
        if (previous.enabled === enabled && previous.includeMinors === includeMinors) return previous;
        const values = { leaderboardEnabled: enabled, leaderboardIncludeMinors: includeMinors };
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
