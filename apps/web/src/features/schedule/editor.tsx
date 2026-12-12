// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useState, type FormEvent } from 'react';
import { createClassSessionRequestSchema, createClassTemplateRequestSchema, updateClassTemplateRequestSchema, type ClassTag, type ClassTemplate } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { t } from '../../lib/i18n.js';
import { instantLabel } from '../../lib/instant.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { Input } from '../../components/ui/input.js';
import { CheckboxField, Select, Textarea } from '../../components/ui/select.js';
import { RequirementOverride, requirementRefusalIn, withOverrideReason, type RequirementRefusal } from '../credentials/requirements.js';
import { calendarInstant } from './calendar.js';
import { Checkboxes, CoachHint, CoachWarnings, Field, ZoneNote, check, message, text, type ScheduleOptions } from './session.js';

/** The fields, besides the coach, whose change drops a coaching refusal so the next save asks again: the tags and the start. */
const judged: ReadonlySet<string> = new Set(['tagIds', 'startsAt', 'weekday', 'localStartTime']);

/** Creates or edits a weekly class, or creates a one-off session (`standalone`), in a dialog. */
export function ClassEditor({ template, options, tags, onSaved, onClose, standalone = false }:
  { template?: ClassTemplate; options: ScheduleOptions; tags: readonly ClassTag[]; onSaved: () => Promise<void>; onClose: () => void; standalone?: boolean }) {
  const [notice, setNotice] = useState(''), [busy, setBusy] = useState(false);
  const [coachId, setCoachId] = useState(template?.coachId ?? '');
  // A credential requirement's refusal of the chosen coach; a new coach or tag choice is judged afresh.
  const [refusal, setRefusal] = useState<RequirementRefusal | null>(null);
  const coachHintId = useId(), capacityHelpId = useId();
  // A capacity change on an existing weekly class also reaches its upcoming sessions that still have the old one.
  const editingWeekly = !!template && !standalone;
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = new FormData(event.currentTarget);
    const value = (key: string) => String(form.get(key) ?? '');
    // A reason goes only after a credential requirement refused the coach, and staff gave one to save anyway.
    const overrideReason = refusal ? value('overrideReason').trim() : '';
    const common = { name: value('name'), coachId: value('coachId') || null, capacity: value('capacity') ? Number(value('capacity')) : null,
      notes: value('notes') || null, programIds: form.getAll('programIds').map(String), tagIds: form.getAll('tagIds').map(String) };
    const weekdays = form.getAll('weekdays').map(Number);
    if (!standalone && !template && !weekdays.length) { setNotice(text('weekdayRequired')); return; }
    setBusy(true); setNotice('');
    try {
      let result;
      if (standalone) {
        let startsAt: string, endsAt: string;
        try { startsAt = calendarInstant(value('startsAt'), options.timezone); endsAt = calendarInstant(value('endsAt'), options.timezone); }
        catch { setNotice(text('invalidTime')); return; }
        result = await api.POST('/api/schedule/sessions', { body: withOverrideReason(createClassSessionRequestSchema.parse({ ...common, startsAt, endsAt }), overrideReason) });
      } else {
        const when = { localStartTime: value('localStartTime'), durationMinutes: Number(value('durationMinutes')) };
        // Creating takes several weekdays and makes one class per day in one save; editing keeps the class's single weekday.
        result = template
          ? await api.PUT('/api/schedule/templates/{id}', { params: { path: { id: template.id } },
            body: withOverrideReason(updateClassTemplateRequestSchema.parse({ ...common, ...when, weekday: Number(value('weekday')), revision: template.revision }), overrideReason) })
          : await api.POST('/api/schedule/templates', { body: withOverrideReason(createClassTemplateRequestSchema.parse({ ...common, ...when, weekdays }), overrideReason) });
        const error = result.error as { error?: { details?: { reason?: unknown; startsAt?: unknown } } } | undefined;
        const details = result.response.status === 409 ? error?.error?.details : undefined;
        if (Array.isArray(details?.reason) && details.reason.includes('capacityBelowBooked')) {
          const when = Array.isArray(details.startsAt) && typeof details.startsAt[0] === 'string' ? details.startsAt[0] : undefined;
          setNotice(when ? t('schedule/schedule:templateCapacityBelowBookedOn', { when: instantLabel(when, options.timezone) }) : text('templateCapacityBelowBooked'));
          return;
        }
      }
      const refused = result.response.status === 409 ? requirementRefusalIn(result.error) : null;
      if (refused) { setRefusal(refused); return; }
      check(result.response); await onSaved(); onClose();
    } catch (error) { setNotice(message(error)); } finally { setBusy(false); }
  }
  const title = text(standalone ? 'newSession' : template ? 'editTemplate' : 'newTemplate');
  return <Dialog title={title} closeLabel={text('closeDialog')} dismissible={!busy} onClose={onClose}>
    {/* Other tags or another start are judged afresh, as another coach is. */}
    <form onSubmit={(event) => void save(event)} className="space-y-4" aria-label={title}
      onChange={(event) => { if (judged.has((event.target as Element).getAttribute('name') ?? '')) setRefusal(null); }}>
      {notice && <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">{notice}</p>}
      <fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2">
        <div className="sm:col-span-2"><Field label={text('name')}><Input name="name" required defaultValue={template?.name}/></Field></div>
        {standalone ? <>
          <Field label={text('startsAt')}><Input name="startsAt" type="datetime-local" required/></Field>
          <Field label={text('endsAt')}><Input name="endsAt" type="datetime-local" required/></Field>
        </> : <>
          {template
            ? <Field label={text('weekday')}><Select name="weekday" defaultValue={template.weekday}>{Array.from({ length: 7 }, (_, day) => <option value={day} key={day}>{text('day' + day)}</option>)}</Select></Field>
            : <fieldset className="min-w-0 sm:col-span-2"><legend className="text-sm font-medium">{text('weekdays')}</legend>
              <div className="grid grid-cols-4 gap-x-2 sm:grid-cols-7">{Array.from({ length: 7 }, (_, day) => <CheckboxField key={day} name="weekdays" value={day} defaultChecked={day === 1}
                aria-label={text('day' + day)} label={text(`day${day}Short`)}/>)}</div>
            </fieldset>}
          <Field label={text('localStartTime')}><Input name="localStartTime" type="time" required defaultValue={template?.localStartTime ?? '18:00'}/></Field>
          <Field label={text('duration')}><Input name="durationMinutes" type="number" min={1} step={1} required defaultValue={template?.durationMinutes ?? 60}/></Field>
        </>}
        <div className="grid min-w-0 gap-2"><Field label={text('coach')}><Select name="coachId" defaultValue={template?.coachId ?? ''}
          onChange={(event) => { setCoachId(event.target.value); setRefusal(null); }}
          aria-describedby={options.coaches.length ? undefined : coachHintId}><option value="">{text('unassigned')}</option>{options.coaches.map((coach) => <option key={coach.id} value={coach.id}>{coach.name}</option>)}</Select></Field>
          <CoachWarnings coachId={coachId} coaches={options.coaches}/>
          <CoachHint id={coachHintId} coaches={options.coaches}/></div>
        <div className="grid min-w-0 gap-2"><Field label={text('capacity')}><Input name="capacity" type="number" min={1} step={1} defaultValue={template?.capacity ?? ''}
          aria-describedby={editingWeekly ? capacityHelpId : undefined}/></Field>
          {editingWeekly && <p id={capacityHelpId} className="text-sm text-muted-foreground">{text('templateCapacityHelp')}</p>}</div>
        <Checkboxes legend={text('programs')} name="programIds" items={options.programs} {...(template ? { checked: template.programIds } : {})} emptyNote={text('noProgramNote')}/>
        <Checkboxes legend={text('tags')} name="tagIds" items={tags} {...(template ? { checked: template.tagIds } : {})}/>
        <div className="sm:col-span-2"><Field label={text('notes')}><Textarea name="notes" defaultValue={template?.notes ?? ''}/></Field></div>
        {refusal && <RequirementOverride refusal={refusal} kind="coach"/>}
      </fieldset>
      <ZoneNote zone={options.timezone}/>
      <DialogActions>
        <Button type="submit" disabled={busy}>{text('save')}</Button>
        <DialogCancel variant="outline" disabled={busy}>{text('close')}</DialogCancel>
      </DialogActions>
    </form>
  </Dialog>;
}
