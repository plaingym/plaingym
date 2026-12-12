// SPDX-License-Identifier: AGPL-3.0-only
// A type's proof files: whether staff attach a photo or PDF, and whether it is kept or deleted once the record is approved.
import { useId, useRef, useState, type FormEvent } from 'react';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { useDialogSaved } from '../../../components/ui/dialog.js';
import { Label } from '../../../components/ui/label.js';
import { LoadingState } from '../../../components/ui/states.js';
import { CheckboxField } from '../../../components/ui/select.js';
import type { CredentialTypeOptionProps } from '../options.js';
import { proofClient, proofFailure, proofsText as text, useProofOptions, type ProofClient } from '../proofs.js';
import { useTypeDraft } from '../type-draft.js';

export const order = 10;
type Retention = 'keep' | 'delete_on_approval';

export default function ProofRetentionPanel({ type, saved, proofs = proofClient }: CredentialTypeOptionProps & { proofs?: ProofClient }) {
  const options = useProofOptions(!type.restricted, proofs);
  const heading = useId(), name = useId();
  if (type.restricted) return <section aria-labelledby={heading} className="min-w-0 space-y-2">
    <h3 id={heading} className="font-semibold">{text('title')}</h3>
    <p className="text-sm text-muted-foreground">{text('restrictedNone')}</p>
  </section>;
  return <section aria-labelledby={heading} className="min-w-0 space-y-3">
    <h3 id={heading} className="font-semibold">{text('title')}</h3>
    {options.isPending ? <LoadingState label={text('loading')}/>
      : options.isError ? <Alert variant="error">{text('optionsError')}</Alert>
        : <ProofForm key={type.id} type={type} install={options.data.install} name={name} saved={saved} proofs={proofs}/>}
  </section>;
}

interface Draft { allows: boolean; retention: Retention }
const same = (left: Draft, right: Draft) => left.allows === right.allows && left.retention === right.retention;

function ProofForm({ type: given, install, name, saved, proofs }: Pick<CredentialTypeOptionProps, 'type' | 'saved'> & {
  install: 'keep' | 'delete-on-approval' | 'always-delete-on-approval'; name: string; proofs: ProofClient;
}) {
  const forced = install === 'always-delete-on-approval';
  // A type that takes no file yet starts from the install's choice, and otherwise keeps the choice it has.
  const draftOf = (type: CredentialTypeOptionProps['type']): Draft => ({ allows: type.allowsProof,
    retention: forced || (!type.allowsProof && install === 'delete-on-approval') ? 'delete_on_approval' : type.proofRetention });
  const { type, draft: { allows, retention }, setDraft, revision, saved: setReturned } = useTypeDraft(given, draftOf, same);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const setAllows = (value: boolean) => { setDraft(draft => ({ ...draft, allows: value })); setNotice(''); };
  const setRetention = (value: Retention) => { setDraft(draft => ({ ...draft, retention: value })); setNotice(''); };
  const inFlight = useRef(false);
  const markSaved = useDialogSaved();
  const switching =retention === 'delete_on_approval' && effective(type, forced) === 'keep' && type.allowsProof && type.inUse;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current) return;
    const form = event.currentTarget;
    inFlight.current = true; setBusy(true); setError(''); setNotice('');
    try {
      setReturned(await proofs.updateType({ ...type, revision }, { allowsProof: allows, proofRetention: forced ? 'delete_on_approval' : retention }));
      markSaved(form); setNotice(text('saved')); saved();
    }
    catch (cause) { setError(proofFailure(cause)); }
    finally { inFlight.current = false; setBusy(false); }
  }
  const choice = (value: Retention) => <Label className="flex min-h-11 items-start gap-3">
    <input type="radio" className="mt-1 size-5 shrink-0 accent-primary" name={name} value={value} checked={retention === value}
      disabled={busy || forced} onChange={() => setRetention(value)}/>
    <span className="min-w-0"><span className="block">{text('retention.' + value)}</span>
      <span className="block text-sm text-muted-foreground">{text('retentionHelp.' + value)}</span></span>
  </Label>;
  return <form onSubmit={event => void submit(event)} className="min-w-0 space-y-3">
    {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
    {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
    <CheckboxField checked={allows} disabled={busy} onChange={event => setAllows(event.target.checked)} label={text('allows')}/>
    {/* Turning files off deletes none by itself: those already held stay until another path clears them. */}
    {!allows && type.inUse && <p className="text-sm text-muted-foreground">{text('filesStay')}</p>}
    {allows && <fieldset className="min-w-0 space-y-1">
      <legend className="mb-1 text-sm font-medium">{text('retentionLegend')}</legend>
      {choice('keep')}
      {choice('delete_on_approval')}
      {forced && <p className="text-sm">{text('forced')}</p>}
      {switching && <p className="text-sm">{text('switchWarning')}</p>}
    </fieldset>}
    <Button type="submit" variant="outline" disabled={busy}>{text(busy ? 'saving' : 'save')}</Button>
  </form>;
}
const effective = (type: CredentialTypeOptionProps['type'], forced: boolean): Retention => forced ? 'delete_on_approval' : type.proofRetention;
