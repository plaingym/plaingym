// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../../lib/count.js';
import { instantLabel, dateLabel } from '../../../lib/instant.js';
import { PortalRecovery } from '../household/recovery.js';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { PortalMemberProgress } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../../app/context.js';
import { t } from '../../../lib/i18n.js';
import { Button } from '../../../components/ui/button.js';
import { Badge } from '../../../components/ui/table.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/ui/states.js';
import { Page, PageHeader, PageSection } from '../../../components/ui/page.js';
import { AttendanceActivity } from '../../../components/attendance-activity.js';
import { Criteria } from '../../ranks/page.js';
import { portalClient, type PortalClient } from '../schedule/client.js';
import { MemberPicker, usePortalMembers } from '../schedule/members.js';

const text = (key: string, values?: Record<string, string | number>) => t('portal/progress:' + key, values);
type Rank = PortalMemberProgress['ranks'][number];
/** A rank and sub-rank as the gym named them; sub-rank 0 is the rank itself. */
export function rankLabel(ranks: readonly Rank[], rankId: string, subRank: number) {
  const rank = ranks.find(item => item.id === rankId);
  if (!rank) return text('unknownRank');
  return subRank > 0 ? text('withSubRank', { rank: rank.name, subRank: rank.subRanks[subRank - 1]?.name ?? subRank }) : rank.name;
}
function Swatch({ ranks, rankId }: { ranks: readonly Rank[]; rankId: string }) {
  const color = ranks.find(item => item.id === rankId)?.color;
  return color ? <span aria-hidden="true" className="inline-block size-4 shrink-0 rounded-full border border-border" style={{ backgroundColor: color }} /> : null;
}
export function PortalProgressPage({ client = portalClient }: { client?: PortalClient }) {
  const bootstrap = useBootstrap(), timezone = bootstrap.data?.gym.timezone ?? 'UTC';
  const { scope, members, memberId, choose } = usePortalMembers(client);
  const progress = useQuery({ queryKey: [...scope.key, 'progress', memberId], queryFn: async () => scope.own(await scope.run(() => client.progress(memberId, scope.key[4]!))).data, enabled: !!memberId, staleTime: 0 });
  // Each page of visits is checked on its own, so a later page read for another household is never added.
  const attendance = useInfiniteQuery({ queryKey: [...scope.key, 'attendance', memberId], enabled: !!memberId, initialPageParam: 0, staleTime: 0,
    queryFn: async ({ pageParam }) => scope.own(await scope.run(() => client.attendance(memberId, pageParam, scope.key[4]!))),
    getNextPageParam: last => last.pagination.offset + last.data.length < last.pagination.total ? last.pagination.offset + last.data.length : undefined });
  const date = (value: string) => dateLabel(value, timezone);
  const dateTime = (value: string) => instantLabel(value, timezone);
  if (!members.data) return members.isPending || scope.settling ? <LoadingState /> : <ErrorState message={text('error')} onRetry={() => void members.refetch()} />;
  const data = progress.data, programName = (id: string) => data?.programs.find(item => item.id === id)?.name;
  const visits = attendance.data?.pages.flatMap(page => page.data) ?? [];
  // A member with no program that has ranks and no promotion (every member of a gym without ranks) sees their attendance alone.
  const unranked = !!data && !data.programs.length && !data.history.length;
  // Ranks are mentioned to such a member only where the gym has them, and never before the answer says so.
  const gymHasRanks = !!data?.hasRankedPrograms;
  const description = !unranked ? 'description' : gymHasRanks ? 'awaitingRankDescription' : 'attendanceDescription';
  return <Page className="max-w-3xl"><PortalRecovery moving={scope.moving}>
    <PageHeader title={text('title')} description={data ? text(description) : undefined} />
    <MemberPicker label={text('member')} members={members.data} value={memberId} onChange={choose} />
    {progress.isPending || (!progress.data && scope.settling) ? <LoadingState label={text('loading')} />
      : !data ? <ErrorState message={text('error')} onRetry={() => void progress.refetch()} />
        : <>
          {data.programs.length > 0 && <PageSection title={text('ranks')}>
            <ul className="space-y-3">{data.programs.map(program => {
              const criteria = data.criteria.filter(item => item.programId === program.id);
              const ready = criteria.length > 0 && criteria.every(item => item.eligible);
              return <li key={program.id} className="space-y-3 rounded-xl border border-border p-4">
                <h3 className="font-semibold">{program.name}</h3>
                {/* The server picks the current rank with the same ordering it uses for the next step. */}
                {program.current ? <p className="flex items-center gap-2 text-sm"><Swatch ranks={data.ranks} rankId={program.current.rankId} />
                  <span>{text('current', { rank: rankLabel(data.ranks, program.current.rankId, program.current.subRank) })}</span></p>
                  : <p className="text-sm">{text('noCurrent')}</p>}
                {program.next ? <div className="space-y-2">
                  <p className="flex flex-wrap items-center gap-2 text-sm"><Swatch ranks={data.ranks} rankId={program.next.rankId} />
                    <span>{text('next', { rank: rankLabel(data.ranks, program.next.rankId, program.next.subRank) })}</span>
                    {ready && <Badge tone="success">{text('ready')}</Badge>}</p>
                  {criteria.length ? <Criteria name={program.name} criteria={criteria.map(item => ({ labelKey: item.labelKey, current: item.current, target: item.required }))} />
                    : <p className="text-sm text-muted-foreground">{text('coachDecides')}</p>}
                </div> : <p className="text-sm text-muted-foreground">{text('noNext')}</p>}
              </li>;
            })}</ul>
          </PageSection>}
          {data.history.length > 0 && <PageSection title={text('history')}>
            <ul className="divide-y divide-border rounded-xl border border-border">{data.history.map(row => <li key={row.id} className="flex flex-col gap-1 p-3 text-sm sm:flex-row sm:justify-between">
              <span>{programName(row.programId) ?? text('program')} · {rankLabel(data.ranks, row.rankId, row.subRank)}</span>
              <span className="flex flex-col gap-1 text-muted-foreground sm:items-end">
                <span>{date(row.promotedAt)}</span>
                {row.certificateNumber && <span className="break-all">{text('certificate', { number: row.certificateNumber })}</span>}</span></li>)}</ul>
          </PageSection>}
        </>}
    <PageSection title={text('attendance')}>
      {/* A member without any visit reads that below, once, rather than over an empty year. */}
      {data && (data.activity.total > 0 || visits.length > 0) && <AttendanceActivity key={memberId} activity={data.activity} />}
      {attendance.isPending || (!attendance.data && scope.settling) ? <LoadingState label={text('loading')} />
        : !attendance.data ? <ErrorState message={text('error')} onRetry={() => void attendance.refetch()} />
          : !visits.length ? <EmptyState title={text('noAttendance')} description={text(gymHasRanks && !unranked ? 'noAttendanceHelp' : 'noAttendanceHelpVisits')} />
            : <><p className="text-sm text-muted-foreground">{text('attendanceTotal', { count: formatCount(attendance.data.pages[0]!.pagination.total) })}</p>
              <ul className="divide-y divide-border rounded-xl border border-border">{visits.map(visit => <li key={visit.id} className="flex flex-col gap-1 p-3 text-sm sm:flex-row sm:justify-between">
                <span>{visit.sessionName ?? text(visit.sessionId !== null ? 'class' : visit.source === 'import' ? 'importedVisit' : 'openMat')}{visit.programName ? ' · ' + visit.programName : ''}</span>
                <span className="text-muted-foreground">{dateTime(visit.occurredAt)}</span></li>)}</ul>
              {/* A page of visits the person asked for that couldn't be read is told under the ones already shown. */}
              {attendance.isFetchNextPageError ? <ErrorState message={text('error')} retryDisabled={attendance.isFetchingNextPage} onRetry={() => void attendance.fetchNextPage()} />
                : attendance.hasNextPage && <Button variant="outline" disabled={attendance.isFetchingNextPage} onClick={() => void attendance.fetchNextPage()}>{text('more')}</Button>}</>}
    </PageSection>
  </PortalRecovery></Page>;
}
/** The registered portal page, with the production client. */
export function PortalProgressView() { return <PortalProgressPage />; }
