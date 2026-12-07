// SPDX-License-Identifier: AGPL-3.0-only
import { dateFormatter } from '../../../lib/instant.js';
import { formatCount } from '../../../lib/count.js';
import { PortalRecovery, PortalUnread } from '../household/recovery.js';
import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient, type Query } from '@tanstack/react-query';
import { addDays, localDate, localMidnight } from '@plaingym/shared/time';
import type { MemberBooking, PortalContext, PortalScheduleMember, PortalScheduleSession } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../../app/context.js';
import { ApiError } from '../../../lib/api.js';
import { t } from '../../../lib/i18n.js';
import { cn } from '../../../lib/utils.js';
import { Alert } from '../../../components/ui/alert.js';
import { Button, nameWrapClass, nameWrapMarker } from '../../../components/ui/button.js';
import { Dialog, useDialogOperation } from '../../../components/ui/dialog.js';
import { Badge } from '../../../components/ui/table.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/ui/states.js';
import { Page, PageHeader } from '../../../components/ui/page.js';
import { BookingConflictError, portalClient, type PortalClient } from './client.js';
import { MemberPicker, usePortalMembers } from './members.js';
import { weekStart } from '../../schedule/calendar.js';
import { useWideScreen, WeekLayout } from '../../schedule/week-layout.js';

const text = (key: string, values?: Record<string, string | number>) => t('portal/schedule:' + key, values);
const currentTime = () => new Date();
export type SessionAction =
  | { kind: 'cancelled' | 'started' | 'dropIn' | 'book' | 'waitlist' | 'closed' }
  | { kind: 'opens'; at: Date }
  | { kind: 'cancel' | 'locked'; booking: MemberBooking };
/** What the chosen member can do now. Cancel is offered only through the engine's cutoff; the server still decides. */
export function sessionAction(session: PortalScheduleSession, memberId: string, now: Date): SessionAction {
  const booking = session.bookings.find(row => row.memberId === memberId);
  if (session.status === 'cancelled') return { kind: 'cancelled' };
  if (Date.parse(session.startsAt) <= now.getTime()) return { kind: 'started' };
  if (booking) return now.getTime() <= Date.parse(session.cancelBefore) ? { kind: 'cancel', booking } : { kind: 'locked', booking };
  if (session.capacity === null) return { kind: 'dropIn' };
  if (now.getTime() < Date.parse(session.bookingOpensAt)) return { kind: 'opens', at: new Date(session.bookingOpensAt) };
  if (session.placesLeft === 0 && now.getTime() > Date.parse(session.cancelBefore)) return { kind: 'closed' };
  return { kind: session.placesLeft === 0 ? 'waitlist' : 'book' };
}
function weekRange(today: string, week: number, timezone: string) {
  const start = addDays(weekStart(today), week * 7), end = addDays(start, 7);
  return { start, from: localMidnight(start, timezone).toISOString(), to: localMidnight(end, timezone).toISOString() };
}
function status(booking: MemberBooking) {
  return booking.status === 'waitlisted' ? text(booking.queueRank === null ? 'waitlistedUnknown' : 'waitlisted', { rank: booking.queueRank === null ? '' : formatCount(booking.queueRank) }) : text('booked');
}

/** A refusal with no message of its own for the member. */
const generalConflict = (error: unknown) => error instanceof ApiError && error.status === 409;

function weekDays(start: string, sessions: readonly PortalScheduleSession[], timezone: string) {
  const days = Array.from({ length: 7 }, (_, day) => ({ date: addDays(start, day), items: [] as PortalScheduleSession[] }));
  const byDate = new Map(days.map(({ date, items }) => [date, items]));
  for (const session of sessions) byDate.get(localDate(new Date(session.startsAt), timezone))?.push(session);
  for (const { items } of days) items.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  return days;
}

/**
 * For a cached week the person booked or cancelled in, how often it had been read when the server answered. It goes with
 * the cache entry, so leaving the page and coming back doesn't forget that the week hasn't been read since.
 */
const readsAtChange = new WeakMap<Query, number>();
const unreadSinceChange = (week: Query | undefined) => !!week && readsAtChange.get(week) === week.state.dataUpdateCount;

/** Keeps the class dialog open while a booking or cancellation request is running, so its result lands in the class that asked. */
function KeepOpen({ busy }: { busy: boolean }) {
  useDialogOperation(busy);
  return null;
}

function placesLeft(session: PortalScheduleSession) {
  return text('placesLeft', { count: formatCount(session.placesLeft ?? 0) });
}

