// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { roundTimerLimit, roundTimerListResponseSchema, roundTimerResponseSchema, timerPresetListResponseSchema, type RoundTimer,
  type TimerPreset, type TimerPresetGroup } from '@plaingym/shared/contracts';
import { timerTotalSeconds } from '@plaingym/shared/timer-phase';
import { api, reasonsIn } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { qrDataUrl } from '../../lib/qr.js';
import { parseResponse } from '../../lib/response.js';
import { Alert } from '../../components/ui/alert.js';
import { Button, nameWrapClass, nameWrapMarker } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { Label } from '../../components/ui/label.js';
import { Select } from '../../components/ui/select.js';
import { useDemoDiscoveryStatus, useDemoMode } from '../demo/notice.js';
import { formatClock, sampleClock, type ClockSample } from './clock.js';
import { TimerControls } from './controls.js';
import { TimerForm } from './form.js';

const text = (key: string, values?: Record<string, string | number>) => t('timers/settings:' + key, values);
/** How often the open screen reads the timers again, so a run action shows on every open admin within about a second. */
const pollMs = 1000;
const timerPath = (key: string) => '/timer/' + encodeURIComponent(key);
/** Whichever of two copies of a timer is newer: a settings save, then a run action, moves its revisions on. */
const newer = (a: RoundTimer, b: RoundTimer) => a.revision !== b.revision ? (a.revision > b.revision ? a : b) : a.run.revision >= b.run.revision ? a : b;

/**
 * Settings → Timers: the gym's round timers, each with its total length, public link, QR code and a live control panel;
 * create, edit, give a new public address and delete. The panel's phase comes from the shared run, read again every
 * second while this is open, on a clock corrected by the server's time in each read.
 */
