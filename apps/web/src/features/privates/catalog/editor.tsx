// SPDX-License-Identifier: AGPL-3.0-only
import { useRef, useState, type FormEvent } from 'react';
import {
  createPrivateLessonTypeRequestSchema, updatePrivateLessonTypeRequestSchema,
  type PrivateInstructor, type PrivateLessonType, type TaxRate,
} from '@plaingym/shared/contracts';
import { amountInputStep, minorUnitsToInput, parseMinorUnits } from '@plaingym/shared/money';
import { Dialog, DialogCancel } from '../../../components/ui/dialog.js';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { CheckboxField } from '../../../components/ui/select.js';
import type { PrivatesCatalogClient } from './api.js';
import { failure, revisionConflict, text } from './messages.js';

/** A lesson type's fields, its tax rates, and each instructor who teaches it with their own price. */
export function LessonTypeEditor({ record, currency, taxes, instructors, client, close, saved }: {
  record?: PrivateLessonType; currency: string; taxes: TaxRate[]; instructors: PrivateInstructor[];
  client: PrivatesCatalogClient; close(): void; saved(): void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [stale, setStale] = useState(false);
  const [teaching, setTeaching] = useState(() => new Set(record?.instructors.map(row => row.instructorId) ?? []));
  const inFlight = useRef(false);
  const denomination = record?.currency ?? currency;
  const prices = new Map(record?.instructors.map(row => [row.instructorId, row.amountCents]));
  // Someone who stopped teaching privates stays listed while they still teach this type, so their price can be kept or removed.
  const choices = instructors.filter(row => row.active || prices.has(row.id));
  const taxChoices = taxes.filter(rate => rate.active || record?.taxRateIds.includes(rate.id));
  function toggle(id: string, on: boolean) {
    setTeaching(current => { const next = new Set(current); if (on) next.add(id); else next.delete(id); return next; });
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current || stale) return;
    const form = new FormData(event.currentTarget);
    let input: Record<string, unknown>;
    try {
      input = { name: String(form.get('name')).trim(), description: String(form.get('description') ?? '').trim() || null,
        durationMinutes: Number(form.get('durationMinutes')), taxRateIds: form.getAll('taxRateIds'), active: form.has('active'),
        instructors: choices.filter(row => teaching.has(row.id))
          .map(row => ({ instructorId: row.id, amountCents: parseMinorUnits(String(form.get('price:' + row.id)), denomination) })),
        ...(record ? { revision: record.revision } : {}) };
      (record ? updatePrivateLessonTypeRequestSchema : createPrivateLessonTypeRequestSchema).parse(input);
    } catch { setError(text('invalidType')); return; }
    inFlight.current = true; setBusy(true); setError('');
    try {
      if (record) await client.call('updateLessonType', input, { lessonTypeId: record.id });
      else await client.call('createLessonType', input);
      saved();
    } catch (cause) {
      if (record && revisionConflict(cause)) { setStale(true); setError(text('stale')); }
      else setError(failure(cause));
    } finally { inFlight.current = false; setBusy(false); }
  }
  return <Dialog title={text(record ? 'editType' : 'createType')} closeLabel={text('close')} onClose={close} dismissible={!busy}>
    <form onSubmit={event => void submit(event)} className="min-w-0 space-y-4">
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
        <Label className="block min-w-0 sm:col-span-2">{text('name')}<Input name="name" required maxLength={100} defaultValue={record?.name}/></Label>
        <Label className="block min-w-0 sm:col-span-2">{text('description')}
          <textarea name="description" maxLength={2000} rows={3} defaultValue={record?.description ?? ''}
            className="flex min-h-24 w-full rounded-md border border-input bg-background px-3 py-2 text-base shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"/>
        </Label>
        <Label className="block min-w-0">{text('durationLabel')}<Input name="durationMinutes" type="number" inputMode="numeric" min="15" max="240" step="15" required defaultValue={record?.durationMinutes ?? 60}/></Label>
        <p className="text-sm text-muted-foreground sm:self-end">{text('durationHelp')}</p>
        <fieldset className="min-w-0 space-y-3 sm:col-span-2"><legend className="font-medium">{text('instructorsLegend')}</legend>
          {!choices.length && <p className="text-sm text-muted-foreground">{text('noInstructors')}</p>}
          {choices.map(row => <div key={row.id} className="grid min-w-0 gap-2 rounded-md border p-3 sm:grid-cols-2 sm:items-end">
            <CheckboxField checked={teaching.has(row.id)} onChange={event => toggle(row.id, event.target.checked)}
              label={text('teaches', { name: row.displayName }) + (row.active ? '' : ' · ' + text('inactiveInstructor'))}/>
            {teaching.has(row.id) && <Label className="block min-w-0">{text('priceFor', { name: row.displayName, currency: denomination })}
              <Input name={'price:' + row.id} type="number" inputMode="decimal" min="0" step={amountInputStep(denomination)} required
                defaultValue={prices.has(row.id) ? minorUnitsToInput(prices.get(row.id)!, denomination) : ''}/></Label>}
          </div>)}
        </fieldset>
        <fieldset className="min-w-0 sm:col-span-2"><legend className="font-medium">{text('taxRates')}</legend>
          {taxChoices.map(rate => <CheckboxField key={rate.id} name="taxRateIds" value={rate.id}
            defaultChecked={record?.taxRateIds.includes(rate.id)} label={rate.name + (rate.active ? '' : ' · ' + text('archived'))}/>)}
          {!taxChoices.length && <p className="text-sm text-muted-foreground">{text('noTaxes')}</p>}
        </fieldset>
        <CheckboxField name="active" defaultChecked={record?.active ?? true} label={text('active')}/>
        <div className="flex flex-col gap-2 sm:col-span-2 sm:flex-row">
          <Button type="submit" disabled={stale}>{text(busy ? 'working' : 'save')}</Button>
          <DialogCancel variant="outline">{text(stale ? 'closeReload' : 'cancel')}</DialogCancel>
        </div>
      </fieldset>
    </form>
  </Dialog>;
}
