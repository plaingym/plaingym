// SPDX-License-Identifier: AGPL-3.0-only
import { createContext, useContext, useEffect, useId, useRef, useState, type ChangeEvent } from 'react';
import { flushSync } from 'react-dom';
import { Input } from '../../components/ui/input.js';
import { HelpTip } from '../../components/ui/help-tip.js';
import { Label } from '../../components/ui/label.js';
import { CheckboxField } from '../../components/ui/select.js';
import { t } from '../../lib/i18n.js';
import { fieldChecks } from './checks.js';

/** A field's format check: the locale key of what's wrong with `value` (the form gives other fields), or null when it looks right. */
export type FieldCheck = (value: string, form: HTMLFormElement | null) => string | null;
/** Draft values of the open step, keyed by field name; never a password, secret, key or token (see `useDraft`). */
export const DraftContext = createContext<Readonly<Record<string, string>>>({});

/** Sets an input's value the way a person typing does, so React's form `onChange` and the field's own check see it. */
export function setValue(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * The setup forms take `noValidate`, so no browser bubble shows. What the browser would refuse still stops the submit:
 * this says so, after each such field has shown its own message, and puts the focus on the first of them.
 */
export function holdInvalid(form: HTMLFormElement): boolean {
  let valid = true;
  // Rendered before the focus moves, so the focused field is already marked and described.
  flushSync(() => { valid = form.checkValidity(); });
  if (valid) return false;
  const first = Array.from(form.elements).find((element): element is HTMLInputElement =>
    element instanceof HTMLInputElement && element.willValidate && !element.validity.valid);
  first?.focus({ preventScroll: true });
  // Centred, so the pinned action bar never covers it.
  first?.scrollIntoView?.({ block: 'center' });
  return true;
}

/** A required checkbox that says it must be ticked, under itself, when a form is sent without it. */
export function RequiredCheckbox({ label }: { label: string }) {
  const [missed, setMissed] = useState(false), id = useId();
  return <div className="min-w-0">
    <CheckboxField required label={label} aria-invalid={missed || undefined} aria-describedby={missed ? id : undefined}
      onInvalid={() => setMissed(true)} onChange={() => setMissed(false)} />
    <p id={id} className="min-h-5 text-sm font-medium text-destructive">{missed && t('setup/setup:check.box')}</p>
  </div>;
}

function CheckMark() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round"
    aria-hidden="true" focusable="false" className="size-4 shrink-0"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>;
}

/**
 * A labelled input. With `check`, it checks the value's format when the owner leaves it, then on every change: "Looks
 * right" with a check mark, or what's wrong, always as text tied to the input (`aria-describedby`, `aria-invalid`),
 * never colour or the icon alone. It checks the format only; the server's own checks (a test email, the storage
 * probe, Google's answer) still decide. A required field left empty says so once it has been visited. A value the
 * browser itself refuses says why the same way when the form is sent, with or without `check`.
 */
