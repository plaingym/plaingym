// SPDX-License-Identifier: AGPL-3.0-only
// Whether a type's holders send in their own records for staff to review.
import { useId, useRef, useState, type FormEvent } from 'react';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { CheckboxField } from '../../../components/ui/select.js';
import type { CredentialTypeOptionProps } from '../options.js';
import { submissionClient, submissionsText as text, type SubmissionClient } from '../submissions.js';
import { revisionConflict } from '../text.js';

export const order = 20;

export default function SubmissionPanel({ type, saved, submissions = submissionClient }: CredentialTypeOptionProps & { submissions?: SubmissionClient }) {
  const heading = useId(), help = useId();
  const [allows, setAllows] = useState(type.allowsSelfSubmission);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const inFlight = useRef(false);
  if (type.restricted) return <section aria-labelledby={heading} className="min-w-0 space-y-2">
    <h3 id={heading} className="font-semibold">{text('optionTitle')}</h3>
    <p className="text-sm text-muted-foreground">{text('optionRestricted')}</p>
  </section>;
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current) return;
    inFlight.current = true; setBusy(true); setError(''); setNotice('');
    try { await submissions.updateType(type, allows); setNotice(text('optionSaved')); saved(); }
    catch (cause) { setError(revisionConflict(cause) ? text('stale') : text('optionFailed')); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return <section aria-labelledby={heading} className="min-w-0 space-y-3">
    <h3 id={heading} className="font-semibold">{text('optionTitle')}</h3>
    <form key={type.revision} onSubmit={event => void submit(event)} className="min-w-0 space-y-3">
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
      <CheckboxField checked={allows} disabled={busy} onChange={event => setAllows(event.target.checked)} label={text('optionAllows')} aria-describedby={help}/>
      <p id={help} className="text-sm text-muted-foreground">{text('optionHelp')}</p>
      <Button type="submit" variant="outline" disabled={busy}>{text(busy ? 'saving' : 'optionSave')}</Button>
    </form>
  </section>;
}
