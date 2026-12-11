// SPDX-License-Identifier: AGPL-3.0-only
// The form a holder sends a credential in with: its number, dates and a photo or PDF when the type takes one.
import { useRef, useState, type FormEvent } from 'react';
import type { OwnCredentialType } from '@plaingym/shared/contracts';
import { isCalendarDate } from '@plaingym/shared/time';
import { Alert } from '../../components/ui/alert.js';
import { Button } from '../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../components/ui/dialog.js';
import { Input } from '../../components/ui/input.js';
import { Label } from '../../components/ui/label.js';
import { prepareProof, proofAccept } from './proofs.js';
import { submissionFailure, submissionsText as text, type SubmissionInput } from './submissions.js';
import { suggestedExpiry } from './text.js';

/** Sends one credential in for review; `send` makes the call (portal or staff) and throws its refusal. */
export function SubmitDialog({ type, holderName, send, close, sent }: {
  type: OwnCredentialType; holderName?: string | undefined;
  send(input: SubmissionInput): Promise<unknown>; close(): void; sent(message: string): void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [issuedOn, setIssuedOn] = useState(''), [expiresOn, setExpiresOn] = useState(''), [suggested, setSuggested] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const inFlight = useRef(false);
  function issued(value: string) {
    setIssuedOn(value);
    // A suggestion follows the issue date until someone types an expiry date of their own.
    if (type.expires && type.validityMonths && isCalendarDate(value) && (!expiresOn || suggested)) {
      setExpiresOn(suggestedExpiry(value, type.validityMonths)); setSuggested(true);
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current) return;
    const form = new FormData(event.currentTarget);
    if (type.expires && !expiresOn) { setError(text('reason.expiry_required')); return; }
    if (issuedOn && expiresOn && issuedOn > expiresOn) { setError(text('reason.dates')); return; }
    if (type.allowsProof && !file) { setError(text('proofRequired')); return; }
    inFlight.current = true; setBusy(true); setError('');
    try {
      const prepared = type.allowsProof && file ? await prepareProof(file) : null;
      await send({ typeId: type.id, number: type.hasNumber ? String(form.get('number') ?? '') : '', issuedOn,
        expiresOn: type.expires ? expiresOn : '', file: prepared });
      sent(text('sent'));
    } catch (cause) { setError(submissionFailure(cause)); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return <Dialog title={text('submitTitle', { name: type.name })} closeLabel={text('close')} onClose={close} dismissible={!busy}>
    <form onSubmit={event => void submit(event)} className="min-w-0 space-y-4" noValidate>
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      {holderName && <p className="text-sm font-medium wrap-anywhere">{text('submitFor', { name: holderName })}</p>}
      <p className="text-sm text-muted-foreground">{text('submitHelp')}</p>
      <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
        {type.hasNumber && <Label className="block min-w-0 sm:col-span-2">{text('numberLabel')}
          <Input name="number" maxLength={100} autoComplete="off"/></Label>}
        <Label className="block min-w-0">{text('issuedOnLabel')}
          <Input name="issuedOn" type="date" min="1900-01-01" max="9999-12-31" value={issuedOn} onChange={event => issued(event.target.value)}/></Label>
        {type.expires && <Label className="block min-w-0">{text('expiresOnLabel')}
          <Input name="expiresOn" type="date" min="1900-01-01" max="9999-12-31" required value={expiresOn}
            onChange={event => { setExpiresOn(event.target.value); setSuggested(false); }}/></Label>}
        {type.allowsProof && <div className="min-w-0 space-y-1 sm:col-span-2">
          <Label className="block min-w-0">{text('proofLabel')}
            <Input name="file" type="file" accept={proofAccept} required onChange={event => setFile(event.target.files?.[0] ?? null)}/></Label>
          <p className="text-sm text-muted-foreground">{text('proofHelp')}</p>
        </div>}
      </fieldset>
      <DialogActions>
        <Button type="submit" disabled={busy}>{text(busy ? 'sending' : 'send')}</Button>
        <DialogCancel variant="outline" disabled={busy}>{text('cancel')}</DialogCancel>
      </DialogActions>
    </form>
  </Dialog>;
}
