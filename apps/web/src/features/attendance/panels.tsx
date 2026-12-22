// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../lib/count.js';
import { useBootstrap } from '../../app/context.js';
import { timeLabel } from '../../lib/instant.js';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { canStaff } from '@plaingym/shared';
import { attendanceOverrideReasonLimit, type Attendance, type AttendanceActivity as Activity, type AttendanceTotals, type ClassBooking, type Member } from '@plaingym/shared/contracts';
import type { ExtensionViewProps } from '../../lib/registries.js';
import { displayLocale, t } from '../../lib/i18n.js';
import { AttendanceActivity } from '../../components/attendance-activity.js';
import { Alert } from '../../components/ui/alert.js';
import { Autocomplete } from '../../components/ui/autocomplete.js';
import { Button } from '../../components/ui/button.js';
import { Pager } from '../../components/ui/pager.js';
import { Dialog, useDialogOperation, useDialogSaved } from '../../components/ui/dialog.js';
import { Label } from '../../components/ui/label.js';
import { Select, Textarea } from '../../components/ui/select.js';
import { Badge, TableContainer } from '../../components/ui/table.js';
import { EmptyState, LoadingState } from '../../components/ui/states.js';
import { usePublishSessionCounts, useSessionChanged } from '../../lib/session-summary.js';
import { ApiError } from '../../lib/api.js';
import { MemberCredentialWarnings, warningBatch } from '../credentials/warning-badge.js';
import { BookingForm, CancelBookingForm } from '../bookings/panels.js';
import { bookingClient, type BookingCancelNotice } from '../bookings/client.js';
import { attendanceClient, CredentialCheckinRefused } from './client.js';

const text = (key: string, values?: Record<string, string | number>) => t('attendance/attendance:' + key, values);
const bookingText = (key: string, values?: Record<string, string | number>) => t('bookings/bookings:' + key, values);
const bookingError = (error: unknown) => bookingText(error instanceof ApiError && error.status === 409 ? 'conflict' : 'error');
/** How often an open session list reads again while its tab is visible, so it follows changes made elsewhere. */
const REFETCH_MS = 45_000;
/** A check-in a credential requirement refused, waiting for the reason staff give to record it anyway. */
type Override = { member: { id: string; name: string }; walkIn: boolean; types: readonly string[] };
/** Asks for the reason staff check in a member a credential check-in requirement refuses; the server audits it with the visit. */
function OverrideDialog({ description, types, saving, failed, onConfirm, onClose }: { description: string; types: readonly string[]; saving: boolean;
  failed: boolean; onConfirm(reason: string): void; onClose(): void }) {
  const [reason, setReason] = useState(''), fieldId = useId(), trimmed = reason.trim();
  return <Dialog title={text('overrideTitle')} description={description} closeLabel={text('overrideClose')} onClose={onClose} dismissible={!saving}>
    <form className="space-y-3" onSubmit={event => { event.preventDefault(); if (trimmed && !saving) onConfirm(trimmed); }}>
      {types.length > 0 && <p className="text-sm">{text('overrideTypes', { types: new Intl.ListFormat(displayLocale()).format(types) })}</p>}
      <div className="grid gap-2"><Label htmlFor={fieldId}>{text('overrideReason')}</Label>
        <Textarea id={fieldId} required maxLength={attendanceOverrideReasonLimit} rows={3} value={reason} disabled={saving}
          onChange={event => setReason(event.target.value)}/></div>
      {failed && <Alert variant="error" focusOnReveal>{text('error')}</Alert>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>{text('overrideCancel')}</Button>
        <Button type="submit" disabled={saving || !trimmed}>{text('overrideConfirm')}</Button>
      </div>
    </form>
  </Dialog>;
}
/**
 * The session dialog's one list of the people at a class: each person's booking and check-in on one row, with the
 * booking actions for staff who manage bookings and the check-in actions for staff who manage attendance.
 */
export function SessionListPanel({ sessionId }: ExtensionViewProps) {
  return sessionId ? <SessionList key={sessionId} sessionId={sessionId}/> : null;
}
/** Suggestions for a walk-in check-in: eligible members not already listed on the current page, looked up after a short pause in typing. */
function WalkIn({ disabled, listedIds, onChoose }: { disabled: boolean; listedIds: ReadonlySet<string>; onChoose(member: { id: string; name: string }): Promise<'saved' | 'skipped' | 'failed'> }) {
  const [query, setQuery] = useState(''), [lookup, setLookup] = useState<{ query: string; members: Member[]; failed?: boolean } | null>(null);
  const [searching, setSearching] = useState(false), [busyNotice, setBusyNotice] = useState(false), lookupSeq = useRef(0), listedIdsRef = useRef(listedIds);
  listedIdsRef.current = listedIds;
  useEffect(() => { if (!disabled) setBusyNotice(false); }, [disabled]);
  // A failed walk-in searches again, so a member the server refused leaves the picker instead of staying listed.
  const [searchAgain, setSearchAgain] = useState(0);
  useEffect(() => {
    const trimmed = query.trim(), seq = ++lookupSeq.current;
    setLookup(null);
    if (trimmed.length < 2) { setSearching(false); return; }
    setSearching(true);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          let pageRows = await attendanceClient.members(trimmed);
          if (seq !== lookupSeq.current) return;
          const rows: Member[] = [], seen = new Set<string>();
          const append = (batch: Member[]) => {
            for (const member of batch) {
              if (!seen.has(member.id)) { seen.add(member.id); rows.push(member); }
            }
          };
          append(pageRows);
          for (let pages = 1, offset = 50;
            pageRows.length === 50 && rows.filter(member => !listedIdsRef.current.has(member.id)).length < 10 && pages < 4;
            pages++, offset += 50) {
            try {
              pageRows = await attendanceClient.members(trimmed, offset);
            } catch {
              break;
            }
            if (seq !== lookupSeq.current) return;
            append(pageRows);
          }
          if (seq !== lookupSeq.current) return;
          setLookup({ query: trimmed, members: rows });
        } catch {
          if (seq === lookupSeq.current) setLookup({ query: trimmed, members: [], failed: true });
        } finally {
          if (seq === lookupSeq.current) setSearching(false);
        }
      })();
    }, 250);
    return () => { clearTimeout(timer); if (lookupSeq.current === seq) lookupSeq.current++; };
  }, [query, searchAgain]);
  const trimmed = query.trim(), current = lookup?.query === trimmed ? lookup : null;
  const options = current
    ? current.members.filter(row => !listedIds.has(row.id)).map(row => ({ id: row.id, label: `${row.firstName} ${row.lastName}` }))
    : [];
  return <div className="space-y-2">
    <Autocomplete label={text('walkIn')} query={query} value="" options={options} disabled={disabled}
      loading={searching || (trimmed.length >= 2 && !current)} onQueryChange={next => { setQuery(next); setBusyNotice(false); }} onChange={id => {
        const option = options.find(row => row.id === id);
        if (!option) return;
        void onChoose({ id: option.id, name: option.label }).then(outcome => {
          if (outcome === 'saved') { setQuery(''); setBusyNotice(false); }
          else if (outcome === 'skipped') setBusyNotice(true);
          else if (outcome === 'failed') { setLookup(null); setSearchAgain(value => value + 1); setBusyNotice(false); }
        });
      }}/>
    {busyNotice && <p role="status" className="text-sm text-muted-foreground">{text('walkInBusy')}</p>}
    {current?.failed && <Alert variant="error">{text('walkInError')}</Alert>}
  </div>;
}
type RosterPage = Awaited<ReturnType<typeof attendanceClient.roster>>;
/** Who is on the page and in what state: each member with their booking's ID, status and place, and their check-in. */
const participants = (page: RosterPage) => JSON.stringify([page.pagination.total, page.counts, ...[page.data, page.unlisted].map(rows => rows.map(row => [
  row.booking?.memberId ?? row.attendance?.memberId, row.displayName, row.birthday, row.booking?.id, row.booking?.status, row.booking?.queueRank, row.attendance?.id]))]);
