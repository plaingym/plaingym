// SPDX-License-Identifier: AGPL-3.0-only
import { calendarDateLabel } from '../../../lib/instant.js';
import { formatCount } from '../../../lib/count.js';
import { useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { canStaff } from '@plaingym/shared';
import type { InvoiceStatus } from '@plaingym/shared/contracts';
import { useBootstrap } from '../../../app/context.js';
import type { ExtensionViewProps } from '../../../lib/registries.js';
import { Page, PageHeader, PageSection } from '../../../components/ui/page.js';
import { LoadingState, EmptyState, ErrorState } from '../../../components/ui/states.js';
import { StackedList, StackedItem, Badge } from '../../../components/ui/table.js';
import { Button } from '../../../components/ui/button.js';
import { Pager } from '../../../components/ui/pager.js';
import { Label } from '../../../components/ui/label.js';
import { CheckboxField, Select } from '../../../components/ui/select.js';
import { Dialog } from '../../../components/ui/dialog.js';
import { invoiceClient, type InvoiceClient } from './api.js';
import { ReversedBadge } from './collect-again.js';
import { InvoiceDetails, type InvoiceAccess } from './detail.js';
import { OneOffEditor } from './editor.js';
import { money, showsReviewHold, statusTone, text } from './format.js';
import { HouseholdCards } from './customer-cards.js';

export function InvoiceList({ gymId, householdId, access, custom, catalog, refundOwed = false, onRefundOwedChange, lostDispute = false, onLostDisputeChange, title, client = invoiceClient }: {
  gymId: string; householdId?: string; access: InvoiceAccess; custom: boolean; catalog: boolean;
  /** The page's title: the list then heads the page, with its add button beside the title. */
  title?: string;
  /** The filter to the invoices with a lesson owed back (the gym's list only), and what changes it: the page keeps it in the URL. */
  refundOwed?: boolean; onRefundOwedChange?: (owed: boolean) => void;
  /** The same for the filter to the invoices with a payment a lost dispute took back. */
  lostDispute?: boolean; onLostDisputeChange?: (lost: boolean) => void; client?: InvoiceClient;
}) {
  const cache = useQueryClient();
  const [status, setStatus] = useState<InvoiceStatus | ''>(''), [offset, setOffset] = useState(0);
  // A filter change from the URL (the admin nav's Invoices link, Back) starts at the first page, as one from a box does.
  const filters = `${refundOwed}:${lostDispute}`, [listed, setListed] = useState(filters);
  if (listed !== filters) { setListed(filters); setOffset(0); }
  const [create, setCreate] = useState(false), [selected, setSelected] = useState<string | null>(null);
  const rows = useQuery({ queryKey: ['billing', gymId, 'invoices', householdId, status, filters, offset],
    queryFn: () => client.invoices({ ...(householdId ? { householdId } : {}), ...(status ? { status } : {}),
      ...(refundOwed ? { refundOwed: 'cash' as const } : {}), ...(lostDispute ? { dispute: 'lost' as const } : {}), offset }) });
  const filtered = !!status || refundOwed || lostDispute;
  const add = access.record && <Button className="w-full sm:w-auto" onClick={() => setCreate(true)}>{text('create')}</Button>;
  return <div className="min-w-0 space-y-4">
    {title && <PageHeader title={title} actions={add}/>}
    <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-end">
        <Label className="block min-w-0 sm:w-56">{text('status')}<Select value={status} onChange={event => { setStatus(event.target.value as InvoiceStatus | ''); setOffset(0); }}>
          <option value="">{text('all')}</option>{(['draft', 'open', 'processing', 'past_due', 'paid', 'void', 'partially_refunded', 'refunded'] as const).map(value => <option value={value} key={value}>{text(value)}</option>)}
        </Select></Label>
        {!householdId && onRefundOwedChange && <CheckboxField label={text('refundOwedFilter')} checked={refundOwed}
          onChange={event => onRefundOwedChange(event.target.checked)}/>}
        {!householdId && onLostDisputeChange && <CheckboxField label={text('lostDisputeFilter')} checked={lostDispute}
          onChange={event => onLostDisputeChange(event.target.checked)}/>}
      </div>
      {!title && add}
    </div>
    {rows.isPending && <LoadingState/>}{rows.isError && <ErrorState onRetry={() => void rows.refetch()}/>}
    {rows.data?.data.length === 0 && <EmptyState title={text(filtered ? 'empty' : 'emptyAll')} description={filtered ? text('emptyHelp') : undefined}/>}
    <StackedList>{rows.data?.data.map(invoice => <StackedItem key={invoice.id} className="md:flex-row md:items-center md:justify-between md:gap-4">
      <div className="min-w-0 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2"><span className="font-semibold">{invoice.number === null ? text('draftInvoice') : text('invoiceNumbered', { number: invoice.number })}</span><Badge tone={statusTone(invoice.status)}>{text(invoice.status)}</Badge>
          <ReversedBadge invoice={invoice}/>
          {/* A held invoice won't charge until staff release it: the same badge as its detail, so the list shows which. */}
          {showsReviewHold(invoice) && <Badge tone="warning">{text('reviewHold')}</Badge>}</div>
        {!householdId && <HouseholdName gymId={gymId} householdId={invoice.householdId} client={client}/>}
        <p>{money(invoice.amountCents, invoice.currency)} · {text('dueDate', { date: calendarDateLabel(invoice.dueOn) })}</p>
      </div>
      <Button variant="outline" className="w-full md:w-auto md:shrink-0" onClick={() => setSelected(invoice.id)}>{text('viewInvoice')} {invoice.number ?? text('draft')}</Button>
    </StackedItem>)}</StackedList>
    {/* Paging only when the invoices are more than one page. */}
    {rows.data && <Pager offset={offset} total={rows.data.pagination.total} limit={25} onChange={setOffset} previousLabel={text('previous')} nextLabel={text('next')}>
      <span>{text('range', { from: formatCount(Math.min(offset + 1, rows.data.pagination.total)),
        to: formatCount(Math.min(offset + 25, rows.data.pagination.total)), total: formatCount(rows.data.pagination.total) })}</span>
    </Pager>}
    {create && <OneOffEditor gymId={gymId} {...(householdId ? { householdId } : {})} custom={custom} catalog={catalog} client={client} close={() => setCreate(false)} created={invoiceId => {
      setCreate(false); setSelected(invoiceId); void cache.invalidateQueries({ queryKey: ['billing', gymId] });
    }}/>}
    {selected && <InvoiceDialog key={selected} gymId={gymId} invoiceId={selected} client={client} onClose={() => setSelected(null)}>
      <InvoiceDetails gymId={gymId} invoiceId={selected} access={access} client={client} showCardImport={!householdId}/>
    </InvoiceDialog>}
  </div>;
}
function HouseholdName({ gymId, householdId, client }: { gymId: string; householdId: string; client: InvoiceClient }) {
  const household = useQuery({ queryKey: ['billing', gymId, 'household', householdId], queryFn: () => client.household(householdId) });
  return <p className="text-sm text-muted-foreground">{household.data?.name ?? text('household')}</p>;
}
function useInvoiceAccess() {
  const bootstrap = useBootstrap(), roles = bootstrap.data?.session?.roles ?? [];
  return { bootstrap, allowed: canStaff(roles, 'billing.read'), access: {
    record: canStaff(roles, 'payments.record'), refund: canStaff(roles, 'refunds.create'), links: canStaff(roles, 'links.send'),
    settleDebit: canStaff(roles, 'integrations.manage'),
  }, custom: canStaff(roles, 'payments.custom'), catalog: canStaff(roles, 'plans.manage') };
}
/** An invoice's title, "Invoice #N" or "Draft invoice": the same detail query as the details below, so no second request. */
function useInvoiceTitle(gymId: string, invoiceId: string, client: InvoiceClient) {
  const detail = useQuery({ queryKey: ['billing', gymId, 'invoice', invoiceId], queryFn: () => client.invoice(invoiceId) });
  const invoice = detail.data?.invoice;
  return !invoice ? text('invoice') : invoice.number === null ? text('draftInvoice') : text('invoiceNumbered', { number: invoice.number });
}
/** The list's invoice dialog, titled as the invoice's own page is. */
function InvoiceDialog({ gymId, invoiceId, client, onClose, children }: {
  gymId: string; invoiceId: string; client: InvoiceClient; onClose: () => void; children: ReactNode;
}) {
  return <Dialog size="wide" title={useInvoiceTitle(gymId, invoiceId, client)} closeLabel={text('close')} onClose={onClose}>{children}</Dialog>;
}
/** One invoice's page, titled with its number. */
function InvoiceRoute({ gymId, invoiceId, access, client = invoiceClient }: { gymId: string; invoiceId: string; access: InvoiceAccess; client?: InvoiceClient }) {
  return <><PageHeader title={useInvoiceTitle(gymId, invoiceId, client)}/><InvoiceDetails gymId={gymId} invoiceId={invoiceId} access={access} client={client}/></>;
}
export function InvoicePage({ invoiceId, refundOwed = false, onRefundOwedChange, lostDispute = false, onLostDisputeChange, client }: {
  invoiceId?: string;
  /** The gym list's filters from the URL, and what sets them there: lessons owed back, and payments lost to a dispute. */
  refundOwed?: boolean; onRefundOwedChange?: (owed: boolean) => void;
  lostDispute?: boolean; onLostDisputeChange?: (lost: boolean) => void; client?: InvoiceClient;
}) {
  const { bootstrap, access, custom, catalog, allowed } = useInvoiceAccess();
  if (bootstrap.isPending) return <Page><LoadingState/></Page>;
  if (bootstrap.isError && !bootstrap.data) return <Page><ErrorState onRetry={() => void bootstrap.refetch()}/></Page>;
  if (!bootstrap.data || !allowed) return <Page><EmptyState title={text('denied')}/></Page>;
  return <Page>
    {invoiceId ? <InvoiceRoute key={invoiceId} gymId={bootstrap.data.gym.id} invoiceId={invoiceId} access={access} {...(client ? { client } : {})}/>
      : <InvoiceList gymId={bootstrap.data.gym.id} access={access} custom={custom} catalog={catalog} refundOwed={refundOwed} lostDispute={lostDispute} title={text('title')}
        {...(onRefundOwedChange ? { onRefundOwedChange } : {})} {...(onLostDisputeChange ? { onLostDisputeChange } : {})} {...(client ? { client } : {})}/>}
  </Page>;
}
export function InvoiceTab({ memberId }: ExtensionViewProps) {
  const { bootstrap, access, custom, catalog, allowed } = useInvoiceAccess();
  const gymId = bootstrap.data?.gym.id;
  const member = useQuery({ queryKey: ['billing', gymId, 'invoice-member', memberId], queryFn: () => invoiceClient.member(memberId!), enabled: !!gymId && !!memberId && allowed });
  if (bootstrap.isPending || member.isPending) return <LoadingState/>;
  if (!gymId || !allowed || !memberId) return null;
  if (!member.data) return <ErrorState onRetry={() => void member.refetch()}/>;
  return <PageSection title={text('title')} description={text('householdInvoices')}>
    <PageSection title={text('cards')}><HouseholdCards key={member.data.householdId} gymId={gymId}
      householdId={member.data.householdId} allowed={access.record}/></PageSection>
    <InvoiceList key={member.data.householdId} gymId={gymId} householdId={member.data.householdId} access={access} custom={custom} catalog={catalog}/>
  </PageSection>;
}
