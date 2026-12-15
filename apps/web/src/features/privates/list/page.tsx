// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { canStaff, type StaffRole } from '@plaingym/shared';
import { privateBookingListMaxDays, privateCancelEffect, type PrivateCancelEffect, type PrivateCancelRequest, type StaffPrivateBooking } from '@plaingym/shared/contracts';
import { addDays, localDate, localMidnight } from '@plaingym/shared/time';
import { useBootstrap } from '../../../app/context.js';
import { ApiError } from '../../../lib/api.js';
import { displayLocale, t } from '../../../lib/i18n.js';
import { instantLabel, instantRangeLabels } from '../../../lib/instant.js';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel, useDialogOperation } from '../../../components/ui/dialog.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { Legend } from '../../../components/ui/legend.js';
import { Page, PageHeader } from '../../../components/ui/page.js';
import { Select } from '../../../components/ui/select.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/ui/states.js';
import { Badge, StackedItem, StackedList } from '../../../components/ui/table.js';
import { cancelPreview, privateLessonsClient, type PrivateLessonsClient } from './api.js';
import { recordedEffect, text } from './text.js';

type Notice = { message: string; error?: boolean };
const studentName = (booking: StaffPrivateBooking) => `${booking.memberFirstName} ${booking.memberLastName}`.trim();
const tones: Record<string, 'default' | 'success' | 'warning' | 'destructive' | 'muted'> = {
  held: 'warning', confirmed: 'default', released: 'muted', cancelled: 'destructive', attended: 'success', no_show: 'warning',
};
const refusals: Record<string, string> = { ended: 'cancelEnded', held: 'cancelHeld', not_cancellable: 'cancelNotCancellable', past_cutoff: 'cancelPastCutoff' };
const reason = (error: unknown) => error instanceof ApiError ? error.reason[0] : undefined;
/** The sentence for what a cancellation did; `kept` reads by payment and the invoice's state. */
export const outcomeText = (effect: PrivateCancelEffect) => text('outcome.' + effect);

/** One date range in the gym's timezone: `to` is the last day shown. */
function rangeOf(from: string, to: string, timezone: string) {
  if (!from || !to || to < from || addDays(from, privateBookingListMaxDays - 1) < to) return null;
  return { from: localMidnight(from, timezone).toISOString(), to: localMidnight(addDays(to, 1), timezone).toISOString() };
}

