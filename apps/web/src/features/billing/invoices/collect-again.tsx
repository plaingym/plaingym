// SPDX-License-Identifier: AGPL-3.0-only
import type { InvoiceDetail } from '@plaingym/shared/contracts';
import { Alert } from '../../../components/ui/alert.js';
import { Badge } from '../../../components/ui/table.js';
import { Button } from '../../../components/ui/button.js';
import { money, text } from './format.js';

/** Beside the status of an invoice whose payment a lost dispute took back: the status itself stays paid or refunded. */
export function ReversedBadge({ invoice }: { invoice: Pick<InvoiceDetail['invoice'], 'amountCents' | 'reversedCents'> }) {
  return invoice.reversedCents ? <Badge tone="destructive">{text(invoice.reversedCents < invoice.amountCents ? 'partlyReversed' : 'reversed')}</Badge> : null;
}
function InvoiceLink({ id, children }: { id: string; children: string }) {
  return <a className="inline-flex min-h-11 items-center font-medium underline underline-offset-4" href={'/admin/billing/invoices/' + encodeURIComponent(id)}>{children}</a>;
}
/** What lost disputes took back of this invoice, the invoices that collect it again, and the way to make one while some is left. */
export function CollectAgainNotice({ data, onCollect }: {
  data: InvoiceDetail;
  /** Absent for staff who can't collect it again, and while the invoice shown is from before an action. */
  onCollect?: ((event: React.MouseEvent<HTMLElement>) => void) | undefined;
}) {
  const { invoice, collectAgain } = data, left = collectAgain?.leftCents ?? 0;
  const made = collectAgain?.invoices.filter(other => other.id !== invoice.id) ?? [];
  if (!invoice.reversedCents && !collectAgain) return null;
  return <Alert variant={left ? 'warning' : 'info'}>
    {invoice.reversedCents && <p>{text('reversedHelp', { amount: money(invoice.reversedCents, invoice.currency) })}</p>}
    {collectAgain?.original && <p>{text('collectsHelp')}</p>}
    {(collectAgain?.original || made.length > 0) && <ul aria-label={text('relatedInvoices')}>
      {collectAgain?.original && <li><InvoiceLink id={collectAgain.original.id}>{text('originalInvoice', { number: collectAgain.original.number })}</InvoiceLink></li>}
      {made.map(other => <li key={other.id}><InvoiceLink id={other.id}>{text('collectingInvoice', { number: other.number,
        amount: money(other.amountCents, invoice.currency), status: text(other.status) })}</InvoiceLink></li>)}
    </ul>}
    {left > 0 && <p>{text('collectAgainLeft', { amount: money(left, invoice.currency) })}</p>}
    {left > 0 && (onCollect ? <Button className="mt-3 w-full sm:w-auto" onClick={onCollect}>{text('collectAgain')}</Button> : <p>{text('collectAgainAsk')}</p>)}
  </Alert>;
}
