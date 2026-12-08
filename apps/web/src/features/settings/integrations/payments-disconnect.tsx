// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { api } from '../../../lib/api.js';
import { t } from '../../../lib/i18n.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../../components/ui/dialog.js';
import { failedText, integrationsOf, refusedText, type useIntegrations } from './state.js';

const label = (key: string) => t('settings/integration-removal:stripe.' + key);
const refusals: Record<string, string> = { billing_on: 'billingOn', events_pending: 'eventsPending', payments_in_progress: 'inProgress', busy: 'busy',
  unreachable: 'unreachable', not_configured: 'notConnected' };
/** Every open Stripe page is closed before the key is deleted, so a gym with many waits longer than an ordinary save. */
const disconnectTimeoutMs = 120_000;

/**
 * Disconnects Stripe after a confirmation that lists what stops and what stays. When Stripe refuses the stored key, the
 * open payment pages can't be closed (`pages_open`): a second confirmation says so, and only then is it sent again with
 * `leavePagesOpen`. With billing on, the dialog says to turn it off first and offers nothing to confirm.
 */
export function DisconnectStripe({ billingOn, busy, setBusy, setMessage, state }: {
  billingOn: boolean; busy: boolean; setBusy: (busy: boolean) => void;
  setMessage: (message: { kind: 'status' | 'alert'; text: string } | null) => void; state: ReturnType<typeof useIntegrations>;
}) {
  const [asking, setAsking] = useState<'disconnect' | 'pagesOpen' | null>(null), [sending, setSending] = useState(false);
  async function disconnect(leavePagesOpen: boolean) {
    if (busy) return;
    setAsking(null); setMessage(null); setBusy(true); setSending(true);
    try {
      const reply = await state.change((revision, signal) => api.DELETE('/api/settings/integrations/stripe',
        { signal, body: { revision, leavePagesOpen } }), integrationsOf, { timeoutMs: disconnectTimeoutMs });
      const refusal = reply.reason ? refusals[reply.reason] : undefined;
      if (reply.status < 300) setMessage({ kind: 'status', text: label('done') });
      else if (reply.reason === 'pages_open') setAsking('pagesOpen');
      else setMessage({ kind: 'alert', text: refusal ? label(refusal) : refusedText(reply) });
    } catch (error) { setMessage({ kind: 'alert', text: failedText(error) }); }
    finally { setBusy(false); setSending(false); }
  }
  const pagesOpen = asking === 'pagesOpen';
  return <>
    <div className="flex flex-col items-start gap-3 sm:flex-row">
      <Button variant="outline" disabled={busy || state.gymFailed} onClick={() => { setMessage(null); setAsking('disconnect'); }}>
        {label(sending ? 'disconnecting' : 'disconnect')}</Button>
    </div>
    {asking && <Dialog key={asking} title={label(pagesOpen ? 'openTitle' : 'title')} closeLabel={t('settings/integration-removal:close')} onClose={() => setAsking(null)}>
      {pagesOpen ? <div className="space-y-4">
        <p>{label('openBody')}</p>
        <p>{label('openCheck')}</p>
      </div> : billingOn ? <p>{label('billingOn')}</p> : <div className="space-y-4">
        <div className="space-y-1">
          <p className="font-medium">{label('stops')}</p>
          <ul className="list-disc space-y-1 pl-5">
            <li>{label('stopsOnline')}</li>
            <li>{label('stopsCards')}</li>
            <li>{label('stopsPages')}</li>
          </ul>
        </div>
        <div className="space-y-1">
          <p className="font-medium">{label('stays')}</p>
          <ul className="list-disc space-y-1 pl-5">
            <li>{label('staysData')}</li>
            <li>{label('staysCash')}</li>
          </ul>
        </div>
        <p>{label('dashboard')}</p>
        <p>{label('undo')}</p>
      </div>}
      <DialogActions>
        {(pagesOpen || !billingOn) && <Button variant="destructive" disabled={state.gymFailed} onClick={() => void disconnect(pagesOpen)}>
          {label(pagesOpen ? 'disconnectAnyway' : 'disconnect')}</Button>}
        <DialogCancel variant="outline">{t('settings/integration-removal:cancel')}</DialogCancel>
      </DialogActions>
    </Dialog>}
  </>;
}
