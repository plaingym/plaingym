// SPDX-License-Identifier: AGPL-3.0-only
// A credential type's check-in requirement: off by default; on, the kiosk refuses a member without it after a grace period.
import { useRef, useState } from 'react';
import * as c from '@plaingym/shared/contracts';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { useDialogSaved } from '../../../components/ui/dialog.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { CheckboxField } from '../../../components/ui/select.js';
import { ApiError } from '../../../lib/api.js';
import { t } from '../../../lib/i18n.js';
import { useGymTime } from '../../../lib/instant.js';
import { memberRequest } from '../../members/api.js';
import type { CredentialTypeOptionProps } from '../options.js';
import { useTypeDraft } from '../type-draft.js';

export const order = 50;
const text = (key: string, values?: Record<string, string | number>) => t('credentials/checkin:' + key, values);

interface Draft { required: boolean; grace: string }
const draftOf = (type: c.CredentialType): Draft => ({ required: type.requiredToCheckIn, grace: String(type.checkInGraceDays) });
const same = (left: Draft, right: Draft) => left.required === right.required && left.grace === right.grace;

export default function CheckinOption({ type: given, saved }: CredentialTypeOptionProps) {
  const { dateLabel } = useGymTime();
  const { type, draft: { required, grace }, setDraft, revision, saved: setReturned } = useTypeDraft(given, draftOf, same);
  const setRequired = (value: boolean) => setDraft(draft => ({ ...draft, required: value }));
  const setGrace = (value: string) => setDraft(draft => ({ ...draft, grace: value }));
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'status' | 'alert'; text: string } | null>(null);
  const panel = useRef<HTMLFieldSetElement>(null), markSaved = useDialogSaved();
  if (type.holders === 'staff' && !type.requiredToCheckIn) return <fieldset className="min-w-0 space-y-2">
    <legend className="font-semibold">{text('option')}</legend>
    <p className="text-sm text-muted-foreground">{text('staffOnly')}</p>
  </fieldset>;
  const days = /^\d{1,3}$/.test(grace.trim()) ? Number(grace.trim()) : NaN;
  const valid = Number.isInteger(days) && days >= 0 && days <= c.credentialCheckinGraceLimit;
  const changed = required !== type.requiredToCheckIn || (valid && days !== type.checkInGraceDays);
  async function save() {
    if (!valid) return;
    setBusy(true); setNotice(null);
    try {
      const response = await memberRequest(c.credentialTypeResponseSchema, `/api/credentials/types/${encodeURIComponent(type.id)}/checkin`, 'PUT',
        c.credentialTypeCheckinRequestSchema.parse({ revision, requiredToCheckIn: required, checkInGraceDays: days }));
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
    <CheckboxField checked={required} disabled={busy} onChange={event => { setRequired(event.target.checked); setNotice(null); }} label={text('required')}/>
    <p className="text-sm text-muted-foreground">{text('requiredHelp')}{type.restricted ? ' ' + text('restrictedHelp') : ''}</p>
    {type.requiredToCheckIn && type.checkInRequiredSince && <p className="text-sm">{text('since', { date: dateLabel(type.checkInRequiredSince) })}</p>}
    <Label className="block min-w-0 sm:max-w-xs">{text('graceDays')}
      <Input type="number" inputMode="numeric" min="0" max={String(c.credentialCheckinGraceLimit)} step="1" value={grace} disabled={busy}
        aria-invalid={!valid} aria-describedby={`checkin-grace-help-${type.id}`} onChange={event => { setGrace(event.target.value); setNotice(null); }}/></Label>
    <p id={`checkin-grace-help-${type.id}`} className="text-sm text-muted-foreground">{text('graceHelp')}</p>
    {notice?.kind === 'alert' && <Alert variant="error" focusOnReveal role="alert">{notice.text}</Alert>}
    {notice?.kind === 'status' && <p role="status" className="text-sm">{notice.text}</p>}
    <Button type="button" variant="outline" disabled={busy || !valid || !changed} onClick={() => void save()}>{text('save')}</Button>
  </fieldset>;
}
