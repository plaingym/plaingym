// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../../lib/count.js';
import { calendarDateLabel, useGymTime } from '../../../lib/instant.js';
import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { refundedInStripeReason, refundReleased, type Household, type Member, type InvoiceDetail } from '@plaingym/shared/contracts';
import { AmountInputError, cardChargeIssue } from '@plaingym/shared/money';
import { InvoiceRequestError, invoiceClient, invoiceError, type InvoiceClient } from './api.js';
import { text, money, minorUnitsToInput, parseMinorUnits, showsReviewHold, statusTone } from './format.js';
import { Button } from '../../../components/ui/button.js';
import { useDialogOperation, useDialogSaved } from '../../../components/ui/dialog.js';
import { t } from '../../../lib/i18n.js';
import { useSendGeneration } from '../../../lib/send-generation.js';
import { Label } from '../../../components/ui/label.js';
import { Input } from '../../../components/ui/input.js';
import { Select } from '../../../components/ui/select.js';
import { Alert, useRevealed } from '../../../components/ui/alert.js';
import { Badge, StackedItem, StackedList } from '../../../components/ui/table.js';
import { PageSection } from '../../../components/ui/page.js';
import { LoadingState, ErrorState, EmptyState } from '../../../components/ui/states.js';
import { HelpTip } from '../../../components/ui/help-tip.js';
import { Disclosure } from '../../../components/ui/disclosure.js';
import { CustomerCardImport } from './customer-cards.js';
import { CardList } from './card-list.js';
import { CheckoutChoice, CheckoutReviewNotice, type CheckoutWay } from './settle-checkout.js';
import { CollectAgainNotice, ReversedBadge } from './collect-again.js';
import { RefundKind, refundKind } from './refund-kind.js';

/** `settleDebit`: the owner-only record of a settled bank debit flagged for its Stripe customer. */
export interface InvoiceAccess { record: boolean; refund: boolean; links: boolean; settleDebit?: boolean }
/** How long a pay link sent or shown from here works. */
const payLinkDays = 7;
type Action = { kind: 'cash' | 'charge' | 'link' | 'receipt' | 'viewReceipt' | 'releaseHold' | 'releaseProcessing' | 'recordDebit' | 'voidInvoice' | 'settleCheckout' } | { kind: 'refund'; payment: Payment }
  | { kind: 'stripeRefund' | 'collectAgain'; amountCents: number };
/** A payment as the invoice detail sends it, with what a lost dispute took of it. */
type Payment = InvoiceDetail['payments'][number];
/** A record refusal's own wording where the release's would give the wrong advice. */
const recordErrors: Record<string, string> = { debit_open: 'errors.record_debit_open', debit_unknown: 'errors.record_debit_unknown',
  payments_unavailable: 'errors.record_unavailable' };
const recordError = (error: unknown) => error instanceof InvoiceRequestError && recordErrors[error.reason]
  ? text(recordErrors[error.reason]!) : invoiceError(error);
const settleError = (error: unknown) => error instanceof InvoiceRequestError && error.reason === 'payments_unavailable'
  ? text('errors.settle_unavailable') : invoiceError(error);
