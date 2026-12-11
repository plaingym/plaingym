// SPDX-License-Identifier: AGPL-3.0-only
import { parseResponse } from '../../lib/response.js';
import { useQuery } from '@tanstack/react-query';
import { canStaff, type StaffRole } from '@plaingym/shared';
import { dashboardContracts, matDashboardResponseSchema } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../app/context.js';
import { api } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { instantLabel } from '../../lib/instant.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Page, PageHeader } from '../../components/ui/page.js';
import { EmptyState, ErrorState, LoadingState } from '../../components/ui/states.js';
import { DashboardWidgets } from './widgets.js';
import { BillingDashboardPanel, billingWidgetViews } from './billing.widgets.js';
import { leadsWidgetViews } from './leads.widgets.js';
import { credentialsWidgetViews } from './credentials.widgets.js';
import { scheduleWidgetViews } from './schedule.widgets.js';
import { GettingStarted } from './getting-started.js';

const label = (key: string) => t('dashboard/dashboard:' + key);
function DashboardPanel({ gymId, roles }: { gymId: string; roles: readonly StaffRole[] }) {
  const bootstrap = useBootstrap().data, timezone = bootstrap?.gym.timezone ?? 'UTC';
  const query = useQuery({ queryKey: ['dashboard', gymId, [...roles].sort()], queryFn: async ({ signal }) => {
    const result = await api.GET(dashboardContracts.mat.path, { signal, cache: 'no-store' });
    if (!result.response.ok) throw new Error('Dashboard request failed');
    return parseResponse(matDashboardResponseSchema, result.data).data;
  }, refetchInterval: 60_000 });
  // A gym with no active program that has ranks has nobody to promote, so it gets no promotion widget.
  const widgets = query.data?.widgets.filter(widget => widget.id !== 'promotion_ready' || query.data.hasRankedPrograms) ?? [];
  return <Page>
    <PageHeader title={label('title')} description={query.data && <>{label('updated')}: <time dateTime={query.data.generatedAt}>{instantLabel(query.data.generatedAt, timezone)}</time></>}
      actions={<Button variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>{label('refresh')}</Button>}/>
    {bootstrap && <GettingStarted gymId={gymId} roles={roles} region={bootstrap.gym.region}
      newGym={query.isPending ? undefined : !!query.data && (query.data.widgets.length === 0 || query.data.widgets.some(widget => widget.id === 'active_members' && widget.status === 'ready' && 'count' in widget && widget.count === 0))}/>}
    {query.isPending ? <LoadingState label={label('loading')}/> : !query.data ? <ErrorState message={label('loadFailed')} onRetry={() => void query.refetch()}/>
      : widgets.length === 0 ? <EmptyState title={label('empty')} description={label('emptyHelp')}/>
      : <DashboardWidgets timezone={timezone} widgets={widgets} roles={roles} views={[...billingWidgetViews, ...scheduleWidgetViews, ...leadsWidgetViews, ...credentialsWidgetViews]}/>}
    {canStaff(roles, 'billing.read') && <BillingDashboardPanel timezone={timezone} gymId={gymId} roles={roles}/>}
  </Page>;
}
export function DashboardPage() {
  const bootstrap = useBootstrap();
  if (bootstrap.isPending) return <Page><LoadingState label={label('loading')}/></Page>;
  if (bootstrap.isError && !bootstrap.data) return <Page><ErrorState message={label('loadFailed')} onRetry={() => void bootstrap.refetch()}/></Page>;
  if (!bootstrap.data.session || !canStaff(bootstrap.data.session.roles, 'members.read')) return <Page><Alert variant="error">{label('noAccess')}</Alert></Page>;
  return <DashboardPanel key={bootstrap.data.gym.id} gymId={bootstrap.data.gym.id} roles={bootstrap.data.session.roles}/>;
}
