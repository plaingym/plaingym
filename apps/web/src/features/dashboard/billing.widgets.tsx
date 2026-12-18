// SPDX-License-Identifier: AGPL-3.0-only
import { formatCount } from '../../lib/count.js';
import { calendarDateLabel as calendarDate } from '../../lib/instant.js';
import { parseResponse } from '../../lib/response.js';
import { canStaff, type StaffRole } from '@plaingym/shared';
import { useQuery } from '@tanstack/react-query';
import { billingDashboardResponseSchema, dashboardContracts, type BillingRefundsOwed, type DashboardWidget } from '@plaingym/shared/contracts';
import { api } from '../../lib/api.js';
import { displayLocale, t } from '../../lib/i18n.js';
import { formatMinorUnits } from '@plaingym/shared/money';
import { Button } from '../../components/ui/button.js';
import { Card } from '../../components/ui/card.js';
import { HelpTip } from '../../components/ui/help-tip.js';
import { PageSection } from '../../components/ui/page.js';
import { LoadingState, ErrorState, EmptyState } from '../../components/ui/states.js';
import { DashboardWidgets, isZeroTile } from './widgets.js';
import type { DashboardView } from './widgets.js';

const label = (key: string, values?: Parameters<typeof t>[1]) => t('dashboard/billing:' + key, values);
const money = (amount: number, currency: string) => formatMinorUnits(amount, currency, displayLocale());
function BillingMetric({ widget }: { widget: DashboardWidget }) {
  if (!('money' in widget)) return null;
  return <div className="min-w-0 space-y-3 pt-3">
    <p className="text-3xl font-semibold tabular-nums">{money(widget.money.amountCents, widget.money.currency)}</p>
    {'invoiceCount' in widget && <p className="text-sm text-muted-foreground">{label(widget.id === 'upcoming_charges' ? 'chargeCount' : 'invoiceCount', { count: formatCount(widget.invoiceCount) })}</p>}
    {(widget.id === 'disputes' || widget.id === 'lost_disputes') && <p className="text-sm text-muted-foreground">{label('disputeCount', { count: formatCount(widget.count) })}</p>}
    {widget.id === 'lost_disputes' && <>
      <p className="text-sm text-muted-foreground">{label('lostDays', { days: formatCount(widget.days) })}</p>
      <a className="flex min-h-11 items-center font-medium underline underline-offset-4" href="/admin/billing/invoices?dispute=lost">{label('lostDisputesLink')}</a>
    </>}
    {widget.id === 'upcoming_charges' && <p className="text-sm text-muted-foreground">{label('range', { from: calendarDate(widget.from), through: calendarDate(widget.through) })}</p>}
  </div>;
}
export const billingWidgetViews: readonly DashboardView[] = ['mrr', 'past_due', 'upcoming_charges', 'disputes', 'lost_disputes'].map(id => ({
  id, permission: 'billing.read', render: widget => <BillingMetric widget={widget}/>, help: () => label('help.' + id),
}));
/**
 * Payments the gym's staff still have to give back for cancelled private lessons: cash, check and other ones, and card or
 * bank ones the app couldn't refund because Stripe was disconnected.
 */
export function RefundsOwedCard({ owed }: { owed: BillingRefundsOwed }) {
  return <Card aria-labelledby="dashboard-refunds_owed" className="min-w-0 p-4 sm:p-6">
    <div className="flex items-start justify-between gap-2">
      <h2 id="dashboard-refunds_owed" className="text-lg font-semibold">{label('refundsOwed')}</h2>
      <HelpTip label={label('refundsOwed')} className="-mt-2 -mr-2">{label('help.refundsOwed')}</HelpTip>
    </div>
    <div className="min-w-0 space-y-3 pt-3">
      {owed.totals.map(total => <p key={total.currency} className="text-3xl font-semibold tabular-nums">{money(total.amountCents, total.currency)}</p>)}
      <p className="text-sm text-muted-foreground">{label('refundsOwedCount', { count: formatCount(owed.count) })}</p>
      <ul className="divide-y divide-border">
        {owed.invoices.map(invoice => <li key={invoice.invoiceId + ':' + invoice.currency}>
          <a className="flex min-h-11 items-center font-medium underline underline-offset-4"
            href={'/admin/billing/invoices/' + encodeURIComponent(invoice.invoiceId)}>
            {label('refundsOwedInvoice', { number: invoice.number ?? '', amount: money(invoice.amountCents, invoice.currency) })}</a>
        </li>)}
      </ul>
      {owed.invoiceCount > owed.invoices.length && <p className="text-sm text-muted-foreground">
        {label('refundsOwedShowing', { shown: formatCount(owed.invoices.length), total: formatCount(owed.invoiceCount) })}</p>}
      <a className="flex min-h-11 items-center font-medium underline underline-offset-4" href="/admin/billing/invoices?refundOwed=cash">{label('refundsOwedLink')}</a>
    </div>
  </Card>;
}
/** `newGym` is null while the dashboard that says so is still being read. */
type BillingPanelProps = { gymId: string; roles: readonly StaffRole[]; timezone: string; newGym?: boolean | null | undefined };
function BillingPanel({ gymId, roles, timezone, newGym = false }: BillingPanelProps) {
  const query = useQuery({ queryKey: ['dashboard-billing', gymId, [...roles].sort()], queryFn: async ({ signal }) => {
    const result = await api.GET(dashboardContracts.billing.path, { signal, cache: 'no-store' });
    return parseResponse(billingDashboardResponseSchema, result.data).data;
  }, refetchInterval: 5 * 60_000 });
  // A new gym's zero tiles are left out, and with nothing else to show, so is the whole section.
  const onlyZeros = !!query.data && query.data.widgets.every(isZeroTile) && !query.data.refundsOwed;
  if (newGym && onlyZeros) return null;
  // Until the dashboard says whether the gym is new, only the zeros wait for it.
  return <PageSection title={label('title')} actions={<Button variant="outline" disabled={query.isFetching}
    onClick={() => void query.refetch()}>{label('refresh')}</Button>}>
    {query.isPending || (newGym === null && onlyZeros) ? <LoadingState label={label('loading')}/> : !query.data ? <ErrorState message={label('loadFailed')} onRetry={() => void query.refetch()}/>
      : query.data.widgets.length === 0 && !query.data.refundsOwed ? <EmptyState title={label('empty')}/>
        : <div className="space-y-4">
          <DashboardWidgets timezone={timezone} widgets={query.data.widgets} roles={roles} views={billingWidgetViews} hideZeros={newGym !== false}/>
          {query.data.refundsOwed && <div className="grid items-start gap-4 sm:grid-cols-2 xl:grid-cols-3">
            <RefundsOwedCard owed={query.data.refundsOwed}/>
          </div>}
        </div>}
  </PageSection>;
}
export function BillingDashboardPanel(props: BillingPanelProps) {
  return canStaff(props.roles, 'billing.read') ? <BillingPanel key={props.gymId + ':' + [...props.roles].sort().join(',')} {...props}/> : null;
}
