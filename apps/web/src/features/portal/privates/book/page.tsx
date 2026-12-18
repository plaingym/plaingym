// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { PrivateBooking, PrivateBookingPay } from '@plaingym/shared/contracts';
import { formatMinorUnits } from '@plaingym/shared/money';
import { localDate } from '@plaingym/shared/time';
import { useBootstrap } from '../../../../app/context.js';
import { Alert } from '../../../../components/ui/alert.js';
import { Button } from '../../../../components/ui/button.js';
import { Input } from '../../../../components/ui/input.js';
import { Label } from '../../../../components/ui/label.js';
import { Page, PageHeader } from '../../../../components/ui/page.js';
import { Select } from '../../../../components/ui/select.js';
import { EmptyState, ErrorState, LoadingState } from '../../../../components/ui/states.js';
import { ApiError } from '../../../../lib/api.js';
import { formatCount } from '../../../../lib/count.js';
import { displayLocale, t } from '../../../../lib/i18n.js';
import { instantLabel, timeLabel } from '../../../../lib/instant.js';
import { PortalRecovery } from '../../household/recovery.js';
import { portalClient, type PortalClient } from '../../schedule/client.js';
import { MemberPicker, usePortalMembers } from '../../schedule/members.js';
import { portalSend } from '../../shell/sends.js';
import { Legend } from '../../../../components/ui/legend.js';
import { portalPrivateBookingClient, type PortalPrivateBookingClient } from './api.js';

export const text = (key: string, values?: Record<string, string | number>) => t('privates/portal:' + key, values);
/** A 409's reason picks the message; the rest are the generic ones. */
function refusal(error: unknown) {
  if (!(error instanceof ApiError)) return text('error');
  if (error.status === 503) return text('unavailable');
  if (error.status !== 409) return text('error');
  if (error.reason.includes('time_taken')) return text('timeTaken');
  if (error.reason.includes('insufficient_credits')) return text('noCredit');
  if (error.reason.includes('payment_mode')) return text('paymentMode');
  return text('conflict');
}
const choiceKey = (startsAt: string, instructorId: string) => startsAt + '|' + instructorId;
const payKey: Record<PrivateBookingPay, string> = { credit: 'payCredit', gym: 'payGym', online: 'payOnline' };

/**
 * The portal's booking screen: who it's for (a payer chooses among the members they may book for), a lesson type, a date,
 * one open time with a free instructor and their price, and how it's paid. A credit of the type is the default; an online
 * payment goes on to the Checkout, which comes back to the private lessons list.
 */