export function InvoiceDetails({ gymId, invoiceId, access, client = invoiceClient, onCreditChange, showCardImport = true }: {
  gymId: string; invoiceId: string; access: InvoiceAccess; client?: InvoiceClient; onCreditChange?: () => void; showCardImport?: boolean;
}) {
  const { instantLabel } = useGymTime();
  const cache = useQueryClient(), key = ['billing', gymId, 'invoice', invoiceId];
  const [action, setAction] = useState<Action | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [message, setMessage] = useState(''), [url, setUrl] = useState(''), [cardOpen, setCardOpen] = useState(false);
  // Set when an action succeeded but the invoice's read after it failed: the screen shows the invoice from before the action.
  const [unread, setUnread] = useState(false);
  // Set by a charge or refund that didn't succeed: its message takes the focus, not the button that opened the form.
  const [focusMessage, setFocusMessage] = useState(false);
  const failedMessage = message === text('chargeFailed') || message === text('refundFailed');
  // The error alert focuses itself, so only an info message needs it here.
  const revealed = useRevealed<HTMLDivElement>(focusMessage && !failedMessage ? message : null);
  const actionTitle = useId(), chargeReason = useId(), heading = useRef<HTMLHeadingElement>(null), trigger = useRef<HTMLElement | null>(null);
  // The heading above the invoice, and whether the action view last closed because its action succeeded.
  const summary = useRef<HTMLHeadingElement>(null), succeeded = useRef(false);
  const linkSend = useSendGeneration('invoice-link'), { uncertain } = linkSend;
  const [draft, setDraft] = useState(false), [discard, setDiscard] = useState(false), keep = useRef<HTMLButtonElement>(null);
  // The pay link's delivery choice, so its button says whether it sends the link or shows it.
  const [showLink, setShowLink] = useState(false), deliveryField = useId();
  const markSaved = useDialogSaved();
  useDialogOperation(busy);
  useEffect(() => {
    if (action) { heading.current?.focus(); return; }
    const opener = trigger.current;
    if (opener?.isConnected && !opener.matches(':disabled')) opener.focus();
    // A success can remove or disable the opener, which leaves the focus on the page: the message takes it, or the heading.
    else if (opener && succeeded.current && document.activeElement === document.body) (revealed.current ?? summary.current)?.focus();
  }, [action, revealed]);
  useEffect(() => { if (discard) keep.current?.focus(); }, [discard]);
  const detail = useQuery({ queryKey: key, queryFn: () => client.invoice(invoiceId) });
  useEffect(() => { if (detail.isSuccess) setUnread(false); }, [detail.isSuccess]);
  const homeId = detail.data?.invoice.householdId;
  const household = useQuery({ queryKey: ['billing', gymId, 'household', homeId], queryFn: () => client.household(homeId!), enabled: !!homeId });
  const people = useQuery({ queryKey: ['billing', gymId, 'householdMembers', homeId], queryFn: () => client.householdMembers(homeId!), enabled: !!homeId && action?.kind === 'link' });
  const allCards = useQuery({ queryKey: ['billing', gymId, 'activeCards', homeId], queryFn: () => client.defaultMethod(homeId!), enabled: !!homeId });
  // Stripe's payment as read when the dialog opens: outside the billing keys, so a save's refresh doesn't read Stripe again.
  const debitKey = ['flaggedDebit', gymId, invoiceId];
  const debitCheck = useQuery({ queryKey: debitKey, queryFn: async () => (await client.recordFlaggedDebit(invoiceId)).debit,
    enabled: action?.kind === 'recordDebit', retry: false, staleTime: 0, gcTime: 0 });
  // A completed Checkout's payment, read the same way, and what staff chose it was for.
  const checkoutKey = ['refusedCheckout', gymId, invoiceId], [way, setWay] = useState<CheckoutWay | null>(null);
  const checkoutCheck = useQuery({ queryKey: checkoutKey, queryFn: async () => (await client.settleCheckout(invoiceId)).payment,
    enabled: action?.kind === 'settleCheckout', retry: false, staleTime: 0, gcTime: 0 });
  // A failed re-read keeps the earlier answer as data: it is no longer Stripe's current one.
  const checkedPayment = checkoutCheck.isError ? undefined : checkoutCheck.data ?? undefined;
  const settling = way && checkedPayment && !checkoutCheck.isFetching && (way === 'record' ? checkedPayment.canRecord : checkedPayment.canRelease) ? way : null;
  // The clicked button, not `document.activeElement`: Safari and Firefox on macOS don't focus a clicked button, which would leave the page body as the opener.
  function open(next: Action, event: MouseEvent<HTMLElement>) { if (next.kind === 'recordDebit') cache.removeQueries({ queryKey: debitKey }); if (next.kind === 'settleCheckout') cache.removeQueries({ queryKey: checkoutKey }); setWay(null); linkSend.reset(); succeeded.current = false; trigger.current = event.currentTarget; setError(''); setMessage(''); setFocusMessage(false); setUrl(''); setDraft(false); setDiscard(false); setShowLink(false); setAction(next); }
  /** Focus returning to the button that opened the form would scroll a phone past the message above the invoice. */
  function stayOnMessage() { trigger.current = null; setFocusMessage(true); }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!detail.data || !action || busy) return;
    const form = new FormData(event.currentTarget), invoice = detail.data.invoice;
    setBusy(true); setError(''); setMessage('');
    let creditChanged = false;
    try {
      if (action.kind === 'cash') {
        await client.call('recordManualPayment', { amountCents: invoice.amountCents, currency: invoice.currency,
          method: form.get('method'), reference: form.get('reference') || null, paidAt: new Date().toISOString() }, { invoiceId });
        creditChanged = true;
      }
      if (action.kind === 'releaseHold') {
        await client.releaseHold(invoiceId);
        // A card list that can't be read says nothing about the saved method, so the message doesn't either.
        const left = allCards.data ?? (homeId ? await client.defaultMethod(homeId).catch(() => undefined) : undefined);
        setMessage(text(left === 'chargeable' ? 'holdReleased' : left ? 'holdReleasedNoCard' : 'holdReleasedNeutral'));
      }
      if (action.kind === 'releaseProcessing') {
        await client.releaseProcessing(invoiceId);
        // A debit that failed on an unusable bank account revokes that method, which may have been the only one.
        const left = homeId ? await client.defaultMethod(homeId).catch(() => undefined) : undefined;
        setMessage(text(left === 'chargeable' ? 'processingReleased' : left ? 'processingReleasedNoMethod' : 'processingReleasedNeutral'));
      }
      if (action.kind === 'recordDebit') {
        // A failed re-read keeps the earlier answer as data: it is no longer Stripe's current one.
        const checked = debitCheck.isError ? undefined : debitCheck.data;
        if (!checked) return;
        await client.recordFlaggedDebit(invoiceId, { paymentIntentId: checked.paymentIntentId, stripeCustomerId: checked.stripeCustomerId });
        creditChanged = true;
        setMessage(text('debitRecorded'));
      }
      if (action.kind === 'settleCheckout') {
        if (!settling || !checkedPayment) return;
        await client.settleCheckout(invoiceId, { paymentIntentId: checkedPayment.paymentIntentId, action: settling });
        creditChanged = settling === 'record';
        // A card the payer saved while paying is on the household only when Stripe took the payment for its own customer.
        const { stripeCustomerId: customer, householdCustomerId: own } = checkedPayment;
        setMessage(settling === 'release' ? text('checkoutReleased') : !customer ? text('checkoutRecorded')
          : customer === own ? text('checkoutRecordedCard') : text(own ? 'checkoutRecordedOtherCustomer' : 'checkoutRecordedNoCustomer', { customer }));
      }
      if (action.kind === 'voidInvoice') {
        await client.call('voidInvoice', { reason: String(form.get('reason') ?? '') }, { invoiceId });
        setMessage(text('invoiceVoided'));
      }
      if (action.kind === 'stripeRefund') {
        await client.call('recordStripeRefund', { amountCents: action.amountCents, currency: invoice.currency }, { invoiceId });
        setMessage(text('stripeRefundRecorded'));
      }
      if (action.kind === 'collectAgain') {
        const made = await client.call('collectAgain', { amountCents: action.amountCents, currency: invoice.currency }, { invoiceId });
        setMessage(text('collectAgainMade', { number: made.data.number! }));
      }
      if (action.kind === 'charge') {
        const result = await client.call('chargeInvoice', {}, { invoiceId });
        creditChanged = result.data.status === 'succeeded';
        setMessage(text(result.data.status === 'succeeded' ? 'paid' : result.data.status === 'failed' ? 'chargeFailed'
          : result.data.status === 'requires_action' ? 'requiresAction' : 'pendingCharge'));
        if (result.data.status !== 'succeeded') stayOnMessage();
      }
      // A card refund goes to Stripe, which takes only whole steps of the currency; a manual refund may take any minor unit.
      if (action.kind === 'refund') {
        const result = await client.call('createRefund', { amountCents: parseMinorUnits(String(form.get('amount')), action.payment.currency,
          { anyMinorUnit: action.payment.method !== 'card' }),
          currency: action.payment.currency, reason: form.get('reason') || null, ...refundKind(form) }, { paymentId: action.payment.id });
        creditChanged = result.data.status === 'succeeded';
        if (result.data.status !== 'succeeded') {
          setMessage(text(result.data.status === 'pending' ? 'refundPending' : 'refundFailed'));
          stayOnMessage();
        }
      }
      if (action.kind === 'receipt') { await client.call('resendReceipt', {}, { invoiceId }); setMessage(text('receiptQueued')); }
      if (action.kind === 'link') {
        const delivery = String(form.get('delivery')), sms = delivery.startsWith('sms:');
        const recipientMemberId = sms && delivery !== 'sms:household' ? delivery.slice(4) : undefined;
        if (uncertain && delivery !== 'copy') linkSend.resend();
        const sendGeneration = delivery !== 'copy' ? linkSend.generation({ gymId, invoiceId, delivery }) : undefined;
        const result = await client.link({ purpose: 'pay_invoice', householdId: invoice.householdId, invoiceId,
          expiresAt: new Date(Date.now() + payLinkDays * 86400_000).toISOString() }, sendGeneration,
          sms ? { channel: 'sms', ...(recipientMemberId ? { recipientMemberId } : {}) } : undefined);
        const unknown = sendGeneration ? linkSend.settle(result.data) : false;
        if (!sendGeneration) linkSend.reset();
        if ('token' in result.data) { setUrl(new URL('/l/' + result.data.token, location.origin).href); }
        else setMessage(text(unknown ? 'sendUncertain' : cardChargeIssue(invoice.amountCents, invoice.currency) ? 'manualNoticeSent' : 'linkSent'));
      }
      if (creditChanged) onCreditChange?.();
      await cache.invalidateQueries({ queryKey: ['billing', gymId] });
      markSaved(); setDraft(false);
      if (action.kind !== 'link') { succeeded.current = true; setUnread(action.kind !== 'receipt' && cache.getQueryState(key)?.status === 'error'); setAction(null); }
    } catch (error) {
      if (error instanceof AmountInputError) { setError(text(error.reason === 'step' ? 'errors.refund_off_step' : 'errors.invalid_amount')); return; }
      setError(action.kind === 'recordDebit' ? recordError(error) : action.kind === 'settleCheckout' ? settleError(error)
        : action.kind === 'releaseProcessing' && error instanceof InvoiceRequestError && error.reason === 'payments_unavailable'
          ? text('errors.release_unavailable') : invoiceError(error));
      // Stripe answered differently from the check shown: show its current answer to check again.
      if (action.kind === 'recordDebit' && error instanceof InvoiceRequestError && error.reason === 'debit_changed') void debitCheck.refetch();
      if (action.kind === 'settleCheckout') { setWay(null); void checkoutCheck.refetch(); }
      await cache.invalidateQueries({ queryKey: key });
    } finally { setBusy(false); }
  }
  if (detail.isPending) return <LoadingState/>;
  if (!detail.data) return <ErrorState onRetry={() => void detail.refetch()}/>;
  const data = detail.data, invoice = data.invoice, unpaid = ['open', 'past_due'].includes(invoice.status);
  // The server refuses every way of collecting or voiding while a completed Checkout waits, so none is offered.
  const collectible = unpaid && !data.checkoutReview;
  const stripeRefundLeft = access.refund ? data.stripeRefundLeftCents : undefined;
  // From the current read, not the payment the form opened with: a refused refund reads the invoice again.
  const overcharged = action?.kind === 'refund' ? data.payments.find(payment => payment.id === action.payment.id)?.overchargedCents : undefined;
  // The method list shows a default the run can't charge, so the disabled Charge button says why.
  const unchargedReason = allCards.data === 'uncharged';
  const amountDue = money(invoice.amountCents, invoice.currency);
  const invoiceLine = text('invoiceLine', { number: invoice.number === null ? text('draft') : text('numberValue', { number: invoice.number }), amount: amountDue });
  const back = <Button variant="outline" className="w-full sm:w-auto" disabled={busy} onClick={() => { if (draft) setDiscard(true); else setAction(null); }}>{text('backToInvoice')}</Button>;
  return <div className="min-w-0 space-y-6">
    {message && <Alert ref={revealed} tabIndex={-1} variant={failedMessage ? 'error' : 'info'} focusOnReveal
      className="focus:outline-none focus-visible:ring-2 focus-visible:ring-ring">{message}</Alert>}
    {/* A charge or refund that didn't go through saved nothing, but may have recorded an attempt. */}
    {unread && <ErrorState title={text(failedMessage ? 'attemptUnread' : 'savedUnread')} message={text(failedMessage ? 'attemptUnreadHelp' : 'savedUnreadHelp')} onRetry={() => void detail.refetch()}/>}
    <div hidden={!!action} className="space-y-6">
    {/* A card confirmation replaces the details, as an invoice action does: no invoice action opens beside it. */}
    <div hidden={cardOpen} className="space-y-6">
    <PageSection>
      <h2 ref={summary} tabIndex={-1} className="rounded-md text-lg font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background">{household.data?.name ?? text('household')}</h2>
      <dl className="grid min-w-0 gap-3 sm:grid-cols-2">
        <div><dt>{text('number')}</dt><dd>{invoice.number === null ? text('draft') : text('numberValue', { number: invoice.number })}</dd></div>
        <div><dt>{text('status')}</dt><dd className="flex flex-wrap gap-2"><Badge tone={statusTone(invoice.status)}>{text(invoice.status)}</Badge>
          <ReversedBadge invoice={invoice}/>
          {showsReviewHold(invoice) && <Badge tone="warning">{text('reviewHold')}</Badge>}</dd></div>
        <div><dt>{text('amount')}</dt><dd>{money(invoice.amountCents, invoice.currency)}</dd></div>
        <div><dt>{text('dueOn')}</dt><dd>{calendarDateLabel(invoice.dueOn)}</dd></div>
      </dl>
      {showsReviewHold(invoice) && <Alert variant="warning">{text('needsReview')}</Alert>}
      {data.checkoutReview && !unread && <CheckoutReviewNotice review={data.checkoutReview} blocked={unpaid}
        onSettle={access.refund ? event => open({ kind: 'settleCheckout' }, event) : undefined}/>}
      {!unread && <CollectAgainNotice data={data}
        onCollect={access.refund ? event => open({ kind: 'collectAgain', amountCents: data.collectAgain!.leftCents }, event) : undefined}/>}
      {!unread && <div className="flex flex-col flex-wrap gap-2 sm:flex-row">
        {collectible && access.record && <><Button onClick={event => open({ kind: 'cash' }, event)}>{text('recordCash')}</Button><Button variant="outline" disabled={invoice.needsReview || allCards.data !== 'chargeable'}
          aria-describedby={unchargedReason || invoice.needsReview ? chargeReason : undefined} onClick={event => open({ kind: 'charge' }, event)}>{text('charge')}</Button></>}
        {unpaid && invoice.needsReview && access.refund && <Button variant="outline" onClick={event => open({ kind: 'releaseHold' }, event)}>{text('releaseHold')}</Button>}
        {invoice.status === 'processing' && access.refund && data.debitFlagged === true && <Button variant="outline" onClick={event => open({ kind: 'releaseProcessing' }, event)}>{text('releaseProcessing')}</Button>}
        {invoice.status === 'processing' && access.settleDebit && data.debitMismatch === true && <Button variant="outline" onClick={event => open({ kind: 'recordDebit' }, event)}>{text('recordDebit')}</Button>}
        {collectible && invoice.amountCents > 0 && access.links && <Button variant="outline" onClick={event => open({ kind: 'link' }, event)}>{text('payLink')}</Button>}
        {stripeRefundLeft !== undefined && <Button variant="outline" onClick={event => open({ kind: 'stripeRefund', amountCents: stripeRefundLeft }, event)}>{text('stripeRefund')}</Button>}
        {invoice.paidAt && <Button variant="outline" onClick={event => open({ kind: 'viewReceipt' }, event)}>{text('viewReceipt')}</Button>}
        {invoice.paidAt && access.record && <Button variant="outline" onClick={event => open({ kind: 'receipt' }, event)}>{text('resendReceipt')}</Button>}
      </div>}
      {/* Why Charge is disabled, on its own line so the action row keeps its order. */}
      {!unread && collectible && access.record && (unchargedReason || invoice.needsReview)
        && <p id={chargeReason} className="text-sm text-muted-foreground">{text(invoice.needsReview ? 'chargeHeld' : 'chargeUncharged')}</p>}
      {/* The destructive action sits apart from the others, on its own row. */}
      {!unread && collectible && access.refund && <div className="border-t border-border pt-4">
        <Button variant="destructive" className="w-full sm:w-auto" onClick={event => open({ kind: 'voidInvoice' }, event)}>{text('voidInvoice')}</Button>
      </div>}
    </PageSection>
    <PageSection title={text('items')}><LineItems data={data}/></PageSection>
    <PageSection title={text('payments')}>
      {!data.payments.length && <EmptyState title={text('noPayments')}/>}
      <StackedList>{data.payments.map(payment => {
        const reserved = data.refunds.filter(r => r.paymentId === payment.id && !refundReleased(r)).reduce((sum, r) => sum + r.amountCents, 0) + (payment.notChargedCents ?? 0);
        return <StackedItem key={payment.id}><span>{text(payment.method)} · {money(payment.amountCents, payment.currency)}</span>
          <span className="text-sm text-muted-foreground">{instantLabel(payment.paidAt)}</span>
          {payment.reference && <p>{payment.reference}</p>}
          {access.refund && payment.refundInStripeOnly && <p className="text-sm text-muted-foreground">{text('refundInStripeOnly')}</p>}
          {access.refund && !unread && !payment.refundInStripeOnly && reserved < payment.amountCents && <Button variant="outline" onClick={event => open({ kind: 'refund', payment }, event)}>{text('refund')}</Button>}
        </StackedItem>;
      })}</StackedList>
      {data.refunds.length > 0 && <StackedList aria-label={text('refunds')}>{data.refunds.map(r => <StackedItem key={r.id}>{money(r.amountCents, r.currency)} · {text(r.status)}{r.reason && <p>{r.reason === refundedInStripeReason ? text('stripeRefundReason') : r.reason}</p>}</StackedItem>)}</StackedList>}
      {data.reversals && <StackedList aria-label={text('reversals')}>{data.reversals.map(reversal => <StackedItem key={reversal.id}>
        <span>{text('reversalLine', { amount: money(reversal.amountCents, reversal.currency) })}</span>
        <span className="text-sm text-muted-foreground">{instantLabel(reversal.reversedAt)}</span>
      </StackedItem>)}</StackedList>}
    </PageSection>
    </div>
    <PageSection title={text('cards')}>
      {showCardImport && <div hidden={cardOpen}><CustomerCardImport key={invoice.householdId} gymId={gymId} householdId={invoice.householdId} allowed={access.record} client={client}/></div>}
      <CardList key={`cards:${invoice.householdId}`} gymId={gymId} householdId={invoice.householdId} allowed={access.record} client={client} onActionChange={setCardOpen}/>
    </PageSection>
    </div>
    {action && <section aria-labelledby={actionTitle} className="max-w-2xl space-y-4">
      <h3 id={actionTitle} ref={heading} tabIndex={-1} className="text-lg font-semibold">{text(action.kind === 'cash' ? 'recordCash' : action.kind)}</h3>
      {discard && <Alert><p>{t('shell/shell:discardHelp')}</p><div className="mt-3 flex flex-wrap gap-2">
        <Button ref={keep} disabled={busy} onClick={() => { setDiscard(false); heading.current?.focus(); }}>{t('shell/shell:keepEditing')}</Button>
        <Button variant="destructive" disabled={busy} onClick={() => { markSaved(); setDiscard(false); setDraft(false); setAction(null); }}>{t('shell/shell:discard')}</Button>
      </div></Alert>}
      {action.kind === 'viewReceipt' ? <><Receipt data={data}/>{back}</> : <form onSubmit={event => void submit(event)} onChangeCapture={() => setDraft(true)} className="space-y-4">
        {error && <Alert variant="error" focusOnReveal role="alert">{error}</Alert>}
        <fieldset disabled={busy} className="space-y-4">
          {/* Which invoice and how much, before anything that moves money or changes what is owed. */}
          {action.kind !== 'recordDebit' && action.kind !== 'stripeRefund' && <p className="font-medium">{invoiceLine}</p>}
          {action.kind === 'refund' && <p className="font-medium">{text('remainingRefundableAmount', { amount: money(refundable(data, action.payment), action.payment.currency) })}</p>}
          {action.kind === 'cash' && <p>{text('cashHelp', { amount: amountDue })}</p>}
          {action.kind === 'releaseHold' && <p>{text(allCards.data === 'none' || allCards.data === 'uncharged' ? 'releaseHoldHelpNoCard' : 'releaseHoldHelp', { amount: amountDue })}</p>}
          {action.kind === 'releaseProcessing' && <p>{text('releaseProcessingHelp')}</p>}
          {action.kind === 'stripeRefund' && <p>{text(data.payments.some(payment => payment.refundInStripeOnly) ? 'stripeRefundCurrencyHelp' : 'stripeRefundHelp', { amount: money(action.amountCents, invoice.currency) })}</p>}
          {action.kind === 'collectAgain' && <p>{text('collectAgainHelp', { amount: money(action.amountCents, invoice.currency) })}</p>}
          {action.kind === 'recordDebit' && <>
            <p>{text('recordDebitHelp')}</p>
            {debitCheck.isPending ? <LoadingState/> : debitCheck.data && !debitCheck.isError ? <dl className="grid min-w-0 gap-3 sm:grid-cols-2">
              <div className="min-w-0"><dt>{text('debitPayment')}</dt><dd className="break-all font-mono text-sm">{debitCheck.data.paymentIntentId}</dd></div>
              <div><dt>{text('amount')}</dt><dd>{money(debitCheck.data.amountCents, debitCheck.data.currency)}</dd></div>
              <div className="min-w-0"><dt>{text('debitStripeCustomer')}</dt><dd className="break-all font-mono text-sm">{debitCheck.data.stripeCustomerId}</dd></div>
              <div className="min-w-0"><dt>{text('debitHouseholdCustomer')}</dt><dd className="break-all font-mono text-sm">{debitCheck.data.householdCustomerId ?? text('debitNoCustomer')}</dd></div>
              <div><dt>{text('debitSettledAt')}</dt><dd>{instantLabel(debitCheck.data.settledAt)}</dd></div>
            </dl> : <ErrorState title={text('debitCheckFailed')} message={recordError(debitCheck.error)} onRetry={() => void debitCheck.refetch()}/>}
          </>}
          {action.kind === 'settleCheckout' && <>
            <p>{text('settleCheckoutHelp')}</p>
            {checkoutCheck.isPending ? <LoadingState/> : checkedPayment ? <CheckoutChoice payment={checkedPayment} invoice={invoice} way={way} onChange={setWay}/>
              : <ErrorState title={text('checkoutCheckFailed')} message={settleError(checkoutCheck.error)} onRetry={() => void checkoutCheck.refetch()}/>}
          </>}
          {action.kind === 'cash' && <>
            <Label className="block">{text('method')}<Select name="method"><option value="cash">{text('cash')}</option><option value="check">{text('check')}</option></Select></Label>
            <Label className="block">{text('reference')}<Input name="reference"/></Label>
          </>}
          {action.kind === 'voidInvoice' && <>
            <p>{text('voidHelp', { amount: amountDue })}</p>
            <Label className="block">{text('voidReason')}<Input name="reason" required maxLength={1000} pattern=".*\S.*"/></Label>
          </>}
          {action.kind === 'refund' && <>
            <p>{text(action.payment.method === 'card' ? 'refundHelp' : 'manualRefundHelp')}</p>
            {action.payment.method === 'card' && <Disclosure summary={text('pendingRefundsTitle')}>{text('pendingRefunds')}</Disclosure>}
            {action.payment.lostToDisputeCents !== undefined && <p>
              {text('lostToDisputeHelp', { amount: money(action.payment.lostToDisputeCents, action.payment.currency) })}</p>}
            {action.payment.notChargedCents !== undefined && <p>
              {text('notChargedHelp', { amount: money(action.payment.notChargedCents, action.payment.currency) })}</p>}
            <Label className="block">{text('amount')}<Input name="amount" required inputMode="decimal" defaultValue={minorUnitsToInput(refundable(data, action.payment), action.payment.currency)}/></Label>
            {overcharged !== undefined && <RefundKind amount={money(overcharged, action.payment.currency)}/>}
            <Label className="block">{text('reason')}<Input name="reason"/></Label>
          </>}
          {action.kind === 'charge' && <p>{text('chargeHelp', { amount: amountDue })}</p>}
          {action.kind === 'link' && <>
            <p>{text('linkHelp', { amount: amountDue, days: formatCount(payLinkDays) })}</p>
            <div className="flex items-center gap-1"><Label htmlFor={deliveryField}>{text('delivery')}</Label><HelpTip label={text('delivery')} className="relative -my-3">{text('smsHelp')}</HelpTip></div>
            <Select id={deliveryField} name="delivery" onChange={event => setShowLink(event.target.value === 'copy')}>
              <option value="email">{text('emailLink')}</option><option value="copy">{text('showLink')}</option>
              <option value="sms:household" disabled={!household.data?.sms?.notices || !household.data.sms.phoneValid}>
                {text('smsLink')}: {text('billingPhone')}{smsRefusal(household.data?.sms)}
              </option>
              {people.data?.map(person => {
                const refusal = memberSmsRefusal(person, household.data);
                return <option key={person.id} value={'sms:' + person.id} disabled={!!refusal}>
                  {text('smsLink')}: {person.firstName} {person.lastName}{refusal}
                </option>;
              })}
            </Select>
            {(people.isError || household.isError) && <ErrorState message={text('smsRecipientsError')} onRetry={() => {
              if (people.isError) void people.refetch();
              if (household.isError) void household.refetch();
            }}/>}
          </>}
          {url && <Label className="block">{text('linkReady')}<Input readOnly value={url} onFocus={event => event.target.select()}/></Label>}
        </fieldset>
        <div className="flex flex-col gap-2 sm:flex-row">
          {!url && <Button type="submit" className="w-full sm:w-auto" variant={action.kind === 'voidInvoice' || action.kind === 'refund' ? 'destructive' : 'default'} disabled={busy || (action.kind === 'recordDebit' && (!debitCheck.data || debitCheck.isError || debitCheck.isFetching)) || (action.kind === 'settleCheckout' && !settling)}>
            {busy ? text('saving') : uncertain ? text('sendAgain') : submitLabel(action, showLink, amountDue, invoice.currency, way)}</Button>}
          {back}
        </div>
      </form>}
    </section>}
  </div>;
}
/** The action's button names its result, with the amount where the action fixes it (`docs/ui-guidelines.md`, A4). */
function submitLabel(action: Action, showLink: boolean, amount: string, currency: string, way: CheckoutWay | null) {
  switch (action.kind) {
    case 'settleCheckout': return way ? text(way === 'record' ? 'submit.recordCheckout' : 'submit.releaseCheckout', { amount }) : text('confirm');
    case 'cash': return text('submit.cash', { amount });
    case 'charge': return text('submit.charge', { amount });
    case 'stripeRefund': case 'collectAgain': return text('submit.' + action.kind, { amount: money(action.amountCents, currency) });
    case 'link': return text(showLink ? 'submit.showLink' : 'submit.sendLink');
    default: return text('submit.' + action.kind);
  }
}
function smsRefusal(sms?: { notices: unknown; phoneValid: boolean }) {
  return !sms?.notices ? ' — ' + text('smsNoConsent') : !sms.phoneValid ? ' — ' + text('smsInvalidPhone') : '';
}
function memberSmsRefusal(person: Member, household?: Household) {
  if (person.anonymizedAt) return ' — ' + text('smsAnonymized');
  const refusal = smsRefusal(person.sms);
  if (refusal) return refusal;
  return !household?.email?.trim() || household.sms.notices && household.sms.phoneE164
    || person.email?.trim().toLowerCase() !== household.email.trim().toLowerCase()
    ? ' — ' + text('smsPayerOnly') : '';
}
/**
 * What the app may still refund of a payment: less its refunds kept, what Stripe never took, and what a lost dispute took
 * of the rest, which the server refuses.
 */
