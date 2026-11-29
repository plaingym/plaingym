// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { privateBookingAudiences, privateLessonSettingsContracts, privateLessonSettingsResponseSchema, privatePaymentModes, privateStartSteps,
  updatePrivateLessonSettingsRequestSchema, type PrivateLessonSettings } from '@plaingym/shared/contracts';
import { bootstrapKey } from '../../app/context.js';
import { api } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { parseResponse } from '../../lib/response.js';
import { FormMessage, useRevealed } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { CheckboxField, Select } from '../../components/ui/select.js';
import { ErrorState, LoadingState } from '../../components/ui/states.js';
import { abortWithin, saveTimeoutMs, SaveTimeoutError, useGymSettings } from './gym-settings.js';

const text = (key: string, values?: Record<string, string>) => t('settings/private-lessons:' + key, values);
export const privateLessonSettingsKey = ['settings', 'private-lessons'] as const;
const path = privateLessonSettingsContracts.getPrivateLessonSettings.path;
const parse = (body: unknown) => parseResponse(privateLessonSettingsResponseSchema, body).data;

const numbers = ['windowDays', 'minNoticeHours', 'cutoffHours'] as const;
type NumberField = typeof numbers[number];
const numberErrors: Record<NumberField, string> = { windowDays: 'windowDaysError', minNoticeHours: 'hoursError', cutoffHours: 'hoursError' };
const audienceLabels = { anyone: 'audienceAnyone', members: 'audienceMembers' } as const;
const paymentLabels = { online: 'paymentOnline', online_or_gym: 'paymentOnlineOrGym', gym: 'paymentGym' } as const;

/** What the form holds: the saved rules, with the numbers as typed. */
type Form = Omit<PrivateLessonSettings, 'revision' | NumberField> & Record<NumberField, string>;
const formOf = ({ revision: _revision, windowDays, minNoticeHours, cutoffHours, ...rest }: PrivateLessonSettings): Form =>
  ({ ...rest, windowDays: String(windowDays), minNoticeHours: String(minNoticeHours), cutoffHours: String(cutoffHours) });
const toNumber = (value: string) => value.trim() === '' ? NaN : Number(value);

function RadioGroup<Value extends string>({ legend, name, options, value, describedBy, onChange }: {
  legend: string; name: string; options: readonly { value: Value; label: string }[]; value: Value; describedBy?: string;
  onChange: (value: Value) => void;
}) {
  return <fieldset className="min-w-0" aria-describedby={describedBy}>
    <legend className="text-sm font-medium">{legend}</legend>
    <div className="flex flex-col sm:flex-row sm:flex-wrap sm:gap-x-6">
      {options.map((option) => <label key={option.value} className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
        <input type="radio" className="size-5 shrink-0 accent-primary" name={name} value={option.value} checked={value === option.value}
          onChange={() => onChange(option.value)}/>
        <span>{option.label}</span>
      </label>)}
    </div>
  </fieldset>;
}

/**
 * Settings → Private lessons (owners and admins): the switch and the rules new bookings follow. It saves against the
 * gym revision the other settings sections share.
 */
