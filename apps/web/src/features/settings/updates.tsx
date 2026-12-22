// SPDX-License-Identifier: AGPL-3.0-only
import { parseResponse } from '../../lib/response.js';
import { useEffect, useId, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { autoUpdateContracts, autoUpdateSettingsResponseSchema, type AutoUpdateSettings } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { useGymTime } from '../../lib/instant.js';
import { Disclosure } from '../../components/ui/disclosure.js';
import { Label } from '../../components/ui/label.js';
import { CheckboxField, Select } from '../../components/ui/select.js';
import { ErrorState, LoadingState } from '../../components/ui/states.js';
import { clientVersion } from '../../app/version.js';
import { channelLabel } from '../health/update-banner.js';

const text = (key: string, values?: Record<string, string>) => t('health/auto-update:' + key, values);
export const autoUpdateKey = ['settings', 'auto-update'] as const;
type Notice = 'saving' | 'saved' | 'failed' | 'changed' | 'changedUnread' | null;

/** The start hours the owner can pick: the three-hour window from each ends by midnight. */
const windowStarts = Array.from({ length: 22 }, (_, hour) => hour);
const clockHour = (hour: number) => String(hour % 24).padStart(2, '0') + ':00';

/**
 * Settings → Updates (owners). A switch, whether the server installs patch releases on its own each night, and the
 * nightly three-hour window it does so in (gym time). The server's timer reads both through the app; each night's
 * result shows on the Health page's automatic updates tile.
 */
export function AutoUpdateSettings() {
  const windowId = useId();
  const cache = useQueryClient();
  const [notice, setNotice] = useState<Notice>(null);
  const query = useQuery({ queryKey: autoUpdateKey, retry: false, queryFn: async ({ signal }) => {
    const result = await api.GET(autoUpdateContracts.get.path, { signal, cache: 'no-store' });
    if (!result.response.ok) throw new Error('The update setting request failed');
    return parseResponse(autoUpdateSettingsResponseSchema, result.data).data;
  } });
  // After another owner's change whose read failed, the first read that works does show their choice.
  useEffect(() => { if (query.isSuccess) setNotice(current => current === 'changedUnread' ? 'changed' : current); }, [query.isSuccess]);
  // The nightly channel installs more than patch releases by itself: its own words for the switch, its window and the summary.
  const channelText = (key: 'section.label' | 'section.description' | 'section.windowHelp') =>
    text(query.data?.channel === 'nightly' ? `${key}Nightly` : key);
  async function save(current: AutoUpdateSettings, change: { enabled?: boolean; windowStart?: number }) {
    setNotice('saving');
    try {
      // The revision guards both: a save made from a stale page is refused whichever control changed.
      const body = { enabled: change.enabled ?? current.enabled, ...change.windowStart === undefined ? {} : { windowStart: change.windowStart },
        revision: current.revision };
      const result = await api.PUT(autoUpdateContracts.update.path, { body });
      if (result.response.status === 409) {
        // Another owner saved first: show their choice rather than overwriting it.
        setNotice('changed');
        await cache.invalidateQueries({ queryKey: autoUpdateKey });
        if (cache.getQueryState(autoUpdateKey)?.status === 'error') setNotice('changedUnread');
        return;
      }
      if (!result.response.ok) throw new Error('The update setting save failed');
      cache.setQueryData(autoUpdateKey, parseResponse(autoUpdateSettingsResponseSchema, result.data).data);
      setNotice('saved');
    } catch { setNotice('failed'); }
  }
  return <div className="min-w-0 space-y-4">
    <h2 className="text-lg font-semibold">{text('title')}</h2>
    {/* Said only once the channel is known: while loading, or after a failed first load, either summary could be wrong. */}
    {query.data && <p className="text-sm text-muted-foreground">{channelText('section.description')}</p>}
    {clientVersion && <p className="break-all text-sm">{t('health/status:versionRunning', { version: `${clientVersion.version} (${clientVersion.commit.slice(0, 7)})` })}</p>}
    {query.isPending ? <LoadingState label={text('section.loading')}/>
      : !query.data ? <ErrorState message={text('section.loadFailed')} onRetry={() => void query.refetch()}/>
        : <>
          {!query.data.available && <Alert>{text('section.unavailable')}</Alert>}
          <div className="space-y-1 text-sm">
            <p className="font-medium">{text('section.channel', { channel: channelLabel(query.data.channel) })}</p>
            <p className="text-muted-foreground">{text(query.data.channel === 'nightly' ? 'section.channelNightly' : 'section.channelStable')}</p>
          </div>
          {query.data.channel === 'nightly'
            ? <Disclosure summary={text('section.nightlyAbout')}><p>{text('section.nightlyBody')}</p></Disclosure>
            : <Disclosure summary={text('section.how')}><p>{text('section.howBody')}</p></Disclosure>}
          <CheckboxField label={channelText('section.label')} checked={query.data.enabled}
            disabled={notice === 'saving' || notice === 'changedUnread' || query.isFetching || !query.data.available}
            onChange={(event) => void save(query.data, { enabled: event.target.checked })}/>
          <div className="grid min-w-0 gap-2 sm:max-w-xs">
            <Label htmlFor={windowId}>{text('section.window')}</Label>
            <Select id={windowId} value={String(query.data.windowStart)} aria-describedby={windowId + '-help'}
              disabled={notice === 'saving' || notice === 'changedUnread' || query.isFetching || !query.data.available}
              onChange={(event) => void save(query.data, { windowStart: Number(event.target.value) })}>
              {windowStarts.map(hour => <option key={hour} value={String(hour)}>
                {text('section.windowOption', { start: clockHour(hour), end: clockHour(hour + 3) })}</option>)}
            </Select>
            <p id={windowId + '-help'} className="text-sm text-muted-foreground">{channelText('section.windowHelp')}</p>
          </div>
          <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
            {notice === 'saving' ? text('section.saving') : notice === 'saved' ? text('section.saved') : notice === 'changed' ? text('section.changed') : ''}
          </p>
          {notice === 'changedUnread' && <ErrorState title={text('section.changedUnread')} message={text('section.changedUnreadHelp')} onRetry={() => void query.refetch()}/>}
          {notice === 'failed' && <Alert variant="error" focusOnReveal>{text('section.saveFailed')}</Alert>}
          {/* Only where the updater container installs updates; on other servers the owner runs update.sh, as before. A
              request left pending from before the server stopped using the updater container still shows, so it can be withdrawn. */}
          {(query.data.updater === 'sidecar' || query.data.request) && query.data.available && <UpdateNow data={query.data} busy={query.isFetching}/>}
        </>}
  </div>;
}

type RequestNotice = 'requested' | 'cancelled' | 'dismissed' | 'failed' | 'changed' | null;
/**
 * "Update now": the newer version the update check offers, its release notes and a confirmation that says the app
 * restarts. The server only stores the request; the updater reads it, checks the signed release manifest itself and
 * installs it at its next check. A pending request can be withdrawn until then; the result shows here and on the Health page.
 * One the updater didn't install within a day has lapsed: it is named until an owner dismisses it, beside the offer.
 */
function UpdateNow({ data, busy: loading }: { data: AutoUpdateSettings; busy: boolean }) {
  const headingId = useId();
  const cache = useQueryClient();
  const { instantLabel } = useGymTime();
  const [confirming, setConfirming] = useState<string | null>(null), [busy, setBusy] = useState(false), [notice, setNotice] = useState<RequestNotice>(null);
  const revision = data.requestRevision ?? 1;
  async function send(call: () => Promise<{ response: Response; data?: unknown }>, done: RequestNotice) {
    setBusy(true); setNotice(null);
    try {
      const result = await call();
      if (result.response.status === 409) {
        // Another owner asked or withdrew first, or the offer moved on: show what is current instead.
        setConfirming(null); setNotice('changed');
        await cache.invalidateQueries({ queryKey: autoUpdateKey });
        return;
      }
      if (!result.response.ok) throw new Error('The update request failed');
      cache.setQueryData(autoUpdateKey, parseResponse(autoUpdateSettingsResponseSchema, result.data).data);
      setConfirming(null); setNotice(done);
    } catch { setNotice('failed'); } finally { setBusy(false); }
  }
  const request = (version: string) => send(() => api.POST(autoUpdateContracts.request.path, { body: { version, revision, confirmed: true } }), 'requested');
  const cancel = (done: RequestNotice) => send(() => api.POST(autoUpdateContracts.cancel.path, { body: { revision } }), done);
  const last = !data.request && data.lastRequest, lapsed = !data.request && data.lapsedRequest;
  return <section aria-labelledby={headingId} className="min-w-0 space-y-3 border-t border-border pt-4">
    <h3 id={headingId} className="text-base font-semibold">{text('now.title')}</h3>
    {lapsed && <>
      <p className="min-w-0 text-sm wrap-anywhere">{text('now.lapsed', { version: lapsed.version,
        name: lapsed.requestedByName ?? text('requester.removed'), time: instantLabel(lapsed.requestedAt) })}</p>
      <Button type="button" variant="outline" className="w-full sm:w-auto" disabled={busy || loading} onClick={() => void cancel('dismissed')}>{text('now.dismiss')}</Button>
    </>}
    {data.request ? <>
      <p className="min-w-0 text-sm wrap-anywhere">{text('now.pending', { version: data.request.version,
        name: data.request.requestedByName ?? text('requester.removed'), time: instantLabel(data.request.requestedAt) })}</p>
      <Button type="button" variant="outline" className="w-full sm:w-auto" disabled={busy || loading} onClick={() => void cancel('cancelled')}>{text('now.withdraw')}</Button>
    </> : data.offer ? <>
      <div className="flex min-w-0 flex-col gap-1 text-sm sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-3">
        <p className="min-w-0 wrap-anywhere">{text('now.offer', { version: data.offer.version })}</p>
        <a href={data.offer.releaseUrl} target="_blank" rel="noreferrer"
          className="inline-flex min-h-11 items-center font-medium underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{text('now.notes')}</a>
      </div>
      <Button type="button" className="w-full sm:w-auto" disabled={busy || loading} onClick={() => { setNotice(null); setConfirming(data.offer!.version); }}>{text('now.button')}</Button>
    </> : <p className="text-sm text-muted-foreground">{text('now.none')}</p>}
    {last && <p className="text-sm text-muted-foreground">{text('now.last.' + last.result, { version: last.version, time: instantLabel(last.attemptedAt) })}</p>}
    <p role="status" aria-live="polite" className="text-sm text-muted-foreground">
      {notice === 'requested' ? text('now.requested') : notice === 'cancelled' ? text('now.cancelled')
        : notice === 'dismissed' ? text('now.dismissed') : notice === 'changed' ? text('now.changed') : ''}
    </p>
    {notice === 'failed' && confirming === null && <Alert variant="error" focusOnReveal>{text('now.failed')}</Alert>}
    {confirming !== null && <Dialog title={text('now.confirmTitle', { version: confirming })} description={text('now.confirmBody', { version: confirming })}
      closeLabel={text('now.close')} dismissible={!busy} onClose={() => setConfirming(null)}>
      <div className="space-y-4">
        {notice === 'failed' && <Alert variant="error" focusOnReveal>{text('now.failed')}</Alert>}
        <DialogActions>
          <Button type="button" disabled={busy} onClick={() => void request(confirming)}>{text('now.confirm')}</Button>
          <DialogCancel type="button" variant="outline" disabled={busy}>{text('now.keep')}</DialogCancel>
        </DialogActions>
      </div>
    </Dialog>}
  </section>;
}