function classBadge(action: SessionAction, session: PortalScheduleSession, whenLabel: Intl.DateTimeFormat) {
  switch (action.kind) {
    case 'cancelled': return { tone: 'destructive', label: text('sessionCancelled') } as const;
    case 'started': return { tone: 'muted', label: text('startedBadge') } as const;
    case 'cancel':
    case 'locked': return { tone: action.booking.status === 'booked' ? 'success' : 'warning', label: status(action.booking) } as const;
    case 'dropIn': return { tone: 'muted', label: text('dropIn') } as const;
    case 'opens': return { tone: 'muted', label: text('opensBadge', { when: whenLabel.format(action.at) }) } as const;
    case 'closed': return { tone: 'warning', label: text('fullClosed') } as const;
    case 'waitlist': return { tone: 'warning', label: text('full') } as const;
    case 'book': return { tone: 'muted', label: placesLeft(session) } as const;
  }
}

export function PortalSchedulePage({ client = portalClient, now = currentTime }: { client?: PortalClient; now?: () => Date }) {
  const bootstrap = useBootstrap(), cache = useQueryClient(), timezone = bootstrap.data?.gym.timezone ?? 'UTC';
  const { scope, context, members, memberId, member, choose } = usePortalMembers(client);
  const [week, setWeek] = useState(0), [message, setMessage] = useState<{ tone: 'success' | 'error'; text: string }>();
  const [selection, setSelection] = useState<{ id: string; weekStart: string; memberId: string }>();
  const cardPrefix = useId();
  const cardId = (id: string) => `${cardPrefix}-${id}`;
  const restoreFocusTo = useRef<string[] | null>(null);
  const [revealed, setRevealed] = useState<typeof message>();
  // Runs after the Alert's own effect, so the message counts as revealed once it has been shown. While the household is read again the page is hidden and its dialog closed, so the message hasn't been shown.
  useEffect(() => { if (message && !scope.moving) setRevealed(message); }, [message, scope.moving]);
  useEffect(() => {
    if (selection || restoreFocusTo.current === null) return;
    const errorId = `${cardPrefix}-error`;
    for (const id of restoreFocusTo.current) {
      const element = document.getElementById(id);
      if (!element) continue;
      const target = id === errorId ? element.querySelector('button') ?? element : element;
      target.focus({ preventScroll: true });
      break;
    }
    restoreFocusTo.current = null;
  }, [selection, cardPrefix]);
  const [tick, setTick] = useState(0);
  const wide = useWideScreen();
  const current = now(), instant = current.getTime();
  const today = localDate(current, timezone);
  const range = weekRange(today, week, timezone);
  // The real week's end, whichever week is shown: the page's relative week moves when it passes.
  const weekEnd = week === 0 ? range.to : weekRange(today, 0, timezone).to;
  const schedule = useQuery({ queryKey: [...scope.key, 'schedule', range.from], enabled: scope.ready, queryFn: async () => scope.own(await scope.run(() => client.schedule(range.from, range.to))).data, staleTime: 0 });
  useEffect(() => {
    const refresh = () => setTick(value => value + 1);
    const refreshWhenVisible = () => {
      if (!document.hidden) refresh();
    };
    // Roll the shown week over at Monday midnight, and refresh when booking opens or a class starts,
    // without polling the whole page. `instant` is the render's clock read; the timer below reads the
    // clock again so a rerender with the same data never clears and re-arms it.
    const boundaries = [Date.parse(weekEnd), ...(schedule.data ?? []).filter(session => session.status !== 'cancelled')
      .flatMap(session => [Date.parse(session.cancelBefore) + 1, Date.parse(session.bookingOpensAt), Date.parse(session.startsAt)])]
      .filter(at => at > instant);
    const nearest = Math.min(...boundaries);
    // A boundary can pass between rendering and this effect. Refresh immediately rather than skipping it.
    const timer = Number.isFinite(nearest) ? window.setTimeout(refresh, Math.min(2_147_483_647, Math.max(0, nearest - now().getTime()))) : undefined;
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [schedule.data, now, tick, range.from, weekEnd]);
  const change = useMutation({
    mutationFn: async (input: { action: 'book' | 'cancel'; session: PortalScheduleSession; booking?: MemberBooking; context: PortalContext; member: PortalScheduleMember; week: string }) =>
      scope.run(() => input.action === 'book' ? client.book(input.context, input.member.id, input.session.id, scope.key[4]!) : client.cancel(input.context, input.member.id, input.booking!.id, scope.key[4]!)),
    onMutate: () => setMessage(undefined),
    onSuccess: (row, input) => setMessage({ tone: 'success', text: row.status === 'cancelled' ? text('cancelledSaved', { name: input.member.name })
      : row.status === 'waitlisted' ? text(row.queueRank === null ? 'waitlistSavedUnknown' : 'waitlistSaved', { name: input.member.name, rank: row.queueRank === null ? '' : formatCount(row.queueRank) }) : text('bookedSaved', { name: input.member.name }) }),
    onError: (error, input) => {
      if (generalConflict(error)) return;
      setMessage({ tone: 'error', text: error instanceof BookingConflictError ? error.message : text(input.action === 'book' ? 'bookFailed' : 'cancelFailed') });
    },
    onSettled: async (_row, error, input) => {
      const week = cache.getQueryCache().find({ queryKey: [...scope.key, 'schedule', input.week], exact: true });
      if (week) readsAtChange.set(week, week.state.dataUpdateCount);
      await cache.invalidateQueries({ queryKey: [...scope.key, 'schedule'] });
      // The general refusal says whether the schedule was refreshed, so it waits for that read.
      if (generalConflict(error)) setMessage({ tone: 'error', text: text(unreadSinceChange(week) ? 'conflictUnread' : 'conflict') });
    },
  });
  // The person's own booking or cancellation was answered and the week hasn't been read since, so nothing is booked or
  // cancelled from it until a read works. Any other read that fails keeps the held week without a word.
  // `status` and `dataUpdatedAt` are read so the page renders again when a read works, even with an unchanged week.
  const unread = schedule.status !== 'pending' && schedule.dataUpdatedAt > 0 && !change.isPending
    && unreadSinceChange(cache.getQueryCache().find({ queryKey: [...scope.key, 'schedule', range.from], exact: true }));
  const dateLabel = dateFormatter('day', timezone);
  const timeLabel = dateFormatter('time', timezone);
  const whenLabel = dateFormatter('instant', timezone);
  const timeRange = (session: PortalScheduleSession) => timeLabel.formatRange(new Date(session.startsAt), new Date(session.endsAt));
  const names = new Map(members.data?.map(row => [row.id, row.name]));
  const days = weekDays(range.start, schedule.data ?? [], timezone);
  // A read that fails over a week already held keeps the week, and an open class, on screen.
  const session = selection?.weekStart === range.start && selection.memberId === memberId
    ? days.flatMap(day => day.items).find(item => item.id === selection.id)
    : undefined;
  if (selection && !session) {
    setSelection(undefined);
    if (selection.weekStart === range.start && selection.memberId === memberId && schedule.data) {
      setRevealed(undefined);
    } else {
      restoreFocusTo.current = [cardId(selection.id), `${cardPrefix}-error`, `${cardPrefix}-week`];
    }
  }
  if (!context.data || !members.data) return context.isPending || members.isPending || scope.settling ? <LoadingState />
    : <ErrorState message={text('error')} onRetry={() => { void context.refetch(); void members.refetch(); }} />;
  const actionFor = (item: PortalScheduleSession): SessionAction => member ? sessionAction(item, member.id, current) : { kind: 'started' };
  const action = session && actionFor(session);
  const busy = change.isPending && change.variables?.session.id === session?.id;
  const run = (kind: 'book' | 'cancel', booking?: MemberBooking) => session && context.data && member && !busy
    && change.mutate({ action: kind, session, context: context.data, member, week: range.from, ...(booking ? { booking } : {}) });
  const offered = !!action && (action.kind === 'book' || action.kind === 'waitlist' || action.kind === 'cancel');
  const actionsId = `${cardPrefix}-actions`;
  const unreadNotice = unread && <PortalUnread title={text('unread')} message={text('unreadHelp')} onRetry={() => void schedule.refetch()}
    after={() => {
      const actions = document.getElementById(actionsId);
      // In the dialog, its action if there is one again, else its Close button.
      return actions ? actions.querySelector('button') ?? actions.closest('dialog')?.querySelector('button') : document.getElementById(`${cardPrefix}-week`);
    }} />;
  // Only a message that is new takes focus; the same message moving between the page and the dialog doesn't.
  const isNewMessage = !!message && message !== revealed;
  const result = message && <Alert variant={message.tone === 'error' ? 'error' : 'info'} focusOnReveal={isNewMessage}>{message.text}</Alert>;
  function moveWeek(offset: number) {
    setSelection(undefined);
    setWeek(value => Math.max(0, value + offset));
  }
  function closeClass(id: string) {
    // Wait for the dialog to unmount so the current opener can receive focus.
    restoreFocusTo.current = [cardId(id)];
    setSelection(undefined);
  }
  return <Page className="max-w-3xl lg:max-w-6xl"><PortalRecovery moving={scope.moving}>
    <PageHeader title={text('title')} description={text('description')} />
    <MemberPicker label={text('member')} members={members.data} value={memberId} onChange={id => { setSelection(undefined); setMessage(undefined); choose(id); }} />
    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
      <Button variant="outline" disabled={week <= 0} onClick={() => moveWeek(-1)}>{text('previousWeek')}</Button>
      <p id={`${cardPrefix}-week`} tabIndex={-1} className="text-center text-sm font-medium sm:flex-1" aria-live="polite">{text('weekOf', { date: dateLabel.format(new Date(range.from)) })}</p>
      <Button variant="outline" onClick={() => moveWeek(1)}>{text('nextWeek')}</Button>
    </div>
    {!session && result}
    {!session && unreadNotice}
    {schedule.isPending || (!schedule.data && scope.settling) ? <LoadingState label={text('loading')} />
      : !schedule.data ? <div id={`${cardPrefix}-error`}><ErrorState message={text('error')} onRetry={() => void schedule.refetch()} /></div>
        : !days.some(day => day.items.length) ? <EmptyState title={text('empty')} description={text('emptyDescription')} />
          : <WeekLayout days={days} today={today} wide={wide} hideEmptyDays
            agendaLabel={text('title')} todayLabel={t('schedule/schedule:today')} emptyDayLabel={text('noClassesDay')}
            formatDay={date => dateLabel.format(localMidnight(date, timezone))}
            formatShortDay={date => dateFormatter('dayShort', timezone).format(localMidnight(date, timezone))}
            itemKey={item => item.id} renderItem={item => {
              const badge = classBadge(actionFor(item), item, whenLabel), time = timeRange(item);
              return <button type="button" id={cardId(item.id)} aria-haspopup="dialog" {...nameWrapMarker}
                aria-label={text('openClass', { session: item.name, time, status: badge.label })}
                onClick={() => { setMessage(undefined); setSelection({ id: item.id, weekStart: range.start, memberId }); }}
                className={cn(nameWrapClass, 'flex min-h-11 w-full flex-col items-start gap-1 rounded-lg border border-border bg-card p-2 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring')}>
                <span className={cn('text-sm font-semibold', item.status === 'cancelled' && 'line-through')}>{item.name}</span>{' '}
                <span className="order-first text-xs font-medium tabular-nums">{time}</span>{' '}
                <Badge tone={badge.tone} className="max-w-full wrap-anywhere">{badge.label}</Badge>
              </button>;
            }} />}
    {session && action && <Dialog title={session.name} closeLabel={text('closeDialog')} onClose={() => closeClass(session.id)}>
      <KeepOpen busy={change.isPending} />
      <div className="space-y-3">
        {result}
        {unreadNotice}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <p className="text-sm text-muted-foreground">{timeRange(session)}</p>
          <div className="flex flex-wrap gap-2">
            {session.status === 'cancelled' ? <Badge tone="destructive">{text('sessionCancelled')}</Badge>
              : session.capacity === null ? <Badge tone="muted">{text('dropIn')}</Badge>
                : session.placesLeft === 0 ? <Badge tone="warning">{text(instant > Date.parse(session.cancelBefore) ? 'fullClosed' : 'full')}</Badge>
                  : <Badge tone="muted">{placesLeft(session)}</Badge>}
          </div>
        </div>
        {session.bookings.length > 0 && <ul className="space-y-1 text-sm" aria-label={text('householdPlaces')}>
          {session.bookings.map(row => <li key={row.id} className="flex flex-wrap items-center gap-2">
            <span>{names.get(row.memberId) ?? text('member')}</span>
            <Badge tone={row.status === 'booked' ? 'success' : 'warning'}>{status(row)}</Badge></li>)}
        </ul>}
        <div id={actionsId} className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {unread && offered ? null : action.kind === 'book' || action.kind === 'waitlist'
            ? <Button disabled={busy} onClick={() => run('book')} aria-label={text(action.kind === 'book' ? 'bookNamed' : 'waitlistNamed', { name: member!.name, session: session.name })}>
              {text(action.kind === 'book' ? 'book' : 'joinWaitlist')}</Button>
            : action.kind === 'cancel'
              ? <Button variant="outline" disabled={busy} onClick={() => run('cancel', action.booking)} aria-label={text(action.booking.status === 'waitlisted' ? 'leaveNamed' : 'cancelNamed', { name: member!.name, session: session.name })}>
                {text(action.booking.status === 'waitlisted' ? 'leaveWaitlist' : 'cancel')}</Button>
              : action.kind !== 'cancelled' && <p className="text-sm text-muted-foreground">{action.kind === 'opens' ? text('opens', { when: whenLabel.format(action.at) })
                : action.kind === 'locked' ? text('locked') : action.kind === 'dropIn' ? text('dropInHelp')
                  : action.kind === 'closed' ? text('waitlistClosed') : text('started')}</p>}
          {!unread && action.kind === 'cancel' && <p className="text-sm text-muted-foreground">{text('cancelUntil', { when: whenLabel.format(new Date(session.cancelBefore)) })}</p>}
        </div>
      </div>
    </Dialog>}
  </PortalRecovery></Page>;
}
/** The registered portal page, with the production client. */
export function PortalScheduleView() { return <PortalSchedulePage />; }