interface WorkspaceProps {
  timezone: string; roles: readonly StaffRole[];
  /** The viewer's own staff profile: without `privates.book` the filter offers only its instructor. */
  staffProfileId?: string | null; client?: PrivateLessonsClient; now?: () => Date;
  /** Whether the gym has private lessons on: only then can one be booked from here. */
  lessonsOn?: boolean;
}
export function PrivateLessonsWorkspace({ timezone, roles, staffProfileId = null, client = privateLessonsClient, now = () => new Date(), lessonsOn = false }: WorkspaceProps) {
  const id = useId(), [today] = useState(() => localDate(now(), timezone));
  const [from, setFrom] = useState(today), [to, setTo] = useState(() => addDays(today, 6)), [instructor, setInstructor] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null), [cancelling, setCancelling] = useState<StaffPrivateBooking | null>(null);
  const [busy, setBusy] = useState(''), noticeRef = useRef<HTMLDivElement>(null);
  // Set when the list's read after a mark or a cancellation failed: the list shows the bookings from before it.
  const [unread, setUnread] = useState(false);
  const range = rangeOf(from, to, timezone), mayCancel = canStaff(roles, 'privates.book');
  const list = useQuery({ queryKey: ['privates', 'bookings', range?.from, range?.to], enabled: !!range && canStaff(roles, 'privates.teach'), staleTime: 0,
    queryFn: ({ signal }) => client.list(range!.from, range!.to, signal) });
  // Every instructor, so one with no lesson in these dates can still be chosen; the dates' own instructors are kept too,
  // for when the gym has private lessons off and the instructors can't be read. A viewer without `privates.book` sees
  // only the lessons they teach, so only their own instructor is offered.
  const instructorList = useQuery({ queryKey: ['privates', 'instructors'], enabled: canStaff(roles, 'privates.teach'), retry: false,
    queryFn: ({ signal }) => client.instructors(signal) });
  useEffect(() => { if (notice) noticeRef.current?.focus(); }, [notice]);
  useEffect(() => { if (list.isSuccess) setUnread(false); }, [list.isSuccess]);
  const reread = () => void list.refetch().then(read => setUnread(read.isError));
  const instructors = useMemo(() => [...new Map([
    ...(instructorList.data ?? []).filter(row => mayCancel || row.staffProfileId === staffProfileId).map(row => [row.id, row.displayName] as const),
    ...(list.data?.rows ?? []).map(row => [row.instructorId, row.instructorDisplayName] as const),
  ]).entries()].sort((a, b) => a[1].localeCompare(b[1], displayLocale())), [instructorList.data, list.data, mayCancel, staffProfileId]);
  const rows = (list.data?.rows ?? []).filter(row => !instructor || row.instructorId === instructor);
  if (!canStaff(roles, 'privates.teach')) return <Alert variant="error">{text('noAccess')}</Alert>;

  async function mark(booking: StaffPrivateBooking, status: 'attended' | 'no_show') {
    if (busy) return;
    setBusy(booking.id);
    try {
      const saved = await client.mark(booking, status);
      setNotice({ message: text('marked', { status: text('status.' + saved.status) }) });
    } catch (error) {
      const code = reason(error);
      setNotice({ error: true, message: text(code === 'not_started' ? 'notStarted' : code === 'revision_conflict' ? 'changed' : 'markFailed') });
    } finally { setBusy(''); reread(); }
  }
  const at = now();
  return <Page>
    <PageHeader title={text('title')} description={text('help')}
      actions={lessonsOn && mayCancel && <Button asChild><Link to="/admin/privates/book">{t('privates/booking:navTitle')}</Link></Button>} />
    <div className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-3 sm:items-end">
      <div className="min-w-0 space-y-2"><Label htmlFor={id + '-from'}>{text('from')}</Label>
        <Input id={id + '-from'} type="date" value={from} onChange={event => setFrom(event.target.value)} /></div>
      <div className="min-w-0 space-y-2"><Label htmlFor={id + '-to'}>{text('to')}</Label>
        <Input id={id + '-to'} type="date" value={to} min={from} onChange={event => setTo(event.target.value)} /></div>
      <div className="min-w-0 space-y-2"><Label htmlFor={id + '-instructor'}>{text('instructor')}</Label>
        <Select id={id + '-instructor'} value={instructor} onChange={event => setInstructor(event.target.value)}>
          <option value="">{text('allInstructors')}</option>
          {instructors.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
        </Select></div>
    </div>
    <p className="text-sm text-muted-foreground">{text('rangeHelp', { timezone, days: privateBookingListMaxDays })}</p>
    {range && list.data?.more && <Alert variant="warning">{text('moreNotShown')}</Alert>}
    {notice && <div ref={noticeRef} tabIndex={-1}>{notice.error
      ? <Alert variant="error" focusOnReveal role="alert">{notice.message}</Alert> : <p role="status" className="text-sm">{notice.message}</p>}</div>}
    {unread && list.data && <ErrorState title={text('listUnread')} message={text('listUnreadHelp')} retryLabel={text('retry')} onRetry={() => void list.refetch()} />}
    {!range ? <Alert variant="error">{text('rangeInvalid', { days: privateBookingListMaxDays })}</Alert>
      : list.isPending ? <LoadingState />
        : !list.data ? <ErrorState message={text('loadError')} retryLabel={text('retry')} onRetry={() => void list.refetch()} />
          : !rows.length ? <EmptyState title={text('empty')} description={text('emptyHelp')} />
            : <StackedList aria-label={text('title')}>{rows.map(booking => {
              const started = Date.parse(booking.startsAt) <= at.getTime(), name = studentName(booking);
              const markable = started && ['confirmed', 'attended', 'no_show'].includes(booking.status);
              const cancellable = mayCancel && booking.status === 'confirmed' && at.getTime() < Date.parse(booking.endsAt);
              const effect = recordedEffect(booking);
              return <StackedItem key={booking.id} className="space-y-3">
                <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <p className="font-semibold">{text('when', instantRangeLabels(booking.startsAt, booking.endsAt, timezone))}</p>
                    <p>{text('with', { lessonType: booking.lessonTypeName, instructor: booking.instructorDisplayName })}</p>
                    <p className="text-sm">{text('studentNamed', { name })}</p>
                    <p className="text-sm text-muted-foreground">{text('payment.' + booking.payment)}</p>
                    {booking.status === 'confirmed' && !started && <p className="text-sm text-muted-foreground">
                      {text('cutoff', { when: instantLabel(booking.cutoffAt, timezone) })}</p>}
                    {booking.status === 'cancelled' && <p className="text-sm text-muted-foreground">
                      {text('cancelledBy.' + (booking.cancelledByKind ?? 'staff'))}</p>}
                    {effect && <p className="text-sm text-muted-foreground">{outcomeText(effect)}</p>}
                  </div>
                  <Badge tone={tones[booking.status] ?? 'default'}>{text('status.' + booking.status)}</Badge>
                </div>
                {!unread && (markable || cancellable) && <div className="flex flex-wrap gap-2">
                  {markable && <>
                    <Button className="flex-1 sm:flex-none" variant={booking.status === 'attended' ? 'default' : 'outline'} aria-pressed={booking.status === 'attended'}
                      aria-label={text('markAttendedNamed', { name })} disabled={!!busy || booking.status === 'attended'}
                      onClick={() => void mark(booking, 'attended')}>{text('markAttended')}</Button>
                    <Button className="flex-1 sm:flex-none" variant={booking.status === 'no_show' ? 'default' : 'outline'} aria-pressed={booking.status === 'no_show'}
                      aria-label={text('markNoShowNamed', { name })} disabled={!!busy || booking.status === 'no_show'}
                      onClick={() => void mark(booking, 'no_show')}>{text('markNoShow')}</Button></>}
                  {cancellable && <Button variant="outline" size="sm" aria-label={text('cancelNamed', { name })} disabled={!!busy}
                    onClick={() => { setNotice(null); setCancelling(booking); }}>{text('cancel')}</Button>}
                </div>}
              </StackedItem>;
            })}</StackedList>}
    {cancelling && <CancelDialog booking={cancelling} client={client} now={now} timezone={timezone} onClose={() => setCancelling(null)}
      onDone={result => { setCancelling(null); setNotice(result); reread(); }} />}
  </Page>;
}

