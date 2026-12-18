// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { defaultLeaderboardStyle, displayPagePath, leaderboardSettingsResponseSchema, leaderboardStyles, type LeaderboardSettings,
  type LeaderboardSettingsState } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { formatCount } from '../../lib/count.js';
import { t } from '../../lib/i18n.js';
import { qrDataUrl } from '../../lib/qr.js';
import { parseResponse } from '../../lib/response.js';
import { Button } from '../../components/ui/button.js';
import { Label } from '../../components/ui/label.js';
import { useDemoDiscoveryStatus, useDemoMode } from '../demo/notice.js';
import { DisplayAlert, focusIfLost } from './message.js';
import type { DisplayMessage, DisplayPanelProps } from './panel.js';

const text = (key: string) => t('displays/leaderboard:' + key);
type Draft = Omit<LeaderboardSettings, 'revision'>;
const draftOf = (settings: LeaderboardSettings): Draft =>
  ({ enabled: settings.enabled, includeMinors: settings.includeMinors, style: settings.style, showPhotos: settings.showPhotos });
const sameDraft = (a: Draft, b: Draft) =>
  a.enabled === b.enabled && a.includeMinors === b.includeMinors && a.style === b.style && a.showPhotos === b.showPhotos;

/**
 * The leaderboard's settings in Gym displays: on or off, whether members under 18 show, with the hint on how a member
 * without a birth date counts and how many are left out that way, whether member photos show, with the hint on whose
 * photo shows, and the board's style. While the leaderboard is on and the display link exists, it shows the page's URL
 * and QR code (no code on the shared demo, nor before demo discovery has answered).
 *
 * The panel saves with the revision of the settings it shows. It reports a save's new revision to the link only when
 * the save started from the link's own revision, so the link never takes a revision for a state it hasn't loaded; and
 * when the link's revision moves past it, it reloads its settings, with Save off until it has, keeping unsaved changes
 * only if what was saved didn't change. When the link has a read to make up (`readMissed` answers with it), a save
 * reads the settings again first, and goes ahead from their revision unless what was saved changed.
 */
