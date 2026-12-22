// SPDX-License-Identifier: AGPL-3.0-only
import { useMemo } from 'react';
import type { AttendanceActivity as Activity } from '@plaingym/shared/contracts';
import { addDays, startOfWeek } from '@plaingym/shared/time';
import { formatCount } from '../lib/count.js';
import { displayLocale, t } from '../lib/i18n.js';
import { dateFormatter } from '../lib/instant.js';
import { Heatmap, type HeatmapColumn, type HeatmapLevel } from './heatmap.js';
import { HelpTip } from './ui/help-tip.js';

const text = (key: string, values?: Record<string, string | number>) => t('attendance/heatmap:' + key, values);
const visits = (count: number) => count ? text('visits', { count }) : text('noVisits');
/** A calendar date names a day, so it is formatted at a fixed noon and no time zone moves it. */
const noon = (date: string) => new Date(date + 'T12:00:00Z');
/** On a phone the year is drawn as two halves; the first gets the odd week. */
const halfYear = 27;

/** The weeks of the range, Monday first, each with its seven days; days outside the range are gaps. */
export function calendarColumns({ from, to, days }: Pick<Activity, 'from' | 'to' | 'days'>): HeatmapColumn[] {
  const counts = new Map(days.map(day => [day.date, day.count])), locale = displayLocale();
  const full = dateFormatter('fullDate', 'UTC'), month = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: 'short' });
  const columns: HeatmapColumn[] = [];
  for (let week = startOfWeek(from); week <= to; week = addDays(week, 7)) {
    const dates = Array.from({ length: 7 }, (_, index) => addDays(week, index));
    // A month is named over the week its first day falls in.
    const first = dates.find(date => date.endsWith('-01') && date >= from && date <= to);
    columns.push({ key: week, heading: first && month.format(noon(first)), cells: dates.map(date => {
      if (date < from || date > to) return null;
      const count = counts.get(date) ?? 0;
      return { key: date, level: Math.min(count, 3) as HeatmapLevel, label: text('cell', { when: full.format(noon(date)), value: visits(count) }) };
    }) });
  }
  return columns;
}

/** One person's last twelve months of attendance: this week, the streak and the year in words, then a day-by-day heatmap. */
export function AttendanceActivity({ activity }: { activity: Activity }) {
  const columns = useMemo(() => calendarColumns(activity), [activity]);
  const day = new Intl.DateTimeFormat(displayLocale(), { timeZone: 'UTC', weekday: 'short' }), monday = startOfWeek(activity.to);
  // Every other day is named: at the size of a phone's cells, neighbouring names would touch.
  const rowLabels = Array.from({ length: 7 }, (_, index) => index % 2 ? null : day.format(noon(addDays(monday, index))));
  const weeks = activity.streakWeeks, full = dateFormatter('fullDate', 'UTC');
  return <div className="min-w-0 space-y-4">
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
      {([['thisWeek', visits(activity.thisWeek)], ['streak', weeks ? text('weeks', { count: weeks }) : text('noStreak')],
        ['year', visits(activity.total)]] as const).map(([key, value]) => <div key={key} className="flex min-w-0 flex-col rounded-xl border border-border p-3 last:col-span-2 sm:last:col-span-1">
        <dt className="flex min-h-11 items-center justify-between gap-1 text-sm text-muted-foreground">{text(key)}
          {key === 'streak' && <HelpTip label={text('streak')}>{text('streakHelp')}</HelpTip>}</dt>
        <dd className="font-semibold tabular-nums">{value}</dd></div>)}
    </dl>
    <Heatmap label={text('days')} rowLabels={rowLabels} columns={columns} splitAt={halfYear} hint={text('chooseDay')}
      legend={{ label: text('perDay'), levels: [text('none'), formatCount(1), formatCount(2), text('orMore', { number: formatCount(3) })] }}
      table={{ summary: text('table'), caption: text('tableHelp'), headings: [text('day'), text('visitsColumn')], empty: text('emptyYear'),
        rows: [...activity.days].reverse().map(({ date, count }) => ({ key: date, name: full.format(noon(date)), value: formatCount(count) })) }} />
  </div>;
}
