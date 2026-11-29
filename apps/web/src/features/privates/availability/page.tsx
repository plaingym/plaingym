// SPDX-License-Identifier: AGPL-3.0-only
import { useCallback, useEffect, useId, useState } from 'react';
import { canStaff, type StaffRole } from '@plaingym/shared';
import type { PrivateAvailability, PrivateAvailabilityWindow, PrivateInstructor, PrivateTimeOff } from '@plaingym/shared/contracts';
import { privateWallMinutes } from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import { useBootstrap } from '../../../app/context.js';
import { ApiError } from '../../../lib/api.js';
import { t } from '../../../lib/i18n.js';
import { instantLabel, wallTimeLabel } from '../../../lib/instant.js';
import { formatCount } from '../../../lib/count.js';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog, DialogCancel } from '../../../components/ui/dialog.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { Page, PageHeader, PageSection } from '../../../components/ui/page.js';
import { CheckboxField, Select } from '../../../components/ui/select.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/ui/states.js';
import { StackedItem, StackedList } from '../../../components/ui/table.js';
import { availabilityClient, type AvailabilityClient } from './api.js';

const text = (key: string, values?: Record<string, string | number>) => t('privates/availability:' + key, values);
/** Monday first, as the gym's week reads; weekday numbers stay 0 (Sunday) to 6. */
const weekOrder = [1, 2, 3, 4, 5, 6, 0] as const;
const pad = (value: number) => String(value).padStart(2, '0');
const wall = (minute: number) => pad(Math.floor(minute / 60)) + ':' + pad(minute % 60);
const startTimes = Array.from({ length: 96 }, (_, step) => wall(step * 15));
const endTimes = [...startTimes.slice(1), '24:00'];
const timeLabel = (value: string) => value === '24:00' ? text('midnight') : wallTimeLabel(value);
const windowRange = (row: Pick<PrivateAvailabilityWindow, 'startTime' | 'endTime'>) =>
  text('windowRange', { start: timeLabel(row.startTime), end: timeLabel(row.endTime) });
const timeOffRange = (row: PrivateTimeOff, timezone: string) =>
  text('timeOffRange', { start: instantLabel(row.startsAt, timezone), end: instantLabel(row.endsAt, timezone) });
const endAfterStart = (start: string, end: string) => privateWallMinutes(end) > privateWallMinutes(start);

/** The wording of each reason the server gives a 400; any other 400 (an oversized body, say) is the general save error. */
const invalidReasons = { end_before_start: 'endAfterStart', range_skipped: 'rangeSkipped', ended: 'ended' } as const;
/** A refusal's message key; a 409 other than an overlap, or a 404 (deleted since), means the row changed, so the screen reloads. */
function refusal(error: unknown): { key: string; reload: boolean } {
  if (error instanceof ApiError && error.status === 409)
    return error.reason.includes('window_overlaps') ? { key: 'overlaps', reload: false } : { key: 'changed', reload: true };
  if (error instanceof ApiError && error.status === 404) return { key: 'changed', reload: true };
  if (error instanceof ApiError && error.status === 403) return { key: 'forbidden', reload: false };
  if (error instanceof ApiError && error.status === 400) {
    const reason = Object.entries(invalidReasons).find(([code]) => error.reason.includes(code));
    return { key: reason?.[1] ?? 'saveError', reload: false };
  }
  return { key: 'saveError', reload: false };
}
function TimeSelect({ id, label, value, options, disabled, onChange }:
  { id: string; label: string; value: string; options: readonly string[]; disabled: boolean; onChange(value: string): void }) {
  // A window saved at an off-step minute (through the API) keeps its own time as a choice.
  const choices = options.includes(value) ? options : [...options, value].sort((a, b) => privateWallMinutes(a) - privateWallMinutes(b));
  return <div className="min-w-0 space-y-2"><Label htmlFor={id}>{label}</Label>
    <Select id={id} value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
      {choices.map(time => <option key={time} value={time}>{timeLabel(time)}</option>)}
    </Select></div>;
}

interface Done { message: string; tone?: 'info' | 'warning' | 'error'; reload: boolean }
interface DialogProps { client: AvailabilityClient; onClose(): void; onDone(done: Done): void }