export function TimersSettings() {
  const [timers, setTimers] = useState<RoundTimer[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [offset, setOffset] = useState(0);
  const [editing, setEditing] = useState<RoundTimer | 'new' | null>(null);
  const [deleting, setDeleting] = useState<RoundTimer | null>(null);
  const [moving, setMoving] = useState<RoundTimer | null>(null);
  /** `later` marks a message a later read changed: nobody's action, so it takes no focus. */
  const [message, setMessage] = useState<{ error: boolean; text: string; later?: boolean } | null>(null);
  const reading = useRef<Promise<boolean> | null>(null);
  /** Counts this screen's own changes: a list asked for before one would undo it on screen. */
  const writes = useRef(0);
  /** The server's time from recent reads, which corrects this browser's clock as a timer screen does. */
  const samples = useRef<readonly ClockSample[]>([]);
  /** The wait a refused read was told to keep (429 with `Retry-After`): when it began and how long it lasts. */
  const pause = useRef({ from: 0, ms: 0 });
  /** The conflicts told of as not reloaded, each told again once a read works. */
  const unread = useRef<(() => void)[]>([]);
  /** Counts the changes asked from the list, so a conflict's message never replaces a later one's. */
  const latest = useRef(0);
  /** Whether the timers were read and shown: false for a read that was skipped, refused, failed or out of date. */
  const load = useCallback(async () => {
    const waited = Date.now() - pause.current.from;
    // A clock set back since the refusal ends the wait rather than stretching it.
    if (waited >= 0 && waited < pause.current.ms) return false;
    const asked = writes.current;
    try {
      const sentAt = Date.now();
      const result = await api.GET('/api/timers');
      const receivedAt = Date.now();
      // Too many reads from this address is no failure: keep what is shown and ask again once the wait is over.
      if (result.response.status === 429) {
        pause.current = { from: receivedAt, ms: Math.max(1, Number(result.response.headers.get('Retry-After')) || 5) * 1000 };
        return false;
      }
      if (!result.response.ok) throw new Error();
      const { data: next, serverTime } = parseResponse(roundTimerListResponseSchema, result.data);
      const sampled = sampleClock(samples.current, serverTime, sentAt, receivedAt);
      samples.current = sampled.samples;
      setOffset(sampled.offset);
      if (asked !== writes.current) return false;
      setTimers((current) => next.map((timer) => { const held = current?.find((entry) => entry.id === timer.id); return held ? newer(held, timer) : timer; }));
      setFailed(false);
      for (const tell of unread.current.splice(0)) tell();
      return true;
    } catch { setFailed(true); return false; }
  }, []);
  /** Reads the timers, sharing a read already on its way. */
  const read = useCallback(() => reading.current ??= load().finally(() => { reading.current = null; }), [load]);
  /**
   * A read asked for after this call: one already on its way may have left before the change. Tells as `load` answers,
   * so a conflict says the timer was reloaded only when it was; after a read that didn't work, it tells again once a
   * later one has, with `later` set, so no message stays calling a reloaded list out of date.
   */
  const reread = useCallback(async (tell: (reloaded: boolean, later?: boolean) => void) => {
    await reading.current;
    const reloaded = await read();
    if (!reloaded) unread.current.push(() => tell(true, true));
    tell(reloaded);
  }, [read]);
  useEffect(() => {
    void read();
    const interval = setInterval(() => { if (document.visibilityState !== 'hidden') void read(); }, pollMs);
    return () => clearInterval(interval);
  }, [read]);
  const replace = useCallback((timer: RoundTimer) => {
    writes.current++;
    setTimers((current) => (current ?? []).some((entry) => entry.id === timer.id)
      ? (current ?? []).map((entry) => entry.id === timer.id ? timer : entry) : [...(current ?? []), timer]);
  }, []);
  const conflict = (turn: number, reloadedKey: string) => reread((reloaded, later = false) => {
    if (turn === latest.current) setMessage({ error: true, text: text(reloaded ? reloadedKey : 'conflictNotReloaded'), later });
  });
  async function remove(timer: RoundTimer) {
    setDeleting(null); setMessage(null);
    const turn = ++latest.current;
    try {
      const result = await api.DELETE('/api/timers/{id}', { params: { path: { id: timer.id } }, body: { revision: timer.revision } });
      if (result.response.status === 409) { await conflict(turn, 'deleteConflict'); return; }
      if (result.response.status === 403 && reasonsIn(result.error).includes('demo_showcase_read_only')) return;
      if (!result.response.ok) throw new Error();
      writes.current++;
      setTimers((current) => (current ?? []).filter((entry) => entry.id !== timer.id));
      setMessage({ error: false, text: text('deleted', { name: timer.name }) });
    } catch { setMessage({ error: true, text: text('deleteError') }); }
  }
  /** Gives the timer a new public key: its old link stops working at once, and its run carries on. */
  async function newAddress(timer: RoundTimer) {
    setMoving(null); setMessage(null);
    const turn = ++latest.current;
    try {
      const result = await api.POST('/api/timers/{id}/public-key', { params: { path: { id: timer.id } }, body: { revision: timer.revision } });
      if (result.response.status === 409) { await conflict(turn, 'newAddressConflict'); return; }
      if (result.response.status === 403 && reasonsIn(result.error).includes('demo_showcase_read_only')) return;
      if (!result.response.ok) throw new Error();
      replace(parseResponse(roundTimerResponseSchema, result.data).data);
      setMessage({ error: false, text: text('newAddressDone', { name: timer.name }) });
    } catch { setMessage({ error: true, text: text('newAddressError') }); }
  }
  const full = (timers?.length ?? 0) >= roundTimerLimit;
  return <div className="min-w-0 space-y-4">
    <h2 className="text-lg font-semibold">{text('title')}</h2>
    <p>{text('help')}</p>
    {message && (message.error ? <Alert variant="error" focusOnReveal={!message.later}>{message.text}</Alert> : <Alert>{message.text}</Alert>)}
    {failed && <Alert variant={timers ? 'warning' : 'error'}>{text(timers ? 'readLost' : 'error')}</Alert>}
    {!timers && !failed && <p role="status">{text('loading')}</p>}
    {timers && <div className="space-y-2">
      <Button disabled={full} onClick={() => setEditing('new')}>{text('add')}</Button>
      {full && <p className="text-sm text-muted-foreground">{text('limit')}</p>}
    </div>}
    {timers?.length === 0 && <p>{text('empty')}</p>}
    {timers?.map((timer) => <TimerCard key={timer.id} timer={timer} clockOffset={offset} onChanged={replace} onStale={reread}
      onEdit={() => setEditing(timer)} onDelete={() => setDeleting(timer)} onNewAddress={() => setMoving(timer)} />)}
    {editing && <TimerForm timer={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} onStale={reread}
      onSaved={(saved) => { latest.current++; replace(saved); setEditing(null); setMessage({ error: false, text: text('saved', { name: saved.name }) }); }}
      presets={(fill) => <PresetPicker onPick={fill} />} />}
    {deleting && <Dialog title={text('deleteTitle')} closeLabel={text('close')} onClose={() => setDeleting(null)}>
      <p>{text('deleteConfirm', { name: deleting.name })}</p>
      <DialogActions>
        <Button variant="destructive" onClick={() => void remove(deleting)}>{text('deleteButton')}</Button>
        <DialogCancel variant="outline">{text('cancel')}</DialogCancel>
      </DialogActions>
    </Dialog>}
    {moving && <Dialog title={text('newAddressTitle')} closeLabel={text('close')} onClose={() => setMoving(null)}>
      <p>{text('newAddressConfirm', { name: moving.name })}</p>
      <DialogActions>
        <Button onClick={() => void newAddress(moving)}>{text('newAddressButton')}</Button>
        <DialogCancel variant="outline">{text('cancel')}</DialogCancel>
      </DialogActions>
    </Dialog>}
  </div>;
}

/** A preset's name with its rounds, short enough for a phone's picker. */
function presetLabel(preset: TimerPreset) {
  const rest = preset.restSeconds > 0 && preset.rounds > 1 ? text('presetOptionRest', { rest: formatClock(preset.restSeconds) }) : '';
  return text('presetOption', { name: preset.name, rounds: String(preset.rounds), round: formatClock(preset.roundSeconds), rest });
}

/**
 * **Add from a preset**, in the new-timer form: the content packs' ready-made timers, grouped by pack in the server's
 * order (the gym's applied packs first). Picking one fills the form; nothing is saved until the form is.
 */
function PresetPicker({ onPick }: { onPick: (preset: TimerPreset) => void }) {
  const id = useId();
  const [groups, setGroups] = useState<TimerPresetGroup[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let open = true;
    void (async () => {
      try {
        const result = await api.GET('/api/timer-presets');
        if (!result.response.ok) throw new Error();
        const next = parseResponse(timerPresetListResponseSchema, result.data).data;
        if (open) setGroups(next);
      } catch { if (open) setFailed(true); }
    })();
    return () => { open = false; };
  }, []);
  if (failed) return <p role="status" className="text-sm text-muted-foreground">{text('presetsError')}</p>;
  if (groups?.length === 0) return null;
  // IDs hold no slash, so the pair reads back unambiguously.
  const valueOf = (group: TimerPresetGroup, preset: TimerPreset) => `${group.packId}/${preset.id}`;
  function pick(value: string) {
    for (const group of groups ?? []) {
      const preset = group.presets.find((entry) => valueOf(group, entry) === value);
      if (preset) onPick(preset);
    }
  }
  return <div className="space-y-1">
    <Label htmlFor={id}>{text('presetField')}</Label>
    {/* Always back on the prompt: the fields can change after a pick, and picking the same preset again restores them. */}
    <Select id={id} value="" disabled={!groups} aria-describedby={`${id}-hint`} onChange={(event) => pick(event.target.value)}>
      <option value="" disabled>{text(groups ? 'presetChoose' : 'presetsLoading')}</option>
      {groups?.map((group) => <optgroup key={group.packId} label={group.packName}>
        {group.presets.map((preset) => <option key={preset.id} value={valueOf(group, preset)}>{presetLabel(preset)}</option>)}
      </optgroup>)}
    </Select>
    <p id={`${id}-hint`} className="text-sm text-muted-foreground">{text('presetHint')}</p>
  </div>;
}

