// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../../lib/count.js';
import { calendarDateLabel as date, dateLabel } from '../../../lib/instant.js';
import { PortalRecovery } from '../household/recovery.js';
import { paymentMethodLabel } from '../../../lib/card-brand.js';
import { useState } from 'react';
import { cardChargeIssue, formatMinorUnits } from '@plaingym/shared/money';
import { useMutation, useQuery } from '@tanstack/react-query';
import { portalContracts as contracts, type PortalInvoice } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../../app/context.js';
import { displayLocale, t } from '../../../lib/i18n.js';
import { ApiError } from '../../../lib/api.js';
import { Button } from '../../../components/ui/button.js';
import { Pager } from '../../../components/ui/pager.js';
import { Alert } from '../../../components/ui/alert.js';
import { Page, PageHeader, PageSection } from '../../../components/ui/page.js';
import { Badge, StackedItem, StackedList } from '../../../components/ui/table.js';
import { EmptyState, ErrorState, LoadingState } from '../../../components/ui/states.js';
import { unavailable, usePortalContext, usePortalScope, type PortalScope } from '../household/api.js';

const text = (key: string, values?: Record<string, string | number>) => t('portal/billing:' + key, values);
const money = (minorUnits: number, currency: string) => formatMinorUnits(minorUnits, currency, displayLocale());
const payable = new Set(['open', 'past_due']), receipted = new Set(['paid', 'partially_refunded', 'refunded']);
const tones: Record<PortalInvoice['status'], 'default' | 'success' | 'warning' | 'destructive' | 'muted'> = {
  open: 'default', processing: 'muted', past_due: 'destructive', paid: 'success', void: 'muted', partially_refunded: 'warning', refunded: 'muted',
};
const pageSize = 20;
/** Another Checkout by this login (another tab, say) started at the same moment and took over. */
const inProgress = (error: unknown) => error instanceof ApiError && error.reason.includes('checkout_in_progress');
/** The payer already paid this invoice online, and the gym is checking the payment. */
const inReview = (error: unknown) => error instanceof ApiError && error.reason.includes('checkout_review');
/** Leaves for Stripe-hosted Checkout; the page never collects card details itself. */
export function leave(url: string) { location.assign(url); }