export function LeaderboardDisplaySettings({ token, revision, onRevision, readMissed, waiting = false, onSending }: DisplayPanelProps & {
  readonly readMissed?: () => Promise<{ readonly revision: number } | null>;
  /** Set while the link is being read again or changed, so its revision may be about to move: Save is off. */
  readonly waiting?: boolean;
  /** Reports a save under way, from its first request to its last: the link's actions wait for it. */
  readonly onSending?: (sending: boolean) => void;
}) {
  const mode = useDemoMode(), discovery = useDemoDiscoveryStatus();
  const codes = discovery === 'ready' && mode !== 'showcase';
  const [saved, setSaved] = useState<LeaderboardSettingsState | null>(null);
  const [draft, setDraft] = useState<Draft>({ enabled: false, includeMinors: false, style: defaultLeaderboardStyle, showPhotos: true });
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState<DisplayMessage | null>(null);
  const shown = useRef<LeaderboardSettingsState | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** Set by Try again until its read answers. */
  const asked = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  /** Set while a refused save's read has failed: the shown settings are known to be out of date. */
  const [outdated, setOutdated] = useState(false);
  const load = useCallback(async () => {
    const result = await api.GET('/api/displays/leaderboard');
    if (!result.response.ok) throw new Error();
    return parseResponse(leaderboardSettingsResponseSchema, result.data).data;
  }, []);
  const show = useCallback((next: LeaderboardSettingsState, keepDraft = false) => {
    shown.current = next; setSaved(next); setOutdated(false);
    if (!keepDraft) setDraft(draftOf(next));
  }, []);
  // The first read, the read after the link's revision passes the shown one, and the read Try again asks for. A revision
  // that moves while a read is under way starts another, so an answer from before the change is never shown.
  useEffect(() => {
    if (!asked.current && shown.current && shown.current.revision >= revision) return;
    let active = true;
    void load().then((next) => {
      // A save made while this read was under way has the newer answer.
      if (!active || (shown.current && next.revision < shown.current.revision)) return;
      const before = shown.current, own = asked.current;
      asked.current = false;
      const same = before !== null && sameDraft(draftOf(before), draftOf(next));
      show(next, same);
      if (before && !same) setMessage({ error: true, text: text('conflict') });
      else setMessage((current) => current?.retry ? null : current);
      if (!before) setBusy(false);
      if (own) focusIfLost(heading.current);
    }).catch(() => {
      if (!active) return;
      const first = shown.current === null, own = asked.current;
      asked.current = false;
      setMessage({ error: true, text: text('loadFailed'), opening: first && !own, retry: true });
      if (first) setBusy(false);
    });
    return () => { active = false; };
  }, [revision, attempt, load, show]);
  function retry() {
    asked.current = true;
    if (!shown.current) setBusy(true);
    setMessage(null); setAttempt((count) => count + 1);
  }
  const url = token && saved?.enabled ? window.location.origin + displayPagePath(token, 'leaderboard') : '';
  const qr = useMemo(() => {
    if (!url) return '';
    try { return qrDataUrl(url); } catch { return ''; }
  }, [url]);
  async function save() {
    if (!saved) return;
    setBusy(true); setMessage(null); onSending?.(true);
    let from = saved.revision, linkRevision = revision;
    try {
      const link = await readMissed?.();
      if (link) {
        const current = await load();
        if (!sameDraft(draftOf(saved), draftOf(current))) {
          show(current);
          setMessage({ error: true, text: text('conflict') });
          return;
        }
        show(current, true);
        from = current.revision; linkRevision = link.revision;
      }
      const result = await api.PUT('/api/displays/leaderboard', { body: { ...draft, revision: from } });
      if (result.response.status === 409) {
        try {
          show(await load());
          setMessage({ error: true, text: text('conflict') });
        } catch {
          setOutdated(true);
          setMessage({ error: true, text: text('loadFailed'), retry: true });
        }
        return;
      }
      if (!result.response.ok) throw new Error();
      const next = parseResponse(leaderboardSettingsResponseSchema, result.data).data;
      show(next);
      if (from === linkRevision) onRevision(next.revision);
      setMessage({ error: false, text: text('saved') });
    } catch { setMessage({ error: true, text: text('error') }); }
    finally { setBusy(false); onSending?.(false); }
  }
  const changed = saved !== null && !sameDraft(draftOf(saved), draft);
  // A save from a revision the link has passed, or one a save was just refused at, would be refused and drop the
  // change, so it waits for the read.
  const behind = saved !== null && (saved.revision < revision || outdated);
  return <section className="min-w-0 space-y-3" aria-labelledby="leaderboard-settings-title">
    <h3 id="leaderboard-settings-title" ref={heading} tabIndex={-1} className="font-semibold">{text('settingsTitle')}</h3>
    <p>{text('settingsHelp')}</p>
    <DisplayAlert message={message} onRetry={retry}/>
    {busy && !saved && <p role="status">{text('loading')}</p>}
    {saved && <>
      <Label className="flex min-h-11 items-center gap-3">
        <input type="checkbox" className="size-5 shrink-0" checked={draft.enabled} disabled={busy}
          onChange={(event) => setDraft((current) => ({ ...current, enabled: event.target.checked }))}/>
        {text('enabled')}
      </Label>
      <Label className="flex min-h-11 items-center gap-3">
        <input type="checkbox" className="size-5 shrink-0" checked={draft.includeMinors} disabled={busy} aria-describedby="leaderboard-minors-hint"
          onChange={(event) => setDraft((current) => ({ ...current, includeMinors: event.target.checked }))}/>
        {text('includeMinors')}
      </Label>
      <p id="leaderboard-minors-hint" className="text-sm text-muted-foreground">{text('minorsHint')}</p>
      {!draft.includeMinors && saved.undatedMembers > 0 && <p className="text-sm">
        {t('displays/leaderboard:undated', { count: saved.undatedMembers, number: formatCount(saved.undatedMembers) })}</p>}
      <Label className="flex min-h-11 items-center gap-3">
        <input type="checkbox" className="size-5 shrink-0" checked={draft.showPhotos} disabled={busy} aria-describedby="leaderboard-photos-hint"
          onChange={(event) => setDraft((current) => ({ ...current, showPhotos: event.target.checked }))}/>
        {text('showPhotos')}
      </Label>
      <p id="leaderboard-photos-hint" className="text-sm text-muted-foreground">{text('photosHint')}</p>
      <fieldset className="min-w-0 space-y-2" aria-describedby="leaderboard-style-help">
        <legend className="font-medium">{text('style')}</legend>
        <p id="leaderboard-style-help" className="text-sm text-muted-foreground">{text('styleHelp')}</p>
        <div className="grid min-w-0 gap-2 sm:grid-cols-2">
          {leaderboardStyles.map((style) => <Label key={style}
            className="flex min-h-11 min-w-0 items-start gap-3 rounded-md border border-border p-3 has-[:checked]:border-primary">
            <input type="radio" name="leaderboard-style" value={style} className="mt-0.5 size-5 shrink-0 accent-primary" checked={draft.style === style}
              disabled={busy} aria-labelledby={'leaderboard-style-' + style} aria-describedby={'leaderboard-style-' + style + '-help'}
              onChange={() => setDraft((current) => ({ ...current, style }))}/>
            <span className="min-w-0 space-y-1">
              <span id={'leaderboard-style-' + style} className="block font-medium">{text('style.' + style)}</span>
              <span id={'leaderboard-style-' + style + '-help'} className="block text-sm font-normal text-muted-foreground">{text('style.' + style + 'Help')}</span>
            </span>
          </Label>)}
        </div>
      </fieldset>
      <Button disabled={busy || waiting || behind || !changed} onClick={() => void save()}>{text('save')}</Button>
      {saved.enabled && !token && <p>{text('linkOff')}</p>}
      {url && <div className="space-y-2">
        <h4 className="font-semibold">{text('pageTitle')}</h4>
        {codes && (qr ? <img src={qr} alt={text('qrAlt')} className="h-auto w-full max-w-48 bg-white"/> : <p role="status">{text('qrFailed')}</p>)}
        <code className="block break-all select-all">{url}</code>
        <Button variant="outline" asChild><a href={url} target="_blank" rel="noreferrer">{text('open')}</a></Button>
      </div>}
    </>}
  </section>;
}