interface CardProps {
  readonly timer: RoundTimer;
  readonly clockOffset: number;
  readonly onChanged: (timer: RoundTimer) => void;
  readonly onStale: (tell: (reloaded: boolean) => void) => void;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
  readonly onNewAddress: () => void;
}
function TimerCard({ timer, clockOffset, onChanged, onStale, onEdit, onDelete, onNewAddress }: CardProps) {
  const mode = useDemoMode(), discovery = useDemoDiscoveryStatus();
  const url = window.location.origin + timerPath(timer.publicKey);
  const qr = useMemo(() => { try { return qrDataUrl(url); } catch { return ''; } }, [url]);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timeout = setTimeout(() => setCopied(false), 3_000);
    return () => clearTimeout(timeout);
  }, [copied]);
  async function copy() {
    try { await navigator.clipboard.writeText(url); setCopied(true); } catch { setCopied(false); }
  }
  const rest = timer.restSeconds > 0 ? text('summaryRest', { rest: formatClock(timer.restSeconds) }) : '';
  // One round has no rest between rounds to tell of.
  const summary = text('summary', { count: timer.rounds, round: formatClock(timer.roundSeconds), rest });
  return <section aria-label={timer.name} className="min-w-0 space-y-3 rounded-lg border p-3">
    <div className="space-y-1">
      <h3 className={`font-semibold ${nameWrapClass}`} {...nameWrapMarker}>{timer.name}</h3>
      <p className="text-sm text-muted-foreground">{summary}</p>
      <p className="text-sm">{text('totalLength', { time: formatClock(timerTotalSeconds(timer)) })}</p>
    </div>
    {/* Keyed on the settings, not the revision: changed settings reset the panel, and a new public address leaves it alone. */}
    <TimerControls key={JSON.stringify([timer.id, timer.name, timer.rounds, timer.roundSeconds, timer.restSeconds, timer.prepSeconds, timer.warningSeconds])}
      timer={timer} clockOffset={clockOffset} onChanged={onChanged} onStale={onStale} />
    <div className="space-y-2">
      <p className="text-sm font-medium">{text('publicLink')}</p>
      <code className="block break-all select-all text-sm">{url}</code>
      {/* The shared demo's links stop working when its gym is replaced, so it offers no code to scan; nor does any
        gym while demo discovery is pending or has failed, as the shared demo can't be told from a gym then. */}
      {qr && discovery === 'ready' && mode !== 'showcase' &&<img src={qr} alt={text('qrAlt', { name: timer.name })} className="h-auto w-full max-w-40 bg-white"/>}
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" onClick={() => void copy()}>{text(copied ? 'copied' : 'copy')}</Button>
        <Button variant="outline" asChild><a href={url} target="_blank" rel="noreferrer">{text('open')}</a></Button>
        <Button variant="outline" onClick={onEdit}>{text('edit')}</Button>
        <Button variant="outline" onClick={onNewAddress}>{text('newAddress')}</Button>
        <Button variant="outline" onClick={onDelete}>{text('delete')}</Button>
      </div>
    </div>
  </section>;
}
