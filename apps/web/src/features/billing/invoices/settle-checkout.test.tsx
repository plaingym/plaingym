// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CheckoutPayment, Invoice, InvoiceDetail, ShellBootstrap } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../../app/context.js';
import { createShellServices } from '../../../app/services.js';
import { createInvoiceClient } from './api.js';
import { InvoiceDetails, type InvoiceAccess } from './detail.js';

afterEach(cleanup);
const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const createdAt = '2026-10-25T12:00:00Z', gymId = id(1), home = id(2);
const invoice: Invoice = { id: id(3), createdAt, householdId: home, kind: 'one_off', status: 'open', number: 42,
  dueOn: '2026-10-25', periodStartsOn: null, periodEndsOn: null, amountCents: 10000, currency: 'USD', paidAt: null, needsReview: false,
  disputeId: null, disputeStatus: null };
const settled: InvoiceDetail = { invoice, payments: [], refunds: [], lineItems: [], debitFlagged: false, debitMismatch: false };
const waiting: InvoiceDetail = { ...settled, checkoutReview: { paymentIntentId: 'pi_3Q0refused', mismatch: 'currency', reportedAmountCents: 9200, reportedCurrency: 'EUR', reportedAt: createdAt } };
const payment: CheckoutPayment = { paymentIntentId: 'pi_3Q0refused', mismatch: 'currency', status: 'succeeded', amountCents: 9200, currency: 'EUR',
  stripeCustomerId: 'cus_payer', householdCustomerId: 'cus_payer', refunded: false, canRecord: true, canRelease: true };
const admin: InvoiceAccess = { record: true, refund: true, links: true, settleDebit: false }, frontDesk: InvoiceAccess = { record: true, refund: false, links: true };
const path = `/api/billing/invoices/${invoice.id}/settle-checkout`;
const refusal = (reason: string, status = 409) => Response.json({ error: { code: status === 503 ? 'unavailable' : 'conflict',
  message: 'Refused', details: { reason: [reason] } } }, { status });
const bootstrap: ShellBootstrap = { gym: { id: gymId, name: 'Gym', timezone: 'UTC', currency: 'USD', enabledModules: [] },
  session: { userId: id(10), displayName: 'Admin', roles: ['admin'], member: false }, login: { password: true, magicLink: false } };
type Body = { confirm?: { action: 'record' | 'release' } };

