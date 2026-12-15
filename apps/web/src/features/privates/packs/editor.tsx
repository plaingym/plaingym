// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useRef, useState, type FormEvent } from 'react';
import { createPrivatePackRequestSchema, updatePrivatePackRequestSchema, type PrivateLessonType, type PrivatePack,
  type TaxRate } from '@plaingym/shared/contracts';
import { amountInputStep, minorUnitsToInput, parseMinorUnits } from '@plaingym/shared/money';
import { Dialog, DialogActions, DialogCancel } from '../../../components/ui/dialog.js';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { Legend } from '../../../components/ui/legend.js';
import { CheckboxField, Select } from '../../../components/ui/select.js';
import { revisionConflict } from '../../billing/catalog/format.js';
import type { PrivatePacksClient } from './api.js';
import { failure, text } from './messages.js';

/** Creates or edits a pack. The lesson type list offers active types, and the pack's own type even when it is archived. */
export function PrivatePackEditor({ record, currency, taxes, lessonTypes, client, close, saved }: {
  record?: PrivatePack; currency: string; taxes: TaxRate[]; lessonTypes: Pick<PrivateLessonType, 'id' | 'name' | 'active'>[] | null; client: PrivatePacksClient;
  close(): void; saved(): void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [stale, setStale] = useState(false);
  const inFlight = useRef(false), typeField = useId();
  const denomination = record?.currency ?? currency;
  const choices = (lessonTypes ?? []).filter(type => type.active || type.id === record?.lessonTypeId);
  // The pack's own type, even when the lesson type list can't be read (private lessons are off).
  const options = record && !choices.some(type => type.id === record.lessonTypeId)
    ? [{ id: record.lessonTypeId, name: record.lessonTypeName, active: false }, ...choices] : choices;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current || stale) return;
    const form = new FormData(event.currentTarget);
    let input: Record<string, unknown>;
    try {
      input = { lessonTypeId: String(form.get('lessonTypeId')), name: String(form.get('name')).trim(), currency: denomination,
        amountCents: parseMinorUnits(String(form.get('amount')), denomination), lessons: Number(form.get('lessons')),
        expiryDays: form.get('expiryDays') ? Number(form.get('expiryDays')) : null,
        taxRateIds: form.getAll('taxRateIds'), active: form.has('active'), ...(record ? { revision: record.revision } : {}) };
      (record ? updatePrivatePackRequestSchema : createPrivatePackRequestSchema).parse(input);
    } catch { setError(text('invalidPack')); return; }
    inFlight.current = true; setBusy(true); setError('');
    try {
      if (record) await client.call('updatePrivatePack', input, { packId: record.id });
      else await client.call('createPrivatePack', input);
      saved();
    } catch (cause) {
      if (record && revisionConflict(cause)) { setStale(true); setError(text('stale')); }
      else setError(failure(cause));
    } finally { inFlight.current = false; setBusy(false); }
  }
  return <Dialog title={text(record ? 'editPack' : 'createPack')} closeLabel={text('close')} onClose={close} dismissible={!busy}>
    <form onSubmit={event => void submit(event)} className="min-w-0 space-y-4">
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      {lessonTypes === null && <Alert variant="error">{text('lessonTypesUnavailable')}</Alert>}
      {lessonTypes !== null && !options.length && <p>{text('noLessonTypes')}</p>}
      <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
        <div className="min-w-0 sm:col-span-2"><Label htmlFor={typeField}>{text('lessonType')}</Label>
          <Select id={typeField} name="lessonTypeId" required defaultValue={record?.lessonTypeId}>{options.map(type =>
            <option key={type.id} value={type.id}>{type.name + (type.active ? '' : ' · ' + text('archived'))}</option>)}</Select></div>
        <Label className="block min-w-0 sm:col-span-2">{text('name')}<Input name="name" required maxLength={100} defaultValue={record?.name}/></Label>
        <Label className="block min-w-0">{text('price', { currency: denomination })}<Input name="amount" type="number" inputMode="decimal" min="0" step={amountInputStep(denomination)} required defaultValue={minorUnitsToInput(record?.amountCents ?? 0, denomination)}/></Label>
        <Label className="block min-w-0">{text('lessons')}<Input name="lessons" type="number" min="1" max="50" step="1" required defaultValue={record?.lessons ?? 5}/></Label>
        <Label className="block min-w-0 sm:col-span-2">{text('expiryDays')}<Input name="expiryDays" type="number" min="1" max="3650" step="1" defaultValue={record?.expiryDays ?? ''}/></Label>
        <p className="text-sm text-muted-foreground sm:col-span-2">{text('expiryHelp')}</p>
        <fieldset className="min-w-0 sm:col-span-2"><Legend>{text('taxRates')}</Legend>
          {taxes.filter(rate => rate.active || record?.taxRateIds.includes(rate.id)).map(rate => <CheckboxField key={rate.id} name="taxRateIds" value={rate.id} defaultChecked={record?.taxRateIds.includes(rate.id)} label={rate.name + (rate.active ? '' : ' · ' + text('archived'))}/>)}
          {!taxes.length && <p className="text-sm text-muted-foreground">{text('noTaxes')}</p>}
        </fieldset>
        <CheckboxField name="active" defaultChecked={record?.active ?? true} label={text('active')}/>
      </fieldset>
      <DialogActions>
        <Button type="submit" disabled={stale || busy || !options.length}>{text(busy ? 'working' : 'save')}</Button>
        <DialogCancel variant="outline" disabled={busy}>{text(stale ? 'closeReload' : 'cancel')}</DialogCancel>
      </DialogActions>
    </form>
  </Dialog>;
}
