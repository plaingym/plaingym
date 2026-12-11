// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../lib/count.js';
import { instantLabel } from '../../lib/instant.js';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { localDate } from '@plaingym/shared/time';
import type { ClassBooking, ClassSession, Member } from '@plaingym/shared/contracts';
import type { ExtensionViewProps } from '../../lib/registries.js';
import { useBootstrap } from '../../app/context.js';
import { ApiError } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { Alert } from '../../components/ui/alert.js';
import { Autocomplete } from '../../components/ui/autocomplete.js';
import { Button } from '../../components/ui/button.js';
import { Pager } from '../../components/ui/pager.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { CheckboxField, Select, Textarea } from '../../components/ui/select.js';
import { useDialogOperation } from '../../components/ui/dialog.js';
import { EmptyState, LoadingState } from '../../components/ui/states.js';
import { bookingClient, type BookingCancelNotice } from './client.js';

const text = (key: string, values?: Record<string, string | number>) => t('bookings/bookings:' + key, values);
const status = (booking: ClassBooking) => text(booking.status, { rank: formatCount(booking.queueRank ?? 0) });
const errorText = (error: unknown) => text(error instanceof ApiError && error.status === 409 ? 'conflict' : 'error');
const sessionLabel = (session: ClassSession, timezone: string) => `${session.name} · ${instantLabel(session.startsAt, timezone)}`;

