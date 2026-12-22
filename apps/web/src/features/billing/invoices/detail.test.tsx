// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Invoice, InvoiceDetail, MaskedPaymentMethod, ShellBootstrap } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../../app/context.js';
import { createShellServices } from '../../../app/services.js';
import { createInvoiceClient } from './api.js';
import { InvoiceDetails } from './detail.js';

afterEach(cleanup);
/** An invoice action's button, named for its result. */
const submitAction = /^(Record \S+ payment|Charge \S+|Record \S+ refund|Send pay link|Show pay link|Void invoice|Refund payment|Release review hold|Stop waiting|Record debit|Resend receipt)$/;
const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const createdAt = '2026-10-25T12:00:00Z', gymId = id(1), home = id(2);
const invoice: Invoice = { id: id(3), createdAt, householdId: home, kind: 'one_off', status: 'open', number: 42,
  dueOn: '2026-10-25', periodStartsOn: null, periodEndsOn: null, amountCents: 2500, currency: 'USD', paidAt: null, needsReview: false, disputeId: null, disputeStatus: null };
const card: MaskedPaymentMethod = { id: id(5), createdAt, householdId: home, type: 'card', bankName: null, brand: 'Visa', last4: '4242', expiryMonth: 12, expiryYear: 2030, isDefault: false, revokedAt: null };
const detail: InvoiceDetail = { invoice, payments: [], refunds: [], lineItems: [{ id: id(7), createdAt, householdId: home, invoiceId: invoice.id, kind: 'charge',
  description: 'Drop-in', membershipId: null, chargeTypeId: null, planId: null, billedUnitAmountCents: null, billedDiscount: null,
  amountCents: 2500, currency: 'USD', quantity: 1, taxRateId: null, taxRateMillionths: null, taxInclusive: null }] };
const page = (data: unknown[]) => ({ data, pagination: { limit: 25, offset: 0, total: data.length } });
const fetcher = vi.fn(async (path: string | URL | Request) => {
  const url = new URL(String(path), 'http://gym.test');
  if (url.pathname === '/api/billing/invoices/' + invoice.id) return Response.json({ data: detail });
  if (url.pathname.endsWith('/payment-methods')) return Response.json(page([card]));
  if (url.pathname === '/api/households/' + home) return Response.json({ data: { id: home, name: 'Rivera household', email: null, phone: null,
    sms: { phoneValid: false, phoneE164: null, notices: null }, address: {}, pinSet: false, revision: 1, createdAt } });
  if (url.pathname === '/api/members') return Response.json(page([]));
  return Response.json({}, { status: 503 });
});
const bootstrap: ShellBootstrap = { gym: { id: gymId, name: 'Gym', timezone: 'America/Vancouver', currency: 'USD', enabledModules: [] },
  session: { userId: id(10), displayName: 'Test User', roles: ['front_desk'], member: false }, login: { password: true, magicLink: false } };
