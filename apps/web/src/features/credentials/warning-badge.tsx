// SPDX-License-Identifier: AGPL-3.0-only
// Credential warnings where staff act on a person: one batch read per screen, and the badges it gives each holder.
import { useContext, useMemo, type ReactNode } from 'react';
import { keepPreviousData, QueryClientContext, useQuery } from '@tanstack/react-query';
import { canStaff } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { useBootstrap } from '../../app/context.js';
import { t } from '../../lib/i18n.js';
import { calendarDateLabel } from '../../lib/instant.js';
import { cn } from '../../lib/utils.js';
import { nameWrapClass } from '../../components/ui/button.js';
import { Badge } from '../../components/ui/table.js';
import { memberRequest } from '../members/api.js';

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

/** The warnings of every holder in `holders`, read in one request (a long list in a few) under the gym's credentials key. */
export async function readCredentialWarnings(holders: { memberIds: readonly string[]; staffProfileIds: readonly string[] }, signal?: AbortSignal,
  request: typeof memberRequest = memberRequest) {
  const warnings: c.CredentialWarning[] = [];
  const count = Math.max(pieces(holders.memberIds).length, pieces(holders.staffProfileIds).length);
  for (let index = 0; index < count; index++) {
    const body = c.credentialWarningsRequestSchema.parse({ memberIds: pieces(holders.memberIds)[index] ?? [],
      staffProfileIds: pieces(holders.staffProfileIds)[index] ?? [] });
    warnings.push(...(await request(c.credentialWarningsResponseSchema, '/api/credentials/warnings', 'POST', body, signal)).data.warnings);
  }
  return warnings;
}

/**
 * One read for a whole screen: list every holder the screen shows, then ask the lookup per row. A read that fails, or a
 * user who may not read credentials, shows no warnings; warnings never block anything.
 */
export function useCredentialWarnings(holders: WarningHolders): CredentialWarningLookup {
  const bootstrap = useBootstrap(), gym = bootstrap.data?.gym, roles = bootstrap.data?.session?.roles ?? [];
  const memberIds = sorted(holders.memberIds), staffProfileIds = sorted(holders.staffProfileIds);
  const query = useQuery({
    queryKey: ['credentials', gym?.id ?? '', 'warnings', memberIds.join(','), staffProfileIds.join(',')],
    enabled: Boolean(gym) && canStaff(roles, 'credentials.read') && (memberIds.length + staffProfileIds.length) > 0,
    queryFn: ({ signal }) => readCredentialWarnings({ memberIds, staffProfileIds }, signal),
    // A new holder in the batch (a check-in just recorded, the next page) keeps the other rows' badges while it loads.
    retry: false, staleTime: 60_000, placeholderData: keepPreviousData,
  });
  const data = query.data;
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
   * Every holder of this kind the screen shows: each row names the same list, so the rows share one query and one request.
   * Absent, the holder is read on its own; a holder missing from the list is read with it.
   */
  batch?: readonly string[];
  className?: string;
}
// A screen rendered without the app's query client (a bare component test) shows no warnings rather than failing.
function Gate({ children }: { children: ReactNode }) {
  return useContext(QueryClientContext) ? children : null;
}
// The holder is always read, also when the batch leaves it out (a coach no longer on offer); one in the batch adds nothing.
function MemberBadges({ memberId, batch, className }: HolderBadgeProps & { memberId: string }) {
  const lookup = useCredentialWarnings({ memberIds: [...batch ?? [], memberId] });
  return <CredentialWarningBadges warnings={lookup.forMember(memberId)} {...(className ? { className } : {})}/>;
}
function StaffBadges({ staffProfileId, batch, className }: HolderBadgeProps & { staffProfileId: string }) {
  const lookup = useCredentialWarnings({ staffProfileIds: [...batch ?? [], staffProfileId] });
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
