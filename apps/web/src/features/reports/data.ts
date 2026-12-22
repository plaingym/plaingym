// SPDX-License-Identifier: AGPL-3.0-only
import { minorUnitsToInput } from '@plaingym/shared/money';
import { localDate } from '@plaingym/shared/time';
import type { AttendanceHoursReportResponse, AttendanceReportResponse, CoachingReportResponse, MembersReportResponse, RevenueReportResponse, ReportRangeQuery, ReportBucket } from '@plaingym/shared/contracts';
import type { HeatmapColumn, HeatmapLevel } from '../../components/heatmap.js';
import { displayLocale, t } from '../../lib/i18n.js';
import { wallTimeLabel } from '../../lib/instant.js';

export const text = (key: string, values?: Record<string, string | number>) => t('reports/screens:' + key, values);
/**
 * Date and month cells keep ISO text (`YYYY-MM-DD`, `YYYY-MM`) for CSV; the table shows readable labels. Money cells keep
 * plain decimal text for CSV; the table shows them as amounts, from `money.values` (minor units, by row, in the order of
 * `money.columns`). Percentage cells keep `en-US` text for CSV (a dot decimal, such as `30.00%`); the table writes them in
 * the page's display locale, from `percents.values` (ratios, by row, in the order of `percents.columns`; null leaves the
 * cell's own text).
 */
export interface ReportTable {
  columns: string[]; rows: string[][]; textColumns?: number[]; countColumns?: number[]; dateColumns?: number[]; monthColumns?: number[];
  money?: { currency: string; columns: number[]; values: number[][] };
  percents?: { columns: number[]; values: (number | null)[][] };
}
export function defaultRange(timezone: string, now = new Date()): ReportRangeQuery {
  const to = localDate(now, timezone).slice(0, 7);
  const month = Number(to.slice(0, 4)) * 12 + Number(to.slice(5)) - 1 - 11;
  return { from: `${Math.floor(month / 12).toString().padStart(4, '0')}-${(month % 12 + 1).toString().padStart(2, '0')}`, to };
}
/** A ratio as a percentage with two decimals. */
export const percentLabel = (ratio: number, locale: string, useGrouping = true) =>
  new Intl.NumberFormat(locale, { style: 'percent', minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping }).format(ratio);
const periodColumns = () => [text('start'), text('end'), text('periodStatus')];
/** Find count cells by stable column keys, independent of column order or labels. */
export const countColumns = (columns: readonly string[], counts: readonly string[]) =>
  columns.flatMap((key, index) => counts.includes(key) ? [index] : []);
const memberCounts = ['activeAtStart', 'new', 'imported', 'cancelled', 'netChange', 'activeAtEnd', 'frozenAtEnd'] as const;
const attendanceCounts = ['checkIns', 'uniqueMembers'] as const;
const currentPeriod = (buckets: readonly ReportBucket[]) => buckets.find(bucket => bucket.inProgress)?.startDate;
const period = (bucket: ReportBucket, current: string | undefined) => {
  const status = bucket.inProgress ? 'inProgress' : current && bucket.startDate > current ? 'upcoming' : bucket.partial ? 'partial' : 'complete';
  return [bucket.startDate, bucket.endDate, text(bucket.partial && (status === 'inProgress' || status === 'upcoming') ? status + 'Partial' : status)];
};
/**
 * A monthly report's table as the screen shows it: one Month column, as in the coaching report, in place of the two
 * dates that start a period's row. The CSV keeps both dates.
 */