export function MemberBookingsPanel({ memberId }: ExtensionViewProps) { return memberId ? <Bookings key={memberId} memberId={memberId}/> : null; }
/** A member's bookings on their profile tab: each one cancels straight away. The session dialog's list is the attendance feature's. */
function Bookings({ memberId }: { memberId: string }) {
  const bootstrap = useBootstrap(), timezone = bootstrap.data?.gym?.timezone;
  const [reload, setReload] = useState(0), [offset, setOffset] = useState(0);
  // A quiet step back may fail. Keep the pager with the rows until its replacement arrives.
  const [shownOffset, setShownOffset] = useState(0);
  const [rows, setRows] = useState<{ key: string; name: string; booking: ClassBooking }[]>([]);
  const [total, setTotal] = useState(0), [loading, setLoading] = useState(true), [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState(''), [loadError, setLoadError] = useState(''), [notice, setNotice] = useState('');
  const [refreshing, setRefreshing] = useState(false), quietStep = useRef(false);
  useEffect(() => {
    if (!timezone) return;
    // Every load starts over, so a cancelled booking never stays actionable; only a step back to the last page with rows is quiet.
    const quiet = quietStep.current;
    quietStep.current = false;
    let active = true;
    if (!quiet) { setLoading(true); setActionError(''); setLoadError(''); setRows([]); }
    async function load() {
      const page = await bookingClient.list(memberId, offset);
      const sessions = await Promise.all([...new Set(page.data.map(row => row.sessionId))].map(id => bookingClient.session(id)));
      return { rows: page.data.map(booking => ({ key: booking.id, name: sessionLabel(sessions.find(row => row.id === booking.sessionId)!, timezone!), booking })), total: page.pagination.total };
    }
    void load().then(value => { if (active) {
      if (offset > 0 && value.rows.length === 0 && value.total <= offset) {
        quietStep.current = quiet;
        setOffset(Math.max(0, Math.floor((value.total - 1) / 50) * 50));
        return;
      }
      setLoadError(''); setRows(value.rows); setTotal(value.total); setShownOffset(offset);
    } })
      .catch(error => { if (active) setLoadError(errorText(error)); }).finally(() => { if (active) { setLoading(false); setRefreshing(false); } });
    return () => { active = false; };
  }, [memberId, timezone, offset, reload]);
  async function cancel(id: string) {
    if (saving) return; setSaving(true); setActionError(''); setNotice('');
    try {
      await bookingClient.cancel(id);
      setNotice(text('cancelledSaved')); setReload(value => value + 1);
    } catch (error) { setActionError(errorText(error)); } finally { setSaving(false); }
  }
  const busy = loading || saving;
  return <section className="min-w-0 space-y-4" aria-label={text('title')}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="min-w-0 text-lg font-semibold">{text('title')}</h3>
      <Button variant="outline" disabled={busy || refreshing} onClick={() => { setActionError(''); setRefreshing(true); setReload(value => value + 1); }}>{text('refresh')}</Button></div>
    {actionError && <Alert variant="error" focusOnReveal>{actionError}</Alert>}
    {(loadError || (bootstrap.isError && !bootstrap.data)) && <Alert variant="error">{loadError || text('error')}</Alert>}
    {notice && <p role="status">{notice}</p>}
    {(loading || bootstrap.isPending) && <LoadingState label={text('loading')}/>}
    {!loading && !loadError && rows.length === 0 && <EmptyState title={text('empty')}/>}
    <ul className="divide-y divide-border rounded-xl border border-border">{rows.map(row => <li key={row.key} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1"><p className="font-medium">{row.name}</p>
        <p className="text-sm">{status(row.booking)}</p></div>
      {row.booking.status !== 'cancelled' && <Button variant="outline" className="shrink-0" disabled={busy} aria-label={text('cancelNamed', { name: row.name })}
        onClick={() => void cancel(row.booking.id)}>{text('cancel')}</Button>}
    </li>)}</ul>
    <Pager offset={shownOffset} total={total} limit={50} disabled={busy} onChange={value => { setOffset(value); setReload(value => value + 1); }} previousLabel={text('previous')} nextLabel={text('next')}/>
    {timezone && <BookingForm memberId={memberId} timezone={timezone} disabled={busy}
      onSaved={booking => { setNotice(booking.status === 'waitlisted' ? text('waitlistSaved', { rank: formatCount(booking.queueRank!) }) : text('bookingSaved')); setOffset(0); setReload(value => value + 1); }}/ >}
  </section>;
}

/**
 * Asks before staff cancel a booking from a session's list, in place of that list. Both notice boxes start unticked;
 * with neither ticked, the member is not told. The note goes in the email only.
 */
export function CancelBookingForm({ name, busy, error, onKeep, onConfirm }:
  { name: string; busy: boolean; error: string; onKeep(): void; onConfirm(notice?: BookingCancelNotice): void }) {
  const [email, setEmail] = useState(false), [sms, setSms] = useState(false), [note, setNote] = useState('');
  const noteId = useId(), titleId = useId(), bodyId = useId(), title = useRef<HTMLHeadingElement>(null);
  // A containing dialog stays open while the request runs; its own dismissal guards a ticked box or a typed note.
  useDialogOperation(busy);
  useEffect(() => { title.current?.focus(); }, []);
  function submit(event: FormEvent) {
    event.preventDefault();
    const channels: BookingCancelNotice['channels'] = [...(email ? ['email' as const] : []), ...(sms ? ['sms' as const] : [])];
    onConfirm(channels.length ? { channels, ...(email && note.trim() ? { note } : {}) } : undefined);
  }
  return <form aria-labelledby={titleId} aria-describedby={bodyId} className="min-w-0 space-y-3 rounded-xl border border-border p-4 sm:p-6" onSubmit={submit}>
    <h3 id={titleId} ref={title} tabIndex={-1} className="text-lg font-semibold focus:outline-none">{text('cancelDialogTitle')}</h3>
    <p id={bodyId} className="text-sm text-muted-foreground">{text('cancelDialogBody', { name })}</p>
    {error && <Alert variant="error" focusOnReveal>{error}</Alert>}
    <CheckboxField name="notifyEmail" checked={email} disabled={busy} onChange={event => setEmail(event.target.checked)} label={text('cancelNotifyEmail')}/>
    <CheckboxField name="notifyText" checked={sms} disabled={busy} onChange={event => setSms(event.target.checked)} label={text('cancelNotifySms')}/>
    {email && <div className="space-y-1"><Label htmlFor={noteId}>{text('cancelNote')}</Label>
      <Textarea id={noteId} name="note" maxLength={1_000} value={note} disabled={busy} onChange={event => setNote(event.target.value)}/></div>}
    <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
      <Button type="button" variant="outline" disabled={busy} onClick={onKeep}>{text('cancelKeep')}</Button>
      <Button type="submit" variant="outline" className="border-destructive text-destructive" disabled={busy}>{text('cancelConfirm')}</Button>
    </div>
  </form>;
}

/** Books a member into a class: on a member's tab it picks the class, in a session's list it picks the member. */
export function BookingForm({ memberId, sessionId, timezone, disabled, onSaved, onSaving }: ExtensionViewProps & { timezone: string; disabled: boolean; onSaved(booking: ClassBooking): void; onSaving?(saving: boolean): void }) {
  const id = useId(), [member, setMember] = useState(memberId ?? ''), [session, setSession] = useState(sessionId ?? '');
  const [query, setQuery] = useState(''), [lookup, setLookup] = useState<{ query: string; members: Member[]; failed?: string } | null>(null), [searching, setSearching] = useState(false);
  const lookupSeq = useRef(0), chosenLabel = useRef('');
  const [date, setDate] = useState(() => localDate(new Date(), timezone)), [sessions, setSessions] = useState<ClassSession[]>([]);
  const [allowWaitlist, setAllowWaitlist] = useState(true), [saving, setSaving] = useState(false), [loading, setLoading] = useState(false), [error, setError] = useState('');
  useDialogOperation(saving);
  // The list around the form keeps its own actions off while a booking saves.
  useEffect(() => { onSaving?.(saving); }, [saving, onSaving]);
  useEffect(() => () => onSaving?.(false), [onSaving]);
  const selected = sessions.find(row => row.id === session);
  const [now, setNow] = useState(Date.now);
  const waitlistOpen = !!selected && now <= Date.parse(selected.cancelBefore);
  useEffect(() => {
    if (memberId) return;
    const trimmed = query.trim(), seq = ++lookupSeq.current;
    // Choosing a suggestion writes the member's own label into the box. That is not a new search:
    // keep the last result and stay quiet until the text changes again.
    if (member && chosenLabel.current && trimmed === chosenLabel.current) { setSearching(false); return; }
    setLookup(null);
    if (trimmed.length < 2) { setSearching(false); return; }
    setSearching(true);
    const timer = setTimeout(() => {
      void bookingClient.members(trimmed).then(rows => {
        if (seq !== lookupSeq.current) return;
        setLookup({ query: trimmed, members: rows });
      }).catch(error => {
        if (seq !== lookupSeq.current) return;
        setLookup({ query: trimmed, members: [], failed: errorText(error) });
      }).finally(() => { if (seq === lookupSeq.current) setSearching(false); });
    }, 250);
    return () => { clearTimeout(timer); if (lookupSeq.current === seq) lookupSeq.current++; };
  }, [query, member, memberId]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(timer);
      const current = Date.now(); setNow(current);
      const delay = selected ? Date.parse(selected.cancelBefore) - current + 1 : 0;
      // Long-lived forms and sleeping tabs still close at the first instant past the cutoff.
      if (delay > 0) timer = setTimeout(update, Math.min(delay, 86_400_000));
    };
    update(); window.addEventListener('focus', update);
    return () => { clearTimeout(timer); window.removeEventListener('focus', update); };
  }, [selected]);
  useEffect(() => {
    if (!sessionId && !date) return;
    let active = true; setLoading(true); if (!sessionId) setSession(''); setError(''); setSessions([]);
    const load = sessionId ? bookingClient.session(sessionId).then(row => [row]) : bookingClient.sessions(date, timezone);
    // A roster form keeps its session if the lookup fails: only the waitlist option, which needs the cutoff, goes.
    void load.then(rows => { if (active) setSessions(rows); })
      .catch(error => { if (active) setError(errorText(error)); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [date, timezone, sessionId]);
  const busy = disabled || saving || loading;
  const trimmedQuery = query.trim();
  const currentLookup = lookup?.query === trimmedQuery ? lookup : null;
  const memberOptions = currentLookup ? currentLookup.members.map(row => ({ id: row.id, label: `${row.firstName} ${row.lastName}` })) : [];
  const chosenMemberQuery = !!member && chosenLabel.current !== '' && trimmedQuery === chosenLabel.current;
  const lookupPending = !chosenMemberQuery && (searching || (trimmedQuery.length >= 2 && !currentLookup));
  const noMemberMatches = !!currentLookup && !currentLookup.failed && currentLookup.members.length === 0;
  return <form className="min-w-0 space-y-4 rounded-xl border border-border p-4 sm:p-6" onSubmit={event => {
    event.preventDefault(); if (busy || !member || !session) return;
    setSaving(true); setError('');
    void bookingClient.book({ memberId: member, sessionId: session,
      allowWaitlist: allowWaitlist && !!selected && Date.now() <= Date.parse(selected.cancelBefore) }).then(onSaved)
      .catch(error => setError(errorText(error))).finally(() => setSaving(false));
  }}>
    <h4 className="font-semibold">{text(memberId ? 'book' : 'addMember')}</h4>
    {error && <Alert variant="error" focusOnReveal>{error}</Alert>}
    {!memberId && <>
      <Autocomplete label={text('member')} query={query} value={member} emptyLabel={null}
        onQueryChange={setQuery} onChange={id => {
          setMember(id);
          chosenLabel.current = id ? memberOptions.find(row => row.id === id)?.label ?? '' : '';
        }}
        options={memberOptions} loading={lookupPending} disabled={busy}/>
      {currentLookup?.failed && <Alert variant="error">{currentLookup.failed}</Alert>}
      {noMemberMatches && <p role="status">{text('noMembers')}</p>}
    </>}
    {!sessionId && <><div className="space-y-2"><Label htmlFor={id + '-date'}>{text('date')}</Label><Input id={id + '-date'} type="date" value={date} disabled={busy} onChange={event => setDate(event.target.value)}/></div>
      <div className="space-y-2"><Label htmlFor={id + '-session'}>{text('session')}</Label><Select id={id + '-session'} value={session} disabled={busy} onChange={event => setSession(event.target.value)}>
        <option value="">{text('chooseSession')}</option>{sessions.map(row => <option key={row.id} value={row.id}>{sessionLabel(row, timezone)}</option>)}
      </Select></div>{!loading && sessions.length === 0 && <p>{text('noSessions')}</p>}</>}
    {waitlistOpen && <label className="flex min-h-11 cursor-pointer items-center gap-3" htmlFor={id + '-waitlist'}><input id={id + '-waitlist'} type="checkbox" checked={allowWaitlist} disabled={busy} onChange={event => setAllowWaitlist(event.target.checked)}/><span>{text('allowWaitlist')}</span></label>}
    <Button type="submit" className="w-full sm:w-auto" disabled={busy || !member || !session}>{text('book')}</Button>
  </form>;
}