export function Field({ name, type = 'text', value, required = true, maxLength, minLength, hint, help, short = false, onEdit, check: given, label, id, invalid, describedBy,
  confirmOk = true, onLeave, recheckWith }: {
  name: string; type?: string; value?: string | undefined; required?: boolean; maxLength?: number | undefined; minLength?: number | undefined;
  /** One short sentence under the input; anything longer goes in `help`. */
  hint?: string | undefined;
  /** Longer help, in a `HelpTip` beside the label. */
  help?: string | undefined;
  /** A short value (a port, a region, a currency): a short input from 640 px. */
  short?: boolean | undefined;
  onEdit?: (() => void) | undefined;
  /** The format check; by default the one `fieldChecks` has for this name, `null` for none. */
  check?: FieldCheck | null | undefined; label?: string | undefined; id?: string | undefined;
  /** Set by the form when the server refused this value; shown like a failed check. */
  invalid?: boolean | undefined; describedBy?: string | undefined;
  /** Whether an `ok` result says "Looks right"; a key pair that only the server can test keeps it quiet. */
  confirmOk?: boolean | undefined;
  /** Runs when the owner leaves the field, before its check; a message shows under the input until the next change. */
  onLeave?: ((input: HTMLInputElement) => string | null) | undefined;
  /** Other fields in the form that, when changed, should recheck this one once it has been checked. */
  recheckWith?: readonly string[] | undefined;
}) {
  const draft = useContext(DraftContext), check = given === undefined ? fieldChecks[name] : given;
  const fieldId = id ?? 'setup-' + name, hintId = fieldId + '-hint', checkId = fieldId + '-check', noteId = fieldId + '-note';
  const inputRef = useRef<HTMLInputElement>(null);
  // null until the owner first leaves the field; then 'ok', 'empty' (an optional field left blank) or the problem's locale key.
  const [result, setResult] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const validate = (input: HTMLInputElement) => {
    const current = input.value;
    setResult(!current.trim() ? required ? 'check.required' : 'empty' : check?.(current, input.form) ?? 'ok');
  };
  /** What to say of a value the browser refuses: left empty, else the field's own check, else what its type asks for. */
  const refuse = (input: HTMLInputElement) => setResult(!input.value && !input.validity.badInput ? 'check.required'
    : check?.(input.value, input.form)
      ?? (type === 'email' ? 'check.email' : type === 'url' ? 'check.url' : type === 'password' ? 'check.password' : 'check.required'));
  // The form's input listener outlives one render, so it reads the latest check and result through refs.
  const validateRef = useRef(validate), resultRef = useRef(result);
  validateRef.current = validate; resultRef.current = result;
  const recheckNames = recheckWith?.join(',');
  useEffect(() => {
    const input = inputRef.current, form = input?.form, names = recheckNames ? recheckNames.split(',') : undefined;
    if (!input || !form || !names?.length) return;
    const recheck = (event: Event) => {
      if (event.target instanceof HTMLInputElement && names.includes(event.target.name)) {
        setNote(null);
        if (resultRef.current !== null) validateRef.current(input);
      }
    };
    form.addEventListener('input', recheck);
    return () => form.removeEventListener('input', recheck);
  }, [recheckNames]);
  const visible = !invalid && result !== null && result !== 'empty' && (result !== 'ok' || (Boolean(check) && confirmOk));
  const problem = visible && result !== 'ok' ? result : null, bad = invalid || problem !== null;
  const describe = [hint ? hintId : null, note ? noteId : null, visible ? checkId : null, describedBy ?? null].filter(Boolean).join(' ') || undefined;
  const labelText = label ?? t('setup/setup:' + name);
  return <div className="min-w-0 space-y-2">{help
    // The 44 px button overlaps the space around the label, so a field with help is as tall as one without.
    ? <div className="flex items-center gap-1"><Label htmlFor={fieldId}>{labelText}</Label><HelpTip label={labelText} className="-my-3"><p>{help}</p></HelpTip></div>
    : <Label htmlFor={fieldId}>{labelText}</Label>}
    <Input ref={inputRef} className={type === 'color' ? 'w-24 p-1' : short ? 'sm:max-w-48' : undefined} id={fieldId} name={name} type={type} defaultValue={draft[name] ?? value} required={required} maxLength={maxLength} minLength={minLength}
      aria-invalid={bad || undefined} aria-describedby={describe} spellCheck={type === 'password' || name.toLowerCase().includes('id') ? false : undefined}
      autoComplete={type === 'password' ? 'new-password' : 'off'}
      onBlur={(event) => { const shown = onLeave?.(event.currentTarget) ?? null; if (shown !== null) setNote(shown); if (check) validate(event.currentTarget); }}
      onInvalid={(event) => refuse(event.currentTarget)}
      onChange={(event: ChangeEvent<HTMLInputElement>) => {
        onEdit?.(); setNote(null);
        if (result === null) return;
        const input = event.currentTarget;
        if (check) validate(input); else if (input.validity.valid) setResult(null); else refuse(input);
      }} />
    {note && <p id={noteId} role="status" className="text-sm">{note}</p>}
    {hint && <p id={hintId} className="text-sm text-muted-foreground">{hint}</p>}
    {/* Every field keeps this line's height, so the gaps match, and a result that appeared as the owner pressed a button
        never moves the button between mousedown and mouseup, which would lose the click. */}
    <p id={checkId} className={'min-h-5 text-sm ' + (problem ? 'font-medium text-destructive' : 'flex items-center gap-1.5')}>
      {!visible ? null : problem ? t('setup/setup:' + problem) : <><CheckMark />{t('setup/setup:check.ok')}</>}</p>
  </div>;
}
