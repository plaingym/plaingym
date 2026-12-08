// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createRoundTimerRequestSchema, roundTimerResponseSchema, type CreateRoundTimerRequest, type RoundTimer } from '@plaingym/shared/contracts';
import { api, reasonsIn } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { parseResponse } from '../../lib/response.js';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { formatMinutes, parseClock } from './clock.js';

const text = (key: string, values?: Record<string, string>) => t('timers/settings:' + key, values);
type Field = 'name' | 'rounds' | 'roundSeconds' | 'restSeconds' | 'prepSeconds' | 'warningSeconds';
type Values = Record<Field, string>;
const seconds = (value: string) => /^\d{1,3}$/.test(value.trim()) ? Number(value) : null;

/** Settings as the form's text. */
const valuesOf = (settings: CreateRoundTimerRequest): Values => ({ name: settings.name, rounds: String(settings.rounds),
  roundSeconds: formatMinutes(settings.roundSeconds), restSeconds: formatMinutes(settings.restSeconds),
  prepSeconds: String(settings.prepSeconds), warningSeconds: String(settings.warningSeconds) });
/** The form's text for a timer being edited; a new timer starts empty so the gym sets every number. */
const initial = (timer?: RoundTimer): Values => timer ? valuesOf(timer)
  : { name: '', rounds: '', roundSeconds: '', restSeconds: '0:00', prepSeconds: '0', warningSeconds: '0' };

/** Reads the form's text as the settings, or the fields that don't read. */
function settingsOf(values: Values): { settings?: CreateRoundTimerRequest; bad: Field[] } {
  const rounds = /^\d{1,2}$/.test(values.rounds.trim()) ? Number(values.rounds) : null;
  const parsed = { name: values.name, rounds, roundSeconds: parseClock(values.roundSeconds), restSeconds: parseClock(values.restSeconds),
    prepSeconds: seconds(values.prepSeconds), warningSeconds: seconds(values.warningSeconds) };
  const bad = (Object.keys(parsed) as Field[]).filter((field) => parsed[field] === null);
  if (bad.length) return { bad };
  const result = createRoundTimerRequestSchema.safeParse(parsed);
  return result.success ? { settings: result.data, bad: [] }
    : { bad: [...new Set(result.error.issues.map((issue) => String(issue.path[0]) as Field))] };
}

export interface TimerFormProps {
  /** The timer being edited, or none for a new one. */
  readonly timer?: RoundTimer | undefined;
  readonly onSaved: (timer: RoundTimer) => void;
  /** The timer changed elsewhere while this form was open: read the timers again. Tells whether they were, and again, with `later`, once a later read works. */
  readonly onStale: (tell: (reloaded: boolean, later?: boolean) => void) => void;
  readonly onClose: () => void;
  /** A new timer's choice of ready-made settings, shown above the fields: `fill` puts them in the form, still unsaved. */
  readonly presets?: ((fill: (settings: CreateRoundTimerRequest) => void) => ReactNode) | undefined;
}

/**
 * Create or edit one timer. Saving an edit resets the timer's run, and the form says so.
 */
export function TimerForm({ timer, onSaved, onStale, onClose, presets }: TimerFormProps) {
  const id = useId();
  const [values, setValues] = useState(() => initial(timer));
  const [bad, setBad] = useState<Field[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'saveConflict' | 'saveConflictNotReloaded' | 'limit' | 'saveError' | null>(null);
  /** Set when a later read changed the message: that takes no focus from the field being typed in. */
  const [later, setLater] = useState(false);
  /** Counts the saves, so a read asked for by an earlier one says nothing about a later one. */
  const latest = useRef(0);
  const set = (field: Field) => (event: { target: { value: string } }) => setValues((current) => ({ ...current, [field]: event.target.value }));
  // A pick replaces the fields, so their marks go; a refused save stays told until the next one, as when typing.
  const fill = (settings: CreateRoundTimerRequest) => { setValues(valuesOf(settings)); setBad([]); };
  async function submit(event: FormEvent) {
    event.preventDefault();
    const turn = ++latest.current;
    const { settings, bad: invalid } = settingsOf(values);
    setBad(invalid); setError(null); setLater(false);
    if (!settings) return;
    setBusy(true);
    try {
      const result = timer
        ? await api.PUT('/api/timers/{id}', { params: { path: { id: timer.id } }, body: { ...settings, revision: timer.revision } })
        : await api.POST('/api/timers', { body: settings });
      if (result.response.ok) { onSaved(parseResponse(roundTimerResponseSchema, result.data).data); return; }
      if (result.response.status === 409) {
        if (!timer && reasonsIn(result.error).includes('timer_limit')) { setError('limit'); return; }
        // The message waits for the read, which it tells of; the form doesn't, and a later save drops it.
        onStale((reloaded, again = false) => {
          if (turn !== latest.current) return;
          setLater(again); setError(reloaded ? 'saveConflict' : 'saveConflictNotReloaded');
        });
        return;
      }
      // The shared demo refuses every write; its notice opens from the refusal itself.
      if (result.response.status === 403 && reasonsIn(result.error).includes('demo_showcase_read_only')) { onClose(); return; }
      throw new Error();
    } catch { setError('saveError'); }
    finally { setBusy(false); }
  }
  const field = (name: Field, label: string, props: { inputMode?: 'numeric' | 'text'; hint?: string; placeholder?: string } = {}) => <div className="space-y-1">
    <Label htmlFor={`${id}-${name}`}>{label}</Label>
    <Input id={`${id}-${name}`} value={values[name]} onChange={set(name)} inputMode={props.inputMode ?? 'numeric'} placeholder={props.placeholder}
      aria-invalid={bad.includes(name) || undefined} aria-describedby={`${id}-${name}-hint`} autoComplete="off" />
    <p id={`${id}-${name}-hint`} className={bad.includes(name) ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>
      {bad.includes(name) ? text('invalid_' + name) : props.hint ?? ''}</p>
  </div>;
  return <Dialog title={text(timer ? 'editTitle' : 'newTitle')} closeLabel={text('close')} onClose={onClose} dismissible={!busy}>
    <form className="space-y-3" onSubmit={(event) => void submit(event)} noValidate>
      {!timer && presets?.(fill)}
      {error && <Alert variant="error" focusOnReveal={!later}>{text(error)}</Alert>}
      {timer && <Alert>{text('editResets')}</Alert>}
      {field('name', text('fieldName'), { inputMode: 'text' })}
      {field('rounds', text('fieldRounds'), { hint: text('hintRounds') })}
      {/* A phone's number pad has no colon, so the two m:ss fields take the full keyboard. */}
      {field('roundSeconds', text('fieldRound'), { inputMode: 'text', hint: text('hintClock'), placeholder: '5:00' })}
      {field('restSeconds', text('fieldRest'), { inputMode: 'text', hint: text('hintRest'), placeholder: '1:00' })}
      {field('prepSeconds', text('fieldPrep'), { hint: text('hintSeconds') })}
      {field('warningSeconds', text('fieldWarning'), { hint: text('hintWarning') })}
      <DialogActions>
        <Button type="submit" disabled={busy}>{text('save')}</Button>
        <DialogCancel variant="outline">{text('cancel')}</DialogCancel>
      </DialogActions>
    </form>
  </Dialog>;
}
