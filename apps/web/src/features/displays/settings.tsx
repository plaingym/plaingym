// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { displayLinkResponseSchema, displayPagePath, roundTimerListResponseSchema,
  type DisplayLinkState } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { useGymTime } from '../../lib/instant.js';
import { qrDataUrl } from '../../lib/qr.js';
import { parseResponse } from '../../lib/response.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { CheckboxField } from '../../components/ui/select.js';
import { useDemoDiscoveryStatus, useDemoMode } from '../demo/notice.js';
import { DocumentsDisplaySettings } from './documents.settings.js';
import { LeaderboardDisplaySettings } from './leaderboard.settings.js';
import { DisplayAlert, focusIfLost } from './message.js';
import type { DisplayMessage } from './panel.js';

const text = (key: string, values?: Record<string, string>) => t('displays/link:' + key, values);
type Change = 'create' | 'regenerate' | 'off';

/**
 * Settings → Gym displays: the display link with its URL and QR code, Regenerate (after a confirm, as every screen's
 * old link stops) and Turn off, then the leaderboard and documents panels. When the gym has timers, the Regenerate
 * confirm can also change their public addresses; the box starts unticked each time. The shared demo shows no QR
 * codes here or in the panels: its addresses stop working when its gym is replaced. Nor does any gym while demo
 * discovery is pending or has failed, as the shared demo can't be told from a gym then.
 */