export function monthlyTable(table: ReportTable): ReportTable {
  const shift = (columns: readonly number[]) => columns.map(column => column - 1);
  return {
    columns: [text('monthColumn'), ...table.columns.slice(2)],
    rows: table.rows.map(row => [row[0]!.slice(0, 7), ...row.slice(2)]),
    monthColumns: [0],
    ...(table.textColumns ? { textColumns: shift(table.textColumns) } : {}),
    ...(table.countColumns ? { countColumns: shift(table.countColumns) } : {}),
    ...(table.money ? { money: { ...table.money, columns: shift(table.money.columns) } } : {}),
    ...(table.percents ? { percents: { ...table.percents, columns: shift(table.percents.columns) } } : {}),
  };
}
export function membersTable(data: MembersReportResponse['data']): ReportTable {
  const current = currentPeriod(data.buckets);
  const keys = ['start', 'end', 'periodStatus', ...memberCounts, 'churn'];
  const churn = data.buckets.map(bucket => bucket.churn ? bucket.churn.numerator / bucket.churn.denominator : null);
  return { dateColumns: [0, 1], columns: keys.map(key => text(key)), countColumns: countColumns(keys, memberCounts),
    percents: { columns: [keys.indexOf('churn')], values: churn.map(ratio => [ratio]) },
    rows: data.buckets.map((bucket, index) => {
      const ratio = churn[index] ?? null;
      return [...period(bucket, current), ...memberCounts.map(key => String(bucket[key])),
        ratio === null ? text('notAvailable') : percentLabel(ratio, 'en-US', false)];
    }) };
}
export type AttendanceBreakdown = 'program' | 'tag';
/** The message keys of each attendance breakdown: its column, its total row and its row for visits without one. */
export const breakdownKeys = {
  program: { column: 'program', all: 'allPrograms', none: 'unassigned', help: 'attendanceHelp' },
  tag: { column: 'classTag', all: 'allTags', none: 'untagged', help: 'attendanceTagHelp' },
} as const satisfies Record<AttendanceBreakdown, Record<string, string>>;
export const allRows = 'all';
export const unassignedRow = 'unassigned';
export const rowKey = (id: string | null) => id ?? unassignedRow;
/** A period's rows in one breakdown, each with its selection key and displayed name. */
export function attendanceRows(bucket: AttendanceReportResponse['data']['buckets'][number], breakdown: AttendanceBreakdown) {
  const rows = breakdown === 'program'
    ? bucket.programs.map(({ programId, programName, ...counts }) => ({ id: programId, name: programName, ...counts }))
    : bucket.tags.map(({ tagId, tagName, ...counts }) => ({ id: tagId, name: tagName, ...counts }));
  return rows.map(row => ({ ...row, key: rowKey(row.id), name: row.name ?? text(breakdownKeys[breakdown].none) }));
}
export function attendanceTable(data: AttendanceReportResponse['data'], selected: string = allRows, breakdown: AttendanceBreakdown = 'program'): ReportTable {
  const current = currentPeriod(data.buckets), messages = breakdownKeys[breakdown];
  const selectedName = data.buckets.flatMap(bucket => attendanceRows(bucket, breakdown)).find(row => row.key === selected)?.name ?? text(messages.none);
  const keys = ['start', 'end', 'periodStatus', messages.column, ...attendanceCounts];
  return { dateColumns: [0, 1], columns: keys.map(key => text(key)), textColumns: [keys.indexOf(messages.column)], countColumns: countColumns(keys, attendanceCounts),
    rows: data.buckets.flatMap(bucket => {
      const row = (name: string, counts: Record<typeof attendanceCounts[number], number>) =>
        [...period(bucket, current), name, ...attendanceCounts.map(key => String(counts[key]))];
      const rows = attendanceRows(bucket, breakdown);
      if (selected !== allRows) return [row(selectedName, rows.find(item => item.key === selected) ?? { checkIns: 0, uniqueMembers: 0 })];
      return [row(text(messages.all), bucket.totals), ...rows.map(item => row(item.name, item))];
    }) };
}
/** The fewest hour columns drawn, so a gym with a few busy hours doesn't get cells as large as a button. */
const fewestHours = 12;
/** With more hour columns than this, a phone draws the grid as two halves, so the cells stay readable. */
const mostUnsplitHours = 14;
/** The words of a day or an hour, from a date in a week that starts on Sunday, 4 January 2026. */
const clockWords = (options: Intl.DateTimeFormatOptions, day: number, hour = 12) =>
  new Intl.DateTimeFormat(displayLocale(), { timeZone: 'UTC', ...options }).format(new Date(Date.UTC(2026, 0, 4 + day, hour)));

/**
 * The check-ins by weekday and hour as the heatmap draws them: a column per hour, from the first to the last with a
 * check-in, and a row per weekday from the day the gym's week starts on. The table under the heatmap and the CSV file
 * list the same hours in the same order, those with a check-in.
 */
