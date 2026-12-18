// SPDX-License-Identifier: AGPL-3.0-only
// A credential type's warn option: off by default; on, staff see a badge where they act on a holder who lacks it.
import { useRef, useState } from 'react';
import * as c from '@plaingym/shared/contracts';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { useDialogSaved } from '../../../components/ui/dialog.js';
import { CheckboxField } from '../../../components/ui/select.js';
import { ApiError } from '../../../lib/api.js';
import { memberRequest } from '../../members/api.js';
import type { CredentialTypeOptionProps } from '../options.js';
import { useTypeDraft } from '../type-draft.js';
import { warningsText as text } from '../warning-badge.js';

export const order = 40;

const warnOf = (type: c.CredentialType) => type.warn;
const same = (left: boolean, right: boolean) => left === right;

export default function WarnOption({ type: given, saved }: CredentialTypeOptionProps) {
  const { type, draft: warn, setDraft, revision, saved: setReturned } = useTypeDraft(given, warnOf, same);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'status' | 'alert'; text: string } | null>(null);
  const panel = useRef<HTMLFieldSetElement>(null), markSaved = useDialogSaved();
  async function save() {
    setBusy(true); setNotice(null);
    try {
      const response = await memberRequest(c.credentialTypeResponseSchema, `/api/credentials/types/${encodeURIComponent(type.id)}/warn`, 'PUT',
        c.credentialTypeWarnRequestSchema.parse({ revision, warn }));
      setReturned(response.data);
      markSaved(panel.current ?? undefined);
      setNotice({ kind: 'status', text: text('saved') });
      saved();
    } catch (error) {
      setNotice({ kind: 'alert', text: text(error instanceof ApiError && error.status === 409 ? 'conflict' : 'failed') });
    } finally { setBusy(false); }
  }
  return <fieldset ref={panel} className="min-w-0 space-y-2">
    <legend className="font-semibold">{text('option')}</legend>
    <CheckboxField checked={warn} disabled={busy} onChange={event => { const value = event.target.checked; setDraft(() => value); setNotice(null); }} label={text('warn')}/>
    <p className="text-sm text-muted-foreground">{text('warnHelp')}{type.restricted ? ' ' + text('restrictedHelp') : ''}</p>
    {notice?.kind === 'alert' && <Alert variant="error" focusOnReveal role="alert">{notice.text}</Alert>}
    {notice?.kind === 'status' && <p role="status" className="text-sm">{notice.text}</p>}
    <Button type="button" variant="outline" disabled={busy || warn === type.warn} onClick={() => void save()}>{text('save')}</Button>
  </fieldset>;
}
