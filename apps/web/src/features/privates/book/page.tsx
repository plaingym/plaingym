// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useId, useRef, useState } from 'react';
import type { Member, PrivateBookingOptionType, PrivateBookingPay, PrivateOpenTime } from '@plaingym/shared/contracts';
import { formatMinorUnits } from '@plaingym/shared/money';
import { localDate } from '@plaingym/shared/time';
import { useBootstrap } from '../../../app/context.js';
import { Alert } from '../../../components/ui/alert.js';
import { Autocomplete } from '../../../components/ui/autocomplete.js';
import { Button } from '../../../components/ui/button.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { Legend } from '../../../components/ui/legend.js';
import { Page, PageHeader } from '../../../components/ui/page.js';
import { Select } from '../../../components/ui/select.js';
import { LoadingState } from '../../../components/ui/states.js';
import { ApiError } from '../../../lib/api.js';
import { formatCount } from '../../../lib/count.js';
import { displayLocale, t } from '../../../lib/i18n.js';
import { instantLabel, timeLabel } from '../../../lib/instant.js';
import { privateBookingClient, type PrivateBookingClient } from './api.js';

const text = (key: string, values?: Record<string, string | number>) => t('privates/booking:' + key, values);
/** A 409's reason picks the message; the rest are the generic ones. */
function refusal(error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 409) return text('error');
  if (error.reason.includes('time_taken')) return text('timeTaken');
  if (error.reason.includes('insufficient_credits')) return text('noCredit');
  return text('conflict');
}
const choiceKey = (startsAt: string, instructorId: string) => startsAt + '|' + instructorId;

