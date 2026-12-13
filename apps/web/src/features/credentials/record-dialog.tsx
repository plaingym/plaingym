// SPDX-License-Identifier: AGPL-3.0-only
import { useId, useRef, useState, type FormEvent } from 'react';
import type { CredentialRecord, CredentialType } from '@plaingym/shared/contracts';
import { isCalendarDate } from '@plaingym/shared/time';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { CheckboxField } from '../../components/ui/select.js';
import type { CredentialClient, CredentialHolderRef } from './api.js';
import { prepareProof, proofAccept, proofClient, proofFailure, proofsText, proofUrl, staffAttaches, useProofOptions,
  type ProofClient } from './proofs.js';
import { recordFailure, recordsText as text, revisionConflict, suggestedExpiry } from './text.js';

export type RecordAction = { kind: 'add' | 'renew' | 'edit' | 'revoke'; type: CredentialType; record: CredentialRecord | null };

const field = (form: FormData, name: string) => String(form.get(name) ?? '').trim();

/** Opens a record's proof file in a new tab, through the staff route. */
export function ProofLink({ recordId }: { recordId: string }) {
  return <a href={proofUrl(recordId)} target="_blank" rel="noopener noreferrer"
    className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-4">{proofsText('open')}</a>;
}

/**
 * Adds a record, renews one as a new record (the earlier one stays as history), or edits one's details. A type that
 * keeps proof files takes one here too, sent once the record is saved.
 */
