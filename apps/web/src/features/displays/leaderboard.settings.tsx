// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { defaultLeaderboardStyle, displayPagePath, leaderboardSettingsResponseSchema, leaderboardStyles, type LeaderboardSettings }
  from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { qrDataUrl } from '../../lib/qr.js';
import { parseResponse } from '../../lib/response.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Label } from '../../components/ui/label.js';
import type { DisplayMessage, DisplayPanelProps } from './panel.js';

const text = (key: string) => t('displays/leaderboard:' + key);
type Draft = Omit<LeaderboardSettings, 'revision'>;
const draftOf = (settings: LeaderboardSettings): Draft =>
  ({ enabled: settings.enabled, includeMinors: settings.includeMinors, style: settings.style, showPhotos: settings.showPhotos });
const sameDraft = (a: Draft, b: Draft) =>
  a.enabled === b.enabled && a.includeMinors === b.includeMinors && a.style === b.style && a.showPhotos === b.showPhotos;

/**
 * The leaderboard's settings in Gym displays: on or off, whether members under 18 show, with the hint on how a member
 * without a birth date counts, whether member photos show, with the hint on whose photo shows, and the board's style.
 * While the leaderboard is on and the display link exists, it shows the page's URL and QR code.
 *
 * The panel saves with the revision of the settings it shows. It reports a save's new revision to the link only when
 * the save started from the link's own revision, so the link never takes a revision for a state it hasn't loaded; and
 * when the link's revision moves on without it, it reloads its settings, keeping unsaved changes only if they are
 * still what was saved.
 */
export function LeaderboardDisplaySettings({ token, revision, onRevision }: DisplayPanelProps) {
  const [saved, setSaved] = useState<LeaderboardSettings | null>(null);
  const [draft, setDraft] = useState<Draft>({ enabled: false, includeMinors: false, style: defaultLeaderboardStyle, showPhotos: true });
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState<DisplayMessage | null>(null);
  const shown = useRef<LeaderboardSettings | null>(null);
  const load = useCallback(async () => {
    const result = await api.GET('/api/displays/leaderboard');
    if (!result.response.ok) throw new Error();
    return parseResponse(leaderboardSettingsResponseSchema, result.data).data;
  }, []);
  const show = useCallback((next: LeaderboardSettings, keepDraft = false) => {
    shown.current = next; setSaved(next);
    if (!keepDraft) setDraft(draftOf(next));
  }, []);
  useEffect(() => {
    let active = true;
    void load().then((next) => { if (active) show(next); })
      .catch(() => { if (active) setMessage({ error: true, text: text('error'), opening: true }); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [load, show]);
  useEffect(() => {
    if (!shown.current || shown.current.revision === revision) return;
    let active = true;
    void load().then((next) => {
      if (!active) return;
      const before = shown.current, same = before !== null && sameDraft(draftOf(before), draftOf(next));
      show(next, same);
      if (!same) setMessage({ error: true, text: text('conflict') });
    }).catch(() => { if (active) setMessage({ error: true, text: text('error') }); });
    return () => { active = false; };
  }, [revision, load, show]);
  const url = token && saved?.enabled ? window.location.origin + displayPagePath(token, 'leaderboard') : '';
  const qr = useMemo(() => {
    if (!url) return '';
    try { return qrDataUrl(url); } catch { return ''; }
  }, [url]);
  async function save() {
    if (!saved) return;
    setBusy(true); setMessage(null);
    const from = saved.revision, linkCurrent = from === revision;
    try {
      const result = await api.PUT('/api/displays/leaderboard', { body: { ...draft, revision: from } });
      if (result.response.status === 409) {
        show(await load());
        setMessage({ error: true, text: text('conflict') });
        return;
      }
      if (!result.response.ok) throw new Error();
      const next = parseResponse(leaderboardSettingsResponseSchema, result.data).data;
      show(next);
      if (linkCurrent) onRevision(next.revision);
      setMessage({ error: false, text: text('saved') });
    } catch { setMessage({ error: true, text: text('error') }); }
    finally { setBusy(false); }
  }
  const changed = saved !== null && !sameDraft(draftOf(saved), draft);
  return <section className="min-w-0 space-y-3" aria-labelledby="leaderboard-settings-title">
    <h3 id="leaderboard-settings-title" className="font-semibold">{text('settingsTitle')}</h3>
    <p>{text('settingsHelp')}</p>
    {message && (message.error ? <Alert variant="error" focusOnReveal={!message.opening}>{message.text}</Alert> : <Alert>{message.text}</Alert>)}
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
      <Button disabled={busy || !changed} onClick={() => void save()}>{text('save')}</Button>
      {saved.enabled && !token && <p>{text('linkOff')}</p>}
      {url && <div className="space-y-2">
        <h4 className="font-semibold">{text('pageTitle')}</h4>
        {qr ? <img src={qr} alt={text('qrAlt')} className="h-auto w-full max-w-48 bg-white"/> : <p role="status">{text('qrFailed')}</p>}
        <code className="block break-all select-all">{url}</code>
        <Button variant="outline" asChild><a href={url} target="_blank" rel="noreferrer">{text('open')}</a></Button>
      </div>}
    </>}
  </section>;
}
