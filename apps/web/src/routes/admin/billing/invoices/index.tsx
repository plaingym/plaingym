// SPDX-License-Identifier: AGPL-3.0-only
import { createFileRoute } from '@tanstack/react-router';
import { InvoicePage } from '../../../../features/billing/invoices/page.js';
type Filters = { refundOwed?: 'cash'; dispute?: 'lost' };
export const Route = createFileRoute('/admin/billing/invoices/')({
  // `?refundOwed=cash` filters the gym's list to the invoices with a lesson owed back, and `?dispute=lost` to those with a
  // payment a lost dispute took back; any other value is no filter.
  validateSearch: (search: Record<string, unknown>): Filters => ({ ...(search.refundOwed === 'cash' ? { refundOwed: 'cash' } : {}),
    ...(search.dispute === 'lost' ? { dispute: 'lost' } : {}) }),
  component: InvoicesRoute,
});
/** The boxes and the URL stay in step: the list reads the filters from the URL, and a box replaces its own there. */
function InvoicesRoute() {
  const { refundOwed, dispute } = Route.useSearch(), navigate = Route.useNavigate();
  // The router scrolls to the top after a navigation unless told not to; a filter change keeps the page where it is.
  const filter = (search: Filters) => void navigate({ search, replace: true, resetScroll: false });
  return <InvoicePage refundOwed={refundOwed === 'cash'} lostDispute={dispute === 'lost'}
    onRefundOwedChange={owed => filter({ ...(owed ? { refundOwed: 'cash' } : {}), ...(dispute ? { dispute } : {}) })}
    onLostDisputeChange={lost => filter({ ...(refundOwed ? { refundOwed } : {}), ...(lost ? { dispute: 'lost' } : {}) })}/>;
}
