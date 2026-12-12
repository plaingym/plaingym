// SPDX-License-Identifier: AGPL-3.0-only
// Whether a type's holders send in their own records for staff to review.
import { useId, useRef, useState, type FormEvent } from 'react';
import type { CredentialType } from '@plaingym/shared/contracts';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { useDialogSaved } from '../../../components/ui/dialog.js';
import { CheckboxField } from '../../../components/ui/select.js';
import type { CredentialTypeOptionProps } from '../options.js';
import { submissionClient, submissionsText as text, type SubmissionClient } from '../submissions.js';
import { revisionConflict } from '../text.js';
import { useTypeDraft } from '../type-draft.js';

export const order = 20;

const allowsOf = (type: CredentialType) => type.allowsSelfSubmission;
const same = (left: boolean, right: boolean) => left === right;

export default function SubmissionPanel({ type: given, saved, submissions = submissionClient }: CredentialTypeOptionProps & { submissions?: SubmissionClient }) {
  const heading = useId(), help = useId();
  const { type, draft: allows, setDraft, revision, saved: setReturned } = useTypeDraft(given, allowsOf, same);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const inFlight = useRef(false);
  const markSaved = useDialogSaved();
  if (type.restricted) return <section aria-labelledby={heading} className="min-w-0 space-y-2">
    <h3 id={heading} className="font-semibold">{text('optionTitle')}</h3>
    <p className="text-sm text-muted-foreground">{text('optionRestricted')}</p>
  </section>;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current) return;
    const form = event.currentTarget;
    inFlight.current = true; setBusy(true); setError(''); setNotice('');
    try { setReturned(await submissions.updateType({ ...type, revision }, allows)); markSaved(form); setNotice(text('optionSaved')); saved(); }
    catch (cause) { setError(revisionConflict(cause) ? text('stale') : text('optionFailed')); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return <section aria-labelledby={heading} className="min-w-0 space-y-3">
    <h3 id={heading} className="font-semibold">{text('optionTitle')}</h3>
    <form onSubmit={event => void submit(event)} className="min-w-0 space-y-3">
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
      <CheckboxField checked={allows} disabled={busy} onChange={event => { const value = event.target.checked; setDraft(() => value); setNotice(''); }}
        label={text('optionAllows')} aria-describedby={help}/>
      <p id={help} className="text-sm text-muted-foreground">{text('optionHelp')}</p>
      <Button type="submit" variant="outline" disabled={busy}>{text(busy ? 'saving' : 'optionSave')}</Button>
    </form>
  </section>;
}
