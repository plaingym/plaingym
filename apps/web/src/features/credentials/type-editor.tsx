// SPDX-License-Identifier: AGPL-3.0-only
import { useRef, useState, type FormEvent } from 'react';
import { credentialHolders, type CredentialHolders, type CredentialType } from '@plaingym/shared/contracts';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { CheckboxField, Select } from '../../components/ui/select.js';
import type { CredentialClient } from './api.js';
import { typeOptionPanels } from './options.js';
import { revisionConflict, settingsText as text, typeFailure } from './text.js';
import { useTypeDraft } from './type-draft.js';

type CoreType = Pick<CredentialType, 'id' | 'revision' | 'name' | 'holders' | 'hasNumber' | 'expires' | 'validityMonths'>;
const newType: CoreType = { id: '', revision: 0, name: '', holders: 'members', hasNumber: true, expires: true, validityMonths: null };
const coreOf = (type: CoreType) => ({ name: type.name, holders: type.holders, hasNumber: type.hasNumber, expires: type.expires,
  months: String(type.validityMonths ?? '') });
type Core = ReturnType<typeof coreOf>;
const same = (left: Core, right: Core) => left.name === right.name && left.holders === right.holders
  && left.hasNumber === right.hasNumber && left.expires === right.expires && left.months === right.months;

/**
 * A credential type's core fields. Restricted is chosen once, when the type is added: a restricted type holds no number
 * and no file. An existing type's editor also shows the option panels in `options/*.type.tsx`.
 */
export function CredentialTypeEditor({ record, canRestrict, client, close, saved, changed }: {
  record?: CredentialType; canRestrict: boolean; client: CredentialClient; close(): void; saved(message: string): void;
  /** An option panel saved: reload the types and keep the editor open. */
  changed(): void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [stale, setStale] = useState(false);
  const [restricted, setRestricted] = useState(record?.restricted ?? false);
  const { draft: { name, holders, hasNumber, expires, months }, setDraft, revision } = useTypeDraft<CoreType, Core>(record ?? newType, coreOf, same);
  const set = (values: Partial<Core>) => setDraft(draft => ({ ...draft, ...values }));
  const inFlight = useRef(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current || stale) return;
    const fields = { name: name.trim(), holders, hasNumber: !restricted && hasNumber, expires,
      validityMonths: expires && months.trim() ? Number(months) : null };
    inFlight.current = true; setBusy(true); setError('');
    try {
      if (record) await client.updateType({ ...record, revision }, fields);
      else await client.createType({ ...fields, restricted });
      saved(text('saved'));
    } catch (cause) {
      if (record && revisionConflict(cause)) { setStale(true); setError(text('stale')); }
      else setError(cause instanceof Error && cause.name === 'ZodError' ? text('invalid') : typeFailure(cause));
    } finally { inFlight.current = false; setBusy(false); }
  }
  return <Dialog title={text(record ? 'editTitle' : 'addTitle')} description={record?.name} closeLabel={text('close')} onClose={close} dismissible={!busy}>
    <form onSubmit={event => void submit(event)} className="min-w-0 space-y-4">
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
        <Label className="block min-w-0 sm:col-span-2">{text('name')}<Input name="name" required maxLength={100} value={name}
          onChange={event => set({ name: event.target.value })}/></Label>
        <div className="min-w-0 space-y-1 sm:col-span-2">
          <Label className="block min-w-0">{text('holders')}
            <Select name="holders" value={holders} onChange={event => set({ holders: event.target.value as CredentialHolders })}>
              {credentialHolders.map(value => <option key={value} value={value}>{text('holders.' + value)}</option>)}
            </Select></Label>
          <p className="text-sm text-muted-foreground">{text('holdersHelp')}</p>
        </div>
        {record
          ? record.restricted && <p className="text-sm sm:col-span-2">{text('restrictedFixed')}</p>
          : canRestrict && <div className="min-w-0 space-y-1 sm:col-span-2">
            <CheckboxField checked={restricted} onChange={event => setRestricted(event.target.checked)} label={text('restrictedLabel')}/>
            <p className="text-sm text-muted-foreground">{text('restrictedHelp')}</p>
          </div>}
        {!restricted && <CheckboxField className="sm:col-span-2" name="hasNumber" checked={hasNumber}
          onChange={event => set({ hasNumber: event.target.checked })} label={text('hasNumber')}/>}
        <CheckboxField className="sm:col-span-2" checked={expires} onChange={event => set({ expires: event.target.checked })} label={text('expires')}/>
        {expires && <div className="min-w-0 space-y-1 sm:col-span-2">
          <Label className="block min-w-0 sm:max-w-xs">{text('validityMonths')}
            <Input name="validityMonths" type="number" inputMode="numeric" min="1" max="600" step="1" value={months}
              onChange={event => set({ months: event.target.value })}/></Label>
          <p className="text-sm text-muted-foreground">{text('validityHelp')}</p>
        </div>}
      </fieldset>
      <DialogActions>
        <Button type="submit" disabled={stale || busy}>{text(busy ? 'saving' : 'save')}</Button>
        <DialogCancel variant="outline" disabled={busy}>{text(stale ? 'closeReload' : 'cancel')}</DialogCancel>
      </DialogActions>
    </form>
    {record && typeOptionPanels().length > 0 && <section aria-label={text('options')} className="mt-6 min-w-0 space-y-4 border-t border-border pt-4">
      {typeOptionPanels().map(({ id, Panel }) => <Panel key={id} type={record} client={client} saved={changed}/>)}
    </section>}
  </Dialog>;
}