/** Adds a window, or edits one; an edited window can be deleted from the same dialog after a confirmation. */
function WindowDialog({ client, instructorId, window, initialWeekday, onClose, onDone }:
  DialogProps & { instructorId: string; window?: PrivateAvailabilityWindow; initialWeekday: number }) {
  const initial = window ?? { weekday: initialWeekday, startTime: '09:00', endTime: '12:00' };
  const id = useId(), [weekday, setWeekday] = useState(initial.weekday);
  const [start, setStart] = useState(initial.startTime), [end, setEnd] = useState(initial.endTime);
  const [saving, setSaving] = useState(false), [error, setError] = useState(''), [confirming, setConfirming] = useState(false);
  // A new window may be saved as first shown; closing either kind asks first once its form differs from what it opened with.
  const edited = weekday !== initial.weekday || start !== initial.startTime || end !== initial.endTime;
  const changed = window ? edited : true;
  async function run(action: () => Promise<unknown>, message: string) {
    setSaving(true); setError('');
    try { await action(); onDone({ message, reload: true }); }
    catch (failure) {
      const { key, reload } = refusal(failure);
      if (reload) { onDone({ message: text(key), tone: 'error', reload: true }); return; }
      setError(text(key)); setSaving(false);
    }
  }
  function submit() {
    if (saving) return;
    if (!endAfterStart(start, end)) { setError(text('endAfterStart')); return; }
    void run(() => window ? client.updateWindow(window.id, { weekday, startTime: start, endTime: end, revision: window.revision })
      : client.createWindow(instructorId, { weekday, startTime: start, endTime: end }), text('saved'));
  }
  return <Dialog title={confirming ? text('deleteWindowTitle') : text('windowTitle')} closeLabel={text('close')} onClose={onClose}
    dismissible={!saving} unsavedChanges={!confirming && edited}>
    {confirming && window ? <div className="min-w-0 space-y-4">
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      <p>{text('deleteWindowHelp', { day: text('weekday.' + window.weekday), range: windowRange(window) })}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="destructive" className="w-full sm:w-auto" disabled={saving}
          onClick={() => void run(() => client.deleteWindow(window.id, window.revision), text('deleted'))}>{text('delete')}</Button>
        <Button variant="outline" className="w-full sm:w-auto" disabled={saving} onClick={() => { setConfirming(false); setError(''); }}>{text('cancel')}</Button>
      </div>
    </div> : <form className="min-w-0 space-y-4" onSubmit={event => { event.preventDefault(); submit(); }}>
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      <div className="min-w-0 space-y-2"><Label htmlFor={id + '-day'}>{text('weekdayLabel')}</Label>
        <Select id={id + '-day'} value={String(weekday)} disabled={saving} onChange={event => setWeekday(Number(event.target.value))}>
          {weekOrder.map(day => <option key={day} value={day}>{text('weekday.' + day)}</option>)}
        </Select></div>
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <TimeSelect id={id + '-start'} label={text('start')} value={start} options={startTimes} disabled={saving} onChange={setStart} />
        <TimeSelect id={id + '-end'} label={text('end')} value={end} options={endTimes} disabled={saving} onChange={setEnd} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="w-full sm:w-auto" disabled={saving || !changed}>{text('save')}</Button>
        {window && <Button type="button" variant="destructive" className="w-full sm:w-auto" disabled={saving}
          onClick={() => { setConfirming(true); setError(''); }}>{text('delete')}</Button>}
        <DialogCancel variant="outline" className="w-full sm:w-auto" disabled={saving}>{text('cancel')}</DialogCancel>
      </div>
    </form>}
  </Dialog>;
}