const sameParticipants = (a: RosterPage, b: RosterPage) => participants(a) === participants(b);
const noEntries: RosterPage['unlisted'] = [];
/**
 * Feedback for the check-in this roster last recorded, tied to that attendance rather than to the member. `since` is the
 * number of roster reads started before it was recorded: only later reads say anything about it. `checkedIn` takes its
 * baseline from the first later read (`null` until then); `seen` is `pending` until that read arrives, `listed` while the
 * page shows the attendance, and `offPage` otherwise (triggering `verify` on the first off-page read and on each count drop;
 * `drops` increments for each verification so older `visitExists` answers are ignored).
 */
type Recorded = { attendanceId: string; memberId: string; name: string; at: string; walkIn: boolean; needsCredits: boolean;
  since: number; checkedIn: number | null; seen: 'pending' | 'listed' | 'offPage'; verify: boolean; drops: number };
/** What a successful read says about the recorded check-in; `null` once a read shows it was undone. */
function observe(recorded: Recorded | null, page: RosterPage, read: number, offset: number): Recorded | null {
  if (!recorded || read <= recorded.since) return recorded;
  const row = page.data.find(entry => (entry.booking?.memberId ?? entry.attendance?.memberId) === recorded.memberId);
  if (row) {
    if (row.attendance?.id === recorded.attendanceId)
      return recorded.seen === 'listed' && recorded.checkedIn === page.counts.checkedIn && !recorded.verify
        ? recorded
        : { ...recorded, seen: 'listed', checkedIn: page.counts.checkedIn, verify: false };
    return null;
  }
  if (offset === 0 && page.pagination.total <= 50) return null;
  if (recorded.checkedIn === null)
    return { ...recorded, seen: 'offPage', checkedIn: page.counts.checkedIn, verify: true, drops: recorded.drops + 1 };
  if (page.counts.checkedIn < recorded.checkedIn)
    return { ...recorded, seen: 'offPage', checkedIn: page.counts.checkedIn, verify: true, drops: recorded.drops + 1 };
  return recorded.seen === 'offPage' && recorded.checkedIn === page.counts.checkedIn
    ? recorded
    : { ...recorded, seen: 'offPage', checkedIn: page.counts.checkedIn };
}
/**
 * The whole session's counts: the eligible roster's, plus the bookings it leaves out (those of members who can't check
 * in and haven't), so a booking held by a Cancelled member still counts against the class.
 */
