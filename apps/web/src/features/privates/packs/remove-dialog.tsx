// SPDX-License-Identifier: AGPL-3.0-only
import { useRef, useState, type FormEvent } from 'react';
import { removePrivateCreditsRequestSchema, type PrivateCreditLotView } from '@plaingym/shared/contracts';
import { formatCount } from '../../../lib/count.js';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { Dialog, DialogActions, DialogCancel } from '../../../components/ui/dialog.js';
import { Input } from '../../../components/ui/input.js';
import { Label } from '../../../components/ui/label.js';
import { Textarea } from '../../../components/ui/select.js';
import type { PrivatePacksClient } from './api.js';
import { failure, text } from './messages.js';

/** Where a lot's credits come from: its pack's invoice, or a lesson the gym cancelled. */
export const lotSource = (lot: PrivateCreditLotView) => lot.saleId === null ? text('kind.cancelGrant')
  : lot.invoiceNumber === null ? text('kind.grant') : text('invoiceNumber', { number: lot.invoiceNumber });

/** Removes some or all of one lot's unused credits for good, with a reason. `failed` runs after a refusal, so the list behind is read again. */
export function RemoveCreditsDialog({ memberId, lot, lessonTypeName, client, close, removed, failed }: {
  memberId: string; lot: PrivateCreditLotView; lessonTypeName: string; client: PrivatePacksClient; close(): void; removed(): void; failed(): void;
}) {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  // One ID for as long as the dialog is open, whatever staff change between tries: a removal closes the dialog, so after an
  // uncertain response a retry answers the same removal, and one with other values is refused instead of removing twice.
  const inFlight = useRef(false), [requestId] = useState(() => crypto.randomUUID());
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (inFlight.current) return;
    const form = new FormData(event.currentTarget);
    const values = { lotId: lot.id, credits: Number(form.get('credits')), reason: String(form.get('reason')).trim() };
    const input = removePrivateCreditsRequestSchema.safeParse({ ...values, requestId });
    if (!input.success || values.credits > lot.remaining) { setError(text('invalidRemoval', { count: formatCount(lot.remaining) })); return; }
    inFlight.current = true; setBusy(true); setError('');
    try { await client.call('removePrivateCredits', input.data, { memberId }); removed(); }
    catch (cause) { setError(failure(cause)); failed(); }
    finally { inFlight.current = false; setBusy(false); }
  }
  return <Dialog title={text('remove')} description={text('removeHelp')} closeLabel={text('close')} onClose={close} dismissible={!busy}>
    <form className="min-w-0 space-y-4" noValidate onSubmit={event => void submit(event)}>
      {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
      <div className="min-w-0 wrap-anywhere">
        <p className="font-medium">{text('remaining', { name: lessonTypeName, count: formatCount(lot.remaining) })}</p>
        <p className="text-sm text-muted-foreground">{lotSource(lot)}</p>
      </div>
      <fieldset disabled={busy} className="min-w-0 space-y-4">
        <Label className="block min-w-0">{text('removeCount')}<Input name="credits" type="number" inputMode="numeric" min="1" max={lot.remaining} step="1"
          defaultValue="1" required/></Label>
        <Label className="block min-w-0">{text('reason')}<Textarea name="reason" required maxLength={500}/></Label>
      </fieldset>
      <DialogActions>
        <Button type="submit" variant="destructive" disabled={busy}>{text(busy ? 'working' : 'remove')}</Button>
        <DialogCancel variant="outline" disabled={busy}>{text('cancel')}</DialogCancel>
      </DialogActions>
    </form>
  </Dialog>;
}