function TimeOffDialog({ client, instructorId, timezone, onClose, onDone }: DialogProps & { instructorId: string; timezone: string }) {
  const id = useId(), [today] = useState(() => localDate(new Date(), timezone)), [date, setDate] = useState(today);
  const [wholeDay, setWholeDay] = useState(true), [start, setStart] = useState('09:00'), [end, setEnd] = useState('17:00');
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  async function submit() {
    if (saving || !date) return;
    if (!wholeDay && !endAfterStart(start, end)) { setError(text('endAfterStart')); return; }
    setSaving(true); setError('');
    try {
      const { conflicts } = await client.createTimeOff(instructorId, wholeDay ? { date, wholeDay: true } : { date, startTime: start, endTime: end });
      onDone(conflicts.length ? { message: conflicts.length === 1 ? text('conflictsOne') : text('conflicts', { count: formatCount(conflicts.length) }),
        tone: 'warning', reload: true } : { message: text('saved'), reload: true });
    } catch (failure) {
      const { key, reload } = refusal(failure);
      if (reload) { onDone({ message: text(key), tone: 'error', reload: true }); return; }
      setError(text(key)); setSaving(false);
    }
  }
  return <Dialog title={text('timeOffTitle')} closeLabel={text('close')} onClose={onClose} dismissible={!saving}>
    <form className="min-w-0 space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      <div className="min-w-0 space-y-2"><Label htmlFor={id + '-date'}>{text('date')}</Label>
        <Input id={id + '-date'} type="date" required min={today} value={date} disabled={saving} onChange={event => setDate(event.target.value)} /></div>
      <CheckboxField label={text('wholeDay')} checked={wholeDay} disabled={saving} onChange={event => setWholeDay(event.target.checked)} />
      {!wholeDay && <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <TimeSelect id={id + '-start'} label={text('start')} value={start} options={startTimes} disabled={saving} onChange={setStart} />
        <TimeSelect id={id + '-end'} label={text('end')} value={end} options={endTimes} disabled={saving} onChange={setEnd} />
      </div>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="w-full sm:w-auto" disabled={saving || !date}>{text('save')}</Button>
        <DialogCancel variant="outline" className="w-full sm:w-auto" disabled={saving}>{text('cancel')}</DialogCancel>
      </div>
    </form>
  </Dialog>;
}

function DeleteTimeOffDialog({ client, row, timezone, onClose, onDone }: DialogProps & { row: PrivateTimeOff; timezone: string }) {
  const [saving, setSaving] = useState(false), [error, setError] = useState('');
  async function remove() {
    setSaving(true); setError('');
    try { await client.deleteTimeOff(row.id, row.revision); onDone({ message: text('deleted'), reload: true }); }
    catch (failure) {
      const { key, reload } = refusal(failure);
      if (reload) { onDone({ message: text(key), tone: 'error', reload: true }); return; }
      setError(text(key)); setSaving(false);
    }
  }
  return <Dialog title={text('deleteTimeOffTitle')} closeLabel={text('close')} onClose={onClose} dismissible={!saving}>
    <div className="min-w-0 space-y-4">
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      <p>{text('deleteTimeOffHelp', { range: timeOffRange(row, timezone) })}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="destructive" className="w-full sm:w-auto" disabled={saving} onClick={() => void remove()}>{text('delete')}</Button>
        <DialogCancel variant="outline" className="w-full sm:w-auto" disabled={saving}>{text('cancel')}</DialogCancel>
      </div>
    </div>
  </Dialog>;
}

type Editing = { kind: 'window'; window?: PrivateAvailabilityWindow; weekday: number } | { kind: 'timeOff' } | { kind: 'deleteTimeOff'; row: PrivateTimeOff };

function InstructorAvailability({ instructorId, canChange, timezone, client }:
  { instructorId: string; canChange: boolean; timezone: string; client: AvailabilityClient }) {
  const [data, setData] = useState<PrivateAvailability | null>(null), [failed, setFailed] = useState(false), [version, setVersion] = useState(0);
  const [editing, setEditing] = useState<Editing | null>(null), [notice, setNotice] = useState<Done | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    client.read(instructorId, controller.signal).then(setData).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [client, instructorId, version]);
  const done = useCallback((result: Done) => { setEditing(null); setNotice(result); if (result.reload) setVersion(value => value + 1); }, []);
  if (failed) return <ErrorState title={text('loadError')} onRetry={() => setVersion(value => value + 1)} />;
  if (!data || data.instructor.id !== instructorId) return <LoadingState />;
  const close = () => setEditing(null);
  return <div className="min-w-0 space-y-6">
    {!canChange && <Alert>{text('readOnly')}</Alert>}
    {notice && <Alert variant={notice.tone ?? 'info'} focusOnReveal={notice.tone === 'error'}>{notice.message}</Alert>}
    <PageSection title={text('week')} actions={canChange
      ? <Button className="w-full sm:w-auto" onClick={() => { setNotice(null); setEditing({ kind: 'window', weekday: 1 }); }}>{text('addWindow')}</Button>
      : undefined}>
      <ul className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-7">
        {weekOrder.map(day => {
          const windows = data.windows.filter(row => row.weekday === day);
          return <li key={day} className="min-w-0 space-y-2 rounded-xl border border-border p-3" aria-label={text('weekday.' + day)}>
            <h3 className="text-sm font-semibold">{text('weekday.' + day)}</h3>
            {windows.length === 0 && <p className="text-sm text-muted-foreground">{text('noWindows')}</p>}
            {windows.map(row => canChange
              ? <Button key={row.id} variant="outline" className="w-full" aria-label={text('editWindow', { range: windowRange(row) })}
                onClick={() => { setNotice(null); setEditing({ kind: 'window', window: row, weekday: row.weekday }); }}>{windowRange(row)}</Button>
              : <p key={row.id} className="text-sm">{windowRange(row)}</p>)}
          </li>;
        })}
      </ul>
    </PageSection>
    <PageSection title={text('timeOff')} actions={canChange
      ? <Button className="w-full sm:w-auto" onClick={() => { setNotice(null); setEditing({ kind: 'timeOff' }); }}>{text('addTimeOff')}</Button>
      : undefined}>
      {data.timeOff.length === 0 ? <p className="text-sm text-muted-foreground">{text('noTimeOff')}</p>
        : <StackedList>{data.timeOff.map(row => <StackedItem key={row.id} className="sm:flex-row sm:items-center sm:justify-between">
          <span>{timeOffRange(row, timezone)}</span>
          {canChange && <Button variant="outline" className="w-full sm:w-auto" aria-label={text('deleteTimeOff', { range: timeOffRange(row, timezone) })}
            onClick={() => { setNotice(null); setEditing({ kind: 'deleteTimeOff', row }); }}>{text('delete')}</Button>}
        </StackedItem>)}</StackedList>}
    </PageSection>
    {editing?.kind === 'window' && <WindowDialog client={client} instructorId={instructorId} initialWeekday={editing.weekday}
      {...(editing.window ? { window: editing.window } : {})} onClose={close} onDone={done} />}
    {editing?.kind === 'timeOff' && <TimeOffDialog client={client} instructorId={instructorId} timezone={timezone} onClose={close} onDone={done} />}
    {editing?.kind === 'deleteTimeOff' && <DeleteTimeOffDialog client={client} row={editing.row} timezone={timezone} onClose={close} onDone={done} />}
  </div>;
}