export function PrivateLessonSettings() {
  const id = useId(), cache = useQueryClient(), gym = useGymSettings(), shared = gym.settings?.revision;
  const query = useQuery({ queryKey: privateLessonSettingsKey, retry: false, gcTime: 0, staleTime: Infinity, refetchOnWindowFocus: false,
    refetchOnReconnect: false, queryFn: async ({ signal }) => {
      const result = await api.GET(path, { signal: abortWithin(signal, saveTimeoutMs), cache: 'no-store' });
      if (!result.response.ok) throw new Error('The private lesson settings request failed');
      return parse(result.data);
    } });
  const saved = query.data;
  // Unsaved input holds while the saved rules stay the same, so a save in another section keeps it. A reload of the gym
  // settings, or a change to the saved rules, shows the saved ones instead.
  const [draft, setDraft] = useState<{ form: Form; base: string; epoch: number } | null>(null);
  const [invalid, setInvalid] = useState<readonly NumberField[]>([]), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const shown = useMemo(() => message ? { kind: message === text('saved') ? 'status' as const : 'alert' as const, text: message } : null, [message]);
  // When the rules couldn't be read after a stale or timed-out save: the time of the values still held, so any later read
  // ends it, and what to say about the save then.
  const [unread, setUnread] = useState<{ at: number; say: 'conflict' | 'conflictKept' | 'timeout' } | null>(null);
  const stale = query.isError && query.dataUpdatedAt === unread?.at;
  // After a retry, nothing is typed until a rules read answers: its values may replace the input.
  const [retried, setRetried] = useState<{ data: number; error: number } | null>(null);
  const rereading = retried !== null && query.dataUpdatedAt === retried.data && query.errorUpdatedAt === retried.error;
  // The failure shows at the top of the section: bring it into view for a reader down at the Save button.
  const staleBox = useRevealed<HTMLDivElement>(stale);
  // A later read worked. Its values may have replaced the typed ones, so say what became of the save.
  useEffect(() => {
    if (!unread || query.dataUpdatedAt === unread.at) return;
    setUnread(null); setMessage(text(unread.say));
    void cache.invalidateQueries({ queryKey: bootstrapKey });
  }, [unread, query.dataUpdatedAt]);
  // The rules are read apart from the gym settings: read them again while the shared revision is past theirs, including
  // when a read that started before the revision moved answers after it.
  useEffect(() => {
    if (shared !== undefined && saved && saved.revision < shared) void query.refetch();
  }, [shared, saved?.revision]);
  const base = saved ? JSON.stringify(formOf(saved)) : '';
  // Input and field errors left from replaced values are dropped with them.
  useEffect(() => { setDraft(null); setInvalid([]); }, [gym.epoch, base]);
  const form = !saved ? null : draft && draft.base === base && draft.epoch === gym.epoch ? draft.form : formOf(saved);
  function change(changes: Partial<Form>) {
    if (!form) return;
    setDraft({ form: { ...form, ...changes }, base, epoch: gym.epoch }); setMessage('');
  }
  function reload() {
    setMessage(''); setDraft(null); setInvalid([]);
    setRetried({ data: query.dataUpdatedAt, error: query.errorUpdatedAt });
    gym.reload(); void query.refetch();
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setMessage('');
    if (!saved || !form) return;
    const values = { ...form, windowDays: toNumber(form.windowDays), minNoticeHours: toNumber(form.minNoticeHours),
      cutoffHours: toNumber(form.cutoffHours) };
    const checked = updatePrivateLessonSettingsRequestSchema.safeParse({ ...values, revision: saved.revision });
    const refused = numbers.filter((field) => checked.error?.issues.some((issue) => issue.path[0] === field));
    setInvalid(refused);
    if (!checked.success) { if (!refused.length) setMessage(text('error')); return; }
    setBusy(true);
    try {
      const result = await gym.save((revision, signal) => api.PATCH(path, { signal, body: { ...values, revision } }), {
        readAt: saved.revision,
        adopt: (body, current) => {
          const next = parse(body);
          cache.setQueryData(privateLessonSettingsKey, next);
          return { ...current, revision: next.revision };
        },
      });
      if (result.status === 409) {
        // The form stays disabled until the latest values are in, so nothing is typed over values about to be replaced.
        const reread = await query.refetch({ cancelRefetch: false });
        const say = result.moved ? 'conflict' : 'conflictKept';
        if (reread.isError) setUnread({ at: reread.dataUpdatedAt, say });
        else {
          setMessage(text(say));
          // The change made elsewhere may be the switch, which the admin menu follows.
          void cache.invalidateQueries({ queryKey: bootstrapKey });
        }
        return;
      }
      if (result.status >= 300) { setMessage(text('error')); return; }
      setDraft(null); setMessage(text('saved'));
      // The switch adds or removes what the admin app shows for private lessons.
      void cache.invalidateQueries({ queryKey: bootstrapKey });
    } catch (error) {
      if (!(error instanceof SaveTimeoutError)) { setMessage(text('error')); return; }
      // A timed-out save may still have gone through, with the switch: read the shell summary and the rules again. The
      // form stays disabled until the rules are in, as after a stale save.
      void cache.invalidateQueries({ queryKey: bootstrapKey });
      const reread = await query.refetch({ cancelRefetch: false });
      if (reread.isError) setUnread({ at: reread.dataUpdatedAt, say: 'timeout' });
      else setMessage(text('timeout'));
    }
    finally { setBusy(false); }
  }
  const failed = gym.failed || query.isError;
  if (!gym.settings || !saved || !form) return failed
    ? <ErrorState message={text('error')} onRetry={reload} retryLabel={text('reload')}/>
    : <LoadingState label={text('loading')}/>;
  const numberField = (field: NumberField, min: number, max: number) => {
    const wrong = invalid.includes(field);
    return <div className="grid min-w-0 content-start gap-2">
      <Label htmlFor={id + field}>{text(field)}</Label>
      <Input id={id + field} name={field} type="number" inputMode="numeric" min={min} max={max} step={1} value={form[field]}
        onChange={(event) => { change({ [field]: event.target.value }); setInvalid(invalid.filter((other) => other !== field)); }}
        aria-invalid={wrong} aria-describedby={wrong ? id + field + '-error' : undefined}/>
      {wrong && <p id={id + field + '-error'} role="alert" className="text-sm text-destructive">{text(numberErrors[field])}</p>}
    </div>;
  };
  return <div className="min-w-0 space-y-4">
    <h2 className="text-lg font-semibold">{text('title')}</h2>
    <FormMessage message={shown}/>
    {/* When only the rules failed to read again, retrying them keeps every section's unsaved input. */}
    {failed && <div ref={staleBox} tabIndex={-1} className="rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <ErrorState message={text(!stale ? 'error' : unread?.say === 'timeout' ? 'timeoutReloadFailed' : 'conflictReloadFailed')}
        onRetry={gym.failed ? reload : () => void query.refetch()}/>
    </div>}
    {/* While the gym settings or the rules can't be read again, or a retry still waits for the rules, nothing is typed over values it will replace. */}
    <form noValidate onSubmit={(event) => void save(event)} aria-label={text('title')}>
      <fieldset disabled={busy || stale || gym.failed || rereading} className="grid min-w-0 gap-4">
        <div className="min-w-0">
          <CheckboxField label={text('enabled')} checked={form.enabled} aria-describedby={form.enabled ? undefined : id + 'off'}
            onChange={(event) => change({ enabled: event.target.checked })}/>
          {!form.enabled && <p id={id + 'off'} className="text-sm text-muted-foreground">{text('offHelp')}</p>}
        </div>
        <h3 className="font-semibold">{text('rules')}</h3>
        <p className="text-sm text-muted-foreground">{text('rulesHelp')}</p>
        <RadioGroup legend={text('audience')} name={id + 'audience'} value={form.audience}
          options={privateBookingAudiences.map((value) => ({ value, label: text(audienceLabels[value]) }))}
          onChange={(audience) => change({ audience })}/>
        <div className="min-w-0">
          <RadioGroup legend={text('payment')} name={id + 'payment'} value={form.paymentMode} describedBy={id + 'payment-help'}
            options={privatePaymentModes.map((value) => ({ value, label: text(paymentLabels[value]) }))}
            onChange={(paymentMode) => change({ paymentMode })}/>
          <p id={id + 'payment-help'} className="text-sm text-muted-foreground">{text('paymentHelp')}</p>
        </div>
        <div className="min-w-0">
          <CheckboxField label={text('waivers')} checked={form.waiversRequired}
            onChange={(event) => change({ waiversRequired: event.target.checked })}/>
          <CheckboxField label={text('lateCancel')} checked={form.lateCancelKeeps}
            onChange={(event) => change({ lateCancelKeeps: event.target.checked })}/>
        </div>
        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          {numberField('windowDays', 1, 365)}
          {numberField('minNoticeHours', 0, 168)}
          {numberField('cutoffHours', 0, 168)}
          <div className="grid min-w-0 content-start gap-2">
            <Label htmlFor={id + 'step'}>{text('step')}</Label>
            <Select id={id + 'step'} name="stepMinutes" value={String(form.stepMinutes)}
              onChange={(event) => change({ stepMinutes: privateStartSteps.find((step) => String(step) === event.target.value) ?? form.stepMinutes })}>
              {privateStartSteps.map((step) => <option key={step} value={String(step)}>{text('stepOption', { minutes: String(step) })}</option>)}
            </Select>
          </div>
        </div>
        <div className="flex flex-col gap-3 sm:flex-row">
          <Button type="submit" disabled={query.isFetching || query.isError || gym.failed || saved.revision < gym.settings.revision}>{text('save')}</Button>
          <Button type="button" variant="outline" onClick={reload}>{text('reload')}</Button>
        </div>
      </fieldset>
    </form>
  </div>;
}
