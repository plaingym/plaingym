// SPDX-License-Identifier: AGPL-3.0-only
// Credential warnings where staff act on a person: one batch read per screen, and the badges it gives each holder.
import { useContext, useMemo, type ReactNode } from 'react';
import { keepPreviousData, QueryClientContext, useQuery, type QueryClient } from '@tanstack/react-query';
import { canStaff } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { bootstrapKey, useBootstrap } from '../../app/context.js';
import { t } from '../../lib/i18n.js';
import { calendarDateLabel } from '../../lib/instant.js';
import { cn } from '../../lib/utils.js';
import { nameWrapClass } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/table.js';
import { ApiError } from '../../lib/api.js';
import { memberRequest } from '../members/api.js';
import { credentialClient, credentialKeys } from './api.js';

export const warningsText = (key: string, values?: Record<string, string | number>) => t('credentials/warnings:' + key, values);

export interface WarningHolders {
  readonly memberIds?: readonly string[];
  readonly staffProfileIds?: readonly string[];
}
export interface CredentialWarningLookup {
  forMember(memberId: string): readonly c.CredentialWarning[];
  forStaff(staffProfileId: string): readonly c.CredentialWarning[];
}
const none: readonly c.CredentialWarning[] = [];
const sorted = (ids: readonly string[] | undefined) => [...new Set(ids ?? [])].sort();
const pieces = (ids: readonly string[]) => Array.from({ length: Math.ceil(ids.length / c.credentialWarningHolderLimit) },
  (_, index) => ids.slice(index * c.credentialWarningHolderLimit, (index + 1) * c.credentialWarningHolderLimit));
const notFound = (error: unknown) => error instanceof ApiError && error.status === 404;
// Parts of a refused batch read at a time: a few requests in flight, never one per row at once.
const apart = 6;

type Holders = { memberIds: readonly string[]; staffProfileIds: readonly string[] };
async function readPiece(body: Holders, signal: AbortSignal | undefined, request: typeof memberRequest) {
  const parsed = c.credentialWarningsRequestSchema.parse(body);
  return (await request(c.credentialWarningsResponseSchema, '/api/credentials/warnings', 'POST', parsed, signal)).data.warnings;
}
const holderCount = (holders: Holders) => holders.memberIds.length + holders.staffProfileIds.length;
function halves({ memberIds, staffProfileIds }: Holders): Holders[] {
  const half = Math.ceil((memberIds.length + staffProfileIds.length) / 2), staffHalf = Math.max(0, half - memberIds.length);
  return [{ memberIds: memberIds.slice(0, half), staffProfileIds: staffProfileIds.slice(0, staffHalf) },
    { memberIds: memberIds.slice(half), staffProfileIds: staffProfileIds.slice(staffHalf) }];
}
/**
 * A holder no longer in the gym (deleted while a list stayed cached) makes the server refuse the whole batch, so a refused
 * batch is halved until the missing holder stands alone: a few more requests, not one per holder. The others keep their
 * warnings and the missing one shows none. A part that fails otherwise shows none either; the read fails only when no
 * part answered.
 */
async function readHalves(refused: Holders, signal: AbortSignal | undefined, request: typeof memberRequest) {
  const warnings: c.CredentialWarning[] = [];
  let parts = halves(refused), answered = false, failure: { error: unknown } | undefined;
  while (parts.length) {
    const next: Holders[] = [];
    for (let start = 0; start < parts.length; start += apart) {
      await Promise.all(parts.slice(start, start + apart).map(async part => {
        try {
          warnings.push(...await readPiece(part, signal, request));
          answered = true;
        } catch (error) {
          if (signal?.aborted) throw error;
          if (!notFound(error)) failure ??= { error };
          else if (holderCount(part) > 1) next.push(...halves(part));
        }
      }));
    }
    parts = next;
  }
  if (failure && !answered) throw failure.error;
  return warnings;
}

/** The warnings of every holder in `holders`, read in one request (a long list in a few) under the gym's credentials key. */
export async function readCredentialWarnings(holders: Holders, signal?: AbortSignal, request: typeof memberRequest = memberRequest) {
  const warnings: c.CredentialWarning[] = [];
  const count = Math.max(pieces(holders.memberIds).length, pieces(holders.staffProfileIds).length);
  for (let index = 0; index < count; index++) {
    const piece = { memberIds: pieces(holders.memberIds)[index] ?? [], staffProfileIds: pieces(holders.staffProfileIds)[index] ?? [] };
    try {
      warnings.push(...await readPiece(piece, signal, request));
    } catch (error) {
      if (!notFound(error)) throw error;
      // A piece of one holder that isn't found has no warnings to show.
      if (holderCount(piece) > 1) warnings.push(...await readHalves(piece, signal, request));
    }
  }
  return warnings;
}

/**
 * The holders of one kind a screen shows, prepared once per screen render (deduplicated and sorted) and handed to every
 * row, so the rows share one query without each sorting the whole list.
 */
export interface WarningBatch {
  readonly ids: readonly string[];
  readonly key: string;
  has(id: string): boolean;
}
/** `ids` as a batch for the rows of one screen; the same holders give an equal key in any order. */
export function warningBatch(ids: readonly string[] | undefined): WarningBatch {
  const list = sorted(ids), set = new Set(list);
  return { ids: list, key: list.join(','), has: id => set.has(id) };
}
const noHolders = warningBatch([]);
/** The batch with `id` in it: the batch itself when it already holds `id`, the usual case on a screen's rows. */
function withHolder(batch: WarningBatch | undefined, id: string): WarningBatch {
  return batch?.has(id) ? batch : warningBatch([...batch?.ids ?? [], id]);
}