type PageProps = { client?: PortalPrivateBookingClient; members?: PortalClient; go?: (url: string) => void };
export function PortalPrivateBookingPage(props: PageProps) {
  const gym = useBootstrap().data?.gym;
  // The first date is today in the gym's timezone, so the page waits for it.
  if (!gym) return <Page className="max-w-3xl"><PageHeader title={text('title')} description={text('description')} /><LoadingState /></Page>;
  return <BookingPage {...props} timezone={gym.timezone} off={!(gym.enabledModules ?? []).includes('privates')} />;
}
function BookingPage({ client = portalPrivateBookingClient, members: membersClient = portalClient,
  go = url => window.location.assign(url), timezone, off }: PageProps & { timezone: string; off: boolean }) {
  const id = useId(), cache = useQueryClient();
  const { scope, members, memberId, choose } = usePortalMembers(membersClient);
  const [typeId, setTypeId] = useState(''), [date, setDate] = useState(() => localDate(new Date(), timezone));
  const [choice, setChoice] = useState(''), [pay, setPay] = useState<PrivateBookingPay | ''>('');
  const [saving, setSaving] = useState(false), [error, setError] = useState(''), [booked, setBooked] = useState<PrivateBooking | null>(null);
  const [paying, setPaying] = useState(false);
  // One request ID per choice of lesson: a retry of the same choice is answered with the first booking, never a second one.
  const request = useRef({ key: '', id: '' });
  const options = useQuery({ queryKey: [...scope.key, 'privates', 'book', 'options', memberId], enabled: scope.ready && !off && !!memberId, staleTime: 0,
    queryFn: () => client.options(scope, memberId) });
  const type = options.data?.lessonTypes.find(row => row.id === typeId);
  const times = useQuery({ queryKey: [...scope.key, 'privates', 'book', 'times', typeId, date], enabled: scope.ready && !off && !!type && !!date, staleTime: 0,
    queryFn: () => client.openTimes(scope, typeId, date) });
  const offered: PrivateBookingPay[] = type ? [...(type.credits > 0 ? ['credit' as const] : []), ...(options.data?.pay ?? [])] : [];
  const offeredKey = offered.join(',');
  // A credit of the type is the default; otherwise the first way the gym offers.
  useEffect(() => { setPay(offeredKey ? offeredKey.split(',')[0] as PrivateBookingPay : ''); }, [typeId, memberId, offeredKey]);
  useEffect(() => { setTypeId(''); setChoice(''); setError(''); }, [memberId]);
  // Back from the Checkout, the browser may show this page from its cache, still waiting for the payment page.
  useEffect(() => {
    const shown = (event: PageTransitionEvent) => { if (event.persisted) setPaying(false); };
    window.addEventListener('pageshow', shown);
    return () => window.removeEventListener('pageshow', shown);
  }, []);

  const [startsAt, instructorId] = choice ? choice.split('|') as [string, string] : ['', ''];
  const slot = times.data?.find(row => row.startsAt === startsAt), instructor = slot?.instructors.find(row => row.instructorId === instructorId);
  // A read that failed over what is already held keeps it, and what was chosen, on screen, but nothing is booked or paid
  // from it until a read works. A failed read of the members is told, with its retry, by `PortalRecovery`.
  const optionsUnread = !!options.data && options.isError, timesUnread = !!type && !!times.data && times.isError;
  const stale = optionsUnread || timesUnread || members.isError;
  const ready = !!type && !!instructor && !!pay && offered.includes(pay) && !saving && !paying && !stale;

  async function submit() {
    if (!ready || !type || !instructor || !pay) return;
    const key = [memberId, typeId, choice, pay].join('|');
    if (request.current.key !== key) request.current = { key, id: crypto.randomUUID() };
    setSaving(true); setError(''); setBooked(null);
    try {
      const answer = await portalSend(cache, () => client.book(scope, { requestId: request.current.id, memberId, lessonTypeId: type.id, instructorId, startsAt, pay }),
        booked => !!booked.checkoutUrl);
      request.current = { key: '', id: '' };
      void cache.invalidateQueries({ queryKey: [...scope.key, 'privates'] });
      if (answer.checkoutUrl) { setPaying(true); go(answer.checkoutUrl); return; }
      // A retry of a request whose payment couldn't start is answered with that released booking: nothing is booked.
      if (answer.booking.status !== 'confirmed' && answer.booking.status !== 'held') { setError(text('unavailable')); return; }
      setBooked(answer.booking); setChoice('');
    } catch (failure) {
      setError(refusal(failure));
      if (!(failure instanceof ApiError)) return;
      // A refusal wrote nothing, and a payment that couldn't start released its hold: the next try is a new request. Any
      // other failure may have booked, so a retry keeps the request ID and gets the first booking back.
      if (failure.status === 409 || failure.reason.includes('checkout_unavailable')) request.current = { key: '', id: '' };
      if (failure.reason.some(reason => ['time_taken', 'time_unavailable', 'not_taught', 'instructor_inactive'].includes(reason))) {
        setChoice(''); void times.refetch();
      }
      if (failure.status === 409) void options.refetch();
    } finally { setSaving(false); }
  }

  const back = <Button asChild variant="outline" className="w-full sm:w-auto"><a href="/portal/privates">{text('back')}</a></Button>;
  const body = () => {
    if (off) return <EmptyState title={text('off')} />;
    if (!members.data) return members.isError ? <ErrorState message={text('loadError')} retryLabel={text('retry')} onRetry={() => void members.refetch()} /> : <LoadingState />;
    if (!members.data.length) return <EmptyState title={text('noMember')} />;
    return <form className="min-w-0 space-y-5 rounded-xl border border-border p-4 sm:p-6" onSubmit={event => { event.preventDefault(); void submit(); }}>
      {error && <Alert variant="error" focusOnReveal>{error}</Alert>}
      {booked && <Alert role="status" focusOnReveal>
        <span className="block">{text(booked.payment === 'invoice' && (booked.amountCents ?? 0) > 0 ? 'bookedGym' : 'booked', { type: booked.lessonTypeName,
          instructor: booked.instructorDisplayName, when: instantLabel(booked.startsAt, timezone) })}</span>
        <a className="mt-2 inline-flex min-h-11 items-center underline" href="/portal/privates">{text('toList')}</a>
      </Alert>}
      {paying && <p role="status">{text('paying')}</p>}
      <MemberPicker label={text('member')} members={members.data} value={memberId} onChange={value => { choose(value); setBooked(null); }} />
      {!options.data ? (options.isError
        ? <ErrorState message={text('loadError')} retryLabel={text('retry')} onRetry={() => void options.refetch()} /> : <LoadingState />)
        : !options.data.lessonTypes.length ? <p role="status">{text('noTypes')}</p>
          : <div className="grid gap-4 sm:grid-cols-2">
            <div className="min-w-0 space-y-2"><Label htmlFor={id + '-type'}>{text('lessonType')}</Label>
              <Select id={id + '-type'} value={typeId} disabled={saving} onChange={event => { setTypeId(event.target.value); setChoice(''); setBooked(null); setError(''); }}>
                <option value="">{text('chooseType')}</option>
                {options.data.lessonTypes.map(row => <option key={row.id} value={row.id}>{row.name} ({text('minutes', { minutes: row.durationMinutes })})</option>)}
              </Select>
              {type?.description && <p className="text-sm text-muted-foreground">{type.description}</p>}</div>
            <div className="min-w-0 space-y-2"><Label htmlFor={id + '-date'}>{text('date')}</Label>
              <Input id={id + '-date'} type="date" value={date} min={localDate(new Date(), timezone)} disabled={saving} required
                onChange={event => { setDate(event.target.value); setChoice(''); setBooked(null); setError(''); }} /></div>
          </div>}
      {type && date && !times.data && (times.isError ? <Alert variant="error">{refusal(times.error)}</Alert> : <LoadingState />)}
      {type && times.data && times.data.length === 0 && <p role="status">{text('noTimes')}</p>}
      {type && times.data && times.data.length > 0 && <fieldset className="min-w-0 space-y-2" disabled={saving}>
        <Legend className="mb-2">{text('times')}</Legend>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {times.data.flatMap(time => time.instructors.map(row => {
            const key = choiceKey(time.startsAt, row.instructorId);
            return <label key={key} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-border p-3 has-[:checked]:border-primary">
              <input type="radio" name={id + '-time'} value={key} checked={choice === key} onChange={() => { setChoice(key); setBooked(null); setError(''); }} />
              <span className="min-w-0">{text('timeChoice', { time: timeLabel(time.startsAt, timezone), instructor: row.displayName,
                price: formatMinorUnits(row.amountCents, row.currency, displayLocale()) })}</span>
            </label>;
          }))}
        </div>
      </fieldset>}
      {type && offered.length > 0 && <fieldset className="min-w-0 space-y-2" disabled={saving}>
        <Legend className="mb-2">{text('payment')}</Legend>
        {offered.map(way => <label key={way} className="flex min-h-11 cursor-pointer items-center gap-3">
          <input type="radio" name={id + '-pay'} value={way} checked={pay === way} onChange={() => setPay(way)} />
          <span>{text(payKey[way], way === 'credit' ? { count: formatCount(type.credits) } : undefined)}</span></label>)}
      </fieldset>}
      {type && instructor && <p className="text-sm font-medium">{text('summary', { type: type.name, instructor: instructor.displayName,
        when: instantLabel(startsAt, timezone) })}</p>}
      {(optionsUnread || timesUnread) && <ErrorState title={text('unread')} message={text('unreadHelp')} retryLabel={text('retry')}
        onRetry={() => { if (optionsUnread) void options.refetch(); if (timesUnread) void times.refetch(); }} />}
      {/* A booking already being sent keeps its button, so its progress stays on screen. */}
      {(!stale || saving) && <Button type="submit" className="w-full sm:w-auto" disabled={!ready}>{saving ? text('booking') : text(pay === 'online' ? 'confirmOnline' : 'confirm')}</Button>}
    </form>;
  };
  return <Page className="max-w-3xl"><PortalRecovery moving={scope.moving}>
    <PageHeader title={text('title')} description={text('description')} actions={back} />
    {body()}
  </PortalRecovery></Page>;
}
/** The registered portal page, with the production clients. */
export function PortalPrivateBookingView() { return <PortalPrivateBookingPage />; }
