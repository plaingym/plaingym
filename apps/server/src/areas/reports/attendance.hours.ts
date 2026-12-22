// SPDX-License-Identifier: AGPL-3.0-only
import { forGym } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { reportRangeQuerySchema, type AttendanceHoursReportResponse, type ReportRangeQuery } from '@plaingym/shared/contracts';
import { addDays, localDate, localMidnight, localTime, weekday } from '@plaingym/shared/time';
import { attendanceByQuarterHour } from './attendance.hours.query.js';
import { reportBuckets, type ReportContext } from './range.js';
import { createContextTranslator } from '../../core/language.js';

const t = createContextTranslator();

/** The day the gym's week starts on (0 Sunday to 6 Saturday), by its country's custom; Monday for a gym with none. */
export function weekStartsOn(region: string | null | undefined): number {
  if (!region) return 1;
  // Newer engines have the method, older ones the property; TypeScript's library names neither.
  const locale = new Intl.Locale('und', { region }) as Intl.Locale & { getWeekInfo?(): { firstDay: number }; weekInfo?: { firstDay: number } };
  // `Intl` numbers Monday 1 to Sunday 7.
  return ((locale.getWeekInfo?.() ?? locale.weekInfo)?.firstDay ?? 1) % 7;
}

export function createAttendanceHoursReportService(scope: typeof forGym = forGym) {
  return {
    async get(context: ReportContext, input: ReportRangeQuery): Promise<AttendanceHoursReportResponse> {
      const parsed = reportRangeQuerySchema.safeParse(input);
      if (!parsed.success) throw new AppError('invalid_request', t('reports/errors:attendance'));
      const query = parsed.data, months = reportBuckets(query, context), first = months[0]!, last = months.at(-1)!;
      // The same instants the attendance report counts between, so the two totals agree.
      const rows = await scope(context.gymId, tx => attendanceByQuarterHour(tx, context.gymId, first.startsAt, last.endsAt));
      const counts = new Map<number, number>();
      let checkIns = 0, withoutTime = 0;
      for (const row of rows) {
        if (row.start === null) continue;
        const instant = new Date(row.start * 1000), local = localTime(instant, context.timezone);
        checkIns += row.checkIns!;
        // An import stores a date without a time at the start of that local day, which a clock change can move to 01:00.
        const dateOnly = row.importedAtStart && localMidnight(local.date, context.timezone).getTime() === instant.getTime()
          ? row.importedAtStart : 0;
        withoutTime += dateOnly;
        const timed = row.checkIns! - dateOnly;
        if (!timed) continue;
        const slot = weekday(local.date) * 24 + Number(local.time.slice(0, 2));
        counts.set(slot, (counts.get(slot) ?? 0) + timed);
      }
      // An average divides by the days that have come: the current month's later days aren't quiet ones yet, and
      // neither are the days before the gym's first check-in.
      const tomorrow = addDays(localDate(context.clock.now(), context.timezone), 1);
      const end = last.endDate < tomorrow ? last.endDate : tomorrow;
      const firstVisit = rows[0]?.firstVisit ?? null;
      const firstDate = firstVisit === null ? first.startDate : localDate(new Date(firstVisit * 1000), context.timezone);
      const averageFrom = firstDate > first.startDate ? firstDate : first.startDate;
      const weekdayCounts = [0, 0, 0, 0, 0, 0, 0];
      for (let date = averageFrom; date < end; date = addDays(date, 1)) weekdayCounts[weekday(date)]!++;
      const hours = [...counts].sort(([a], [b]) => a - b)
        .map(([slot, count]) => ({ weekday: Math.floor(slot / 24), hour: slot % 24, checkIns: count }));
      return { data: { ...query, timezone: context.timezone, weekStartsOn: weekStartsOn(context.region), averageFrom,
        weekdayCounts, checkIns, withoutTime, hours } };
    },
  };
}