export function busyHours(data: AttendanceHoursReportResponse['data']) {
  const days = Array.from({ length: 7 }, (_, index) => (data.weekStartsOn + index) % 7);
  const slots = new Map(data.hours.map(slot => [slot.weekday * 24 + slot.hour, slot.checkIns]));
  const most = Math.max(1, ...slots.values());
  let first = Math.min(23, ...data.hours.map(slot => slot.hour)), last = Math.max(0, ...data.hours.map(slot => slot.hour));
  if (!data.hours.length) [first, last] = [6, 17];
  while (last - first + 1 < fewestHours) {
    if (last < 23) last++;
    if (last - first + 1 < fewestHours && first > 0) first--;
  }
  const hours = Array.from({ length: last - first + 1 }, (_, index) => first + index);
  const splitAt = hours.length > mostUnsplitHours ? Math.ceil(hours.length / 2) : undefined;
  const decimal = (value: number, locale: string, useGrouping = true) =>
    new Intl.NumberFormat(locale, { maximumFractionDigits: 2, useGrouping }).format(value);
  // A column heading names the hour alone. In words and in the file it has its minutes: a 24-hour language writes the
  // hour alone as a bare number, which doesn't read as a time.
  const heading = (hour: number) => clockWords({ hour: 'numeric' }, 0, hour);
  const clockTime = (hour: number) => `${String(hour).padStart(2, '0')}:00`;
  const dayName = (day: number) => clockWords({ weekday: 'long' }, day);
  const slotName = (day: number, hour: number) =>
    text('busySlot', { day: dayName(day), hour: wallTimeLabel(clockTime(hour), displayLocale()) });
  const average = (day: number, count: number) => count / Math.max(1, data.weekdayCounts[day]!);
  const value = (day: number, count: number) =>
    count ? text('busyValue', { count, average: decimal(average(day, count), displayLocale()) }) : text('busyNoValue');

  const columns: HeatmapColumn[] = hours.map((hour, index) => {
    // Every third hour is named, from the left of each half; a half's last column has no room for a name.
    const inHalf = splitAt && index >= splitAt ? index - splitAt : index;
    const halfEnd = splitAt && index < splitAt ? splitAt : hours.length;
    return { key: String(hour), heading: inHalf % 3 === 0 && index < halfEnd - 1 ? heading(hour) : undefined,
      cells: days.map(day => {
        const count = slots.get(day * 24 + hour) ?? 0;
        return { key: `${day}-${hour}`, level: Math.ceil(count / most * 3) as HeatmapLevel,
          label: text('busyCell', { slot: slotName(day, hour), value: value(day, count) }) };
      }) };
  });
  const listed = days.flatMap(day => hours.flatMap(hour => {
    const count = slots.get(day * 24 + hour);
    return count ? [{ day, hour, count }] : [];
  }));
  const csv: ReportTable = {
    columns: [text('busyDay'), text('busyHour'), text('checkIns'), text('busyAverage')],
    rows: listed.map(({ day, hour, count }) =>
      [dayName(day), clockTime(hour), String(count), decimal(average(day, count), 'en-US', false)]),
  };
  return { rowLabels: days.map(day => clockWords({ weekday: 'short' }, day)), columns, splitAt, csv,
    rows: listed.map(({ day, hour, count }) => ({ key: `${day}-${hour}`, name: slotName(day, hour), value: value(day, count) })) };
}
/** Every coach: a row per month and coach. Own scope: a row per month, without the coach column. */
export function coachingTable(data: CoachingReportResponse['data']): ReportTable {
  const names = new Map(data.coaches.map(coach => [coach.staffProfileId, coach.name]));
  const month = (bucket: ReportBucket) => bucket.startDate.slice(0, 7);
  if (data.scope === 'own') return { monthColumns: [0], columns: [text('monthColumn'), text('taught'), text('covers')], countColumns: [1, 2],
    rows: data.buckets.map(bucket => [month(bucket), String(bucket.totals.taught), String(bucket.totals.covered)]) };
  return { monthColumns: [0], columns: [text('monthColumn'), text('coach'), text('taught'), text('covers')], textColumns: [1], countColumns: [2, 3],
    rows: data.buckets.flatMap(bucket => bucket.coaches.map(row => [month(bucket), names.get(row.staffProfileId) ?? '',
      String(row.taught), String(row.covered)])) };
}
export function revenueTable(data: RevenueReportResponse['data']['currencies'][number]): ReportTable {
  const current = currentPeriod(data.buckets);
  const lines = data.buckets.flatMap(bucket => [
    ...bucket.groups.map(group => ({ cells: [...period(bucket, current), data.currency, text(group.kind), group.name ?? text(group.kind)],
      amounts: [group.payments, group.refunds, group.reversals, group.net] })),
    { cells: [...period(bucket, current), data.currency, text('total'), text('total')],
      amounts: [bucket.totals.payments, bucket.totals.refunds, bucket.totals.reversals, bucket.totals.net] },
  ]);
  const columns = [...periodColumns(), text('currency'), text('groupType'), text('group'), text('payments'), text('refunds'), text('lostDisputes'), text('net')];
  return { dateColumns: [0, 1], columns, textColumns: [5], money: { currency: data.currency, columns: [6, 7, 8, 9], values: lines.map(line => line.amounts) },
    rows: lines.map(line => [...line.cells, ...line.amounts.map(value => minorUnitsToInput(value, data.currency))]) };
}
