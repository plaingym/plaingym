// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useMemo, type ReactNode } from 'react';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { formatMinorUnits } from '@plaingym/shared/money';
import { displayLocale } from '../../lib/i18n.js';
import { calendarDateLabel } from '../../lib/instant.js';
import type { AttendanceReportQuery, ReportRangeQuery } from '@plaingym/shared/contracts';
import { LoadingState, EmptyState, ErrorState } from '../../components/ui/states.js';
import { Label } from '../../components/ui/label.js';
import { Select } from '../../components/ui/select.js';
import { PageSection } from '../../components/ui/page.js';
import { Disclosure } from '../../components/ui/disclosure.js';
import { Button } from '../../components/ui/button.js';
import { Heatmap } from '../../components/heatmap.js';
import type { ReportClient } from './api.js';
import { text, attendanceRows, attendanceTable, busyHours, coachingTable, membersTable, monthlyTable, revenueTable, allRows, unassignedRow, breakdownKeys, type AttendanceBreakdown } from './data.js';
import { ReportChart } from './chart.js';
import { downloadCsv } from './csv.js';
import { DataTable } from './table.js';

function Result<T>({ query, children }: { query: UseQueryResult<T>; children: (data: T) => ReactNode }) {
  if (query.isPending) return <LoadingState />;
  if (!query.data) return <ErrorState onRetry={() => void query.refetch()} />;
  return children(query.data);
}
/** No periods, or nothing but zeros in them: a new gym's report is an empty state, not a chart and table of zeros. */
const empty = (filtered = false) => <EmptyState title={text('empty')} description={text(filtered ? 'emptyFilterHelp' : 'emptyHelp')} />;
const filename = (report: string, range: ReportRangeQuery, suffix = '') => `${report}-${range.from}-${range.to}${suffix}.csv`;
// Switching tabs reuses a recently read report while keeping explicit retries available.
const staleTime = 60_000;
export interface ReportViewProps { gymId: string; userId: string; range: ReportRangeQuery; client: ReportClient }
export function AttendanceReport({ gymId, userId, range, client, granularity, onGranularity, breakdown, onBreakdown, selected, onSelect }: ReportViewProps & {
  granularity: AttendanceReportQuery['granularity']; onGranularity: (granularity: AttendanceReportQuery['granularity']) => void;
  breakdown: AttendanceBreakdown; onBreakdown: (breakdown: AttendanceBreakdown) => void;
  selected: string; onSelect: (row: string) => void;
}) {
  const query = useQuery({ queryKey: ['reports', gymId, userId, 'attendance', range, granularity],
    staleTime, queryFn: ({ signal }) => client.attendance({ ...range, granularity }, signal) });
  const model = useMemo(() => {
    const data = query.data;
    if (!data) return undefined;
    const buckets = data.buckets.map(bucket => ({ total: bucket.totals.checkIns, rows: attendanceRows(bucket, breakdown) }));
    const choices = new Map(buckets.flatMap(bucket => bucket.rows.map(row => [row.key, row.name] as const)));
    // No program and No tag stay last, as in each period, even when only an earlier period has them.
    const none = choices.get(unassignedRow);
    if (none !== undefined) { choices.delete(unassignedRow); choices.set(unassignedRow, none); }
    const selection = selected === allRows || choices.has(selected) ? selected : allRows;
    const table = attendanceTable(data, selection, breakdown);
    // A week keeps its two dates; the period asked for comes with the answer, not with the select.
    const shown = data.granularity === 'month' ? monthlyTable(table) : table;
    const values = buckets.map(bucket => selection === allRows ? bucket.total
      : bucket.rows.find(row => row.key === selection)?.checkIns ?? 0);
    return { choices, selection, table, shown, values, periods: data.buckets.map(bucket => bucket.startDate), series: [{ label: text('checkIns'), values }] };
  }, [query.data, breakdown, selected]);
  useEffect(() => { if (model && model.selection !== selected) onSelect(model.selection); }, [model, selected, onSelect]);
  const messages = breakdownKeys[breakdown];
  // The period and breakdown selects stay outside the result: a new period loads (or fails) below them, so they keep the
  // focus and a failed period can be switched back.
  return <PageSection title={text('attendance')}>
    <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:max-w-4xl lg:grid-cols-3">
      <div className="min-w-0 space-y-2"><Label htmlFor="report-granularity">{text('granularity')}</Label>
        <Select id="report-granularity" value={granularity} onChange={event => onGranularity(event.target.value as AttendanceReportQuery['granularity'])}>
          <option value="month">{text('month')}</option><option value="week">{text('week')}</option>
        </Select>
      </div>
      <div className="min-w-0 space-y-2"><Label htmlFor="report-breakdown">{text('breakdown')}</Label>
        <Select id="report-breakdown" value={breakdown} onChange={event => onBreakdown(event.target.value as AttendanceBreakdown)}>
          <option value="program">{text(breakdownKeys.program.column)}</option><option value="tag">{text(breakdownKeys.tag.column)}</option>
        </Select>
      </div>
      {model && <div className="min-w-0 space-y-2"><Label htmlFor="report-row">{text(messages.column)}</Label>
        <Select id="report-row" value={model.selection} onChange={event => onSelect(event.target.value)}>
          <option value={allRows}>{text(messages.all)}</option>
          {[...model.choices].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </Select>
      </div>}
    </div>
    <Result query={query}>{() => {
      const { selection, table, shown, values, periods, series } = model!;
      return <>
        <Disclosure summary={text('howCounted')}>{text(messages.help)}</Disclosure>
        {periods.length === 0 || values.every(value => value === 0) ? empty(selection !== allRows) : <>
          <ReportChart title={text('attendanceChart')} monthly={granularity === 'month'} periods={periods} series={series} />
          <DataTable title={text('attendanceTable')} table={shown} csv={table}
            filename={filename('attendance', range, '-' + granularity + (breakdown === 'tag' ? '-tags' : ''))} />
        </>}
      </>;
    }}</Result>
  </PageSection>;
}
/** When the gym is busy: the range's check-ins by weekday and hour, whatever the attendance report's filters. */
export function BusyHoursReport({ gymId, userId, range, client }: ReportViewProps) {
  const query = useQuery({ queryKey: ['reports', gymId, userId, 'attendance-hours', range], staleTime,
    queryFn: ({ signal }) => client.attendanceHours(range, signal) });
  const model = useMemo(() => query.data && busyHours(query.data), [query.data]);
  // With no check-ins there is nothing to draw, and the attendance report above already says the range is empty.
  if (query.data?.checkIns === 0) return null;
  return <PageSection title={text('busyTitle')}>
    <Result query={query}>{data => {
      const { rowLabels, columns, splitAt, rows, csv } = model!;
      return <>
        <Disclosure summary={text('busyHowCounted')}>{text('busyHelp', { timezone: data.timezone, date: calendarDateLabel(data.averageFrom) })}</Disclosure>
        <div>
          <p>{text('busyTotal', { count: data.checkIns })}</p>
          {data.withoutTime > 0 && <p className="text-sm text-muted-foreground">{text('busyWithoutTime', { count: data.withoutTime })}</p>}
        </div>
        {/* Nothing but imported dates leaves no hour to draw or download. */}
        {rows.length > 0 && <>
          <Button variant="outline" onClick={() => downloadCsv(csv, filename('attendance-hours', range))}
            aria-label={text('downloadNamed', { name: text('busyTitle') })}>{text('download')}</Button>
          <div className="max-w-3xl">
            <Heatmap label={text('busyGrid')} rowLabels={rowLabels} columns={columns} {...(splitAt ? { splitAt } : {})} hint={text('busyHint')}
              legend={{ label: text('busyLegend'), levels: [text('busyNone'), text('busyFew'), text('busySome'), text('busyMost')] }}
              table={{ summary: text('busyTable'), caption: text('busyTableCaption'), headings: [text('busySlotColumn'), text('checkIns')],
                rows, empty: text('empty') }} />
          </div>
        </>}
      </>;
    }}</Result>
  </PageSection>;
}
export function MembersReport({ gymId, userId, range, client }: ReportViewProps) {
  const query = useQuery({ queryKey: ['reports', gymId, userId, 'members', range], staleTime, queryFn: ({ signal }) => client.members(range, signal) });
  const model = useMemo(() => query.data && ({ table: membersTable(query.data), shown: monthlyTable(membersTable(query.data)),
    periods: query.data.buckets.map(bucket => bucket.startDate), series: [
      { label: text('new'), values: query.data.buckets.map(bucket => bucket.new) },
      { label: text('cancelled'), values: query.data.buckets.map(bucket => bucket.cancelled) },
      { label: text('activeAtEnd'), values: query.data.buckets.map(bucket => bucket.activeAtEnd), line: true },
    ] }), [query.data]);
  return <Result query={query}>{data => <PageSection title={text('members')}>
    <Disclosure summary={text('howCounted')}>{text('membersHelp')}</Disclosure>
    {data.buckets.every(bucket => bucket.activeAtStart === 0 && bucket.activeAtEnd === 0 && bucket.frozenAtEnd === 0
      && bucket.new === 0 && bucket.imported === 0 && bucket.cancelled === 0) ? empty() : <>
      <ReportChart title={text('membersChart')} monthly periods={model!.periods} series={model!.series} />
      <DataTable title={text('membersTable')} table={model!.shown} csv={model!.table} filename={filename('members', range)} />
    </>}
  </PageSection>}</Result>;
}
export function CoachingReport({ gymId, userId, range, client }: ReportViewProps) {
  const query = useQuery({ queryKey: ['reports', gymId, userId, 'coaching', range], staleTime, queryFn: ({ signal }) => client.coaching(range, signal) });
  const model = useMemo(() => query.data && ({ table: coachingTable(query.data),
    periods: query.data.buckets.map(bucket => bucket.startDate),
    series: [{ label: text('taught'), values: query.data.buckets.map(bucket => bucket.totals.taught) }] }), [query.data]);
  return <Result query={query}>{data => {
    const own = data.scope === 'own';
    if (own && data.coaches.length === 0) return <PageSection title={text('coachingOwn')}>
      <p className="text-sm text-muted-foreground">{text('noStaffProfile')}</p>
    </PageSection>;
    // No coach to list (no class taught in the range), or only zeros: empty, as the other reports.
    const none = data.coaches.length === 0 || model!.series[0]!.values.every(value => value === 0);
    return <PageSection title={text(own ? 'coachingOwn' : 'coaching')}>
      <Disclosure summary={text('howCounted')}>{text('coachingHelp')}</Disclosure>
      {none ? empty() : <>
        <ReportChart title={text(own ? 'coachingOwnChart' : 'coachingChart')} monthly periods={model!.periods} series={model!.series} />
        <DataTable title={text(own ? 'coachingOwnTable' : 'coachingTable')} table={model!.table} filename={filename('coaching', range)} />
      </>}
    </PageSection>;
  }}</Result>;
}
export function RevenueReport({ gymId, userId, range, client }: ReportViewProps) {
  const query = useQuery({ queryKey: ['reports', gymId, userId, 'revenue', range], staleTime, queryFn: ({ signal }) => client.revenue(range, signal) });
  const currencies = useMemo(() => query.data?.currencies.map(currency => ({ ...currency,
    table: revenueTable(currency), shown: monthlyTable(revenueTable(currency)), periods: currency.buckets.map(bucket => bucket.startDate),
    series: [{ label: text('net'), values: currency.buckets.map(bucket => bucket.totals.net) }],
  })), [query.data]);
  return <Result query={query}>{data => <PageSection title={text('revenue')}>
    <Disclosure summary={text('howCounted')}>{text('revenueHelp')}</Disclosure>
    {data.currencies.length === 0 && empty()}
    {currencies!.map(currency => <section key={currency.currency} aria-label={text('revenueCurrency', { currency: currency.currency })} className="min-w-0 space-y-3">
      <h3 className="font-semibold">{text('revenueCurrency', { currency: currency.currency })}</h3>
      <ReportChart title={text('revenueChart', { currency: currency.currency })} monthly periods={currency.periods}
        series={currency.series} format={value => formatMinorUnits(value, currency.currency, displayLocale())} />
      <DataTable title={text('revenueTable', { currency: currency.currency })} table={currency.shown} csv={currency.table} filename={filename('revenue', range, '-' + currency.currency)} />
    </section>)}
  </PageSection>}</Result>;
}