function start(cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })) {
  render(<QueryClientProvider client={cache}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={createInvoiceClient(fetcher)} access={{ record: true, refund: false, links: true }}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
}

it('keeps the invoice on screen when a background read of it fails', async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  start(cache);
  const items = await screen.findByRole('heading', { name: 'Invoice items' });
  const queryKey = ['billing', gymId, 'invoice', invoice.id];
  await act(() => cache.fetchQuery({ queryKey, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
  // The query cache tells the screen about the failure on the next timer turn.
  await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
  expect(cache.getQueryState(queryKey)?.status).toBe('error');
  expect(cache.getQueryData(queryKey)).toBeDefined();
  expect(screen.getByRole('heading', { name: 'Invoice items' })).toBe(items);
  expect(screen.queryByText('Something went wrong. Please try again.')).toBeNull();
});

it('hides the invoice sections while a card confirmation is open, and brings them back', async () => {
  start();
  fireEvent.click(await screen.findByRole('button', { name: 'Remove payment method' }));
  await screen.findByRole('button', { name: 'Back to payment methods' });
  expect(screen.queryByRole('button', { name: 'Record cash or check' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Charge saved payment method' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Invoice items' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Back to payment methods' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Record cash or check' })).toBeDefined());
  expect(screen.getByRole('button', { name: 'Charge saved payment method' })).toBeDefined();
  expect(screen.getByRole('heading', { name: 'Invoice items' })).toBeDefined();
});

it('leaves no card confirmation open after an invoice action closes', async () => {
  start();
  fireEvent.click(await screen.findByRole('button', { name: 'Record cash or check' }));
  await screen.findByRole('button', { name: 'Back to invoice' });
  expect(screen.queryByRole('button', { name: 'Remove payment method' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Back to invoice' }));
  await screen.findByRole('button', { name: 'Remove payment method' });
  expect(screen.queryByRole('button', { name: 'Back to payment methods' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Record cash or check' })).toBeDefined();
});

it('shows the specific send refusal reason instead of Stripe is unavailable when a pay link send fails', async () => {
  const sendClient = createInvoiceClient(async (path, init) => {
    const url = new URL(String(path), 'http://gym.test');
    if (url.pathname === '/api/links/send' && init?.method === 'POST') {
      return Response.json({ error: { code: 'unavailable', message: 'Signed link email was not delivered', details: { reason: ['email_disabled'] } } }, { status: 503 });
    }
    return fetcher(path);
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={sendClient} access={{ record: true, refund: false, links: true }}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Send or share pay link' }));
  fireEvent.click(await screen.findByRole('button', { name: submitAction }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain("Member email is turned off for this gym, so the link wasn't emailed.");
  expect(alert.textContent).not.toContain('Stripe is unavailable');
});

it('shows the save error instead of delivery failed when /api/links/send answers 409 conflict', async () => {
  const sendClient = createInvoiceClient(async (path, init) => {
    const url = new URL(String(path), 'http://gym.test');
    if (url.pathname === '/api/links/send' && init?.method === 'POST') {
      return Response.json({ error: { code: 'conflict', message: 'Invoice cannot be paid' } }, { status: 409 });
    }
    return fetcher(path);
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={sendClient} access={{ record: true, refund: false, links: true }}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Send or share pay link' }));
  fireEvent.click(await screen.findByRole('button', { name: submitAction }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Could not save. Reload the invoice and check for a pending payment before trying again.');
  expect(alert.textContent).not.toContain("The link couldn't be delivered");
});

it.each([
  ['not_payable', 'Invoice cannot be paid', 'This invoice is no longer available for collection. Reload it to see its status.'],
  ['zero_invoice', 'No payment is needed', 'No payment is needed for this invoice.'],
] as const)('shows the specific error when /api/links/send answers 409 %s', async (reason, message, expected) => {
  const sendClient = createInvoiceClient(async (path, init) => {
    const url = new URL(String(path), 'http://gym.test');
    if (url.pathname === '/api/links/send' && init?.method === 'POST') {
      return Response.json({ error: { code: 'conflict', message, details: { reason: [reason] } } }, { status: 409 });
    }
    return fetcher(path);
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={sendClient} access={{ record: true, refund: false, links: true }}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button', { name: 'Send or share pay link' }));
  fireEvent.click(await screen.findByRole('button', { name: submitAction }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain(expected);
  expect(alert.textContent).not.toContain('Could not save. Reload the invoice and check for a pending payment before trying again.');
});

const paid: InvoiceDetail = { ...detail, invoice: { ...invoice, status: 'paid', paidAt: createdAt },
  payments: [{ id: id(4), createdAt, invoiceId: invoice.id, amountCents: 2500, currency: 'USD', method: 'card', reference: null, paidAt: createdAt }] };
const summaryHeading = () => screen.getByRole('heading', { name: 'Rivera household' });
/** The message above the invoice that holds this text; the same words can appear elsewhere, as in a status badge. */
const message = (words: string) => screen.getAllByText(words).map(element => element.closest('[data-variant]')).find(Boolean);
/** The focus moves in an effect, which can run just after the page shows the result of an action. */
const focusMovesTo = (element: () => unknown) => waitFor(() => expect(document.activeElement).toBe(element()));
function startRefund(answer: () => Response, initial: InvoiceDetail = paid) {
  let shown = initial;
  const bodies: unknown[] = [];
  const refundClient = createInvoiceClient(async (path, init) => {
    const url = new URL(String(path), 'http://gym.test');
    if (url.pathname === '/api/billing/invoices/' + invoice.id) return Response.json({ data: shown });
    if (url.pathname === `/api/billing/payments/${id(4)}/refunds` && init?.method === 'POST') {
      bodies.push(JSON.parse(String(init.body)));
      const response = answer();
      if (response.ok) {
        const refund = ((await response.clone().json()) as { data: InvoiceDetail['refunds'][number] }).data;
        shown = { ...initial, invoice: { ...initial.invoice, status: refund.status === 'succeeded' ? 'refunded' : 'paid' },
          refunds: [{ ...refund }] };
      }
      return response;
    }
    return fetcher(path);
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={refundClient} access={{ record: true, refund: true, links: true }}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
  return bodies;
}
const failedText = "The refund didn't go through. Nothing was returned to the member.";
const pendingText = 'The refund is processing. It shows as pending until Stripe confirms it.';

it.each([
  ['failed', failedText, 'alert'],
  ['canceled', failedText, 'alert'],
  ['pending', pendingText, 'status'],
  ['succeeded', null, null],
] as const)('says what a %s refund came to once its dialog closes', async (status, expected, role) => {
  startRefund(() => Response.json({ data: { id: id(6), createdAt, paymentId: id(4), amountCents: 2500, currency: 'USD', status, reason: null,
    resolvedAt: status === 'pending' ? null : createdAt } }));
  const refund = await screen.findByRole('button', { name: 'Refund' });
  refund.focus(); fireEvent.click(refund);
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Back to invoice' })).toBeNull());
  if (expected) {
    const shown = screen.getByText(expected).closest(`[role="${role}"]`);
    expect(shown?.getAttribute('data-variant')).toBe(role === 'alert' ? 'error' : 'info');
    // The focus doesn't return to the refund button, which would scroll a phone past the message.
    await focusMovesTo(() => shown);
  } else {
    // The whole payment is refunded, so its Refund button is gone, and there is no message.
    expect(screen.queryByRole('button', { name: 'Refund' })).toBeNull();
    await focusMovesTo(summaryHeading);
  }
  for (const other of [failedText, pendingText]) if (other !== expected) expect(screen.queryByText(other)).toBeNull();
});

function startCharge(status: 'succeeded' | 'failed' | 'requires_action' | 'pending', after?: { invoice: InvoiceDetail; cards: MaskedPaymentMethod[] }) {
  // Charging needs an active default card.
  let shown = detail, cards: MaskedPaymentMethod[] = [{ ...card, isDefault: true }];
  const left = after ?? { cards, invoice: status === 'succeeded' ? { ...paid, payments: [{ ...paid.payments[0]!, id: id(9) }] }
    : status === 'pending' ? { ...detail, invoice: { ...invoice, status: 'processing' as const } } : detail };
  const chargeClient = createInvoiceClient(async (path, init) => {
    const url = new URL(String(path), 'http://gym.test');
    if (url.pathname === '/api/billing/invoices/' + invoice.id) return Response.json({ data: shown });
    if (url.pathname === `/api/billing/invoices/${invoice.id}/charge` && init?.method === 'POST') {
      ({ invoice: shown, cards } = left);
      return Response.json({ data: { id: id(8), createdAt, invoiceId: invoice.id, attemptNumber: 1, amountCents: 2500, currency: 'USD',
        status, declineCode: null, resolvedAt: status === 'pending' ? null : createdAt } });
    }
    if (url.pathname.endsWith('/payment-methods')) return Response.json(page(cards));
    return fetcher(path);
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={chargeClient} access={{ record: true, refund: false, links: true }}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
}

it.each([
  ['failed', 'The charge failed. The invoice stays open; choose another payment method.', 'alert'],
  ['requires_action', 'The card needs the payer’s authentication. Send a pay link.', 'status'],
  ['pending', 'The payment is still being resolved. A card payment usually settles within minutes; a bank debit can take a few business days.', 'status'],
  ['succeeded', 'Paid', null],
] as const)('puts the focus where a %s charge leaves the staff member', async (status, expected, role) => {
  startCharge(status);
  // The charge button stays disabled until the saved cards load.
  const charge = await screen.findByRole<HTMLButtonElement>('button', { name: 'Charge saved payment method' });
  await waitFor(() => expect(charge.disabled).toBe(false));
  charge.focus(); fireEvent.click(charge);
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Back to invoice' })).toBeNull());
  const shown = message(expected);
  expect(shown?.getAttribute('role')).toBe(role ?? 'status');
  await focusMovesTo(() => shown);
  // A paid or processing invoice offers no charge any more.
  if (status === 'succeeded' || status === 'pending') expect(screen.queryByRole('button', { name: 'Charge saved payment method' })).toBeNull();
});

it('puts the focus on the success message when a charge leaves its button disabled', async () => {
  startCharge('succeeded', { invoice: detail, cards: [] });
  const charge = await screen.findByRole<HTMLButtonElement>('button', { name: 'Charge saved payment method' });
  await waitFor(() => expect(charge.disabled).toBe(false));
  charge.focus(); fireEvent.click(charge);
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Back to invoice' })).toBeNull());
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Charge saved payment method' }).disabled).toBe(true);
  await focusMovesTo(() => message('Paid'));
});
it('shows the invoice, its amount and what a charge does before its button names the amount', async () => {
  startCharge('succeeded');
  const charge = await screen.findByRole<HTMLButtonElement>('button', { name: 'Charge saved payment method' });
  await waitFor(() => expect(charge.disabled).toBe(false));
  fireEvent.click(charge);
  const view = screen.getByRole('region', { name: 'Charge saved payment method' });
  expect(within(view).getByText('Invoice #42 · $25.00')).toBeDefined();
  expect(within(view).getByText('Charges $25.00 to the household’s default saved payment method now.')).toBeDefined();
  const buttons = within(view).getAllByRole('button');
  expect(buttons.indexOf(within(view).getByRole('button', { name: 'Charge $25.00' })))
    .toBeLessThan(buttons.indexOf(within(view).getByRole('button', { name: 'Back to invoice' })));
});

/** An open invoice whose cash payment, receipt and void leave it as the server would. */
function startActions({ initial = detail, whileSaving }: { initial?: InvoiceDetail; whileSaving?: () => void } = {}) {
  let shown = initial;
  const actionClient = createInvoiceClient(async (path, init) => {
    const url = new URL(String(path), 'http://gym.test');
    const base = '/api/billing/invoices/' + invoice.id;
    if (url.pathname === base) return Response.json({ data: shown });
    if (init?.method === 'POST') whileSaving?.();
    if (url.pathname === base + '/payments' && init?.method === 'POST') {
      const payment = { ...paid.payments[0]!, method: 'cash' as const };
      shown = { ...paid, payments: [payment] };
      return Response.json({ data: payment }, { status: 201 });
    }
    if (url.pathname === base + '/void' && init?.method === 'POST') {
      shown = { ...detail, invoice: { ...invoice, status: 'void' } };
      return Response.json({ data: shown.invoice });
    }
    if (url.pathname === base + '/receipt' && init?.method === 'POST') return Response.json({ data: { queued: true } });
    return fetcher(path);
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <button type="button">Elsewhere</button>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={actionClient} access={{ record: true, refund: true, links: true }}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
}
/** An invoice whose cash payment, refund, charge or receipt resend is answered, after which reads of the invoice fail until `readsWork`. */
function startUnread(initial: InvoiceDetail, { refund = 'succeeded' }: { refund?: 'succeeded' | 'failed' } = {}) {
  let shown = initial, failing = false;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const unreadClient = createInvoiceClient(async (path, init) => {
    const url = new URL(String(path), 'http://gym.test');
    const base = '/api/billing/invoices/' + invoice.id;
    if (url.pathname === base) return failing ? Response.json({}, { status: 503 }) : Response.json({ data: shown });
    if (url.pathname === base + '/payments' && init?.method === 'POST') {
      const payment = { ...paid.payments[0]!, method: 'cash' as const };
      shown = { ...paid, payments: [payment] };
      failing = true;
      return Response.json({ data: payment }, { status: 201 });
    }
    if (url.pathname === `/api/billing/payments/${id(4)}/refunds` && init?.method === 'POST') {
      const made: InvoiceDetail['refunds'][number] = { id: id(6), createdAt, paymentId: id(4), amountCents: 1000, currency: 'USD',
        status: refund, reason: null, resolvedAt: createdAt };
      if (refund === 'succeeded') shown = { ...paid, refunds: [made] };
      failing = true;
      return Response.json({ data: made });
    }
    if (url.pathname === base + '/charge' && init?.method === 'POST') {
      failing = true;
      return Response.json({ data: { id: id(8), createdAt, invoiceId: invoice.id, attemptNumber: 1, amountCents: 2500, currency: 'USD',
        status: 'failed', declineCode: null, resolvedAt: createdAt } });
    }
    if (url.pathname === base + '/receipt' && init?.method === 'POST') {
      failing = true;
      return Response.json({ data: { queued: true } });
    }
    // A charge needs a default card.
    if (url.pathname.endsWith('/payment-methods')) return Response.json(page([{ ...card, isDefault: true }]));
    return fetcher(path);
  });
  render(<QueryClientProvider client={cache}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <button type="button">Elsewhere</button>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={unreadClient} access={{ record: true, refund: true, links: true }}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
  return { cache, readsWork: () => { failing = false; } };
}
/** `clickOnly` clicks as Safari and Firefox on macOS do, without focusing the button. */
async function confirmAction(name: string, fill?: () => void, clickOnly = false) {
  const opener = await screen.findByRole('button', { name });
  if (clickOnly) expect(document.activeElement).toBe(document.body); else opener.focus();
  fireEvent.click(opener);
  fill?.();
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Back to invoice' })).toBeNull());
}

const unreadTitle = "Saved, but this invoice couldn't be loaded again";
const unreadRetry = () => within(screen.getByText(unreadTitle).closest('[role="alert"]') as HTMLElement).getByRole('button', { name: 'Try again' });
it("says a cash payment was saved when the invoice can't be read again, and offers no action on it until it can", async () => {
  const { cache, readsWork } = startUnread(detail);
  await confirmAction('Record cash or check');
  await screen.findByText(unreadTitle);
  expect(screen.getByText('It may not show this change yet, so its actions are hidden until it loads.')).toBeTruthy();
  for (const name of ['Record cash or check', 'Charge saved payment method', 'Void invoice', 'Send or share pay link', 'Refund'])
    expect(screen.queryByRole('button', { name })).toBeNull();
  expect(screen.getByRole('heading', { name: 'Invoice items' })).toBeTruthy();
  readsWork();
  fireEvent.click(unreadRetry());
  await waitFor(() => expect(screen.queryByText(unreadTitle)).toBeNull());
  await screen.findByRole('button', { name: 'Refund' });
  expect(screen.getByRole('button', { name: 'Resend receipt' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Record cash or check' })).toBeNull();
  // A later background read that fails, with no action before it, shows no message.
  await act(() => cache.fetchQuery({ queryKey: ['billing', gymId, 'invoice', invoice.id], queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
  await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
  expect(screen.queryByText(unreadTitle)).toBeNull();
  expect(screen.getByRole('button', { name: 'Refund' })).toBeTruthy();
});

it("says a partial refund was saved when the invoice can't be read again, and offers no refund until it can", async () => {
  const { readsWork } = startUnread(paid);
  fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Amount' }), { target: { value: '10.00' } });
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Back to invoice' })).toBeNull());
  expect(screen.getByText(unreadTitle)).toBeTruthy();
  for (const name of ['Refund', 'View receipt', 'Resend receipt']) expect(screen.queryByRole('button', { name })).toBeNull();
  expect(screen.queryByLabelText('Refunds')).toBeNull();
  readsWork();
  fireEvent.click(unreadRetry());
  await waitFor(() => expect(screen.queryByText(unreadTitle)).toBeNull());
  expect(screen.getByLabelText('Refunds').textContent).toContain('$10.00');
  expect(screen.getByRole('button', { name: 'Refund' })).toBeTruthy();
});

const attemptTitle = "This invoice couldn't be loaded again";
const attemptRetry = () => within(screen.getByText(attemptTitle).closest('[role="alert"]') as HTMLElement).getByRole('button', { name: 'Try again' });
it("says the invoice couldn't be loaded again, not that it was saved, after a declined charge whose read fails", async () => {
  const { readsWork } = startUnread(detail);
  const charge = await screen.findByRole<HTMLButtonElement>('button', { name: 'Charge saved payment method' });
  await waitFor(() => expect(charge.disabled).toBe(false));
  fireEvent.click(charge);
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Back to invoice' })).toBeNull());
  await screen.findByText(attemptTitle);
  expect(screen.getByText('It may not show this attempt yet, so its actions are hidden until it loads.')).toBeTruthy();
  expect(screen.getByText('The charge failed. The invoice stays open; choose another payment method.')).toBeTruthy();
  expect(screen.queryByText(unreadTitle)).toBeNull();
  for (const name of ['Record cash or check', 'Charge saved payment method', 'Void invoice', 'Send or share pay link'])
    expect(screen.queryByRole('button', { name })).toBeNull();
  readsWork();
  fireEvent.click(attemptRetry());
  await waitFor(() => expect(screen.queryByText(attemptTitle)).toBeNull());
  await screen.findByRole('button', { name: 'Record cash or check' });
});

it("says the invoice couldn't be loaded again, not that it was saved, after a failed refund whose read fails", async () => {
  const { readsWork } = startUnread(paid, { refund: 'failed' });
  fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Amount' }), { target: { value: '10.00' } });
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Back to invoice' })).toBeNull());
  await screen.findByText(attemptTitle);
  expect(screen.getByText("The refund didn't go through. Nothing was returned to the member.")).toBeTruthy();
  expect(screen.queryByText(unreadTitle)).toBeNull();
  for (const name of ['Refund', 'View receipt', 'Resend receipt']) expect(screen.queryByRole('button', { name })).toBeNull();
  readsWork();
  fireEvent.click(attemptRetry());
  await waitFor(() => expect(screen.queryByText(attemptTitle)).toBeNull());
  await screen.findByRole('button', { name: 'Refund' });
});

it("keeps the invoice's actions after a receipt resend whose read fails", async () => {
  startUnread(paid);
  await confirmAction('Resend receipt');
  await screen.findByText('Receipt queued for delivery.');
  expect(screen.queryByText(unreadTitle)).toBeNull();
  expect(screen.queryByText(attemptTitle)).toBeNull();
  expect(screen.getByRole('button', { name: 'Refund' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Resend receipt' })).toBeTruthy();
});

it('shows no saved-but-unread message when the invoice is read again after a cash payment', async () => {
  startActions();
  await confirmAction('Record cash or check');
  await screen.findByRole('button', { name: 'Refund' });
  expect(screen.queryByText(unreadTitle)).toBeNull();
});

it.each([
  ['Record cash or check', 'Record $25.00 payment', 'Records $25.00 paid in cash or by check, and marks the invoice paid.', 'default'],
  ['Void invoice', 'Void invoice', 'The household will no longer owe $25.00.', 'destructive'],
  ['Release review hold', 'Release review hold', 'This invoice can be collected again.', 'default'],
] as const)('shows the invoice, its amount and what %s does before its button names the result', async (opener, button, effect, tone) => {
  startActions({ initial: { ...detail, invoice: { ...invoice, needsReview: true } } });
  fireEvent.click(await screen.findByRole('button', { name: opener }));
  const view = screen.getByRole('region', { name: opener });
  expect(within(view).getByText('Invoice #42 · $25.00')).toBeDefined();
  expect(within(view).getByText(effect, { exact: false })).toBeDefined();
  const submit = within(view).getByRole('button', { name: button });
  expect(submit.className.includes('bg-destructive')).toBe(tone === 'destructive');
  // The way back sits after the action's button, at the end of the form.
  const buttons = within(view).getAllByRole('button');
  expect(buttons.indexOf(submit)).toBeLessThan(buttons.indexOf(within(view).getByRole('button', { name: 'Back to invoice' })));
});
it('sets the void action apart from the invoice\'s other actions', async () => {
  startActions();
  const voidButton = await screen.findByRole('button', { name: 'Void invoice' });
  expect(voidButton.parentElement?.contains(screen.getByRole('button', { name: 'Record cash or check' }))).toBe(false);
});

it('puts the focus on the invoice heading after a cash payment removes its button', async () => {
  startActions();
  await confirmAction('Record cash or check');
  expect(screen.queryByRole('button', { name: 'Record cash or check' })).toBeNull();
  await focusMovesTo(summaryHeading);
});

it('puts the focus on the success message after a void removes its button', async () => {
  startActions();
  await confirmAction('Void invoice', () => fireEvent.change(screen.getByRole('textbox', { name: 'Reason (kept in the audit log)' }), { target: { value: 'Entered twice' } }));
  expect(screen.queryByRole('button', { name: 'Void invoice' })).toBeNull();
  await focusMovesTo(() => message('Invoice voided. No payment is owed on this invoice.'));
});

it('puts the focus on the success message of an action clicked without focusing its button first', async () => {
  startActions();
  await confirmAction('Void invoice', () => fireEvent.change(screen.getByRole('textbox', { name: 'Reason (kept in the audit log)' }), { target: { value: 'Entered twice' } }), true);
  expect(screen.queryByRole('button', { name: 'Void invoice' })).toBeNull();
  await focusMovesTo(() => message('Invoice voided. No payment is owed on this invoice.'));
});

it('returns the focus to a button clicked without focusing it first, when it stays after the action', async () => {
  startActions({ initial: paid });
  await confirmAction('Resend receipt', undefined, true);
  expect(screen.getByText('Receipt queued for delivery.')).toBeDefined();
  await focusMovesTo(() => screen.getByRole('button', { name: 'Resend receipt' }));
});

it('returns the focus to a button clicked without focusing it first, when the view is left without an action', async () => {
  startActions();
  const opener = await screen.findByRole('button', { name: 'Record cash or check' });
  expect(document.activeElement).toBe(document.body);
  fireEvent.click(opener);
  fireEvent.click(screen.getByRole('button', { name: 'Back to invoice' }));
  await focusMovesTo(() => screen.getByRole('button', { name: 'Record cash or check' }));
});

it('returns the focus to an action whose button stays after it succeeds', async () => {
  startActions({ initial: paid });
  await confirmAction('Resend receipt');
  expect(screen.getByText('Receipt queued for delivery.')).toBeDefined();
  await focusMovesTo(() => screen.getByRole('button', { name: 'Resend receipt' }));
});

it('leaves the focus where the staff member moved it while a payment was being saved', async () => {
  startActions({ whileSaving: () => screen.getByRole('button', { name: 'Elsewhere' }).focus() });
  await confirmAction('Record cash or check');
  expect(screen.queryByRole('button', { name: 'Record cash or check' })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Elsewhere' }));
});

it('returns the focus to the opener when the view is left without an action', async () => {
  startActions();
  const opener = await screen.findByRole('button', { name: 'Record cash or check' });
  opener.focus(); fireEvent.click(opener);
  fireEvent.click(screen.getByRole('button', { name: 'Back to invoice' }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Record cash or check' })));
});

it('keeps the refund dialog open with the refusal when a refund is already pending', async () => {
  startRefund(() => Response.json({ error: { code: 'conflict', message: 'Refund pending', details: { reason: ['pending_refund'] } } }, { status: 409 }));
  fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('This payment has a pending refund. Resolve it before requesting another');
  expect(screen.getByRole('button', { name: 'Back to invoice' })).toBeDefined();
  expect(screen.queryByText(failedText)).toBeNull();
});

/** An $80.00 card payment a lost dispute took `lost` of. */
const disputed = (lost: number): InvoiceDetail => ({ ...paid, invoice: { ...paid.invoice, amountCents: 8000 },
  payments: [{ ...paid.payments[0]!, amountCents: 8000, lostToDisputeCents: lost }] });
const lostRefusal = () => Response.json({ error: { code: 'conflict', message: 'Refund exceeds what a lost dispute left of the payment',
  details: { reason: ['refund_lost_to_dispute'] } } }, { status: 409 });
it('offers only what a lost dispute left of a payment, and says why a refund over it was refused', async () => {
  startRefund(lostRefusal, disputed(3000));
  fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
  expect(screen.getByText('Remaining refundable amount: $50.00')).toBeDefined();
  expect(screen.getByText(/A lost dispute took \$30\.00 of this payment/)).toBeDefined();
  const amount = screen.getByLabelText('Amount') as HTMLInputElement;
  expect(amount.value).toBe('50.00');
  fireEvent.change(amount, { target: { value: '60.00' } });
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('A lost dispute took part or all of this payment');
  expect(screen.getByRole('button', { name: 'Back to invoice' })).toBeDefined();
});
it('offers nothing of a payment a lost dispute took whole', async () => {
  startRefund(lostRefusal, disputed(8000));
  fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
  expect(screen.getByText('Remaining refundable amount: $0.00')).toBeDefined();
  expect(screen.getByText(/A lost dispute took \$80\.00 of this payment/)).toBeDefined();
});
const refunded = () => Response.json({ data: { id: id(6), createdAt, paymentId: id(4), amountCents: 2500, currency: 'USD', status: 'succeeded',
  reason: null, resolvedAt: createdAt } });
it.each([
  ['It gives back the overcharge', true],
  ['It is goodwill', false],
] as const)('asks what a refund of an overcharged payment is for before it sends one: %s', async (choice, overcharge) => {
  const bodies = startRefund(refunded, { ...paid, payments: [{ ...paid.payments[0]!, overchargedCents: 1000 }] });
  fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
  const question = within(screen.getByRole('group', { name: 'What is this refund for?' }));
  expect(question.getByText(/\$10\.00 of this payment is an overcharge/)).toBeDefined();
  // Nothing is chosen for staff, and the form isn't sent without an answer.
  expect(question.getAllByRole('radio').map(radio => (radio as HTMLInputElement).checked)).toEqual([false, false]);
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  expect(bodies).toEqual([]);
  fireEvent.click(question.getByRole('radio', { name: new RegExp('^' + choice) }));
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await waitFor(() => expect(bodies).toEqual([{ amountCents: 2500, currency: 'USD', reason: null, overcharge }]));
});
it('asks nothing about a refund of any other payment', async () => {
  const bodies = startRefund(refunded);
  fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
  expect(screen.queryByRole('radio')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await waitFor(() => expect(bodies).toEqual([{ amountCents: 2500, currency: 'USD', reason: null }]));
});
/** A $25.00 payment a lost dispute took whole, with the invoices staff made to collect it and what none collects yet. */
const reversedDetail = (leftCents: number, made: NonNullable<InvoiceDetail['collectAgain']>['invoices'] = []): InvoiceDetail => ({ ...paid,
  invoice: { ...paid.invoice, disputeId: 'dp_test', disputeStatus: 'lost', reversedCents: 2500 },
  payments: [{ ...paid.payments[0]!, lostToDisputeCents: 2500 }],
  reversals: [{ id: id(11), paymentId: id(4), amountCents: 2500, currency: 'USD', reversedAt: createdAt }],
  collectAgain: { leftCents, invoices: made } });
const madeInvoice = { id: id(12), number: 43, status: 'open' as const, amountCents: 2500 };
function startReversed(refund: boolean, answer: () => Response = () => Response.json({ data: { ...invoice, id: madeInvoice.id, number: 43 } }, { status: 201 }),
  initial = reversedDetail(2500)) {
  let shown = initial;
  const bodies: unknown[] = [];
  const client = createInvoiceClient(async (path, init) => {
    const url = new URL(String(path), 'http://gym.test'), base = '/api/billing/invoices/' + invoice.id;
    if (url.pathname === base) return Response.json({ data: shown });
    if (url.pathname === base + '/collect-again' && init?.method === 'POST') {
      bodies.push(JSON.parse(String(init.body)));
      const response = answer();
      if (response.ok) shown = reversedDetail(0, [madeInvoice]);
      return response;
    }
    return fetcher(path);
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={client} access={{ record: true, refund, links: true }}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
  return bodies;
}
it('collects reversed money again with a new invoice, for the amount the button names, and then links to it', async () => {
  const bodies = startReversed(true);
  const collect = await screen.findByRole('button', { name: 'Collect again' });
  expect(screen.getByText('Reversed')).toBeDefined();
  expect(message('Paid')).toBeUndefined();
  expect(within(screen.getByRole('list', { name: 'Lost disputes' })).getByText('Lost dispute · $25.00 taken back')).toBeDefined();
  // The reversed invoice itself is never collected again.
  for (const name of ['Record cash or check', 'Charge saved payment method', 'Send or share pay link', 'Void invoice'])
    expect(screen.queryByRole('button', { name })).toBeNull();
  collect.focus(); fireEvent.click(collect);
  expect(screen.getByText(/This adds a new invoice for \$25\.00, due today, and charges nothing yet\./)).toBeDefined();
  expect(bodies).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: 'Add $25.00 invoice' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Back to invoice' })).toBeNull());
  expect(bodies).toEqual([{ amountCents: 2500, currency: 'USD' }]);
  expect(screen.getByText('Invoice #43 is ready to collect. Nothing has been charged yet.')).toBeDefined();
  expect(screen.getByRole('link', { name: 'Invoice #43: $25.00, Open' }).getAttribute('href')).toBe('/admin/billing/invoices/' + madeInvoice.id);
  expect(screen.queryByRole('button', { name: 'Collect again' })).toBeNull();
});
it('shows front desk staff what was reversed, and who can collect it', async () => {
  startReversed(false);
  expect(await screen.findByText('Ask an owner or admin to collect it.')).toBeDefined();
  expect(screen.getByText('$25.00 can be collected again.')).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Collect again' })).toBeNull();
});
it('links an invoice that collects reversed money again to the one it was reversed on', async () => {
  const collecting: InvoiceDetail = { ...detail, collectAgain: { leftCents: 0, original: { id: id(13), number: 12 },
    invoices: [{ id: invoice.id, number: 42, status: 'open', amountCents: 2500 }] } };
  startReversed(true, undefined, collecting);
  expect((await screen.findByRole('link', { name: 'Original invoice #12' })).getAttribute('href')).toBe('/admin/billing/invoices/' + id(13));
  expect(screen.getByText('This invoice collects money a lost dispute took back. The billing run never charges it.')).toBeDefined();
  // It doesn't list itself, and staff collect it like any other open invoice.
  expect(screen.queryByRole('link', { name: /^Invoice #42/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Collect again' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Record cash or check' })).toBeDefined();
});
it.each([
  ['nothing_to_collect', 'Nothing is left to collect again for this invoice.'],
  ['collect_again_changed', 'The amount left to collect has changed, so no invoice was made.'],
  ['lesson_cancelled', 'This private lesson was cancelled and its payment comes back, so nothing is collected again.'],
])('keeps the form open and says why collecting again was refused: %s', async (reason, expected) => {
  startReversed(true, () => Response.json({ error: { code: 'conflict', message: 'Refused', details: { reason: [reason] } } }, { status: 409 }));
  fireEvent.click(await screen.findByRole('button', { name: 'Collect again' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add $25.00 invoice' }));
  expect((await screen.findByRole('alert')).textContent).toContain(expected);
  expect(screen.getByRole('button', { name: 'Back to invoice' })).toBeDefined();
});
const processing: InvoiceDetail ={ ...detail, invoice: { ...invoice, status: 'processing' }, debitFlagged: true };
function startProcessing(refund: boolean, release?: () => Response,
  { shown = processing, cards = () => [{ ...card, isDefault: true }] }: { shown?: InvoiceDetail; cards?: () => MaskedPaymentMethod[] | null } = {}) {
  const calls: string[] = [];
  let current = shown;
  const processingClient = createInvoiceClient(async (path, init) => {
    const url = new URL(String(path), 'http://gym.test');
    if (url.pathname === '/api/billing/invoices/' + invoice.id) return Response.json({ data: current });
    if (url.pathname.endsWith('/payment-methods')) {
      const listed = cards();
      return listed ? Response.json(page(listed)) : Response.json({ error: { code: 'unavailable', message: 'Down' } }, { status: 503 });
    }
    if (url.pathname === `/api/billing/invoices/${invoice.id}/release-processing` && init?.method === 'POST') {
      calls.push(url.pathname);
      const response = release?.() ?? Response.json({ data: { ...invoice, status: 'open' } });
      if (response.ok) current = { ...shown, invoice: { ...invoice, status: 'open' }, debitFlagged: false };
      return response;
    }
    if (url.pathname === `/api/billing/invoices/${invoice.id}/release-hold` && init?.method === 'POST') {
      calls.push(url.pathname);
      current = { ...shown, invoice: { ...invoice, needsReview: false } };
      return Response.json({ data: current.invoice });
    }
    return fetcher(path);
  });
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
      <InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={processingClient} access={{ record: true, refund, links: true }}/>
    </ShellServicesContext.Provider></QueryClientProvider>);
  return calls;
}

it('offers to stop waiting for a bank debit on a processing invoice only to staff who can refund', async () => {
  startProcessing(false);
  await screen.findByRole('heading', { name: 'Invoice items' });
  expect(screen.queryByRole('button', { name: 'Stop waiting for this bank debit' })).toBeNull();
  cleanup();
  const calls = startProcessing(true);
  fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting for this bank debit' }));
  await screen.findByText(/Stripe is checked first: the invoice can be collected again only if Stripe reports the debit failed or cancelled/);
  expect(screen.queryByText('$25.00', { selector: 'form p' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await screen.findByText('The invoice no longer waits for the bank debit. Collect it, send a pay link or void it.');
  expect(calls).toEqual([`/api/billing/invoices/${invoice.id}/release-processing`]);
});

it.each([
  ['not flagged', { ...processing, debitFlagged: false }],
  ['without the flag', (({ debitFlagged: _flag, ...rest }) => rest)(processing)],
])('offers no bank debit release on a processing invoice %s', async (_name, shown) => {
  startProcessing(true, undefined, { shown });
  await screen.findByRole('heading', { name: 'Invoice items' });
  expect(screen.queryByRole('button', { name: 'Stop waiting for this bank debit' })).toBeNull();
});

it('says when a bank debit release left the household without an active default payment method', async () => {
  // The release revoked the only bank account: the list read after it has no active default left.
  let released = false;
  const calls = startProcessing(true, () => { released = true; return Response.json({ data: { ...invoice, status: 'open' } }); },
    { cards: () => [{ ...card, type: 'us_bank_account', brand: null, bankName: 'Test Bank', expiryMonth: null, expiryYear: null,
      isDefault: !released, revokedAt: released ? createdAt : null }] });
  fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting for this bank debit' }));
  fireEvent.click(await screen.findByRole('button', { name: submitAction }));
  await screen.findByText('The invoice no longer waits for the bank debit. This household has no default payment method the billing run '
    + 'can charge, so send a pay link, record a payment or void it.');
  expect(screen.queryByText(/Collect it/)).toBeNull();
  expect(calls).toEqual([`/api/billing/invoices/${invoice.id}/release-processing`]);
});

const bank: MaskedPaymentMethod = { ...card, type: 'us_bank_account', brand: null, bankName: 'Test Bank', expiryMonth: null, expiryYear: null, isDefault: true };
const releasedTexts = {
  releaseProcessing: {
    button: 'Stop waiting for this bank debit', shown: processing, path: 'release-processing',
    usable: 'The invoice no longer waits for the bank debit. Collect it, send a pay link or void it.',
    none: 'The invoice no longer waits for the bank debit. This household has no default payment method the billing run can charge, so send a pay link, record a payment or void it.',
    neutral: 'Stopped waiting for this bank debit.',
  },
  releaseHold: {
    button: 'Release review hold', shown: { ...detail, invoice: { ...invoice, needsReview: true } }, path: 'release-hold',
    usable: 'Review hold released. The next billing run will charge the saved payment method unless you charge it now or record a payment first.',
    none: 'Review hold released. This household has no default payment method the billing run can charge, so send a pay link or record a payment.',
    neutral: 'Review hold released.',
  },
};
it.each([
  ...(['releaseProcessing', 'releaseHold'] as const).flatMap(kind => [
    [kind, 'a default the billing run cannot charge', (): MaskedPaymentMethod[] | null => [{ ...bank, canBeDefault: false }], 'none'],
    [kind, 'a usable default', (): MaskedPaymentMethod[] | null => [{ ...bank, canBeDefault: true }], 'usable'],
    [kind, 'a failed method lookup', (): MaskedPaymentMethod[] | null => null, 'neutral'],
  ] as const),
])('after %s, a household with %s gets the matching released message', async (kind, _name, cards, expected) => {
  const texts = releasedTexts[kind];
  const calls = startProcessing(true, undefined, { shown: texts.shown, cards });
  const opener = await screen.findByRole('button', { name: texts.button });
  opener.focus(); fireEvent.click(opener);
  fireEvent.click(await screen.findByRole('button', { name: submitAction }));
  await screen.findByText(texts[expected]);
  // The release removes its own button, so the message takes the focus.
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Back to invoice' })).toBeNull());
  expect(screen.queryByRole('button', { name: texts.button })).toBeNull();
  await focusMovesTo(() => message(texts[expected]));
  for (const other of (['usable', 'none', 'neutral'] as const).filter(name => name !== expected)) expect(screen.queryByText(texts[other])).toBeNull();
  expect(calls).toEqual([`/api/billing/invoices/${invoice.id}/${texts.path}`]);
});

const chargeReason = 'The default payment method can\'t be charged by the billing run.';
it('after a review hold release with only a default the billing run cannot charge, says so and gives the disabled charge its reason', async () => {
  const calls = startProcessing(true, undefined, { shown: releasedTexts.releaseHold.shown, cards: () => [{ ...bank, canBeDefault: false }] });
  const charge = await screen.findByRole('button', { name: 'Charge saved payment method' });
  expect((charge as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(await screen.findByRole('button', { name: 'Release review hold' }));
  await screen.findByText('This invoice can be collected again. This household has no default payment method the billing run can charge, '
    + 'so send a pay link or record a payment.');
  fireEvent.click(await screen.findByRole('button', { name: submitAction }));
  await screen.findByText(releasedTexts.releaseHold.none);
  const after = await screen.findByRole('button', { name: 'Charge saved payment method' });
  expect((after as HTMLButtonElement).disabled).toBe(true);
  const reason = screen.getByText(chargeReason);
  expect(after.getAttribute('aria-describedby')).toBe(reason.id);
  expect(calls).toEqual([`/api/billing/invoices/${invoice.id}/release-hold`]);
});
it.each([
  ['a usable default', [{ ...bank, canBeDefault: true }], false],
  ['no default', [{ ...bank, isDefault: false }], true],
])('gives the charge button no uncharged-default reason for %s', async (_name, cards, disabled) => {
  startProcessing(true, undefined, { shown: detail, cards: () => cards });
  const charge = await screen.findByRole('button', { name: 'Charge saved payment method' });
  await waitFor(() => expect((charge as HTMLButtonElement).disabled).toBe(disabled));
  expect(screen.queryByText(chargeReason)).toBeNull();
  expect(charge.getAttribute('aria-describedby')).toBeNull();
});

it('shows why a bank debit release was refused in the form', async () => {
  startProcessing(true, () => Response.json({ error: { code: 'conflict', message: 'Stripe still shows this debit as open',
    details: { reason: ['debit_open'] } } }, { status: 409 }));
  fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting for this bank debit' }));
  fireEvent.click(await screen.findByRole('button', { name: submitAction }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Stripe still shows this debit as open. Cancel the payment in the Stripe Dashboard, then try again.');
});

it("gives a bank debit release its own text when Stripe can't be reached, an upgrade is still finishing or Stripe has no record of the debit", async () => {
  startProcessing(true, () => Response.json({ error: { code: 'unavailable', message: 'Stripe is unavailable',
    details: { reason: ['payments_unavailable'] } } }, { status: 503 }));
  fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting for this bank debit' }));
  fireEvent.click(await screen.findByRole('button', { name: submitAction }));
  const unavailable = await screen.findByRole('alert');
  expect(unavailable.textContent).toContain("Stripe couldn't be reached, so the invoice still waits for the bank debit. Try again shortly.");
  expect(unavailable.textContent).not.toContain('Any existing card or pay-link payment');
  cleanup();
  startProcessing(true, () => Response.json({ error: { code: 'unavailable', message: 'The upgrade is still finishing',
    details: { reason: ['catchup_failed'] } } }, { status: 503 }));
  fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting for this bank debit' }));
  fireEvent.click(await screen.findByRole('button', { name: submitAction }));
  expect((await screen.findByRole('alert')).textContent)
    .toContain("The app's last upgrade is still finishing, so the invoice still waits for the bank debit. Try again in a few minutes.");
  cleanup();
  startProcessing(true, () => Response.json({ error: { code: 'conflict', message: 'Stripe has no record of this debit under the current key',
    details: { reason: ['debit_unknown'] } } }, { status: 409 }));
  fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting for this bank debit' }));
  fireEvent.click(await screen.findByRole('button', { name: submitAction }));
  expect((await screen.findByRole('alert')).textContent).toContain("Stripe has no record of this debit under the gym's current Stripe key, "
    + 'for example after the key was changed or the payment was deleted, so the invoice keeps waiting for it and can\'t be released here. '
    + 'Check the debit in the Stripe Dashboard of the account that made it.');
});

it.each([
  ['debit_unconfigured', "No Stripe key is saved for this gym, so the bank debit can't be checked and the invoice keeps waiting for it. "
    + "Save the gym's Stripe key in Settings, then try again."],
  ['debit_unreadable', "Stripe wouldn't show this debit to the gym's current Stripe key, so the invoice keeps waiting for it. "
    + 'Check that the saved key is current and can read payments, then try again.'],
])('shows the %s refusal of a bank debit release in the form', async (reason, text) => {
  startProcessing(true, () => Response.json({ error: { code: 'conflict', message: 'Refused', details: { reason: [reason] } } }, { status: 409 }));
  fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting for this bank debit' }));
  fireEvent.click(await screen.findByRole('button', { name: submitAction }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain(text);
  expect(alert.textContent).not.toContain("Stripe couldn't be reached");
});
