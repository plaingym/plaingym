// SPDX-License-Identifier: AGPL-3.0-only
import { parseResponse } from '../../lib/response.js';
import { useQuery } from '@tanstack/react-query';
import { kioskStandingResponseSchema } from '@plaingym/shared/contracts';
import type { ExtensionViewProps } from '../../lib/registries.js';
import { t } from '../../lib/i18n.js';
import { Alert } from '../../components/ui/alert.js';
import { useMemberTabActive } from '../members/tab-activity.js';

const known = new Set(['missing_waiver', 'inactive', 'credential', 'past_due', 'no_credits', 'see_front_desk']);
/** Staff see why the kiosk sends a member to the front desk; the kiosk itself never shows a reason. */
export function KioskStandingTab({ memberId }: ExtensionViewProps) {
  const active = useMemberTabActive();
  const query = useQuery({ queryKey: ['kiosk-standing', memberId], enabled: !!memberId && active, staleTime: 0, queryFn: async ({ signal }) => {
    const response = await fetch(`/api/kiosk/standing/${memberId}`, { credentials: 'same-origin', cache: 'no-store', signal, headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error('Request failed');
    return parseResponse(kioskStandingResponseSchema, await response.json()).data;
  } });
  const standing = query.data;
  return <section className="space-y-4" aria-labelledby="kiosk-standing-title"><h2 id="kiosk-standing-title" className="text-lg font-semibold">{t('kiosk/standing:title')}</h2>
    {query.isPending ? <p role="status">{t('kiosk/standing:loading')}</p>
      : query.isError || !standing ? <Alert variant="error" role="alert">{t('kiosk/standing:error')}</Alert>
      : standing.status === 'ok' ? <p>{t('kiosk/standing:ok')}</p>
      : <div className="space-y-2"><p>{t('kiosk/standing:frontDesk')}</p><ul className="list-disc pl-6">{standing.reasons.map((code) =>
        <li key={code}>{code === 'credential' && standing.credentialTypes?.length ? <>
          {t('kiosk/standing:reason.credentialNamed')}
          <ul className="mt-1 list-[circle] pl-6" aria-label={t('kiosk/standing:credentialTypes')}>
            {standing.credentialTypes.map((name) => <li key={name} className="wrap-anywhere">{name}</li>)}
          </ul>
        </> : known.has(code) ? t('kiosk/standing:reason.' + code) : t('kiosk/standing:reason.unknown', { code })}</li>)}</ul></div>}
  </section>;
}