export function PortalBillingPage({ navigate = leave }: { navigate?: (url: string) => void }) {
  const bootstrap = useBootstrap(), scope = usePortalScope(), { ready, own } = scope, gym = bootstrap.data?.gym;
  const context = usePortalContext(scope);
  const payer = context.data?.role === 'payer';
  const [offset, setOffset] = useState(0), [open, setOpen] = useState<string | null>(null), [receipt, setReceipt] = useState<string | null>(null);
  const credits = useQuery({ queryKey: [...scope.key, 'billing', 'credits'], enabled: ready, queryFn: async () => own(await scope.call(contracts.classCredits)).data });
  const invoices = useQuery({ queryKey: [...scope.key, 'billing', 'invoices', offset], enabled: ready && payer, queryFn: async () => own(await scope.call(contracts.invoices, undefined, {}, { limit: pageSize, offset })) });
  const methods = useQuery({ queryKey: [...scope.key, 'billing', 'cards'], enabled: ready && payer, queryFn: async () => own(await scope.call(contracts.paymentMethods)).data });
  const checkout = useMutation({ mutationFn: async (invoiceId: string | null) => {
    // A Checkout started for another household than this page's is never followed.
    const started = own(invoiceId ? await scope.call(contracts.payInvoice, undefined, { invoiceId }) : await scope.call(contracts.updateCard));
    navigate(started.data.url);
  } });
  const download = useMutation({ mutationFn: async (invoiceId: string) => {
    setReceipt(null); setReceipt(own(await scope.call(contracts.receipt, undefined, { invoiceId })).data.url);
  } });
  if (!gym) return null;
  const instant = (value: string) => dateLabel(value, gym.timezone);
  const failure = checkout.error ?? download.error, unavailableKey = checkout.error ? 'unavailable' : 'receiptUnavailable';
  const hasCard = methods.data?.some(method => method.type === 'card');
  const bankDefault = !!methods.data?.some(method => method.isDefault && method.type !== 'card') || (!!methods.data?.length && !hasCard);
  const cardAction = bankDefault ? 'useCardInstead' : hasCard ? 'updateCard' : 'addCard';
  // A read that failed over what is already held keeps it on screen, but nothing is paid or changed from it until a read works.
  // A failed read of the login's role is told, with its retry, by `PortalRecovery`.
  const invoicesStale = context.isError || invoices.isError, methodsStale = context.isError || methods.isError;
  return <Page className="max-w-3xl"><PortalRecovery moving={scope.moving}>
    <PageHeader title={text('title')} description={context.data ? text(payer ? 'description' : 'creditsDescription') : undefined} />
    {!context.data && (context.isPending || scope.settling ? <LoadingState /> : <ErrorState onRetry={() => void context.refetch()} />)}
    {context.data && <>
    {/* Payers see the card only when someone holds credits; for adult members it is the whole page. */}
    {(!payer || (!credits.data && credits.isError) || !!credits.data?.length) && <PageSection title={text('credits')}>
      {(credits.isPending || (!credits.data && scope.settling)) ? <LoadingState /> : !credits.data && <ErrorState onRetry={() => void credits.refetch()} />}
      {credits.data?.length === 0 && <EmptyState title={text('noCredits')} />}
      {!!credits.data?.length && <StackedList>{credits.data.map(row => <StackedItem key={row.memberId} className="gap-1">
        <p className="min-w-0 font-semibold">{row.firstName} {row.lastName}</p>
        <p>{text('classesLeft', { count: row.balance, number: formatCount(row.balance) })}</p>
        {row.soonestExpiry && <p className="text-sm text-muted-foreground">{text('creditsExpiry', { date: instant(new Date(Date.parse(row.soonestExpiry) - 1).toISOString()) })}</p>}
      </StackedItem>)}</StackedList>}
    </PageSection>}
    {payer && <>
    {failure && <Alert variant="error" focusOnReveal role="alert">{text(checkout.error && inReview(checkout.error) ? 'checkoutReview' : checkout.error && inProgress(checkout.error) ? (checkout.variables === null ? 'cardInProgress' : 'checkoutInProgress') : unavailable(failure) ? unavailableKey : 'failed')}</Alert>}
    {checkout.isPending && <Alert role="status">{text('redirecting')}</Alert>}
    {receipt && <Alert role="status">{text('receiptReady')} <a className="inline-flex min-h-11 items-center font-medium underline" href={receipt} target="_blank" rel="noreferrer">{text('openReceipt')}</a></Alert>}
    <PageSection title={text('invoices')}>
      {(invoices.isPending || (!invoices.data && scope.settling)) ? <LoadingState /> : !invoices.data ? <ErrorState onRetry={() => void invoices.refetch()} />
        : invoices.isError && <ErrorState title={text('invoicesUnread')} message={text('invoicesUnreadHelp')} onRetry={() => void invoices.refetch()} />}
      {invoices.data?.data.length === 0 && <EmptyState title={text('noInvoices')} />}
      {!!invoices.data?.data.length && <StackedList>{invoices.data.data.map(row => <StackedItem key={row.id} className="gap-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="font-semibold">{text('invoice', { number: row.number })}</p>
            <p className="text-sm text-muted-foreground">{row.paidAt ? text('paidOn', { date: instant(row.paidAt) }) : text('due', { date: date(row.dueOn) })}</p>
          </div>
          <div className="flex items-center gap-2"><Badge tone={tones[row.status]}>{text('status_' + row.status)}</Badge>
            <span className="font-semibold tabular-nums">{money(row.amountCents, row.currency)}</span></div>
        </div>
        {row.reversedCents && <p className="text-sm">{text('reversed', { amount: money(row.reversedCents, row.currency) })}</p>}
        {open === row.id && <InvoiceLines invoiceId={row.id} scope={scope} />}
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" aria-expanded={open === row.id} onClick={() => setOpen(open === row.id ? null : row.id)}>{text(open === row.id ? 'hideDetails' : 'details')}</Button>
          {payable.has(row.status) && (row.amountCents === 0
            ? <p className="w-full text-sm" role="status">{text('zeroInvoice')}</p>
            : cardChargeIssue(row.amountCents, row.currency)
            ? <p className="w-full text-sm" role="status">{text('manualPayment')}</p>
            : !invoicesStale && <Button disabled={checkout.isPending} onClick={() => checkout.mutate(row.id)}>{text('pay')}</Button>)}
          {!invoicesStale && receipted.has(row.status) && row.paidAt && <Button variant="outline" disabled={download.isPending} onClick={() => download.mutate(row.id)}>{text('receipt')}</Button>}
        </div>
      </StackedItem>)}</StackedList>}
      {invoices.data && <Pager offset={offset} total={invoices.data.pagination.total} limit={pageSize} onChange={setOffset} previousLabel={text('previous')} nextLabel={text('next')}/>}
    </PageSection>
    <PageSection title={text('methods')} description={text('checkoutNote')}
      actions={!(methods.data && methodsStale) && <Button variant="outline" disabled={checkout.isPending || !methods.isSuccess} onClick={() => checkout.mutate(null)}>{text(cardAction)}</Button>}>
      {bankDefault && !methodsStale && <p className="text-sm text-muted-foreground">{text('useCardInsteadNote')}</p>}
      {(methods.isPending || (!methods.data && scope.settling)) ? <LoadingState /> : !methods.data ? <ErrorState onRetry={() => void methods.refetch()} />
        : methods.isError && <ErrorState title={text('methodsUnread')} message={text('methodsUnreadHelp')} onRetry={() => void methods.refetch()} />}
      {methods.data?.length === 0 && <EmptyState title={text('noMethods')} />}
      {!!methods.data?.length && <StackedList>{methods.data.map(method => <StackedItem key={method.id} className="flex-row flex-wrap items-center justify-between gap-2">
        <span className="min-w-0">{paymentMethodLabel(method, text)}
          {method.type === 'card' && method.expiryMonth && method.expiryYear && <span className="block text-sm text-muted-foreground">{text('expires', { month: String(method.expiryMonth).padStart(2, '0'), year: method.expiryYear })}</span>}</span>
        {method.isDefault && <Badge tone="success">{text('default')}</Badge>}
      </StackedItem>)}</StackedList>}
    </PageSection>
    </>}
    </>}
  </PortalRecovery></Page>;
}
/** The routed page and portal registration. */
export function PortalBilling() { return <PortalBillingPage />; }
function InvoiceLines({ invoiceId, scope }: { invoiceId: string; scope: PortalScope }) {
  const detail = useQuery({ queryKey: [...scope.key, 'billing', 'invoice', invoiceId], retryOnMount: false,
    queryFn: async () => scope.own(await scope.call(contracts.invoice, undefined, { invoiceId })).data });
  if (detail.isPending || (!detail.data && scope.settling)) return <LoadingState />;
  if (!detail.data) return <ErrorState onRetry={() => void detail.refetch()} />;
  return <dl className="space-y-1 rounded-lg bg-muted/50 p-3 text-sm">
    {detail.data.lines.map(line => <div key={line.id} className="flex flex-wrap justify-between gap-2">
      <dt className="min-w-0">{line.description}{line.quantity > 1 && <span className="text-muted-foreground"> · {text('quantity', { quantity: formatCount(line.quantity) })}</span>}</dt>
      <dd className="tabular-nums">{money(line.amountCents, line.currency)}</dd></div>)}
    <div className="flex justify-between gap-2 border-t border-border pt-1 font-semibold"><dt>{text('total')}</dt>
      <dd className="tabular-nums">{money(detail.data.invoice.amountCents, detail.data.invoice.currency)}</dd></div>
  </dl>;
}