/**
 * Whether the gym has a type this user may see with warnings on, from the cached types list Settings → Credentials and the
 * profile tabs also read: without one no screen asks for warnings.
 */
function useWarningsOn(enabled: boolean, gymId: string) {
  const types = useQuery({ queryKey: credentialKeys.types(gymId, true), enabled, staleTime: 60_000, retry: false,
    queryFn: ({ signal }) => credentialClient.types(true, signal) });
  return Boolean(types.data?.some(type => type.warn && !type.archivedAt));
}

/**
 * Reads the gym's credentials again after a change to which types apply to whom (a staff profile linked to a member or
 * unlinked, a member erased or deleted), so no cached warning stays wrong for its stale time. `gymId` defaults to the
 * signed-in gym in the cache. Nothing without the app's query client.
 */
export function refreshCredentials(cache: QueryClient | null | undefined, gymId?: string) {
  const gym = gymId ?? cache?.getQueryData<c.ShellBootstrap>(bootstrapKey)?.gym?.id;
  if (cache && gym) void cache.invalidateQueries({ queryKey: credentialKeys.all(gym) });
}

/**
 * One read for a whole screen: list every holder the screen shows, then ask the lookup per row. A read that fails, or a
 * user who may not read credentials, shows no warnings; warnings never block anything.
 */
export function useCredentialWarnings(holders: WarningHolders): CredentialWarningLookup {
  return useBatchWarnings(warningBatch(holders.memberIds), warningBatch(holders.staffProfileIds));
}
function useBatchWarnings(members: WarningBatch, staff: WarningBatch): CredentialWarningLookup {
  const bootstrap = useBootstrap(), gym = bootstrap.data?.gym, roles = bootstrap.data?.session?.roles ?? [];
  const allowed = Boolean(gym) && canStaff(roles, 'credentials.read') && (members.ids.length + staff.ids.length) > 0;
  const warnsOn = useWarningsOn(allowed, gym?.id ?? '');
  const query = useQuery({
    queryKey: ['credentials', gym?.id ?? '', 'warnings', members.key, staff.key],
    enabled: allowed && warnsOn,
    queryFn: ({ signal }) => readCredentialWarnings({ memberIds: members.ids, staffProfileIds: staff.ids }, signal),
    // A new holder in the batch (a check-in just recorded, the next page) keeps the other rows' badges while it loads.
    retry: false, staleTime: 60_000, placeholderData: keepPreviousData,
  });
  // Warnings turned off on every type since the last read show nothing, not the cached badges.
  const data = warnsOn ? query.data : undefined;
  return useMemo(() => {
    const byHolder = new Map<string, c.CredentialWarning[]>();
    for (const warning of data ?? []) {
      const key = warning.holder + ':' + warning.holderId;
      byHolder.set(key, [...byHolder.get(key) ?? [], warning]);
    }
    return { forMember: id => byHolder.get('member:' + id) ?? none, forStaff: id => byHolder.get('staff:' + id) ?? none };
  }, [data]);
}

const tones = { expiring: 'warning', expired: 'destructive', pending: 'default', missing: 'destructive' } as const;
function label(warning: c.CredentialWarning) {
  const values = { type: warning.typeName, ...(warning.expiresOn ? { date: calendarDateLabel(warning.expiresOn) } : {}) };
  return warningsText(warning.state + (warning.expiresOn && (warning.state === 'expiring' || warning.state === 'expired') ? 'On' : ''), values);
}

/** A holder's warnings as badges, one per type; nothing when there are none. */
export function CredentialWarningBadges({ warnings, className }: { warnings: readonly c.CredentialWarning[]; className?: string }) {
  if (!warnings.length) return null;
  return <span className={cn('inline-flex min-w-0 flex-wrap items-center gap-1', className)} data-credential-warnings="">
    {warnings.map(warning => <Badge key={warning.typeId} tone={tones[warning.state]} className={'shrink ' + nameWrapClass}>
      {label(warning)}</Badge>)}
  </span>;
}

interface HolderBadgeProps {
  /**
   * Every holder of this kind the screen shows, prepared once per screen render (`warningBatch`): each row names the same
   * batch, so the rows share one query and one request. Absent, the holder is read on its own; a holder missing from the
   * batch is read with it.
   */
  batch?: WarningBatch;
  className?: string;
}
// A screen rendered without the app's query client (a bare component test) shows no warnings rather than failing.
function Gate({ children }: { children: ReactNode }) {
  return useContext(QueryClientContext) ? children : null;
}
// The holder is always read, also when the batch leaves it out (a coach no longer on offer); one in the batch adds nothing.
function MemberBadges({ memberId, batch, className }: HolderBadgeProps & { memberId: string }) {
  const lookup = useBatchWarnings(withHolder(batch, memberId), noHolders);
  return <CredentialWarningBadges warnings={lookup.forMember(memberId)} {...(className ? { className } : {})}/>;
}
function StaffBadges({ staffProfileId, batch, className }: HolderBadgeProps & { staffProfileId: string }) {
  const lookup = useBatchWarnings(noHolders, withHolder(batch, staffProfileId));
  return <CredentialWarningBadges warnings={lookup.forStaff(staffProfileId)} {...(className ? { className } : {})}/>;
}

/** A member's warning badges, wherever staff act on the member. */
export function MemberCredentialWarnings(props: HolderBadgeProps & { memberId: string }) {
  return props.memberId ? <Gate><MemberBadges {...props}/></Gate> : null;
}
/** A staff profile's warning badges, wherever staff pick or manage a coach; nothing for no profile (an unassigned class). */
export function StaffCredentialWarnings(props: HolderBadgeProps & { staffProfileId: string | null | undefined }) {
  return props.staffProfileId ? <Gate><StaffBadges {...props} staffProfileId={props.staffProfileId}/></Gate> : null;
}
