// SPDX-License-Identifier: AGPL-3.0-only
import { useRef, useState } from 'react';
import * as c from '@plaingym/shared/contracts';
import { Alert } from '../../../components/ui/alert.js';
import { CheckboxField } from '../../../components/ui/select.js';
import { t } from '../../../lib/i18n.js';
import { memberRequest } from '../../members/api.js';
import type { CredentialGymOptionProps } from '../options.js';
import { revisionConflict } from '../text.js';

const text = (key: string) => t('credentials/reminders:options.digest.' + key);

/** The weekly staff digest switch: off until an owner or admin turns it on. */
export default function CredentialDigestPanel({ settings, saved }: CredentialGymOptionProps) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [local, setLocal] = useState<c.CredentialSettings | null>(null);
  const inFlight = useRef(false);
  // The section reloads the settings after a save; a save here may be newer than the copy it shows.
  const current = local && local.revision > settings.revision ? local : settings;

  async function toggle(staffDigest: boolean) {
    if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(''); setNotice('');
    try {
      const body = c.updateCredentialDigestRequestSchema.parse({ revision: current.revision, staffDigest });
      setLocal((await memberRequest(c.credentialSettingsResponseSchema, '/api/credentials/settings/digest', 'PATCH', body)).data);
      setNotice(text('saved')); saved();
    } catch (cause) {
      // Someone else saved meanwhile: reload, so the switch shows their choice and the next save sends its revision.
      if (revisionConflict(cause)) { setError(text('stale')); saved(); } else setError(text('error'));
    } finally { inFlight.current = false; setBusy(false); }
  }
  return <div className="min-w-0 space-y-2 rounded-lg border border-border p-4">
    <h3 className="text-base font-semibold">{text('title')}</h3>
    <p className="text-sm text-muted-foreground">{text('help')}</p>
    <CheckboxField checked={current.staffDigest} disabled={busy} onChange={event => void toggle(event.target.checked)} label={text('toggle')}/>
    {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
    {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
  </div>;
}
