// SPDX-License-Identifier: AGPL-3.0-only
import { monthLabel } from '../../lib/instant.js';
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { canStaff, type StaffRole } from '@plaingym/shared';
import { reportRangeQuerySchema } from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import { useBootstrap } from '../../app/context.js';
import { Page, PageHeader } from '../../components/ui/page.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { scrollCurrentTab, Tab, tabListClass } from '../../components/ui/tabs.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { LoadingState, ErrorState } from '../../components/ui/states.js';
import { reportClient, type ReportClient } from './api.js';
import { allRows, defaultRange, text, type AttendanceBreakdown } from './data.js';
import { AttendanceReport, BusyHoursReport, CoachingReport, MembersReport, RevenueReport } from './views.js';
import { credentialFiltersFromSearch, credentialText, CredentialsReport } from './credentials.js';

export type ReportName = 'attendance' | 'coaching' | 'members' | 'revenue' | 'credentials';
/** The other reports need `reports.read`; the Credentials report needs only `credentials.read`, so front desk has it alone. */
export function allowedReports(roles: readonly StaffRole[]): ReportName[] {
  const credentials = canStaff(roles, 'credentials.read') ? ['credentials' as const] : [];
  if (!canStaff(roles, 'reports.read')) return credentials;
  return ['attendance', 'coaching', ...(canStaff(roles, 'billing.read') ? ['members' as const] : []),
    ...(canStaff(roles, 'reports.revenue') ? ['revenue' as const] : []), ...credentials];
}
const tabLabel = (report: ReportName) => report === 'credentials' ? credentialText('tab') : text(report);
/** The tab a link opens (`?report=credentials`), when the viewer may see it. */
function linkedReport(reports: readonly ReportName[], search: string): ReportName {
  const named = new URLSearchParams(search).get('report');
  return reports.find(report => report === named) ?? reports[0]!;
}
interface WorkspaceProps { gymId: string; userId: string; timezone: string; roles: readonly StaffRole[]; client?: ReportClient }
export function ReportsWorkspace(props: WorkspaceProps) {
  const reports = allowedReports(props.roles);
  if (!reports.length) return <Alert variant="error">{text('noAccess')}</Alert>;
  return <ReportsContent key={reports.join(',')} {...props} reports={reports} />;
}
function ReportsContent({ gymId, userId, timezone, client = reportClient, reports }: WorkspaceProps & { reports: ReportName[] }) {
  const [range, setRange] = useState(() => defaultRange(timezone));
  const [from, setFrom] = useState(range.from), [to, setTo] = useState(range.to);
  const [invalid, setInvalid] = useState(false), [selected, setSelected] = useState<ReportName>(() => linkedReport(reports, window.location.search));
  const [credentialFilters, setCredentialFilters] = useState(() => credentialFiltersFromSearch(window.location.search));
  const [granularity, setGranularity] = useState<'week' | 'month'>('month');
  const [breakdown, setBreakdown] = useState<AttendanceBreakdown>('program');
  // The program or class tag the attendance report is filtered to, in the shown breakdown.
  const [row, setRow] = useState<string>(allRows);
  const currentMonth = localDate(new Date(), timezone).slice(0, 7);
  const view = { gymId, userId, range, client };
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { scrollCurrentTab(strip.current); }, [selected]);
  function tabKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? reports.length - 1
      : event.key === 'ArrowRight' ? (index + 1) % reports.length : event.key === 'ArrowLeft' ? (index + reports.length - 1) % reports.length : null;
    if (target === null) return;
    event.preventDefault(); setSelected(reports[target]!);
    document.getElementById('report-tab-' + reports[target])?.focus();
  }
  return <Page>
    {/* Front desk has only the Credentials report, so its header doesn't name the others. */}
    <PageHeader title={text('title')} description={text(reports.length === 1 && reports[0] === 'credentials' ? 'credentialsOnlyHelp' : 'help')} />
    {/* The credentials report is a standing on today, not a month range. */}
    {selected !== 'credentials' && <form className="space-y-3" onSubmit={event => {
      event.preventDefault();
      const parsed = reportRangeQuerySchema.safeParse({ from, to });
      if (!parsed.success || to > currentMonth) { setInvalid(true); return; }
      setInvalid(false); setRange(parsed.data); setRow(allRows);
    }}>
      <div className="grid min-w-0 grid-cols-1 items-end gap-3 sm:grid-cols-3">
        <div className="min-w-0 space-y-2"><Label htmlFor="report-from">{text('from')}</Label>
          <Input id="report-from" type="month" required value={from} max={currentMonth} min="0001-01" placeholder={currentMonth} aria-describedby="report-range-help" onChange={event => setFrom(event.target.value)} />
        </div>
        <div className="min-w-0 space-y-2"><Label htmlFor="report-to">{text('to')}</Label>
          <Input id="report-to" type="month" required value={to} max={currentMonth} min="0001-01" placeholder={currentMonth} aria-describedby="report-range-help" onChange={event => setTo(event.target.value)} />
        </div>
        <Button type="submit">{text('apply')}</Button>
      </div>
      <p id="report-range-help" className="text-sm text-muted-foreground">{text('rangeHelp', { timezone })}</p>
      {invalid && <Alert variant="error" focusOnReveal role="alert">{text('rangeError')}</Alert>}
    </form>}
    <div ref={strip} role="tablist" aria-label={text('reportTabs')} className={tabListClass}>
      {reports.map((report, index) => <Tab key={report} current={selected === report} role="tab" id={'report-tab-' + report} aria-controls="report-panel"
        aria-selected={selected === report} tabIndex={selected === report ? 0 : -1}
        onClick={() => setSelected(report)} onKeyDown={event => tabKey(event, index)}>{tabLabel(report)}</Tab>)}
    </div>
    <div id="report-panel" role="tabpanel" aria-labelledby={'report-tab-' + selected} tabIndex={0} className="min-w-0 space-y-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      {selected !== 'credentials' && <p className="text-sm text-muted-foreground">{text('shownRange', { from: monthLabel(range.from), to: monthLabel(range.to) })}</p>}
      {selected === 'attendance' && <><AttendanceReport {...view} granularity={granularity} onGranularity={next => { setGranularity(next); setRow(allRows); }}
        breakdown={breakdown} onBreakdown={next => { setBreakdown(next); setRow(allRows); }} selected={row} onSelect={setRow} />
        <BusyHoursReport {...view} /></>}
      {selected === 'coaching' && <CoachingReport {...view} />}
      {selected === 'members' && <MembersReport {...view} />}
      {selected === 'revenue' && <RevenueReport {...view} />}
      {selected === 'credentials' && <CredentialsReport gymId={gymId} userId={userId} client={client} filters={credentialFilters} onFilters={setCredentialFilters} />}
    </div>
  </Page>;
}
export function ReportsPage() {
  const bootstrap = useBootstrap();
  if (bootstrap.isPending) return <LoadingState />;
  if (bootstrap.isError && !bootstrap.data) return <ErrorState onRetry={() => void bootstrap.refetch()} />;
  const { gym, session } = bootstrap.data;
  if (!session) return <Alert variant="error">{text('noAccess')}</Alert>;
  return <ReportsWorkspace key={gym.id + session.userId} gymId={gym.id} userId={session.userId} timezone={gym.timezone} roles={session.roles} />;
}
