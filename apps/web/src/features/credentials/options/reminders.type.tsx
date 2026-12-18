// SPDX-License-Identifier: AGPL-3.0-only
import { useRef, useState, type FormEvent } from 'react';
import * as c from '@plaingym/shared/contracts';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { useDialogSaved } from '../../../components/ui/dialog.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { CheckboxField } from '../../../components/ui/select.js';
import { t } from '../../../lib/i18n.js';
import { memberRequest } from '../../members/api.js';
import type { CredentialTypeOptionProps } from '../options.js';
import { revisionConflict } from '../text.js';
import { useTypeDraft } from '../type-draft.js';

const text = (key: string) => t('credentials/reminders:options.reminders.' + key);

/** "30, 7" → [30, 7]; null when it isn't up to five different whole days from 1 to 365. */
function parseReminderDays(value: string): number[] | null {
  const parts = value.split(/[\s,;]+/).filter(Boolean);
  if (!parts.every(part => /^\d{1,3}$/.test(part))) return null;
  const days = parts.map(Number);
  return c.credentialReminderDaysSchema.safeParse(days).success ? [...days].sort((a, b) => b - a) : null;
}

interface Draft { onDay: boolean; days: string }
const draftOf = (type: c.CredentialType): Draft => ({ onDay: type.remindOnDay, days: type.reminderDays.join(', ') });
const same = (left: Draft, right: Draft) => left.onDay === right.onDay && left.days === right.days;

/** A type's expiry reminders: the days before expiry and the day itself. A restricted type and one that never expires have none. */
export default function CredentialRemindersPanel({ type: given, saved }: CredentialTypeOptionProps) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const { type, draft: { onDay, days }, setDraft, revision, saved: setReturned } = useTypeDraft(given, draftOf, same);
  const setOnDay = (value: boolean) => setDraft(draft => ({ ...draft, onDay: value }));
  const setDays = (value: string) => setDraft(draft => ({ ...draft, days: value }));
  const inFlight = useRef(false), markSaved = useDialogSaved();
  const heading = <h3 className="text-base font-semibold">{text('title')}</h3>;
  if (type.restricted || !type.expires) return <div className="min-w-0 space-y-1">
    {heading}<p className="text-sm text-muted-foreground">{text(type.restricted ? 'restricted' : 'notExpiring')}</p>
  </div>;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current) return;
    const reminderDays = parseReminderDays(days);
    setNotice('');
    if (!reminderDays) { setError(text('daysInvalid')); return; }
    const form = event.currentTarget;
    inFlight.current = true; setBusy(true); setError('');
    try {
      const body = c.updateCredentialRemindersRequestSchema.parse({ revision, reminderDays, remindOnDay: onDay });
      const updated = (await memberRequest(c.credentialTypeResponseSchema, `/api/credentials/types/${encodeURIComponent(type.id)}/reminders`,
        'PATCH', body)).data;
      setReturned(updated); markSaved(form); setNotice(text('saved')); saved();
    } catch (cause) {
      setError(revisionConflict(cause) ? t('credentials/settings:stale') : text('error'));
    } finally { inFlight.current = false; setBusy(false); }
  }
  return <form onSubmit={event => void submit(event)} className="min-w-0 space-y-3" aria-label={text('title')}>
    {heading}
    <p className="text-sm text-muted-foreground">{text('help')}</p>
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      <div className="min-w-0 space-y-1">
        <Label className="block min-w-0 sm:max-w-xs">{text('days')}
          <Input name="reminderDays" inputMode="numeric" autoComplete="off" value={days}
            onChange={event => setDays(event.target.value)}/></Label>
        <p className="text-sm text-muted-foreground">{text('daysHelp')}</p>
      </div>
      <CheckboxField checked={onDay} onChange={event => setOnDay(event.target.checked)} label={text('onDay')}/>
    </fieldset>
    {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
    {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
    <Button type="submit" variant="outline" disabled={busy} className="w-full sm:w-auto">{text('save')}</Button>
  </form>;
}
