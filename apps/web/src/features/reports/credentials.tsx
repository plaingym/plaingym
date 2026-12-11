// SPDX-License-Identifier: AGPL-3.0-only
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { credentialReportSorts, credentialStates, type CredentialReportResponse, type CredentialState } from '@plaingym/shared/contracts';
import { calendarDateLabel } from '../../lib/instant.js';
import { formatCount } from '../../lib/count.js';
import { ApiError } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Disclosure } from '../../components/ui/disclosure.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { PageSection } from '../../components/ui/page.js';
import { Select } from '../../components/ui/select.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/ui/states.js';
import type { ReportClient } from './api.js';
import type { ReportTable } from './data.js';
import { DataTable } from './table.js';

export const credentialText = (key: string, values?: Record<string, string | number>) => t('reports/credentials:' + key, values);
type Sort = (typeof credentialReportSorts)[number];
/** The report's filters; absent ones list everything. */
export interface CredentialFilters {
  typeId?: string | undefined; holder?: 'members' | 'staff' | undefined; state?: CredentialState | undefined;
  withinDays?: number | undefined; sort: Sort; direction: 'asc' | 'desc';
}
export const defaultCredentialFilters: CredentialFilters = { sort: 'expiresOn', direction: 'asc' };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Filters from a link such as the dashboard tile's (`?report=credentials&state=expired`); unknown values are ignored. */
export function credentialFiltersFromSearch(search: string): CredentialFilters {
  const params = new URLSearchParams(search), filters: CredentialFilters = { ...defaultCredentialFilters };
  const state = params.get('state'), holder = params.get('holder'), type = params.get('type'), days = Number(params.get('days'));
  if ((credentialStates as readonly string[]).includes(state ?? '')) filters.state = state as CredentialState;
  if (holder === 'members' || holder === 'staff') filters.holder = holder;
  if (type && uuid.test(type)) filters.typeId = type;
  if (Number.isInteger(days) && days >= 1 && days <= 365) filters.withinDays = days;
  return filters;
}
/** On screen restricted credentials are marked; `csv` leaves them out and keeps dates as `YYYY-MM-DD`. */
export function credentialsTable(data: CredentialReportResponse['data'], options: { csv: boolean }): ReportTable {
  const types = new Map(data.types.map(type => [type.id, type]));
  const rows = data.rows.filter(row => !options.csv || !types.get(row.typeId)?.restricted);
  return { textColumns: [0, 2], dateColumns: options.csv ? [] : [4],
    columns: ['name', 'holderKind', 'credential', 'stateColumn', 'expiresOn', 'number'].map(key => credentialText(key)),
    rows: rows.map(row => {
      const type = types.get(row.typeId);
      const name = type ? options.csv || !type.restricted ? type.name : credentialText('restrictedName', { name: type.name }) : '';
      return [row.holder.name, credentialText('kind.' + row.holder.kind), name, credentialText('state.' + row.state),
        row.expiresOn ?? '', row.number ?? ''];
    }) };
}
function failure(error: unknown) {
  return error instanceof ApiError && error.status === 404 ? credentialText('notFound') : undefined;
}