function KeepOpen({ busy }: { busy: boolean }) { useDialogOperation(busy); return null; }
/** Asks who cancels and shows what will happen to the credit or payment before confirming. */
function CancelDialog({ booking, client, now, timezone, onClose, onDone }: {
  booking: StaffPrivateBooking; client: PrivateLessonsClient; now: () => Date; timezone: string; onClose(): void; onDone(notice: Notice): void;
}) {
  const id = useId(), [by, setBy] = useState<PrivateCancelRequest['by']>('staff'), [saving, setSaving] = useState(false), [error, setError] = useState('');
  const preview = cancelPreview(booking, by, now());
  async function submit() {
    if (saving || !preview) return;
    setSaving(true); setError('');
    try {
      const result = await client.cancel(booking, by);
      onDone({ message: text('cancelled', { outcome: outcomeText(privateCancelEffect(result.outcome, result.booking.payment, result.booking.invoiceStatus)) }) });
    } catch (failure) {
      const code = reason(failure);
      if (code === 'revision_conflict') { onDone({ error: true, message: text('changed') }); return; }
      setError(text(code && refusals[code] || 'cancelFailed')); setSaving(false);
    }
  }
  const choices = [['staff', 'cancelByStaff', 'cancelByStaffHelp'], ['gym', 'cancelByGym', 'cancelByGymHelp']] as const;
  return <Dialog title={text('cancelTitle')} description={text('cancelDescription', { when: instantLabel(booking.startsAt, timezone), name: studentName(booking) })}
    closeLabel={text('close')} onClose={onClose} dismissible={!saving}>
    <KeepOpen busy={saving} />
    <form className="min-w-0 space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      <fieldset className="space-y-2" disabled={saving}>
        <Legend>{text('cancelWho')}</Legend>
        {choices.map(([value, label, help]) => <label key={value} className="flex min-h-11 items-start gap-3 rounded-lg border border-border p-3">
          <input type="radio" name={id + '-by'} className="mt-0.5 size-5 shrink-0" value={value} checked={by === value} onChange={() => setBy(value)} />
          <span className="min-w-0 space-y-1"><span className="block font-medium">{text(label)}</span>
            <span className="block text-sm text-muted-foreground">{text(help)}</span></span>
        </label>)}
      </fieldset>
      <p role="status" className="text-sm">{preview ? text('preview.' + preview) : text('cancelEnded')}</p>
      <DialogActions>
        <Button type="submit" variant="destructive" disabled={saving || !preview}>{saving ? text('cancelling') : text('confirmCancel')}</Button>
        <DialogCancel variant="outline" disabled={saving}>{text('keep')}</DialogCancel>
      </DialogActions>
    </form>
  </Dialog>;
}

export function PrivateLessonsPage() {
  const bootstrap = useBootstrap();
  if (bootstrap.isPending) return <LoadingState />;
  if (bootstrap.isError && !bootstrap.data) return <ErrorState onRetry={() => void bootstrap.refetch()} />;
  const { gym, session } = bootstrap.data;
  if (!session) return <Alert variant="error">{text('noAccess')}</Alert>;
  return <PrivateLessonsWorkspace key={gym.id + session.userId} timezone={gym.timezone} roles={session.roles} lessonsOn={gym.enabledModules.includes('privates')}
    staffProfileId={session.staffProfileId ?? null} />;
}
