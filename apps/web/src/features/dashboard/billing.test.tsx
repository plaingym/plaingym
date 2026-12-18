// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { StaffRole } from '@plaingym/shared';
import { formatMinorUnits } from '@plaingym/shared/money';
import { api } from '../../lib/api.js';
import { loadLanguage } from '../../lib/i18n.js';
import { BillingDashboardPanel, billingWidgetViews } from './billing.widgets.js';
import { DashboardWidgets } from './widgets.js';

vi.mock('../../lib/api.js', () => ({ api: { GET: vi.fn() } }));
const widgets = [
  { id: 'mrr', titleKey: 'dashboard/billing:mrr', status: 'ready', money: { currency: 'CAD', amountCents: 12345 } },
  { id: 'past_due', titleKey: 'dashboard/billing:past_due', status: 'ready', money: { currency: 'CAD', amountCents: 500 }, invoiceCount: 1200 },
  { id: 'upcoming_charges', titleKey: 'dashboard/billing:upcoming_charges', status: 'ready', money: { currency: 'CAD', amountCents: 10000 }, invoiceCount: 3600, from: '2026-10-26', through: '2026-11-01' },
  { id: 'disputes', titleKey: 'dashboard/billing:disputes', status: 'ready', money: { currency: 'CAD', amountCents: 2500 }, count: 2400 },
] as const;
const owedInvoices = [
  { invoiceId: '019a0000-0000-7000-8000-000000000012', number: 12, amountCents: 1400, currency: 'CAD' },
  { invoiceId: '019a0000-0000-7000-8000-000000000015', number: 15, amountCents: 1000, currency: 'USD' },
];
function start(roles: readonly StaffRole[] = ['owner']) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const renderPanel = (gymId: string, nextRoles = roles) => <QueryClientProvider client={client}><BillingDashboardPanel timezone="UTC" gymId={gymId} roles={nextRoles}/></QueryClientProvider>;
  return { ...render(renderPanel('gym-a')), client, renderPanel };
}
beforeEach(() => {
  vi.mocked(api.GET).mockResolvedValue({ response: new Response(), data: { data: { generatedAt: '2026-10-26T12:00:00Z', currency: 'CAD', widgets } } } as Awaited<ReturnType<typeof api.GET>>);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });
