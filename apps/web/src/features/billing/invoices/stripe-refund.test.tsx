// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { refundedInStripeReason, type Invoice, type InvoiceDetail, type ShellBootstrap } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../../app/context.js';
import { createShellServices } from '../../../app/services.js';
import { createInvoiceClient } from './api.js';
import { InvoiceDetails } from './detail.js';

afterEach(cleanup);
const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const createdAt = '2026-10-25T12:00:00Z', gymId = id(1), home = id(2), button = 'Already refunded in Stripe';
const invoice: Invoice = { id: id(3), createdAt, householdId: home, kind: 'one_off', status: 'paid', number: 42,
  dueOn: '2026-10-25', periodStartsOn: null, periodEndsOn: null, amountCents: 8000, currency: 'USD', paidAt: createdAt, needsReview: false,
  disputeId: null, disputeStatus: null };
const payment = { id: id(4), createdAt, invoiceId: invoice.id, method: 'card' as const, amountCents: 5000, currency: 'USD' as const, reference: null, paidAt: createdAt };
const nothingLeft: InvoiceDetail = { invoice, payments: [payment], refunds: [], lineItems: [] };
const left: InvoiceDetail = { ...nothingLeft, stripeRefundLeftCents: 5000 };
const recorded: InvoiceDetail = { ...nothingLeft, invoice: { ...invoice, status: 'partially_refunded' },
  refunds: [{ id: id(5), createdAt, paymentId: payment.id, amountCents: 5000, currency: 'USD', status: 'succeeded', reason: refundedInStripeReason, resolvedAt: createdAt }] };
const bootstrap: ShellBootstrap = { gym: { id: gymId, name: 'Gym', timezone: 'UTC', currency: 'USD', enabledModules: [] },
  session: { userId: id(10), displayName: 'Owner', roles: ['owner'], member: false }, login: { password: true, magicLink: false } };

function start(refund: boolean, shown: InvoiceDetail = left, refusal?: string) {
  const bodies: unknown[] = [];
  let current = shown;
  const client = createInvoiceClient(async (input, init) => {
    const url = new URL(String(input), 'http://gym.test');
    if (url.pathname === '/api/billing/invoices/' + invoice.id) return Response.json({ data: current });
    if (url.pathname === `/api/billing/invoices/${invoice.id}/record-stripe-refund` && init?.method === 'POST') {
      bodies.push(JSON.parse(String(init.body)));
      if (refusal) return Response.json({ error: { code: 'conflict', message: 'Refused', details: { reason: [refusal] } } }, { status: 409 });
      current = recorded;
      return Response.json({ data: recorded.invoice });
    }
    if (url.pathname.endsWith('/payment-methods')) return Response.json({ data: [], pagination: { limit: 25, offset: 0, total: 0 } });
    return Response.json({}, { status: 503 });
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={client} access={{ record: true, refund, links: true }}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
  return bodies;
}

it('is offered only to staff who can refund, on an invoice with something left to refund in Stripe', async () => {
  for (const [refund, shown] of [[false, left], [true, nothingLeft]] as const) {
    start(refund, shown);
    await screen.findByRole('heading', { name: 'Invoice items' });
    expect(screen.queryByRole('button', { name: button })).toBeNull();
    cleanup();
  }
  start(true);
  expect(await screen.findByRole('button', { name: button })).toBeDefined();
});

it('names the amount, records exactly it, and shows the refund as recorded by staff', async () => {
  const bodies = start(true);
  fireEvent.click(await screen.findByRole('button', { name: button }));
  const form = (await screen.findByText(/shows that \$50\.00 was refunded for this invoice/)).closest('form')!;
  // The invoice's own total isn't the amount being confirmed.
  expect(form.textContent).not.toContain('$80.00');
  expect(bodies).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: /^Record \S+ refund$/ }));
  await screen.findByText('The refund made in Stripe is recorded.');
  expect(bodies).toEqual([{ amountCents: 5000, currency: 'USD' }]);
  await screen.findByText('Recorded by staff as already refunded in Stripe');
  expect(screen.queryByRole('button', { name: button })).toBeNull();
});

it('says that Stripe shows another amount for a payment it took in another currency', async () => {
  start(true, { ...left, payments: [{ ...payment, refundInStripeOnly: true }] });
  fireEvent.click(await screen.findByRole('button', { name: button }));
  await screen.findByText(/Stripe took it in another currency, so the amount there isn't the \$50\.00 recorded here/);
  expect(screen.queryByText(/shows that \$50\.00 was refunded/)).toBeNull();
});

it('keeps the form open with the reason when the amount has changed', async () => {
  start(true, left, 'stripe_refund_changed');
  fireEvent.click(await screen.findByRole('button', { name: button }));
  fireEvent.click(await screen.findByRole('button', { name: /^Record \S+ refund$/ }));
  expect((await screen.findByRole('alert')).textContent).toContain('The amount left to refund has changed, so nothing was recorded.');
});
