// SPDX-License-Identifier: AGPL-3.0-only
import type { CheckoutPayment, InvoiceDetail } from '@plaingym/shared/contracts';
import { Alert } from '../../../components/ui/alert.js';
import { Button } from '../../../components/ui/button.js';
import { Label } from '../../../components/ui/label.js';
import { money, text } from './format.js';

export type CheckoutWay = 'record' | 'release';

/** A completed Checkout the app couldn't record: what Stripe reported, what it blocks and who can settle it. */
export function CheckoutReviewNotice({ review, blocked, onSettle }: {
  review: NonNullable<InvoiceDetail['checkoutReview']>; blocked: boolean;
  /** Absent for staff who can't settle it, and while the invoice shown is from before an action. */
  onSettle?: ((event: React.MouseEvent<HTMLElement>) => void) | undefined;
}) {
  return <Alert variant="warning">
    <p>{text('checkoutReview', { amount: money(review.reportedAmountCents, review.reportedCurrency) })} {text('checkoutMismatch.' + review.mismatch)}</p>
    {blocked && <p>{text('checkoutReviewBlocked')}</p>}
    {onSettle ? <Button className="mt-3 w-full sm:w-auto" onClick={onSettle}>{text('settleCheckout')}</Button> : <p>{text('checkoutReviewAsk')}</p>}
  </Alert>;
}

/** The payment as Stripe reports it now, and the two ways to settle it; a way the server would refuse is disabled. */
export function CheckoutChoice({ payment, invoice, way, onChange }: {
  payment: CheckoutPayment; invoice: InvoiceDetail['invoice']; way: CheckoutWay | null; onChange: (way: CheckoutWay) => void;
}) {
  const amount = money(invoice.amountCents, invoice.currency);
  const recordHelp = !payment.canRecord ? text('checkoutWay.recordUnavailable')
    : text(payment.currency === invoice.currency ? 'checkoutWay.recordHelp' : 'checkoutWay.recordCurrencyHelp', { amount });
  const option = (value: CheckoutWay, allowed: boolean, help: string) =>
    <Label className={'flex min-h-11 items-start gap-3' + (allowed ? '' : ' opacity-60')}>
      <input type="radio" name="way" value={value} className="mt-1 size-5 shrink-0 accent-primary" checked={way === value} disabled={!allowed} onChange={() => onChange(value)}/>
      <span className="min-w-0"><span className="block">{text('checkoutWay.' + value)}</span>
        <span className="block text-sm font-normal text-muted-foreground">{help}</span></span>
    </Label>;
  return <>
    <dl className="grid min-w-0 gap-3 sm:grid-cols-2">
      <div className="min-w-0"><dt>{text('debitPayment')}</dt><dd className="break-all font-mono text-sm">{payment.paymentIntentId}</dd></div>
      <div><dt>{text('amount')}</dt><dd>{money(payment.amountCents, payment.currency)}</dd></div>
      <div className="sm:col-span-2"><dt>{text('checkoutStatus')}</dt><dd>{text('checkoutStatus.' + (payment.refunded ? 'refunded' : payment.status))}</dd></div>
      {payment.mismatch === 'customer' && <>
        <div className="min-w-0"><dt>{text('debitStripeCustomer')}</dt><dd className="break-all font-mono text-sm">{payment.stripeCustomerId ?? text('debitNoCustomer')}</dd></div>
        <div className="min-w-0"><dt>{text('debitHouseholdCustomer')}</dt><dd className="break-all font-mono text-sm">{payment.householdCustomerId ?? text('debitNoCustomer')}</dd></div>
      </>}
    </dl>
    <fieldset className="space-y-3"><legend className="mb-2 font-medium">{text('checkoutWay')}</legend>
      {option('record', payment.canRecord, recordHelp)}
      {option('release', payment.canRelease, text('checkoutWay.releaseHelp'))}
    </fieldset>
  </>;
}