export function CredentialsReport({ gymId, userId, client, filters, onFilters }: {
  gymId: string; userId: string; client: ReportClient; filters: CredentialFilters; onFilters(filters: CredentialFilters): void;
}) {
  const query = useQuery({ queryKey: ['reports', gymId, userId, 'credentials', filters], staleTime: 60_000,
    queryFn: ({ signal }) => client.credentials(filters, signal) });
  const [draft, setDraft] = useState(filters), [days, setDays] = useState(filters.withinDays?.toString() ?? '');
  const [invalid, setInvalid] = useState(false);
  const tables = useMemo(() => query.data && { shown: credentialsTable(query.data, { csv: false }), csv: credentialsTable(query.data, { csv: true }) },
    [query.data]);
  const types = query.data?.types ?? [];
  const restricted = types.some(type => type.restricted);
  const set = (patch: Partial<CredentialFilters>) => setDraft(current => {
    const next = { ...current, ...patch };
    for (const key of Object.keys(patch) as (keyof CredentialFilters)[]) if (patch[key] === undefined) delete next[key];
    return next;
  });
  return <PageSection title={credentialText('title')}>
    {query.data && <p className="text-sm text-muted-foreground">{credentialText('help', { date: calendarDateLabel(query.data.today) })}</p>}
    <form aria-label={credentialText('filters')} className="space-y-3" onSubmit={event => {
      event.preventDefault();
      const value = days.trim(), number = Number(value);
      if (value && !(/^\d{1,3}$/.test(value) && number >= 1 && number <= 365)) { setInvalid(true); return; }
      setInvalid(false);
      const next = { ...draft };
      if (value) next.withinDays = number; else delete next.withinDays;
      onFilters(next);
    }}>
      <div className="grid min-w-0 grid-cols-1 items-start gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <div className="min-w-0 space-y-2"><Label htmlFor="credential-report-type">{credentialText('type')}</Label>
          <Select id="credential-report-type" value={draft.typeId ?? ''} onChange={event => set({ typeId: event.target.value || undefined })}>
            <option value="">{credentialText('allTypes')}</option>
            {draft.typeId && !types.some(type => type.id === draft.typeId) && <option value={draft.typeId}>{credentialText('type')}</option>}
            {types.map(type => <option key={type.id} value={type.id}>{type.restricted ? credentialText('restrictedName', { name: type.name }) : type.name}</option>)}
          </Select>
        </div>
        <div className="min-w-0 space-y-2"><Label htmlFor="credential-report-holder">{credentialText('holder')}</Label>
          <Select id="credential-report-holder" value={draft.holder ?? ''} onChange={event => set({ holder: (event.target.value || undefined) as CredentialFilters['holder'] })}>
            <option value="">{credentialText('allHolders')}</option>
            <option value="members">{credentialText('holder.members')}</option>
            <option value="staff">{credentialText('holder.staff')}</option>
          </Select>
        </div>
        <div className="min-w-0 space-y-2"><Label htmlFor="credential-report-state">{credentialText('state')}</Label>
          <Select id="credential-report-state" value={draft.state ?? ''} onChange={event => set({ state: (event.target.value || undefined) as CredentialState | undefined })}>
            <option value="">{credentialText('allStates')}</option>
            {credentialStates.map(state => <option key={state} value={state}>{credentialText('state.' + state)}</option>)}
          </Select>
        </div>
        <div className="min-w-0 space-y-2"><Label htmlFor="credential-report-days">{credentialText('withinDays')}</Label>
          <Input id="credential-report-days" inputMode="numeric" value={days} aria-describedby="credential-report-days-help"
            aria-invalid={invalid || undefined} onChange={event => setDays(event.target.value)} />
          <p id="credential-report-days-help" className="text-sm text-muted-foreground">{credentialText('withinDaysHelp')}</p>
        </div>
        <div className="min-w-0 space-y-2"><Label htmlFor="credential-report-sort">{credentialText('sort')}</Label>
          <Select id="credential-report-sort" value={draft.sort} onChange={event => set({ sort: event.target.value as Sort })}>
            {credentialReportSorts.map(sort => <option key={sort} value={sort}>{credentialText('sort.' + sort)}</option>)}
          </Select>
        </div>
        <div className="min-w-0 space-y-2"><Label htmlFor="credential-report-direction">{credentialText('direction')}</Label>
          <Select id="credential-report-direction" value={draft.direction} onChange={event => set({ direction: event.target.value as 'asc' | 'desc' })}>
            <option value="asc">{credentialText('direction.asc')}</option>
            <option value="desc">{credentialText('direction.desc')}</option>
          </Select>
        </div>
      </div>
      {invalid && <Alert variant="error" focusOnReveal role="alert">{credentialText('withinDaysError')}</Alert>}
      <Button type="submit">{credentialText('apply')}</Button>
    </form>
    <Disclosure summary={credentialText('howCounts')}>{credentialText('howCountsBody')}</Disclosure>
    {query.isPending ? <LoadingState />
      : !query.data ? <ErrorState {...(failure(query.error) ? { message: failure(query.error)! } : {})} onRetry={() => void query.refetch()} />
      : !types.length ? <EmptyState title={credentialText('noTypes')} description={credentialText('noTypesHelp')} />
      : !query.data.rows.length ? <EmptyState title={credentialText('empty')} description={credentialText('emptyHelp')} />
      : <>
        <p className="text-sm text-muted-foreground">{credentialText('rows', { count: query.data.rows.length, rows: formatCount(query.data.rows.length) })}</p>
        {restricted && <p className="text-sm text-muted-foreground">{credentialText('csvNote')}</p>}
        <DataTable table={tables!.shown} csv={tables!.csv} title={credentialText('title')}
          filename={`credentials-${query.data.today}${filters.state ? '-' + filters.state : ''}.csv`} />
      </>}
  </PageSection>;
}
