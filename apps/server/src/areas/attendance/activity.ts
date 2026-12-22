// SPDX-License-Identifier: AGPL-3.0-only
import type { AttendanceActivity } from '@plaingym/shared/contracts';
import { addDays, isCalendarDate, localDate, localMidnight, startOfWeek } from '@plaingym/shared/time';

/** When one member's visits happened, from `since` up to but not including `until`: each visit once, in any order. */
export type VisitTimes = (range: { since: Date; until: Date }) => Promise<readonly Date[]>;

/** The first day of the twelve months that end with `today`: the day after the same date a year earlier. */
export function yearStart(today: string): string {
  const same = `${String(Number(today.slice(0, 4)) - 1).padStart(4, '0')}${today.slice(4)}`;
  // 29 February has no such date a year earlier, so its twelve months start on 1 March.
  return addDays(isCalendarDate(same) ? same : same.slice(0, 8) + '28', 1);
}

/**
 * One member's last twelve months of visits by gym-local day, this week's count (weeks start on Monday) and the streak:
 * how many weeks in a row have a visit. The current week counts once it has a visit, and doesn't break the streak
 * before it ends. A streak that reaches past the twelve months is followed a year at a time, so it is never cut short.
 */
export async function attendanceActivity(read: VisitTimes, { now, timezone }: { now: Date; timezone: string }): Promise<AttendanceActivity> {
  const today = localDate(now, timezone), from = yearStart(today), thisWeek = startOfWeek(today);
  const days = new Map<string, number>(), weeks = new Map<string, number>();
  async function load(first: string, end: string) {
    for (const visit of await read({ since: localMidnight(first, timezone), until: localMidnight(end, timezone) })) {
      const date = localDate(visit, timezone), week = startOfWeek(date);
      days.set(date, (days.get(date) ?? 0) + 1);
      weeks.set(week, (weeks.get(week) ?? 0) + 1);
    }
  }
  // Whole weeks, so a visit just before the twelve months still counts for the streak of the week they start in.
  let loadedFrom = startOfWeek(from);
  await load(loadedFrom, addDays(today, 1));
  const shown = [...days].filter(([date]) => date >= from).sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({ date, count }));
  let streakWeeks = 0;
  for (let week = weeks.has(thisWeek) ? thisWeek : addDays(thisWeek, -7); ; week = addDays(week, -7)) {
    if (week < loadedFrom) {
      const end = loadedFrom;
      loadedFrom = addDays(end, -52 * 7);
      await load(loadedFrom, end);
    }
    if (!weeks.has(week)) break;
    streakWeeks++;
  }
  return { from, to: today, days: shown, total: shown.reduce((sum, day) => sum + day.count, 0), thisWeek: weeks.get(thisWeek) ?? 0, streakWeeks };
}
