// SPDX-License-Identifier: AGPL-3.0-only
import { createFileRoute } from '@tanstack/react-router';
import { InvoicePage } from '../../../../features/billing/invoices/page.js';
export const Route = createFileRoute('/admin/billing/invoices/')({
  // `?refundOwed=cash` filters the gym's list to the invoices with a lesson owed back; any other value is no filter.
  validateSearch: (search: Record<string, unknown>): { refundOwed?: 'cash' } => search.refundOwed === 'cash' ? { refundOwed: 'cash' } : {},
  component: InvoicesRoute,
});
/** The box and the URL stay in step: the list reads the filter from the URL, and the box replaces it there. */
function InvoicesRoute() {
  const search = Route.useSearch(), navigate = Route.useNavigate();
  // The router scrolls to the top after a navigation unless told not to; a filter change keeps the page where it is.
  return <InvoicePage refundOwed={search.refundOwed === 'cash'}
    onRefundOwedChange={owed => void navigate({ search: owed ? { refundOwed: 'cash' as const } : {}, replace: true, resetScroll: false })}/>;
}