function sessionCounts(page: RosterPage) {
  const unlisted = (status: string) => page.unlisted.filter(entry => entry.booking?.status === status).length;
  return { ...page.counts, booked: page.counts.booked + unlisted('booked'), waitlisted: page.counts.waitlisted + unlisted('waitlisted') };
}
/** A cancelled booking leaves its row: a walk-in who checked in keeps the row without the booking. */
function withoutBooking(page: RosterPage, booking: ClassBooking): RosterPage {
  // `total` counts the eligible roster alone, so a booking that roster leaves out goes without lowering it.
  if (page.unlisted.some(item => item.booking?.id === booking.id))
    return { ...page, unlisted: page.unlisted.filter(item => item.booking?.id !== booking.id) };
  const entry = page.data.find(item => item.booking?.id === booking.id);
  if (!entry?.booking) return page;
  const data = entry.attendance ? page.data.map(item => item === entry ? { ...item, booking: null } : item) : page.data.filter(item => item !== entry);
  // The listed status, not the one confirmed: a read since then may have moved the booking off the waitlist.
  const counts = { ...page.counts }, status = entry.booking.status;
  if (status === 'booked') counts.booked = Math.max(0, counts.booked - 1);
  if (status === 'waitlisted') counts.waitlisted = Math.max(0, counts.waitlisted - 1);
  return { ...page, data, counts, pagination: { ...page.pagination, total: Math.max(0, page.pagination.total - (entry.attendance ? 0 : 1)) } };
}
/** An undone check-in leaves a booked row without its attendance, and removes a walk-in row. */
function withoutAttendance(page: RosterPage, attendance: Attendance): RosterPage {
  const entry = page.data.find(item => item.attendance?.id === attendance.id);
  if (!entry) return page;
  const counts = { ...page.counts, checkedIn: Math.max(0, page.counts.checkedIn - 1) };
  const data = entry.booking ? page.data.map(item => item === entry ? { ...item, attendance: null } : item) : page.data.filter(item => item !== entry);
  return { ...page, data, counts, pagination: { ...page.pagination, total: Math.max(0, page.pagination.total - (entry.booking ? 0 : 1)) } };
}
function SessionList({ sessionId }: { sessionId: string }) {
  const bootstrap = useBootstrap(), timezone = bootstrap.data?.gym?.timezone, roles = bootstrap.data?.session?.roles ?? [];
  // Each action stays behind the permission its route needs: booking actions behind bookings, check-ins behind attendance.
  const mayCheckIn = canStaff(roles, 'attendance.manage'), mayBook = canStaff(roles, 'bookings.manage');
  const markSaved = useDialogSaved(), walkInForm = useRef<HTMLFormElement>(null);
  const [offset, setOffset] = useState(0), [reload, setReload] = useState(0), [follow, setFollow] = useState(0);
  // Keep the page's offset alongside its rows so a page change hides the old rows until the new page arrives.
  const [shown, setShown] = useState<{ page: RosterPage; offset: number } | null>(null);
  const shownRef = useRef(shown);
  shownRef.current = shown;
  // Booked members whose visit was optimistically undone stay non-checkable until a successful read confirms eligibility.
  const [unconfirmed, setUnconfirmed] = useState<Set<string>>(new Set());
  // The attendance IDs whose check-in was recorded here without spending a credit.
  const [needsCredits, setNeedsCredits] = useState<Set<string>>(new Set());
  const [undoing, setUndoing] = useState<{ attendance: Attendance; name: string } | null>(null);
  const [override, setOverride] = useState<Override | null>(null);
  // A walk-in recorded from the reason dialog starts the picker afresh, as a walk-in saved from the picker clears it.
  const [walkInRound, setWalkInRound] = useState(0);
  // `changedAt` is the number of reads started before this list's last change: their answers predate it and are dropped.
  const [recorded, setRecorded] = useState<Recorded | null>(null), readsStarted = useRef(0), changedAt = useRef(0);
  const [loading, setLoading] = useState(true), [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false), [stale, setStale] = useState(false), [saveFailed, setSaveFailed] = useState(false);
  // A booking change's outcome: its refusal, or what it saved.
  const [bookingFailure, setBookingFailure] = useState(''), [notice, setNotice] = useState('');
  // Cancelling asks first, in place of the list (a session dialog keeps one dialog), with the notice choices.
  const [confirming, setConfirming] = useState<{ booking: ClassBooking; name: string } | null>(null);
  // Where focus goes when the confirmation closes: a kept booking's row button, or '' for the heading.
  const section = useRef<HTMLElement>(null), heading = useRef<HTMLHeadingElement>(null), returnTo = useRef<string | null>(null);
  const savingRef = useRef(false), focusHeading = useRef(false);
  useDialogOperation(saving);
  // The page and reload a read last started for: same offset and reload is a quiet follow-up; changed offset is a page change.
  const started = useRef<{ offset: number; reload: number } | null>(null);
  // The page the rows on screen came from: a failed read of another page has no rows for that offset to keep.
  const shownOffset = useRef<number | null>(null);
  const loudPending = useRef(false);
  useEffect(() => {
    let active = true;
    const previous = started.current;
    const pageChange = previous !== null && previous.offset !== offset;
    let quiet = previous !== null && previous.offset === offset && previous.reload === reload;
    quiet = quiet && !loudPending.current;
    loudPending.current = !quiet;
    started.current = { offset, reload };
    // A refresh keeps the current rows on screen until the new page arrives; a quiet read leaves the actions enabled.
    if (!quiet) setLoading(true);
    const read = ++readsStarted.current;
    void attendanceClient.roster(sessionId, offset).then(page => {
      if (!active || read <= changedAt.current) return;
      loudPending.current = false;
      // A page emptied by an undo falls back to the last page that still has rows.
      if (page.data.length === 0 && offset > 0) setOffset(Math.max(0, Math.floor((page.pagination.total - 1) / 50) * 50));
      else {
        shownOffset.current = offset;
        setShown(current => current && current.offset === offset && sameParticipants(current.page, page) ? current : { page, offset });
        setUnconfirmed(previousUnconfirmed => previousUnconfirmed.size ? new Set() : previousUnconfirmed);
        setLoadFailed(false); setStale(false);
        setRecorded(current => observe(current, page, read, offset));
      }
    }).catch(() => {
      if (!active || read <= changedAt.current) return;
      loudPending.current = false;
      if (quiet && shownOffset.current === offset) { setStale(true); return; }
      // A failed page change keeps the previous pager and checked-in count while hiding rows via shownOffset/currentPage.
      if (pageChange || shownOffset.current !== offset) {
        shownOffset.current = null;
        // The rows kept for the pager belong to no offset now, so stepping back to their page doesn't show them again while it loads.
        setShown(current => current && current.offset !== -1 ? { ...current, offset: -1 } : current);
      }
      setStale(false); setLoadFailed(true);
    })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [sessionId, offset, reload, follow]);
  const verifyId = recorded?.verify ? recorded.attendanceId : null;
  const verifyMemberId = recorded?.verify ? recorded.memberId : null;
  const verifyDrops = recorded?.verify ? recorded.drops : null;
  useEffect(() => {
    if (!verifyId || !verifyMemberId || verifyDrops === null) return;
    let active = true;
    const drops = verifyDrops;
    void attendanceClient.visitExists(verifyId, verifyMemberId, sessionId).then(
      exists => {
        if (!active) return;
        setRecorded(current => current?.attendanceId !== verifyId || current.drops !== drops ? current
          : exists ? { ...current, verify: false } : null);
      },
      () => {
        if (!active) return;
        setRecorded(current => current?.attendanceId !== verifyId || current.drops !== drops ? current
          : { ...current, verify: false });
      },
    );
    return () => { active = false; };
  }, [verifyId, verifyMemberId, verifyDrops, sessionId]);
  const refresh = () => setReload(value => value + 1);
  // Changes made elsewhere arrive by quiet reads of the current page, shown when the page's participants changed: each
  // change the session dialog reports (a capacity change can move the waitlist), and while the tab is visible every
  // 45 seconds, on window focus and when the tab becomes visible again (events within a second count once).
  const changed = useSessionChanged(), seenChanged = useRef(changed);
  useEffect(() => {
    if (changed === seenChanged.current) return;
    seenChanged.current = changed;
    setFollow(value => value + 1);
  }, [changed]);
  useEffect(() => {
    let lastBump = -Infinity;
    const bump = () => { if (!document.hidden && performance.now() - lastBump >= 1000) { lastBump = performance.now(); setFollow(value => value + 1); } };
    const timer = setInterval(bump, REFETCH_MS);
    window.addEventListener('focus', bump);
    document.addEventListener('visibilitychange', bump);
    return () => { clearInterval(timer); window.removeEventListener('focus', bump); document.removeEventListener('visibilitychange', bump); };
  }, []);
  const roster = shown?.page ?? null, currentPage = shown?.offset === offset ? shown.page : null;
  // The session dialog's summary shows the whole-session counts this list last read, marked stale while a read fails.
  const stalePublished = stale || loadFailed;
  const counts = useMemo(() => roster ? sessionCounts(roster) : null, [roster]);
  const publishedCounts = useMemo(() => counts ? { ...counts, stale: stalePublished } : null, [counts, stalePublished]);
  usePublishSessionCounts(publishedCounts);
  // Bookings the eligible roster leaves out follow it, on its last page.
  const unlisted = currentPage && offset + 50 >= currentPage.pagination.total ? currentPage.unlisted : noEntries;
  const listedIds = useMemo(
    () => new Set([...currentPage?.data ?? [], ...unlisted].map(entry => entry.booking?.memberId ?? entry.attendance!.memberId)),
    [currentPage, unlisted],
  );
  // One credential warnings read for the page's rows and the check-in just recorded.
  const warnings = useMemo(() => warningBatch([...listedIds, ...recorded ? [recorded.memberId] : []]), [listedIds, recorded]);
  async function checkIn(member: { id: string; name: string }, walkIn = false, overrideReason?: string): Promise<'saved' | 'skipped' | 'failed'> {
    if (saving || savingRef.current) return 'skipped';
    savingRef.current = true;
    setSaving(true); setSaveFailed(false); setRecorded(null); setNotice('');
    try {
      const attendance = await attendanceClient.record({ memberId: member.id, sessionId, programId: null, ...overrideReason ? { overrideReason } : {} });
      setOverride(null);
      if (walkIn && overrideReason) setWalkInRound(value => value + 1);
      changedAt.current = readsStarted.current;
      // Show a row check-in at once: a failed reload below keeps these rows, so the row must not offer Check in again.
      setShown(current => {
        if (!current) return current;
        const index = current.page.data.findIndex(
          entry => (entry.booking?.memberId ?? entry.attendance?.memberId) === member.id && entry.attendance === null,
        );
        if (index < 0) return current;
        const data = current.page.data.slice();
        data[index] = { ...data[index]!, attendance };
        return { ...current, page: { ...current.page, data, counts: { ...current.page.counts, checkedIn: current.page.counts.checkedIn + 1 } } };
      });
      const credits = attendance.needsCredits === true;
      if (credits) setNeedsCredits(previous => new Set(previous).add(attendance.id));
      if (walkIn || credits) setRecorded({ attendanceId: attendance.id, memberId: member.id, name: member.name, at: attendance.occurredAt, walkIn,
        needsCredits: credits, since: readsStarted.current, checkedIn: null, seen: 'pending', verify: false, drops: 0 });
      if (walkIn && walkInForm.current) markSaved(walkInForm.current);
      refresh();
      return 'saved';
    } catch (error) {
      // A credential requirement asks for a reason first: nothing was recorded, so the roster stays as it is.
      if (error instanceof CredentialCheckinRefused && !overrideReason) { setOverride({ member, walkIn, types: error.types }); return 'failed'; }
      setSaveFailed(true); refresh(); return 'failed';
    }
    finally { savingRef.current = false; setSaving(false); }
  }
  function closeOverride() { setOverride(null); setSaveFailed(false); }
  /** Applies an optimistic row removal and steps back when it empties a later page. */
  function applyRemoval(remove: (page: RosterPage) => RosterPage) {
    const current = shownRef.current;
    const nextPage = current ? remove(current.page) : null;
    setShown(latest => latest && { ...latest, page: latest === current && nextPage ? nextPage : remove(latest.page) });
    // A page the removal empties has nothing to show: step back to the last page that still has rows, as a read does.
    if (current && nextPage && current.offset === offset && offset > 0 && nextPage.data.length === 0 && nextPage.unlisted.length === 0) {
      const target = Math.max(0, Math.floor((nextPage.pagination.total - 1) / 50) * 50);
      if (target !== offset) setOffset(target);
    }
    return current;
  }
  // A dismissed undo leaves no error behind on the roster.
  function closeUndo() { setUndoing(null); setSaveFailed(false); }
  async function undo() {
    if (saving || savingRef.current || !undoing) return;
    const attendance = undoing.attendance;
    savingRef.current = true;
    setSaving(true); setSaveFailed(false); setRecorded(null); setNotice('');
    try {
      await attendanceClient.undo(attendance.id);
      changedAt.current = readsStarted.current;
      // Show the undone visit at once: a failed reload below keeps these rows, so the stale check-in and its action must go.
      const current = applyRemoval(page => withoutAttendance(page, attendance));
      if (current?.page.data.some(entry => entry.attendance?.id === attendance.id && entry.booking !== null))
        setUnconfirmed(previous => new Set(previous).add(attendance.memberId));
      setNeedsCredits(previous => { const next = new Set(previous); next.delete(attendance.id); return next; });
      // The row's Undo button is gone once the dialog closes, so focus goes to the heading.
      focusHeading.current = true;
      setUndoing(null); refresh();
    } catch { setSaveFailed(true); }
    finally { savingRef.current = false; setSaving(false); }
  }
  /** Cancels a booking after its confirmation; the row loses the booking at once, so a failed reload never offers it again. */
  async function cancelBooking(booking: ClassBooking, cancelNotice?: BookingCancelNotice) {
    if (saving || savingRef.current) return;
    savingRef.current = true;
    setSaving(true); setBookingFailure(''); setNotice(''); setSaveFailed(false);
    try {
      await bookingClient.cancel(booking.id, cancelNotice);
      changedAt.current = readsStarted.current;
      // The cancelled row may leave the list, so focus goes to the heading.
      returnTo.current = '';
      applyRemoval(page => withoutBooking(page, booking));
      setConfirming(null); setNotice(bookingText('cancelledSaved')); refresh();
    } catch (error) { setBookingFailure(bookingError(error)); }
    finally { savingRef.current = false; setSaving(false); }
  }
  useEffect(() => {
    if (confirming || returnTo.current === null) return;
    const id = returnTo.current;
    returnTo.current = null;
    const target = id ? [...section.current?.querySelectorAll<HTMLElement>('[data-cancel-booking]') ?? []].find(element => element.dataset.cancelBooking === id) : undefined;
    (target ?? heading.current)?.focus();
  }, [confirming]);
  // After a confirmed undo: an effect runs after the dialog's own focus restore, which finds its opener gone.
  useEffect(() => {
    if (undoing || !focusHeading.current) return;
    focusHeading.current = false;
    heading.current?.focus();
  }, [undoing]);
  /** A booking made from the form: the list starts again from its first page, where booked members and the waitlist begin. */
  function booked(booking: ClassBooking) {
    setBookingFailure(''); setRecorded(null);
    setNotice(booking.status === 'waitlisted' ? bookingText('waitlistSaved', { rank: formatCount(booking.queueRank!) }) : bookingText('bookingSaved'));
    changedAt.current = readsStarted.current;
    setOffset(0); refresh();
  }
  const [bookingSaving, setBookingSaving] = useState(false);
  const busy = loading || saving || bookingSaving;
  // A listed check-in from a roster row speaks for itself; a walk-in keeps its banner while the page lists it.
  const showConfirmation = recorded && (recorded.walkIn || recorded.seen !== 'listed') ? recorded : null;
  const list = <section hidden={!!confirming} ref={section} className="min-w-0 space-y-4" aria-label={bookingText('roster')}>
    <div className="flex flex-wrap items-center justify-between gap-2"><div className="min-w-0">
      <h3 ref={heading} tabIndex={-1} className="text-lg font-semibold focus:outline-none">{bookingText('roster')}</h3>
      {counts && <p className="text-sm text-muted-foreground" data-testid="roster-counts">{bookingText('counts', {
        booked: formatCount(counts.booked), waitlisted: formatCount(counts.waitlisted), checkedIn: formatCount(counts.checkedIn) })}</p>}
      {/* A screen reader hears the checked-in count change (a row check-in or undo), not every booking count a read moves. */}
      {counts && <p className="sr-only" aria-live="polite" data-testid="checked-in-live">{text('checkedCount', {
        count: counts.checkedIn, number: formatCount(counts.checkedIn) })}</p>}</div>
      <Button type="button" variant="outline" disabled={busy} onClick={() => {
        setLoadFailed(false); setStale(false); setRecorded(null); setBookingFailure(''); refresh();
      }}>{bookingText('refresh')}</Button>
    </div>
    {mayCheckIn && <form ref={walkInForm} onSubmit={event => event.preventDefault()}>
      <WalkIn key={walkInRound} disabled={busy} listedIds={listedIds} onChoose={member => checkIn(member, true)}/>
    </form>}
    {!confirming && bookingFailure && <Alert variant="error" focusOnReveal>{bookingFailure}</Alert>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
    {showConfirmation && <div role="status" className="text-sm">
      <p>{showConfirmation.seen === 'offPage' ? text('checkInRecordedAt', { name: showConfirmation.name, time: timeLabel(showConfirmation.at, timezone) })
        : text('walkInRecorded', { name: showConfirmation.name })}</p>
      <MemberCredentialWarnings memberId={showConfirmation.memberId} batch={warnings}/>
      {showConfirmation.needsCredits && <p className="text-warning">{text('needsCredits')}</p>}
    </div>}
    {loadFailed && <Alert variant="error" focusOnReveal>{text('rosterLoadError')}</Alert>}
    {stale && !loadFailed && currentPage && <p role="status" className="text-sm text-muted-foreground">{text('stale')}</p>}
    {saveFailed && !undoing && !override && <Alert variant="error" focusOnReveal>{text('error')}</Alert>}
    {loading && <LoadingState label={text('listLoading')}/>}
    {currentPage && currentPage.data.length + unlisted.length > 0 && <ul className="divide-y divide-border rounded-xl border border-border">{[
      ...currentPage.data.map(entry => ({ entry, eligible: true })), ...unlisted.map(entry => ({ entry, eligible: false })),
    ].map(({ entry, eligible }) => {
      const memberId = entry.booking?.memberId ?? entry.attendance!.memberId, name = entry.displayName, attendance = entry.attendance, done = !!attendance;
      const booking = entry.booking;
      return <li key={memberId} className="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1"><div className="flex flex-wrap items-center gap-2"><p className="font-medium">{name}</p>
          {entry.birthday && <Badge tone="success" className="shrink-0">{text('birthday')}</Badge>}</div>
          {booking?.status === 'waitlisted' ? <Badge>{text('waitlisted', { rank: formatCount(booking.queueRank) })}</Badge>
            : <p className="text-sm">{bookingText(booking ? booking.status : 'walkIn')}</p>}
          {/* A booking the eligible roster leaves out belongs to an erased or Cancelled member: it can only be cancelled. */}
          {!eligible ? <p className="text-sm text-muted-foreground">{text('notEligible')}</p>
            : !mayCheckIn && <p className="text-sm text-muted-foreground">{bookingText(done ? 'checkedIn' : 'notCheckedIn')}</p>}
          <MemberCredentialWarnings memberId={memberId} batch={warnings} className="flex"/>
          {attendance && showConfirmation?.attendanceId !== attendance.id && needsCredits.has(attendance.id) &&<p role="status" className="text-sm text-warning">{text('needsCredits')}</p>}</div>
        <div className="flex flex-wrap items-center gap-2">
        {mayCheckIn && eligible && <Button variant={done ? 'secondary' : 'default'} className={done ? 'shrink-0 bg-success/10 text-success disabled:bg-success/10 disabled:text-success disabled:ring-0' : 'shrink-0'} disabled={busy || done || unconfirmed.has(memberId)}
          onClick={() => void checkIn({ id: memberId, name })} aria-label={text(done ? 'checkedNamed' : 'checkInNamed', { name })}>
          {done && <span aria-hidden="true">✓</span>}{text(done ? 'checked' : 'checkIn')}</Button>}
        {mayCheckIn && attendance && attendance.source !== 'import' && <Button variant="outline" disabled={busy} onClick={() => { setSaveFailed(false); setUndoing({ attendance, name }); }}
          aria-label={text('undoNamed', { name })}>{text('undo')}</Button>}
        {mayBook && booking && booking.status !== 'cancelled' && <Button variant="outline" className="shrink-0" disabled={busy} aria-label={bookingText('cancelNamed', { name })} data-cancel-booking={booking.id}
          onClick={() => { setBookingFailure(''); setNotice(''); setConfirming({ booking, name }); }}>{bookingText('cancel')}</Button>}
        </div>
      </li>;
    })}</ul>}
    {currentPage?.data.length === 0 && unlisted.length === 0 && <EmptyState title={text('noRoster')} description={text(mayCheckIn ? 'noRosterHelp' : 'noRosterBookHelp')}/>}
    {roster && <Pager offset={offset} total={roster.pagination.total} limit={50} onChange={setOffset} disabled={busy} previousLabel={text('previous')} nextLabel={text('next')}/>}
    {mayBook && timezone && <BookingForm sessionId={sessionId} timezone={timezone} disabled={busy} onSaved={booked} onSaving={setBookingSaving}/>}
    {override && <OverrideDialog key={override.member.id} description={text('overrideHelp', { name: override.member.name })} types={override.types}
      saving={saving} failed={saveFailed} onClose={closeOverride} onConfirm={reason => void checkIn(override.member, override.walkIn, reason)}/>}
    {undoing && <Dialog title={text('undoTitle')} description={text('undoHelp', { name: undoing.name })}
      closeLabel={text('closeUndo')} onClose={closeUndo} dismissible={!saving}>
      {saveFailed && <Alert variant="error" focusOnReveal>{text('error')}</Alert>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" disabled={saving} onClick={closeUndo}>{text('cancelUndo')}</Button>
        <Button disabled={saving} onClick={() => void undo()}>{text('confirmUndo')}</Button>
      </div>
    </Dialog>}
  </section>;
  // A refused cancellation stays open with its choices and error; after Keep booking the list shows the error.
  return <>
    {confirming && <CancelBookingForm name={confirming.name} busy={saving} error={bookingFailure}
      onKeep={() => { if (!saving) { returnTo.current = confirming.booking.id; setConfirming(null); } }}
      onConfirm={cancelNotice => void cancelBooking(confirming.booking, cancelNotice)}/>}
    {list}
  </>;
}

export function MemberAttendancePanel({ memberId }: ExtensionViewProps) {
  return memberId ? <MemberAttendance key={memberId} memberId={memberId}/> : null;
}
function Breakdown({ caption, heading, rows }: { caption: string; heading: string; rows: { id: string; name: string; count: number }[] }) {
  return <TableContainer label={caption} className="px-3"><table className="w-full text-left text-sm"><caption className="pb-2 text-left font-semibold">{caption}</caption>
    <thead className="sr-only sm:not-sr-only"><tr className="text-muted-foreground"><th scope="col" className="py-2 font-medium">{heading}</th><th scope="col" className="py-2 text-right font-medium">{text('count')}</th></tr></thead>
    <tbody className="divide-y divide-border border-y border-border">{rows.length ? rows.map((row) => <tr key={row.id}>
      <th scope="row" className="py-2 font-normal">{row.name}</th><td className="py-2 text-right tabular-nums">{formatCount(row.count)}</td>
    </tr>) : <tr><td colSpan={2} className="py-2 text-muted-foreground">{text('none')}</td></tr>}</tbody></table></TableContainer>;
}
function MemberAttendance({ memberId }: { memberId: string }) {
  const selectId = useId();
  const [totals, setTotals] = useState<AttendanceTotals | null>(null);
  const [activity, setActivity] = useState<Activity | null>(null), [activityFailed, setActivityFailed] = useState(false);
  const [labels, setLabels] = useState<Awaited<ReturnType<typeof attendanceClient.labels>> | null>(null);
  const [programId, setProgramId] = useState(''), [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true), [saving, setSaving] = useState(false);
  const [error, setError] = useState(false), [recorded, setRecorded] = useState(false);
  const [needsCredits, setNeedsCredits] = useState(false);
  useEffect(() => {
    let active = true;
    setLoading(true); setError(false); setActivityFailed(false);
    void Promise.all([attendanceClient.totals(memberId), attendanceClient.labels()]).then(([counts, names]) => {
      if (active) { setTotals(counts); setLabels(names); }
    }).catch(() => { if (active) setError(true); })
      .finally(() => { if (active) setLoading(false); });
    // Read on its own, so staff can still see the totals and record a visit when the year can't be read.
    void attendanceClient.activity(memberId).then(year => { if (active) setActivity(year); })
      .catch(() => { if (active) setActivityFailed(true); });
    return () => { active = false; };
  }, [memberId, reload]);
  // The types a credential requirement named when it refused the visit, until staff give a reason or close.
  const [override, setOverride] = useState<readonly string[] | null>(null);
  async function record(overrideReason?: string) {
    if (saving) return;
    setSaving(true); setError(false); setRecorded(false);
    try {
      const visit = await attendanceClient.record({ memberId, sessionId: null, programId: programId || null, ...overrideReason ? { overrideReason } : {} });
      setOverride(null); setNeedsCredits(visit.needsCredits === true);
      setRecorded(true); setReload((value) => value + 1);
    } catch (failure) {
      if (failure instanceof CredentialCheckinRefused && !overrideReason) setOverride(failure.types);
      else setError(true);
    }
    finally { setSaving(false); }
  }
  function openMat(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void record();
  }
  return <section className="space-y-4" aria-label={text('title')}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-lg font-semibold">{text('title')}</h3>
      <Button variant="outline" disabled={loading || saving} onClick={() => setReload((value) => value + 1)}>{text('refresh')}</Button>
    </div>
    {(error || activityFailed) && !override && <Alert variant="error" focusOnReveal>{text('error')}</Alert>}
    {loading && <LoadingState label={text('loading')}/>}
    {override && <OverrideDialog description={text('overrideHelpMember')} types={override} saving={saving} failed={error}
      onClose={() => { setOverride(null); setError(false); }} onConfirm={reason => void record(reason)}/>}
    {/* A member who has never visited reads zero below, once, rather than over an empty year. */}
    {activity && !!totals?.total && <AttendanceActivity activity={activity}/>}
    <div className="grid items-start gap-6 lg:grid-cols-2">
      {totals && <div className="min-w-0 space-y-4">
        <ul className="grid grid-cols-2 gap-2 text-center">{([['total', totals.total], ['openMatTotal', totals.openMat]] as const).map(([key, count]) =>
          <li key={key} className="rounded-xl border border-border p-3"><span className="sr-only">{text(key, { count: formatCount(count) })}</span>
            <span aria-hidden="true" className="block text-2xl font-semibold tabular-nums">{formatCount(count)}</span>
            <span aria-hidden="true" className="block text-xs text-muted-foreground">{text(key + 'Label')}</span></li>)}</ul>
        <Breakdown caption={text('byProgram')} heading={text('program')} rows={totals.byProgram.map((row) => ({ id: row.programId, count: row.count,
          name: labels?.programs.find((program) => program.id === row.programId)?.name ?? text('unknownProgram') }))}/>
        <Breakdown caption={text('byTag')} heading={text('tag')} rows={totals.byTag.map((row) => ({ id: row.tagId, count: row.count,
          name: labels?.tags.find((tag) => tag.id === row.tagId)?.name ?? text('unknownTag') }))}/>
      </div>}
      <form className="min-w-0 space-y-3 rounded-xl border border-border bg-card p-4 sm:p-6" onSubmit={openMat}>
        <h4 className="font-semibold">{text('openMat')}</h4>
        <p className="text-sm text-muted-foreground">{text('openMatHelp')}</p>
        <div className="grid gap-2"><Label htmlFor={selectId}>{text('program')}</Label>
          <Select id={selectId} value={programId} disabled={loading || saving} onChange={(event) => setProgramId(event.target.value)}>
            <option value="">{text('noProgram')}</option>
            {labels?.programs.filter((program) => program.active).map((program) => <option key={program.id} value={program.id}>{program.name}</option>)}
          </Select></div>
        <Button type="submit" className="w-full sm:w-auto" disabled={loading || saving || !labels}>{text('recordOpenMat')}</Button>
        {recorded && <p role="status" className="text-sm">{text('recorded')}</p>}
        {recorded && needsCredits && <p role="status" className="text-sm text-warning">{text('needsCredits')}</p>}
      </form>
    </div>
  </section>;
}
