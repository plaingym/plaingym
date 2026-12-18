// SPDX-License-Identifier: AGPL-3.0-only
import { useState } from 'react';
import { api } from '../../../lib/api.js';
import { t } from '../../../lib/i18n.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../../components/ui/dialog.js';
import { failedText, integrationsOf, refusedText, type useIntegrations } from './state.js';

const label = (key: string, values?: Record<string, string | number>) => t('settings/integration-removal:stripe.' + key, values);
const refusals: Record<string, string> = { billing_on: 'billingOn', events_pending: 'eventsPending', payments_in_progress: 'inProgress', busy: 'busy',
  unreachable: 'unreachable', not_configured: 'notConnected', catchup_failed: 'catchUp', checkout_review: 'checkoutReview' };
/** The invoices a `checkout_review` refusal names, for its message. */
const invoicesOf = (details: Record<string, unknown> | undefined) =>
  Array.isArray(details?.invoices) ? details.invoices.map(number => '#' + String(number)).join(', ') : '';
/** What a key Stripe refuses leaves unfinished. */
interface Unfinished { payments: number; refunds: number; events: number; pages: number }
/** The counts a refusal carries when the second confirmation covers what is in progress; null for any other refusal. */
function unfinishedOf(details: Record<string, unknown> | undefined): Unfinished | null {
  const count = (key: keyof Unfinished) => { const value = details?.[key]; return Array.isArray(value) ? Number(value[0]) || 0 : 0; };
  const counts = { payments: count('payments'), refunds: count('refunds'), events: count('events'), pages: count('pages') };
  return counts.payments || counts.refunds || counts.events ? counts : null;
}
/** Every open Stripe page is closed before the key is deleted, so a gym with many waits longer than an ordinary save. */
const disconnectTimeoutMs = 120_000;

/**
 * Disconnects Stripe after a confirmation that lists what stops and what stays. When Stripe refuses the stored key, the
 * open payment pages can't be closed (`pages_open`) and what is in progress can't finish (a refusal with counts): a second
 * confirmation names them, and only then is it sent again with `leavePagesOpen`. With billing on, the dialog says to turn it off first and offers nothing to confirm.
 */
export function DisconnectStripe({ billingOn, busy, setBusy, setMessage, state }: {
  billingOn: boolean; busy: boolean; setBusy: (busy: boolean) => void;
  setMessage: (message: { kind: 'status' | 'alert'; text: string } | null) => void; state: ReturnType<typeof useIntegrations>;
}) {
  const [asking, setAsking] = useState<'disconnect' | 'pagesOpen' | 'unfinished' | null>(null), [sending, setSending] = useState(false);
  const [unfinished, setUnfinished] = useState<Unfinished | null>(null);
  async function disconnect(leavePagesOpen: boolean) {
    if (busy) return;
    setAsking(null); setMessage(null); setBusy(true); setSending(true);
    try {
      const reply = await state.change((revision, signal) => api.DELETE('/api/settings/integrations/stripe',
        { signal, body: { revision, leavePagesOpen } }), integrationsOf, { timeoutMs: disconnectTimeoutMs });
      const refusal = reply.reason ? refusals[reply.reason] : undefined, counts = unfinishedOf(reply.details);
      if (reply.status < 300) setMessage({ kind: 'status', text: label('done') });
      else if (reply.reason === 'pages_open') setAsking('pagesOpen');
      else if (counts) { setUnfinished(counts); setAsking('unfinished'); }
      else setMessage({ kind: 'alert', text: refusal ? label(refusal, { invoices: invoicesOf(reply.details) }) : refusedText(reply) });
    } catch (error) { setMessage({ kind: 'alert', text: failedText(error) }); }
    finally { setBusy(false); setSending(false); }
  }
  const second = asking === 'pagesOpen' || asking === 'unfinished';
  return <>
    <div className="flex flex-col items-start gap-3 sm:flex-row">
      <Button variant="outline" disabled={busy || state.gymFailed} onClick={() => { setMessage(null); setAsking('disconnect'); }}>
        {label(sending ? 'disconnecting' : 'disconnect')}</Button>
    </div>
    {asking && <Dialog key={asking} title={label(asking === 'pagesOpen' ? 'openTitle' : asking === 'unfinished' ? 'unfinishedTitle' : 'title')} closeLabel={t('settings/integration-removal:close')} onClose={() => setAsking(null)}>
      {asking === 'pagesOpen' ? <div className="space-y-4">
        <p>{label('openBody')}</p>
        <p>{label('openCheck')}</p>
      </div> : asking === 'unfinished' && unfinished ? <div className="space-y-4">
        <div className="space-y-1">
          <p>{label('unfinishedBody')}</p>
          <ul className="list-disc space-y-1 pl-5">
            {unfinished.payments > 0 && <li>{label('unfinishedPayments', { count: unfinished.payments })}</li>}
            {unfinished.refunds > 0 && <li>{label('unfinishedRefunds', { count: unfinished.refunds })}</li>}
            {unfinished.events > 0 && <li>{label('unfinishedEvents', { count: unfinished.events })}</li>}
            {unfinished.pages > 0 && <li>{label('unfinishedPages', { count: unfinished.pages })}</li>}
          </ul>
        </div>
        <p>{label('unfinishedStays')}</p>
        {unfinished.refunds > 0 && <p>{label('unfinishedLesson')}</p>}
        {unfinished.pages > 0 && <p>{label('openCheck')}</p>}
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
        {(second || !billingOn) && <Button variant="destructive" disabled={state.gymFailed} onClick={() => void disconnect(second)}>
          {label(second ? 'disconnectAnyway' : 'disconnect')}</Button>}
        <DialogCancel variant="outline">{t('settings/integration-removal:cancel')}</DialogCancel>
      </DialogActions>
    </Dialog>}
  </>;
}