export function RecordDialog({ action, holder, client, proofs = proofClient, close, saved }: {
  action: RecordAction & { kind: 'add' | 'renew' | 'edit' }; holder: CredentialHolderRef; client: CredentialClient; proofs?: ProofClient;
  close(): void; saved(message: string): void;
}) {
  const { kind, type, record } = action, editing = kind === 'edit' ? record : null;
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [stale, setStale] = useState(false);
  const [issuedOn, setIssuedOn] = useState(editing?.issuedOn ?? ''), [expiresOn, setExpiresOn] = useState(editing?.expiresOn ?? '');
  const [suggested, setSuggested] = useState(false);
  // An expiry date kept from before the type stopped expiring shows, so staff can clear it; it is sent only when changed.
  const keptExpiry = !type.expires && !!editing?.expiresOn;
  const inFlight = useRef(false), providerHelp = useId(), proofHelp = useId(), expiryHelp = useId();
  const title = text(kind + 'Title', { name: type.name });
  // A file goes with the record when the type keeps it: a record staff add is approved as they add it.
  const proofOptions = useProofOptions(type.allowsProof && !type.restricted, proofs);
  const attaches = staffAttaches(type, proofOptions.data?.install, editing?.status);
  const [proof, setProof] = useState<File | null>(null), [dropProof, setDropProof] = useState(false);
  function issued(value: string) {
    setIssuedOn(value);
    // A suggestion follows the issue date until someone types an expiry date of their own.
    if (type.expires && type.validityMonths && isCalendarDate(value) && (!expiresOn || suggested)) {
      setExpiresOn(suggestedExpiry(value, type.validityMonths)); setSuggested(true);
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current || stale) return;
    const form = new FormData(event.currentTarget);
    if (type.expires && !expiresOn) { setError(text('expiryRequired')); return; }
    if (type.expires && issuedOn && expiresOn && issuedOn > expiresOn) { setError(text('datesOrder')); return; }
    const fields = {
      ...(type.hasNumber ? { number: field(form, 'number') || null } : {}),
      issuedOn: issuedOn || null, ...(type.expires ? { expiresOn } : keptExpiry && expiresOn !== editing?.expiresOn ? { expiresOn: expiresOn || null } : {}),
      provider: field(form, 'provider') || null, reference: field(form, 'reference') || null,
    };
    inFlight.current = true; setBusy(true); setError('');
    let prepared: Awaited<ReturnType<typeof prepareProof>> | null;
    try { prepared = attaches && proof ? await prepareProof(proof) : null; }
    catch (cause) { setError(proofFailure(cause)); inFlight.current = false; setBusy(false); return; }
    try {
      const result = editing ? await client.updateRecord(editing, fields)
        : await client.addRecord({ typeId: type.id, ...holder, ...(kind === 'renew' && record ? { renews: record.id } : {}), ...fields });
      // The record is saved; a file refused now leaves it without one, and the notice says so.
      try {
        if (prepared) await proofs.upload(result, prepared.blob, prepared.name);
        else if (dropProof && result.hasProof) await proofs.remove(result);
      } catch (cause) { saved(proofsText('savedWithoutProof', { reason: proofFailure(cause) })); return; }
      saved(text('saved'));
    } catch (cause) {
      if (editing && revisionConflict(cause)) { setStale(true); setError(text('stale')); }
      else setError(recordFailure(cause));
    } finally { inFlight.current = false; setBusy(false); }
  }
  return <Dialog title={title} closeLabel={text('close')} onClose={close} dismissible={!busy}>
    <form onSubmit={event => void submit(event)} className="min-w-0 space-y-4">
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      {kind === 'renew' && <p className="text-sm text-muted-foreground">{text('renewHelp')}</p>}
      {type.restricted && <p className="text-sm text-muted-foreground">{text('restrictedHelp')}</p>}
      <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
        {type.hasNumber && <Label className="block min-w-0 sm:col-span-2">{text('number')}
          <Input name="number" maxLength={100} autoComplete="off" defaultValue={editing?.number ?? ''}/></Label>}
        <Label className="block min-w-0">{text('issuedOnLabel')}
          <Input name="issuedOn" type="date" min="1900-01-01" max="9999-12-31" value={issuedOn} onChange={event => issued(event.target.value)}/></Label>
        {type.expires && <Label className="block min-w-0">{text('expiresOnLabel')}
          <Input name="expiresOn" type="date" min="1900-01-01" max="9999-12-31" required value={expiresOn}
            onChange={event => { setExpiresOn(event.target.value); setSuggested(false); }}/></Label>}
        {keptExpiry && <div className="min-w-0 space-y-1"><Label className="block min-w-0">{text('expiresOnLabel')}
          <Input name="expiresOn" type="date" min="1900-01-01" max="9999-12-31" value={expiresOn} aria-describedby={expiryHelp}
            onChange={event => setExpiresOn(event.target.value)}/></Label>
          <p id={expiryHelp} className="text-sm text-muted-foreground">{text('keptExpiryHelp')}</p></div>}
        {suggested && <p role="status" className="text-sm text-muted-foreground sm:col-span-2">{text('expirySuggested')}</p>}
        <div className="min-w-0 space-y-1"><Label className="block min-w-0">{text('providerLabel')}
          <Input name="provider" maxLength={200} aria-describedby={providerHelp} defaultValue={editing?.provider ?? ''}/></Label>
          <p id={providerHelp} className="text-sm text-muted-foreground">{text('providerHelp')}</p></div>
        <Label className="block min-w-0">{text('referenceLabel')}
          <Input name="reference" maxLength={200} autoComplete="off" defaultValue={editing?.reference ?? ''}/></Label>
        {(attaches || editing?.hasProof) && <div className="min-w-0 space-y-2 sm:col-span-2">
          {attaches && <><Label className="block min-w-0">{proofsText(editing?.hasProof ? 'proofReplace' : 'proofLabel')}
            <Input name="proof" type="file" accept={proofAccept} aria-describedby={proofHelp}
              onChange={event => { setProof(event.target.files?.[0] ?? null); setDropProof(false); }}/></Label>
            <p id={proofHelp} className="text-sm text-muted-foreground">{proofsText('proofHelp')}</p></>}
          {editing?.hasProof && <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
            <ProofLink recordId={editing.id}/>
            {!proof && <CheckboxField checked={dropProof} onChange={event => setDropProof(event.target.checked)} label={proofsText('removeProof')}/>}
          </div>}
        </div>}
      </fieldset>
      <DialogActions>
        <Button type="submit" disabled={stale || busy}>{text(busy ? 'saving' : 'save')}</Button>
        <DialogCancel variant="outline" disabled={busy}>{text(stale ? 'closeReload' : 'cancel')}</DialogCancel>
      </DialogActions>
    </form>
  </Dialog>;
}

/** Confirms revoking a record: it stays in the history and stops counting. */
export function RevokeDialog({ type, record, client, close, saved }: {
  type: CredentialType; record: CredentialRecord; client: CredentialClient; close(): void; saved(message: string): void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [stale, setStale] = useState(false);
  async function revoke() {
    if (busy || stale) return;
    setBusy(true); setError('');
    try { await client.revokeRecord(record); saved(text('revoked')); }
    catch (cause) {
      if (revisionConflict(cause)) { setStale(true); setError(text('stale')); }
      else setError(recordFailure(cause));
    } finally { setBusy(false); }
  }
  return <Dialog title={text('revokeTitle', { name: type.name })} closeLabel={text('close')} onClose={close} dismissible={!busy}>
    <div className="space-y-4">
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      <p className="text-sm">{text('revokeConfirm')}</p>
      {record.status === 'pending' && record.hasProof && <p className="text-sm text-muted-foreground">{text('revokeDeletesProof')}</p>}
      <DialogActions>
        <Button variant="destructive" disabled={busy || stale} onClick={() => void revoke()}>{text(busy ? 'saving' : 'revoke')}</Button>
        <DialogCancel variant="outline" disabled={busy}>{text(stale ? 'closeReload' : 'cancel')}</DialogCancel>
      </DialogActions>
    </div>
  </Dialog>;
}
