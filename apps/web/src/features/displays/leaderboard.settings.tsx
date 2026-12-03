// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { displayPagePath, leaderboardSettingsResponseSchema, type LeaderboardSettings } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { qrDataUrl } from '../../lib/qr.js';
import { parseResponse } from '../../lib/response.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Label } from '../../components/ui/label.js';
import type { DisplayPanelProps } from './panel.js';

const text = (key: string) => t('displays/leaderboard:' + key);
type Draft = Pick<LeaderboardSettings, 'enabled' | 'includeMinors'>;

/**
 * The leaderboard's settings in Gym displays: on or off, and whether members under 18 show, with the hint on how a
 * member without a birth date counts. While it is on and the display link exists, it shows the page's URL and QR code.
 *
 * The panel saves with the revision of the settings it shows. It reports a save's new revision to the link only when
 * the save started from the link's own revision, so the link never takes a revision for a state it hasn't loaded; and
 * when the link's revision moves on without it, it reloads its settings, keeping unsaved changes only if they are
 * still what was saved.
 */
export function LeaderboardDisplaySettings({ token, revision, onRevision }: DisplayPanelProps) {
  const [saved, setSaved] = useState<LeaderboardSettings | null>(null);
  const [draft, setDraft] = useState<Draft>({ enabled: false, includeMinors: false });
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const shown = useRef<LeaderboardSettings | null>(null);
  const load = useCallback(async () => {
    const result = await api.GET('/api/displays/leaderboard');
    if (!result.response.ok) throw new Error();
    return parseResponse(leaderboardSettingsResponseSchema, result.data).data;
  }, []);
  const show = useCallback((next: LeaderboardSettings, keepDraft = false) => {
    shown.current = next; setSaved(next);
    if (!keepDraft) setDraft({ enabled: next.enabled, includeMinors: next.includeMinors });
  }, []);
  useEffect(() => {
    let active = true;
    void load().then((next) => { if (active) show(next); })
      .catch(() => { if (active) setMessage({ error: true, text: text('error') }); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [load, show]);
  useEffect(() => {
    if (!shown.current || shown.current.revision === revision) return;
    let active = true;
    void load().then((next) => {
      if (!active) return;
      const before = shown.current, same = before !== null && before.enabled === next.enabled && before.includeMinors === next.includeMinors;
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
  const changed = saved !== null && (saved.enabled !== draft.enabled || saved.includeMinors !== draft.includeMinors);
  return <section className="min-w-0 space-y-3" aria-labelledby="leaderboard-settings-title">
    <h3 id="leaderboard-settings-title" className="font-semibold">{text('settingsTitle')}</h3>
    <p>{text('settingsHelp')}</p>
    {message && (message.error ? <Alert variant="error" focusOnReveal>{message.text}</Alert> : <Alert>{message.text}</Alert>)}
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
