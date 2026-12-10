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
  const [restricted, setRestricted] = useState(record?.restricted ?? false), [expires, setExpires] = useState(record?.expires ?? true);
  const inFlight = useRef(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current || stale) return;
    const form = new FormData(event.currentTarget), months = String(form.get('validityMonths') ?? '').trim();
    const fields = { name: String(form.get('name') ?? '').trim(), holders: String(form.get('holders')) as CredentialHolders,
      hasNumber: !restricted && form.has('hasNumber'), expires, validityMonths: expires && months ? Number(months) : null };
    inFlight.current = true; setBusy(true); setError('');
    try {
      if (record) await client.updateType(record, fields);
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
        <Label className="block min-w-0 sm:col-span-2">{text('name')}<Input name="name" required maxLength={100} defaultValue={record?.name}/></Label>
        <div className="min-w-0 space-y-1 sm:col-span-2">
          <Label className="block min-w-0">{text('holders')}
            <Select name="holders" defaultValue={record?.holders ?? 'members'}>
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
        {!restricted && <CheckboxField className="sm:col-span-2" name="hasNumber" defaultChecked={record?.hasNumber ?? true} label={text('hasNumber')}/>}
        <CheckboxField className="sm:col-span-2" checked={expires} onChange={event => setExpires(event.target.checked)} label={text('expires')}/>
        {expires && <div className="min-w-0 space-y-1 sm:col-span-2">
          <Label className="block min-w-0 sm:max-w-xs">{text('validityMonths')}
            <Input name="validityMonths" type="number" inputMode="numeric" min="1" max="600" step="1" defaultValue={record?.validityMonths ?? ''}/></Label>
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
