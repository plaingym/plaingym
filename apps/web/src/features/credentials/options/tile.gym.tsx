// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { credentialReportContracts, type CredentialSettings } from '@plaingym/shared/contracts';
import { t } from '../../../lib/i18n.js';
import { Alert } from '../../../components/ui/alert.js';
import { CheckboxField } from '../../../components/ui/select.js';
import { memberRequest } from '../../members/api.js';
import type { CredentialGymOptionProps } from '../options.js';
import { revisionConflict } from '../text.js';

const text = (key: string) => t('reports/credentials:' + key);
export const order = 30;

/** Saves the dashboard tile switch against the options' revision. */
export async function saveCredentialTile(settings: CredentialSettings, enabled: boolean, request: typeof memberRequest = memberRequest) {
  const contract = credentialReportContracts.credentialTile;
  return (await request(contract.response, contract.path, 'PUT', contract.body.parse({ enabled, revision: settings.revision }))).data;
}

/** Settings → Credentials: whether the dashboard shows the credentials tile (off until turned on). */
export default function CredentialTileOption({ settings, saved }: CredentialGymOptionProps) {
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  async function change(enabled: boolean) {
    setBusy(true); setNotice(null);
    try {
      await saveCredentialTile(settings, enabled);
      setNotice({ tone: 'success', text: text('option.saved') });
    } catch (error) {
      setNotice({ tone: 'error', text: text(revisionConflict(error) ? 'option.conflict' : 'option.failed') });
    } finally {
      setBusy(false);
      saved();
    }
  }
  return <section aria-labelledby="credential-tile-option" className="min-w-0 space-y-2 rounded-lg border border-border p-4">
    <h3 id="credential-tile-option" className="font-semibold">{text('option.title')}</h3>
    <CheckboxField label={text('option.label')} checked={settings.dashboardTile} disabled={busy} aria-describedby="credential-tile-option-help"
      onChange={event => void change(event.target.checked)} />
    <p id="credential-tile-option-help" className="text-sm text-muted-foreground">{text('option.help')}</p>
    {notice && <Alert variant={notice.tone === 'success' ? 'info' : 'error'}>{notice.text}</Alert>}
  </section>;
}