describe('billing dashboard panel', () => {
  it('renders all metrics with currency, counts, date range and estimate explanations, and refreshes', async () => {
    start();
    await screen.findByRole('heading', { name: 'Monthly recurring revenue' });
    expect(screen.getByText(/123.45/)).toBeDefined();
    expect(screen.getByText('Invoices: 1,200')).toBeDefined();
    expect(screen.getByText('Disputes: 2,400')).toBeDefined();
    expect(screen.getByText('Charges: 3,600')).toBeDefined();
    expect(screen.getByText('Oct 26, 2026 through Nov 1, 2026')).toBeDefined();
    expect(document.body.textContent).not.toContain('dashboard/billing:');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh billing' }));
    await waitFor(() => expect(api.GET).toHaveBeenCalledTimes(2));
    expect(api.GET).toHaveBeenCalledWith('/api/dashboard/billing', expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }));
  });
  it('shows a new gym no zero tiles, and nothing at all when every figure is zero', async () => {
    const zeros = widgets.map(widget => ({ ...widget, money: { currency: 'CAD', amountCents: 0 }, ...(widget.id === 'disputes' ? { count: 0 } : {}), ...('invoiceCount' in widget ? { invoiceCount: 0 } : {}) }));
    const answer = (sent: readonly object[]) => vi.mocked(api.GET).mockResolvedValue({ response: new Response(), data: { data: { generatedAt: '2026-10-26T12:00:00Z', currency: 'CAD', widgets: sent } } } as Awaited<ReturnType<typeof api.GET>>);
    const panel = (client: QueryClient, newGym: boolean | null) => <QueryClientProvider client={client}><BillingDashboardPanel timezone="UTC" gymId="gym-a" roles={['owner']} newGym={newGym}/></QueryClientProvider>;
    answer(zeros);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // Until the dashboard says whether the gym is new, no figure shows.
    const view = render(panel(client, null));
    await waitFor(() => expect(client.getQueryCache().getAll()[0]?.state.status).toBe('success'));
    expect(screen.queryByRole('heading', { name: 'Monthly recurring revenue' })).toBeNull();
    view.rerender(panel(client, true));
    expect(screen.queryByRole('heading')).toBeNull();
    view.rerender(panel(client, false));
    expect(screen.getByRole('heading', { name: 'Monthly recurring revenue' })).toBeDefined();
    cleanup();
    // A new gym with one real figure keeps that tile alone.
    answer([zeros[0]!, widgets[1]!]);
    render(panel(new QueryClient(), true));
    await screen.findByRole('heading', { name: 'Past due' });
    expect(screen.queryByRole('heading', { name: 'Monthly recurring revenue' })).toBeNull();
    cleanup();
    // While the dashboard is still being read, a figure shows at once and only the zeros wait.
    render(panel(new QueryClient(), null));
    await screen.findByRole('heading', { name: 'Past due' });
    expect(screen.queryByRole('heading', { name: 'Monthly recurring revenue' })).toBeNull();
  });
  it('shows cash owed back for cancelled private lessons beside the other metrics, linking to the invoices', async () => {
    vi.mocked(api.GET).mockResolvedValueOnce({ response: new Response(), data: { data: { generatedAt: '2026-10-26T12:00:00Z', currency: 'CAD', widgets,
      refundsOwed: { count: 3, totals: [{ amountCents: 2400, currency: 'CAD' }, { amountCents: 1000, currency: 'USD' }], invoices: owedInvoices, invoiceCount: 2 } } } } as Awaited<ReturnType<typeof api.GET>>);
    start();
    const card = (await screen.findByRole('heading', { name: 'Owed back for cancelled private lessons' })).closest('[aria-labelledby]')!;
    expect(card.textContent).toContain('24.00');
    expect(card.textContent).toContain('10.00');
    expect(card.textContent).toContain('Lessons: 3');
    expect(card.textContent).not.toContain('refund those in Stripe first');
    fireEvent.click(screen.getByRole('button', { name: 'More about Owed back for cancelled private lessons' }));
    expect(card.textContent).toContain('refund those in Stripe first');
    // A coach or front desk user reads this too, and only an owner or admin has that choice.
    expect(card.textContent).toContain('an owner or admin picks Already refunded in Stripe');
    for (const invoice of owedInvoices) {
      const link = screen.getByRole('link', { name: new RegExp('^Invoice ' + invoice.number + ': ') });
      expect(link.getAttribute('href')).toBe('/admin/billing/invoices/' + invoice.invoiceId);
      expect(link.textContent).toContain('owed back');
    }
    expect(screen.getByRole('link', { name: 'All invoices owed back' }).getAttribute('href')).toBe('/admin/billing/invoices?refundOwed=cash');
    expect(card.textContent).not.toContain('Open invoices');
    expect(card.textContent).not.toContain('Showing');
    expect(screen.getByRole('heading', { name: 'Open disputes' })).toBeDefined();
    expect(document.body.textContent).not.toContain('dashboard/billing:');
  });
  it('shows what lost disputes took back in the last 30 days, linking to their invoices', async () => {
    const lost = { id: 'lost_disputes', titleKey: 'dashboard/billing:lost_disputes', status: 'ready', money: { currency: 'CAD', amountCents: 9900 }, count: 2, days: 30 };
    vi.mocked(api.GET).mockResolvedValueOnce({ response: new Response(), data: { data: { generatedAt: '2026-10-26T12:00:00Z', currency: 'CAD',
      widgets: [...widgets, lost] } } } as Awaited<ReturnType<typeof api.GET>>);
    start();
    const card = (await screen.findByRole('heading', { name: 'Lost disputes' })).closest('[aria-labelledby]')!;
    expect(card.textContent).toContain('99.00');
    expect(card.textContent).toContain('Disputes: 2');
    expect(card.textContent).toContain('Last 30 days');
    expect(card.querySelector('a')!.getAttribute('href')).toBe('/admin/billing/invoices?dispute=lost');
    expect(screen.getByRole('heading', { name: 'Open disputes' })).toBeDefined();
    expect(document.body.textContent).not.toContain('dashboard/billing:');
  });
  it('shows amounts and counts in the page’s Portuguese formats', async () => {
    await loadLanguage('pt-BR', 'BR');
    try {
      start();
      await screen.findByRole('heading', { name: 'Receita recorrente mensal' });
      expect(document.body.textContent).toContain(formatMinorUnits(12345, 'CAD', 'pt-BR'));
      expect(screen.getByText('Faturas: 1.200')).toBeDefined();
      expect(document.body.textContent).not.toContain('dashboard/billing:');
    } finally { await loadLanguage('en', null); }
  });
  it('says how many owed invoices it shows when the list leaves some out', async () => {
    vi.mocked(api.GET).mockResolvedValueOnce({ response: new Response(), data: { data: { generatedAt: '2026-10-26T12:00:00Z', currency: 'CAD', widgets,
      refundsOwed: { count: 25, totals: [{ amountCents: 2400, currency: 'CAD' }, { amountCents: 1000, currency: 'USD' }], invoices: owedInvoices, invoiceCount: 25 } } } } as Awaited<ReturnType<typeof api.GET>>);
    start();
    const card = (await screen.findByRole('heading', { name: 'Owed back for cancelled private lessons' })).closest('[aria-labelledby]')!;
    expect(card.textContent).toContain('Showing 2 of 25 invoices.');
    for (const invoice of owedInvoices) {
      expect(screen.getByRole('link', { name: new RegExp('^Invoice ' + invoice.number + ': ') })).toBeDefined();
    }
    expect(screen.getByRole('link', { name: 'All invoices owed back' }).getAttribute('href')).toBe('/admin/billing/invoices?refundOwed=cash');
    expect(card.textContent).not.toContain('Open invoices');
  });
  it('shows open disputes as temporarily unavailable beside the other metrics during a currency mismatch', async () => {
    const unavailable = widgets.map(widget => ({ ...widget, status: 'unavailable', money: { currency: 'CAD', amountCents: 0 } }));
    vi.mocked(api.GET).mockResolvedValueOnce({ response: new Response(), data: { data: { generatedAt: '2026-10-26T12:00:00Z', currency: 'CAD',
      widgets: unavailable } } } as Awaited<ReturnType<typeof api.GET>>);
    start();
    const card = (await screen.findByRole('heading', { name: 'Open disputes' })).closest('[aria-labelledby]')!;
    expect(card.textContent).toContain('Temporarily unavailable');
    expect(card.textContent).not.toContain('Disputes:');
    expect(screen.getByRole('heading', { name: 'Monthly recurring revenue' })).toBeDefined();
  });
  it('leaves the card out while nothing is owed back', async () => {
    start();
    await screen.findByRole('heading', { name: 'Open disputes' });
    expect(screen.queryByRole('heading', { name: 'Owed back for cancelled private lessons' })).toBeNull();
  });
  it('does not fetch for a coach or portal identity and hides stale billing payloads', () => {
    start(['coach']); expect(api.GET).not.toHaveBeenCalled();
    render(<DashboardWidgets timezone="UTC" widgets={[...widgets]} views={billingWidgetViews} roles={['coach']}/>);
    expect(screen.queryByRole('heading', { name: 'Monthly recurring revenue' })).toBeNull();
  });
  it('renders a safe error and retries', async () => {
    vi.mocked(api.GET).mockRejectedValueOnce(new Error('private processor key'));
    start();
    expect((await screen.findByRole('alert')).textContent).toContain('Unable to load billing');
    expect(document.body.textContent).not.toContain('private processor');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('heading', { name: 'Monthly recurring revenue' });
  });
  it('isolates its query cache by gym and role', async () => {
    const view = start(); await screen.findByRole('heading', { name: 'Monthly recurring revenue' });
    view.rerender(view.renderPanel('gym-b', ['admin']));
    await waitFor(() => expect(api.GET).toHaveBeenCalledTimes(2));
    expect(view.client.getQueryData(['dashboard-billing', 'gym-a', ['owner']])).toBeDefined();
    await waitFor(() => expect(view.client.getQueryData(['dashboard-billing', 'gym-b', ['admin']])).toBeDefined());
  });
  it('shows an empty response and refuses malformed totals', async () => {
    vi.mocked(api.GET).mockResolvedValueOnce({ response: new Response(), data: { data: { generatedAt: '2026-10-26T12:00:00Z', currency: 'CAD', widgets: [] } } } as Awaited<ReturnType<typeof api.GET>>);
    const view = start(); await screen.findByText('No billing widgets are available');
    vi.mocked(api.GET).mockResolvedValueOnce({ response: new Response(), data: { data: { generatedAt: '2026-10-26T12:00:00Z', currency: 'USD', widgets } } } as Awaited<ReturnType<typeof api.GET>>);
    view.rerender(view.renderPanel('gym-b'));
    await screen.findByRole('alert');
    expect(screen.queryByText(/123.45/)).toBeNull();
  });
});
