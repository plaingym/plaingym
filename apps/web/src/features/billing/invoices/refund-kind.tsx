// SPDX-License-Identifier: AGPL-3.0-only
import { Label } from '../../../components/ui/label.js';
import { text } from './format.js';

const field = 'refundKind', kinds = ['overcharge', 'goodwill'] as const;

/**
 * Asks what a refund is for while the invoices that collect a lost payment again ask for more than is owed: whether it gives
 * that back decides what can still be collected. Nothing is chosen for staff, and the server works out how much of the
 * refund gave it back. `amount` is the overcharge, formatted.
 */
export function RefundKind({ amount }: { amount: string }) {
  return <fieldset className="space-y-3"><legend className="mb-2 font-medium">{text('refundKind')}</legend>
    <p>{text('refundKindHelp', { amount })}</p>
    {kinds.map(kind => <Label key={kind} className="flex min-h-11 items-start gap-3">
      <input type="radio" name={field} value={kind} required className="mt-1 size-5 shrink-0 accent-primary"/>
      <span className="min-w-0"><span className="block">{text('refundKind.' + kind)}</span>
        <span className="block text-sm font-normal text-muted-foreground">{text('refundKind.' + kind + 'Help', { amount })}</span></span>
    </Label>)}
  </fieldset>;
}

/** The answer for the refund request, with nothing when the form didn't ask. */
export function refundKind(form: FormData): { overcharge?: boolean } {
  const kind = form.get(field);
  return kind === null ? {} : { overcharge: kind === 'overcharge' };
}