/** The caller's staff profile and roles in this gym, from the session: they pick what to show, the server decides access. */
export interface AvailabilityCaller { readonly staffProfileId: string | null; readonly roles: readonly StaffRole[] }
interface InstructorList { self: string | null; canManage: boolean; instructors: PrivateInstructor[] }

/**
 * Instructors pick only themselves; staff who read anyone's (`privates.book`) pick any instructor, and change one when
 * they manage. The list is the general instructor list; the caller's own instructor is the one on their staff profile.
 */
export function AvailabilityWorkspace({ timezone, caller, client = availabilityClient }:
  { timezone: string; caller: AvailabilityCaller; client?: AvailabilityClient }) {
  const id = useId(), [list, setList] = useState<InstructorList | null>(null), [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0), [selected, setSelected] = useState('');
  const canManage = canStaff(caller.roles, 'privates.manage'), readsAnyone = canManage || canStaff(caller.roles, 'privates.book');
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    client.instructors(controller.signal).then(rows => {
      const self = rows.find(row => caller.staffProfileId !== null && row.staffProfileId === caller.staffProfileId)?.id ?? null;
      const instructors = readsAnyone ? rows : rows.filter(row => row.id === self);
      setList({ self, canManage, instructors });
      setSelected(current => current && instructors.some(row => row.id === current) ? current : self ?? instructors[0]?.id ?? '');
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [client, attempt, caller.staffProfileId, readsAnyone, canManage]);
  const header = <PageHeader title={text('title')} description={text('help', { timezone })} />;
  if (failed) return <Page>{header}<ErrorState title={text('loadError')} onRetry={() => setAttempt(value => value + 1)} /></Page>;
  if (!list) return <Page>{header}<LoadingState /></Page>;
  if (!list.instructors.length) return <Page>{header}
    <EmptyState title={list.canManage || list.self ? text('noInstructors') : text('notInstructor')} /></Page>;
  const canChange = list.canManage || selected === list.self;
  const name = (row: PrivateInstructor) => row.active ? row.displayName : text('inactive', { name: row.displayName });
  return <Page>
    {header}
    {list.instructors.length > 1 && <div className="min-w-0 space-y-2 sm:max-w-sm"><Label htmlFor={id + '-instructor'}>{text('instructor')}</Label>
      <Select id={id + '-instructor'} value={selected} onChange={event => setSelected(event.target.value)}>
        {list.instructors.map(row => <option key={row.id} value={row.id}>{name(row)}</option>)}
      </Select></div>}
    {selected && <InstructorAvailability key={selected} instructorId={selected} canChange={canChange} timezone={timezone} client={client} />}
  </Page>;
}

export function AvailabilityPage() {
  const bootstrap = useBootstrap();
  if (bootstrap.isPending) return <LoadingState />;
  if (bootstrap.isError && !bootstrap.data) return <ErrorState onRetry={() => void bootstrap.refetch()} />;
  const { gym, session } = bootstrap.data;
  return <AvailabilityWorkspace key={gym.id + (session?.userId ?? '')} timezone={gym.timezone}
    caller={{ staffProfileId: session?.staffProfileId ?? null, roles: session?.roles ?? [] }} />;
}