function refundable(data: InvoiceDetail, payment: Payment) {
  return Math.max(0, payment.amountCents - (payment.lostToDisputeCents ?? 0) - (payment.notChargedCents ?? 0)
    - data.refunds.filter(r => r.paymentId === payment.id && !refundReleased(r)).reduce((sum, r) => sum + r.amountCents, 0));
}
function LineItems({ data }: { data: InvoiceDetail }) {
  return <StackedList>{data.lineItems.map(line => <StackedItem key={line.id}>
    <p className="font-medium">{line.description}</p><p>{formatCount(line.quantity)} × {money(line.amountCents, line.currency)}</p>
    {line.kind === 'tax' && <p className="text-sm text-muted-foreground">{text(line.taxInclusive ? 'inclusive' : 'exclusive')}</p>}
  </StackedItem>)}</StackedList>;
}
function Receipt({ data }: { data: InvoiceDetail }) {
  const { instantLabel } = useGymTime();
  return <div className="space-y-4"><p>{text('invoiceLine', { number: data.invoice.number === null ? text('draft') : text('numberValue', { number: data.invoice.number }),
    amount: money(data.invoice.amountCents, data.invoice.currency) })}</p>
    <LineItems data={data}/>{data.payments.map(p => <p key={p.id}>{text(p.method)} · {money(p.amountCents, p.currency)} · {instantLabel(p.paidAt)}</p>)}
    {data.refunds.map(r => <p key={r.id}>{text('refund')} · {money(r.amountCents, r.currency)} · {text(r.status)}</p>)}
    {data.reversals?.map(reversal => <p key={reversal.id}>{text('reversalLine', { amount: money(reversal.amountCents, reversal.currency) })} · {instantLabel(reversal.reversedAt)}</p>)}
  </div>;
}