export function GymDisplaysSettings() {
  const mode = useDemoMode(), discovery = useDemoDiscoveryStatus();
  const codes = discovery === 'ready' && mode !== 'showcase';
  const { instantLabel } = useGymTime();
  const [state, setState] = useState<DisplayLinkState | null>(null);
  const [busy, setBusy] = useState(true);
  /** Reads of the link after a document change still under way: the link's actions and the leaderboard's Save wait for them. */
  const [rereading, setRereading] = useState(0);
  /** Set while the leaderboard panel is saving: both share one revision, so the link's actions wait for it. */
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<DisplayMessage | null>(null);
  const [confirming, setConfirming] = useState<'regenerate' | 'off' | null>(null);
  /** Whether the Regenerate confirm offers to change the timers' addresses; null while it asks for the timers. */
  const [offerTimers, setOfferTimers] = useState<boolean | null>(null);
  const [changeTimers, setChangeTimers] = useState(false);
  const [copied, setCopied] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  /** Set while a refused change's read has failed: the read that works still says the change was refused. */
  const refused = useRef(false);
  /** Set while the read after a document change has failed: the revision shown may be an old one. */
  const missed = useRef(false);
  const load = useCallback(async () => {
    const result = await api.GET('/api/displays/link');
    if (!result.response.ok) throw new Error();
    const next = parseResponse(displayLinkResponseSchema, result.data).data;
    missed.current = false;
    return next;
  }, []);
  /** Before a change after such a failure: reads the link again. Null when there is no read to make up. */
  const readMissed = useCallback(async () => {
    if (!missed.current) return null;
    const next = await load();
    // A newer read of the link may have answered while this one was under way.
    setState((current) => current && next.revision >= current.revision ? next : current);
    return next;
  }, [load]);
  useEffect(() => {
    let active = true;
    void load().then((next) => {
      if (!active) return;
      setState(next);
      if (attempt > 0) focusIfLost(heading.current);
      if (refused.current) { refused.current = false; setMessage({ error: true, text: text('conflict') }); }
    }).catch(() => { if (active) setMessage({ error: true, text: text('loadFailed'), opening: attempt === 0, retry: true }); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [load, attempt]);
  function retry() { setBusy(true); setMessage(null); setAttempt((count) => count + 1); }
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 3_000);
    return () => clearTimeout(timer);
  }, [copied]);
  // Asked as the confirm opens, so a timer added since this section loaded counts.
  useEffect(() => {
    if (confirming !== 'regenerate') return;
    let active = true;
    void api.GET('/api/timers')
      .then((result) => parseResponse(roundTimerListResponseSchema, result.data).data.length > 0)
      // Not knowing, offer the box: ticked with no timers, it changes nothing.
      .catch(() => true)
      .then((offer) => { if (active) setOfferTimers(offer); });
    return () => { active = false; };
  }, [confirming]);
  function confirmRegenerate() { setOfferTimers(null); setChangeTimers(false); setConfirming('regenerate'); }
  const url = state?.link ? window.location.origin + displayPagePath(state.link.token) : '';
  const qr = useMemo(() => {
    if (!url) return '';
    try { return qrDataUrl(url); } catch { return ''; }
  }, [url]);
  async function change(kind: Change) {
    if (!state) return;
    const timers = kind === 'regenerate' && changeTimers;
    setBusy(true); setMessage(null); setConfirming(null); setCopied(false);
    refused.current = false;
    try {
      const read = await readMissed();
      // The link isn't the one shown, so somebody else changed it: this change is refused, as the server would.
      if (read && read.link?.token !== state.link?.token) { setMessage({ error: true, text: text('conflict') }); return; }
      const body = { revision: (read ?? state).revision };
      const result = kind === 'off' ? await api.DELETE('/api/displays/link', { body })
        : await api.POST('/api/displays/link', { body: timers ? { ...body, changeTimerAddresses: true } : body });
      if (result.response.status === 409) {
        try {
          setState(await load());
          setMessage({ error: true, text: text('conflict') });
        } catch { refused.current = true; setMessage({ error: true, text: text('loadFailed'), retry: true }); }
        return;
      }
      if (!result.response.ok) throw new Error();
      setState(parseResponse(displayLinkResponseSchema, result.data).data);
      setMessage({ error: false,
        text: text(kind === 'off' ? 'removed' : timers ? 'regeneratedWithTimers' : kind === 'regenerate' ? 'regenerated' : 'created') });
    } catch { setMessage({ error: true, text: text('error') }); }
    finally { setBusy(false); }
  }
  async function copy() {
    try { await navigator.clipboard.writeText(url); setCopied(true); }
    catch { setCopied(false); setMessage({ error: true, text: text('copyFailed') }); }
  }
  const onRevision = useCallback((revision: number) => setState((current) => current && { ...current, revision }), []);
  // A gym's first saved document change creates its display settings, so the link's state is read again and its actions
  // send the current revision. A failure here says nothing, as the document change was saved; the next change of the
  // link or the leaderboard reads again first.
  const onDocumentsChanged = useCallback(() => {
    setRereading((count) => count + 1);
    // A change made from here while this read was under way has the newer answer.
    void load().then((next) => setState((current) => current && next.revision >= current.revision ? next : current))
      .catch(() => { missed.current = true; })
      .finally(() => setRereading((count) => count - 1));
  }, [load]);
  /** The link is being read or changed. */
  const unsettled = busy || rereading > 0;
  const waiting = unsettled || saving;
  return <div className="min-w-0 space-y-4">
    <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold">{text('title')}</h2>
    <p>{text('help')}</p>
    <DisplayAlert message={message} onRetry={retry}/>
    {busy && !state && <p role="status">{text('loading')}</p>}
    {state && <div className="space-y-3">
      <h3 className="font-semibold">{text('linkTitle')}</h3>
      {!state.link && <>
        <p>{text('off')}</p>
        <Button disabled={waiting} onClick={() => void change('create')}>{text('create')}</Button>
      </>}
      {state.link && <>
        {codes && (qr ? <img src={qr} alt={text('qrAlt')} className="h-auto w-full max-w-64 bg-white"/> : <p role="status">{text('qrFailed')}</p>)}
        <code className="block break-all select-all">{url}</code>
        <p className="text-sm text-muted-foreground">{text('since', { date: instantLabel(state.link.createdAt) })}</p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={busy} onClick={() => void copy()}>{text(copied ? 'copied' : 'copy')}</Button>
          <Button variant="outline" asChild><a href={url} target="_blank" rel="noreferrer">{text('open')}</a></Button>
          <Button variant="outline" disabled={waiting} onClick={confirmRegenerate}>{text('regenerate')}</Button>
          <Button variant="outline" disabled={waiting} onClick={() => setConfirming('off')}>{text('turnOff')}</Button>
        </div>
      </>}
    </div>}
    {state && <LeaderboardDisplaySettings token={state.link?.token ?? null} revision={state.revision} onRevision={onRevision}
      readMissed={readMissed} waiting={unsettled} onSending={setSaving}/>}
    {state && <DocumentsDisplaySettings token={state.link?.token ?? null} revision={state.revision} onRevision={onRevision}
      onChanged={onDocumentsChanged}/>}
    {confirming && <Dialog title={text(confirming === 'off' ? 'turnOff' : 'regenerate')} closeLabel={text('close')} onClose={() => setConfirming(null)}>
      <p>{text(confirming === 'off' ? 'turnOffConfirm' : 'regenerateConfirm')}</p>
      {confirming === 'regenerate' && offerTimers && <div className="mt-3">
        <CheckboxField label={text('changeTimers')} checked={changeTimers} aria-describedby="display-link-timers-hint"
          onChange={(event) => setChangeTimers(event.target.checked)}/>
        <p id="display-link-timers-hint" className="text-sm text-muted-foreground">{text('changeTimersHint')}</p>
      </div>}
      <DialogActions className={confirming === 'regenerate' && offerTimers ? 'mt-3' : ''}>
        <Button disabled={waiting || (confirming === 'regenerate' && offerTimers === null)} onClick={() => void change(confirming)}>
          {text(confirming === 'off' ? 'turnOffConfirmButton' : 'regenerateConfirmButton')}</Button>
        <DialogCancel variant="outline">{text('cancel')}</DialogCancel>
      </DialogActions>
    </Dialog>}
  </div>;
}
