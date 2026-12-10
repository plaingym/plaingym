// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useRef, useState } from 'react';
import { canStaff, type StaffRole } from '@plaingym/shared';
import { leadSourceSchema, type LeadStage } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../app/context.js';
import { Page, PageHeader } from '../../components/ui/page.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { HelpTip } from '../../components/ui/help-tip.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { Select, CheckboxField } from '../../components/ui/select.js';
import { LoadingState, ErrorState } from '../../components/ui/states.js';
import { leadClient, type LeadClient } from './api.js';
import { StageColumn, openStages, type Filters } from './board.js';
import type { Outcome } from './dialogs.js';
import { text } from './text.js';

/** How long the board waits after the last key before it searches. */
export const searchDelay = 300;
interface WorkspaceProps { timezone: string; roles: readonly StaffRole[]; client?: LeadClient }
export function LeadsWorkspace({ timezone, roles, client = leadClient }: WorkspaceProps) {
  if (!canStaff(roles, 'leads.manage')) return <Alert variant="error">{text('noAccess')}</Alert>;
  return <LeadsBoard timezone={timezone} client={client} />;
}
function LeadsBoard({ timezone, client }: { timezone: string; client: LeadClient }) {
  const [filters, setFilters] = useState<Filters>({ source: '', due: false, search: '' }), [showLost, setShowLost] = useState(false);
  // Every stage reloads on a search, so the board waits for a pause in typing rather than reloading per key.
  const [typed, setTyped] = useState('');
  useEffect(() => {
    const search = typed.trim();
    if (search === filters.search) return;
    const timer = setTimeout(() => setFilters(current => ({ ...current, search })), searchDelay);
    return () => clearTimeout(timer);
  }, [typed, filters.search]);
  const [versions, setVersions] = useState<Partial<Record<LeadStage, number>>>({}), [outcome, setOutcome] = useState<Outcome | null>(null);
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => { if (outcome) notice.current?.focus(); }, [outcome]);
  const stages = showLost ? [...openStages, 'lost' as const] : openStages;
  function done(result: Outcome) {
    setOutcome(result);
    if (result.reload) setVersions(current => {
      const next = { ...current };
      for (const stage of new Set(result.stages ?? stages)) next[stage] = (next[stage] ?? 0) + 1;
      return next;
    });
  }
  return <Page>
    <PageHeader title={text('title')} description={text('help')} actions={<div className="flex items-center gap-1">
      <Button asChild><a href="/trial">{text('addLead')}</a></Button>
      <HelpTip label={text('addLead')}>{text('entryHelp')}</HelpTip></div>} />
    <div role="search" aria-label={text('filters')} className="grid min-w-0 gap-3 sm:grid-cols-2 sm:items-end lg:grid-cols-4">
      <div className="min-w-0 space-y-2"><div className="flex items-center gap-1"><Label htmlFor="leads-search">{text('search')}</Label>
        <HelpTip label={text('search')}>{text('searchHelp')}</HelpTip></div>
        <Input id="leads-search" type="search" maxLength={200} value={typed} onChange={event => setTyped(event.target.value)} /></div>
      <div className="min-w-0 space-y-2"><Label htmlFor="leads-source">{text('source')}</Label>
        <Select id="leads-source" value={filters.source} onChange={event => setFilters({ ...filters, source: event.target.value as Filters['source'] })}>
          <option value="">{text('allSources')}</option>
          {[...leadSourceSchema.options, 'unknown' as const].map(source => <option key={source} value={source}>{text('source.' + source)}</option>)}
        </Select></div>
      <div className="flex items-center gap-1">
        <CheckboxField label={text('due')} checked={filters.due} onChange={event => setFilters({ ...filters, due: event.target.checked })} />
        <HelpTip label={text('due')}>{text('dueHelp', { timezone })}</HelpTip></div>
      <CheckboxField label={text('showLost')} checked={showLost} onChange={event => setShowLost(event.target.checked)} />
    </div>
    {outcome && <div ref={notice} tabIndex={-1}>{outcome.error ? <Alert variant="error" focusOnReveal role="alert">{outcome.message}</Alert> : <p role="status" className="text-sm">{outcome.message}</p>}</div>}
    <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
      {stages.map(stage => <StageColumn key={stage} stage={stage} filters={filters} version={versions[stage] ?? 0} client={client} timezone={timezone} onDone={done} />)}
    </div>
  </Page>;
}
export function LeadsPage() {
  const bootstrap = useBootstrap();
  if (bootstrap.isPending) return <LoadingState />;
  if (bootstrap.isError && !bootstrap.data) return <ErrorState onRetry={() => void bootstrap.refetch()} />;
  const { gym, session } = bootstrap.data;
  if (!session) return <Alert variant="error">{text('noAccess')}</Alert>;
  return <LeadsWorkspace key={gym.id + session.userId} timezone={gym.timezone} roles={session.roles} />;
}
