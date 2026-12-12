// SPDX-License-Identifier: AGPL-3.0-only
// Promotion and coaching requirements where staff act: a refusal with its reason field, and a class's coach lapse badge.
import { useContext, useId } from 'react';
import { keepPreviousData, QueryClientContext, useQuery } from '@tanstack/react-query';
import { canStaff } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { useBootstrap } from '../../app/context.js';
import { t } from '../../lib/i18n.js';
import { Alert } from '../../components/ui/alert.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { Badge } from '../../components/ui/table.js';
import { memberRequest } from '../members/api.js';
import type { RequirementRefusal } from './requirements.api.js';
import { warningsText } from './warning-badge.js';

export const requirementsText = (key: string, values?: Record<string, string | number>) => t('credentials/requirements:' + key, values);
export { CredentialRequirementError, requirementErrorOf, requirementRefusalIn, withOverrideReason, type RequirementRefusal } from './requirements.api.js';

const refusalKeys = { promotion: 'refusedPromotion', bulk: 'refusedBulk', coach: 'refusedCoach' } as const;

/**
 * What a refusal says: the unmet types the user may read, then a sentence that names none for the rest. `bulk` is a
 * promotion of several members, so it speaks of no one member.
 */
export function refusalText(refusal: RequirementRefusal, kind: keyof typeof refusalKeys): string {
  const key = refusalKeys[kind];
  const named = refusal.typeNames.length ? requirementsText(key, { types: refusal.typeNames.join(', ') }) : '';
  const unnamed = refusal.unnamed || !refusal.typeNames.length ? requirementsText(key + 'Unnamed') : '';
  return [named, unnamed].filter(Boolean).join(' ');
}

/**
 * Shown in a form after a requirement refused it: why, and a required reason field (`overrideReason`). Submitting the
 * form again sends the reason, which the server records with the override.
 */
export function RequirementOverride({ refusal, kind, disabled }: { refusal: RequirementRefusal; kind: 'promotion' | 'coach'; disabled?: boolean }) {
  const helpId = useId();
  return <div className="min-w-0 space-y-2 sm:col-span-2">
    <Alert variant="error" focusOnReveal role="alert">{refusalText(refusal, kind)}</Alert>
    <Label className="grid min-w-0 gap-2">{requirementsText('reason')}
      <Input name="overrideReason" required maxLength={500} disabled={disabled} aria-describedby={helpId}/></Label>
    <p id={helpId} className="text-sm text-muted-foreground">{requirementsText('reasonHelp')}</p>
  </div>;
}

/**
 * The classes among `sessionIds` whose coach no longer meets a coaching requirement, read once for a screen. A user who
 * may not read credentials, or a failed read, shows none: a lapse never blocks anything and never removes the coach.
 */
export function useCoachLapses(sessionIds: readonly string[], version = '') {
  const bootstrap = useBootstrap(), gym = bootstrap.data?.gym, roles = bootstrap.data?.session?.roles ?? [];
  const ids = [...new Set(sessionIds)].sort().slice(0, c.coachLapseSessionLimit);
  const query = useQuery({
    // `version` changes with what the classes hold (a new coach, a saved revision), so a change reads them again.
    queryKey: ['credentials', gym?.id ?? '', 'coach-lapses', ids.join(','), version],
    enabled: Boolean(gym) && canStaff(roles, 'credentials.read') && ids.length > 0,
    queryFn: async ({ signal }) => (await memberRequest(c.coachLapsesResponseSchema, '/api/credentials/coach-lapses', 'POST',
      c.coachLapsesRequestSchema.parse({ sessionIds: ids }), signal)).data.lapses,
    retry: false, staleTime: 60_000, placeholderData: keepPreviousData,
  });
  return (sessionId: string) => query.data?.find(lapse => lapse.sessionId === sessionId) ?? null;
}

/**
 * One class's coach lapse, read on its own; `version` changes with the class (a new coach, a saved revision). Rendered
 * without the app's query client (a bare component test) it shows nothing rather than failing.
 */
export function ClassCoachLapse({ sessionId, version }: { sessionId: string; version: string }) {
  return useContext(QueryClientContext) ? <ReadClassCoachLapse sessionId={sessionId} version={version}/> : null;
}
function ReadClassCoachLapse({ sessionId, version }: { sessionId: string; version: string }) {
  return <CoachLapseBadges lapse={useCoachLapses([sessionId], version)(sessionId)}/>;
}

/** A class's coach lapse: each unmet type the user may read, and one badge without a name for the rest. */
export function CoachLapseBadges({ lapse }: { lapse: c.CoachLapse | null }) {
  if (!lapse) return null;
  return <span className="flex flex-wrap gap-2">
    {lapse.types.map(type => <Badge key={type.typeId} tone="warning">{requirementsText('lapse', { detail: warningsText(type.state, { type: type.typeName }) })}</Badge>)}
    {lapse.unnamed && <Badge tone="warning">{requirementsText('lapseUnnamed')}</Badge>}
  </span>;
}