/** `answer` replies to each settle-checkout request; by default a check shows `payment` and a confirm settles it. */
function start(access: InvoiceAccess = admin, answer?: (body: Body) => Response | undefined, shown: InvoiceDetail = waiting) {
  const bodies: Body[] = [];
  let current = shown;
  const client = createInvoiceClient(async (input, init) => {
    const url = new URL(String(input), 'http://gym.test');
    if (url.pathname === '/api/billing/invoices/' + invoice.id) return Response.json({ data: current });
    if (url.pathname === path && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Body;
      bodies.push(body);
      const after: Invoice = body.confirm?.action === 'record' ? { ...invoice, status: 'paid', paidAt: createdAt } : invoice;
      const response = answer?.(body) ?? Response.json({ data: { payment, invoice: body.confirm ? after : null } });
      if (response.ok && body.confirm) current = { ...settled, invoice: after };
      return response;
    }
    if (url.pathname.endsWith('/payment-methods')) return Response.json({ data: [], pagination: { limit: 25, offset: 0, total: 0 } });
    if (url.pathname === '/api/households/' + home) return Response.json({ data: { id: home, name: 'Rivera household', email: null, phone: null,
      sms: { phoneValid: false, phoneE164: null, notices: null }, address: {}, pinSet: false, revision: 1, createdAt } });
    return Response.json({}, { status: 503 });
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={client} access={access}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
  return bodies;
}
const check = 'Check with Stripe', record = /It paid this invoice/, release = /It didn't pay this invoice/;
const open = async () => fireEvent.click(await screen.findByRole('button', { name: check }));
const radio = (name: RegExp) => screen.getByRole<HTMLInputElement>('radio', { name });
/** The form's button, whatever the choice names it. */
const submit = () => radio(record).closest('form')!.querySelector<HTMLButtonElement>('button[type="submit"], button:not([type])')!;

it('names the payment, offers no other way to collect, and lets only staff who may refund settle it', async () => {
  start();
  expect((await screen.findByText(/A payer completed an online payment of €92\.00 for this invoice/)).textContent)
    .toContain('It was made in another currency than the invoice.');
  expect(screen.getByText(/can't be charged, voided or paid another way/)).toBeDefined();
  for (const name of [/Charge/, /Void/, /Record cash/, /pay link/i]) expect(screen.queryByRole('button', { name })).toBeNull();
  cleanup();
  start(frontDesk);
  expect(await screen.findByText('Ask an owner or admin to settle it.')).toBeDefined();
  expect(screen.queryByRole('button', { name: check })).toBeNull();
  cleanup();
  start(admin, undefined, settled);
  await screen.findByRole('heading', { name: 'Invoice items' });
  expect(screen.queryByRole('button', { name: check })).toBeNull();
});

it.each([
  ['record', record, 'Record $100.00 as paid', /The payment is recorded and the invoice is paid\..*now in the household's payment methods/],
  ['release', release, 'Let go of the payment', /Billing let go of the payment/],
] as const)('settles the payment shown: %s', async (action, choice, label, message) => {
  const bodies = start();
  await open();
  expect(await screen.findByText('pi_3Q0refused')).toBeDefined();
  expect(screen.getByText(/any later refund must be made in the Stripe Dashboard/)).toBeDefined();
  expect(submit().disabled).toBe(true);
  expect(bodies).toEqual([{}]);
  fireEvent.click(radio(choice));
  fireEvent.click(screen.getByRole('button', { name: label }));
  expect(await screen.findByText(message)).toBeDefined();
  expect(bodies).toEqual([{}, { confirm: { paymentIntentId: 'pi_3Q0refused', action } }]);
  await waitFor(() => expect(screen.queryByRole('button', { name: check })).toBeNull());
});

it.each([
  ['no Stripe customer', 'cus_payer', null, /with Stripe customer cus_payer, and this household has none.*people import.*Import cards from Stripe/],
  ['another Stripe customer', 'cus_payer', 'cus_home', /with Stripe customer cus_payer, not this household's own.*Update card link/],
  ['a payment without a customer', null, 'cus_home', 'The payment is recorded and the invoice is paid.'],
] as const)('says where a card saved while paying is, for a household with %s', async (_name, stripeCustomerId, householdCustomerId, message) => {
  const shown = { ...payment, stripeCustomerId, householdCustomerId };
  start(admin, body => Response.json({ data: { payment: shown, invoice: body.confirm ? { ...invoice, status: 'paid', paidAt: createdAt } : null } }));
  await open();
  await screen.findByText('pi_3Q0refused');
  fireEvent.click(radio(record));
  fireEvent.click(screen.getByRole('button', { name: 'Record $100.00 as paid' }));
  expect(await screen.findByText(message)).toBeDefined();
});

it('offers only the ways the server accepts, with the reason beside them', async () => {
  start(admin, () => Response.json({ data: { payment: { ...payment, refunded: true, canRecord: false }, invoice: null } }));
  await open();
  expect(await screen.findByText('Paid, then refunded in full or in part')).toBeDefined();
  expect(radio(record).disabled).toBe(true); expect(radio(release).disabled).toBe(false);
  expect(screen.getByText('Not possible for this payment or invoice.')).toBeDefined();
  cleanup();
  start(admin, () => Response.json({ data: { payment: { ...payment, status: 'processing', canRecord: false, canRelease: false }, invoice: null } }));
  await open();
  expect(await screen.findByText('Processing. Settle it once Stripe has finished.')).toBeDefined();
  expect(radio(release).disabled).toBe(true); expect(submit().disabled).toBe(true);
});

it('names both customers only when they are what differs', async () => {
  start(); await open(); await screen.findByText('pi_3Q0refused');
  expect(screen.queryByText('cus_payer')).toBeNull();
  cleanup();
  start(admin, () => Response.json({ data: { payment: { ...payment, mismatch: 'customer', householdCustomerId: 'cus_home' }, invoice: null } }));
  await open();
  expect(await screen.findByText('cus_payer')).toBeDefined(); expect(screen.getByText('cus_home')).toBeDefined();
});

it('shows why the check failed, and offers nothing to confirm', async () => {
  const bodies = start(admin, () => refusal('payments_unavailable', 503));
  await open();
  const failed = await screen.findByRole('alert');
  expect(failed.textContent).toContain("Stripe's payment couldn't be shown");
  expect(screen.queryByRole('radio')).toBeNull();
  expect(bodies).toEqual([{}]);
});

it('reads Stripe again after a refused confirm, and asks for the choice again', async () => {
  const bodies = start(admin, body => body.confirm ? refusal('checkout_review_changed') : undefined);
  await open();
  await screen.findByText('pi_3Q0refused');
  fireEvent.click(radio(release));
  fireEvent.click(screen.getByRole('button', { name: 'Let go of the payment' }));
  expect((await screen.findByRole('alert')).textContent).toContain('This payment changed since it was shown, so nothing was settled.');
  await waitFor(() => expect(bodies).toHaveLength(3));
  expect(bodies[2]).toEqual({});
  await waitFor(() => expect(radio(release).checked).toBe(false));
  expect(submit().disabled).toBe(true);
});

it('refunds no more than Stripe took, and leaves another currency to the Stripe Dashboard', async () => {
  const paid = { ...invoice, status: 'paid' as const, paidAt: createdAt };
  const row = { id: id(5), createdAt, invoiceId: invoice.id, method: 'card' as const, amountCents: 10000, currency: 'USD' as const, reference: null, paidAt: createdAt };
  start(admin, undefined, { ...settled, invoice: paid, payments: [{ ...row, notChargedCents: 1000 }] });
  fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
  const amount = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Amount' });
  expect(amount.value).toBe('90.00');
  expect(within(amount.closest('form')!).getByText(/\$10\.00/)).toBeDefined();
  cleanup();
  start(admin, undefined, { ...settled, invoice: paid, payments: [{ ...row, refundInStripeOnly: true }] });
  expect(await screen.findByText(/Stripe Dashboard/)).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Refund' })).toBeNull();
});