/** The staff screen: a member, a lesson type, a date, one open time with a free instructor, and how it's paid. */
export function BookPrivateForm({ timezone, client = privateBookingClient }: { timezone: string; client?: PrivateBookingClient }) {
  const id = useId();
  const [query, setQuery] = useState(''), [memberId, setMemberId] = useState(''), chosenLabel = useRef('');
  const [lookup, setLookup] = useState<{ query: string; members: Member[]; failed?: boolean } | null>(null), [searching, setSearching] = useState(false);
  const [types, setTypes] = useState<PrivateBookingOptionType[] | null>(null), [typeId, setTypeId] = useState('');
  const [date, setDate] = useState(() => localDate(new Date(), timezone)), [times, setTimes] = useState<PrivateOpenTime[] | null>(null);
  const [choice, setChoice] = useState(''), [pay, setPay] = useState<PrivateBookingPay>('gym');
  const [saving, setSaving] = useState(false), [error, setError] = useState(''), [saved, setSaved] = useState('');
  const [reload, setReload] = useState(0);
  // One request ID per choice of lesson: a retry of the same choice is answered with the first booking, never a second one.
  const request = useRef({ key: '', id: '' });
  const type = types?.find(row => row.id === typeId);

  useEffect(() => {
    const trimmed = query.trim();
    if (memberId && trimmed === chosenLabel.current) { setSearching(false); return; }
    setLookup(null);
    if (trimmed.length < 2) { setSearching(false); return; }
    let active = true; setSearching(true);
    const timer = setTimeout(() => {
      void client.members(trimmed).then(rows => { if (active) setLookup({ query: trimmed, members: rows }); })
        .catch(() => { if (active) setLookup({ query: trimmed, members: [], failed: true }); })
        .finally(() => { if (active) setSearching(false); });
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [query, memberId, client]);
  useEffect(() => {
    setTypes(null); setTypeId(''); setChoice('');
    if (!memberId) return;
    let active = true;
    void client.options(memberId).then(options => {
      if (!active) return;
      setTypes(options.lessonTypes.filter(row => row.instructors.length > 0));
    }).catch(() => { if (active) { setTypes([]); setError(text('loadError')); } });
    return () => { active = false; };
  }, [memberId, client]);
  useEffect(() => { setPay(type && type.credits > 0 ? 'credit' : 'gym'); }, [type]);
  useEffect(() => {
    setTimes(null); setChoice('');
    if (!typeId || !date) return;
    let active = true;
    void client.openTimes(typeId, date).then(rows => { if (active) setTimes(rows); })
      .catch(error => { if (active) { setTimes([]); setError(refusal(error)); } });
    return () => { active = false; };
  }, [typeId, date, reload, client]);

  const [startsAt, instructorId] = choice ? choice.split('|') as [string, string] : ['', ''];
  const instructor = times?.find(row => row.startsAt === startsAt)?.instructors.find(row => row.instructorId === instructorId);
  const ready = !!memberId && !!type && !!instructor && (pay === 'gym' || (type?.credits ?? 0) > 0);
  const options = lookup?.query === query.trim() ? lookup.members.map(row => ({ id: row.id, label: `${row.firstName} ${row.lastName}` })) : [];
  const pending = !(memberId && query.trim() === chosenLabel.current) && (searching || (query.trim().length >= 2 && lookup?.query !== query.trim()));

  async function submit() {
    if (!ready || saving) return;
    const key = [memberId, typeId, choice, pay].join('|');
    if (request.current.key !== key) request.current = { key, id: crypto.randomUUID() };
    setSaving(true); setError(''); setSaved('');
    try {
      const booking = await client.book({ requestId: request.current.id, memberId, lessonTypeId: typeId, instructorId, startsAt, pay });
      request.current = { key: '', id: '' };
      setSaved(text('booked', { type: booking.lessonTypeName, instructor: booking.instructorDisplayName, when: instantLabel(booking.startsAt, timezone) }));
      setChoice('');
      // Credits and open times both changed.
      if (booking.payment === 'credit') setTypes(rows => rows?.map(row => row.id === typeId ? { ...row, credits: Math.max(0, row.credits - 1) } : row) ?? rows);
      setReload(value => value + 1);
    } catch (failure) {
      setError(refusal(failure));
      if (failure instanceof ApiError && failure.reason.includes('time_taken')) { setChoice(''); setReload(value => value + 1); }
    } finally { setSaving(false); }
  }

  return <form className="min-w-0 space-y-5 rounded-xl border border-border p-4 sm:p-6" onSubmit={event => { event.preventDefault(); void submit(); }}>
    {error && <Alert variant="error" focusOnReveal>{error}</Alert>}
    {saved && <Alert role="status">{saved}</Alert>}
    <Autocomplete label={text('member')} query={query} value={memberId} emptyLabel={null} disabled={saving}
      onQueryChange={value => { setQuery(value); setSaved(''); }}
      onChange={chosen => { setMemberId(chosen); setError(''); chosenLabel.current = chosen ? options.find(row => row.id === chosen)?.label ?? '' : ''; }}
      options={options} loading={pending}/>
    {lookup?.failed && <Alert variant="error">{text('error')}</Alert>}
    {lookup && !lookup.failed && lookup.query === query.trim() && lookup.members.length === 0 && <p role="status">{text('noMembers')}</p>}
    {memberId && types === null && <LoadingState/>}
    {types && types.length === 0 && !error && <p role="status">{text('noTypes')}</p>}
    {types && types.length > 0 && <div className="grid gap-4 sm:grid-cols-2">
      <div className="min-w-0 space-y-2"><Label htmlFor={id + '-type'}>{text('lessonType')}</Label>
        <Select id={id + '-type'} value={typeId} disabled={saving} onChange={event => { setTypeId(event.target.value); setSaved(''); setError(''); }}>
          <option value="">{text('chooseType')}</option>
          {types.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </Select></div>
      <div className="min-w-0 space-y-2"><Label htmlFor={id + '-date'}>{text('date')}</Label>
        <Input id={id + '-date'} type="date" value={date} disabled={saving} required onChange={event => { setDate(event.target.value); setSaved(''); setError(''); }}/></div>
    </div>}
    {type && date && times === null && <LoadingState/>}
    {type && times && times.length === 0 && <p role="status">{text('noTimes')}</p>}
    {type && times && times.length > 0 && <fieldset className="min-w-0 space-y-2" disabled={saving}>
      <Legend className="mb-2">{text('times')}</Legend>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {times.flatMap(time => time.instructors.map(row => {
          const key = choiceKey(time.startsAt, row.instructorId);
          return <label key={key} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-border p-3 has-[:checked]:border-primary">
            <input type="radio" name={id + '-time'} value={key} checked={choice === key} onChange={() => { setChoice(key); setSaved(''); }}/>
            <span className="min-w-0">{text('timeChoice', { time: timeLabel(time.startsAt, timezone), instructor: row.displayName,
              price: formatMinorUnits(row.amountCents, row.currency, displayLocale()) })}</span>
          </label>;
        }))}
      </div>
    </fieldset>}
    {type && <fieldset className="min-w-0 space-y-2" disabled={saving}>
      <Legend className="mb-2">{text('payment')}</Legend>
      {type.credits > 0 && <label className="flex min-h-11 cursor-pointer items-center gap-3">
        <input type="radio" name={id + '-pay'} value="credit" checked={pay === 'credit'} onChange={() => setPay('credit')}/>
        <span>{text('payCredit', { count: formatCount(type.credits) })}</span></label>}
      <label className="flex min-h-11 cursor-pointer items-center gap-3">
        <input type="radio" name={id + '-pay'} value="gym" checked={pay === 'gym'} onChange={() => setPay('gym')}/>
        <span>{text('payGym')}</span></label>
    </fieldset>}
    <Button type="submit" className="w-full sm:w-auto" disabled={!ready || saving}>{text('book')}</Button>
  </form>;
}

export function BookPrivatePage() {
  const timezone = useBootstrap().data?.gym.timezone;
  return <Page>
    <PageHeader title={text('title')} description={text('description')}/>
    {timezone ? <BookPrivateForm timezone={timezone}/> : <LoadingState/>}
  </Page>;
}
