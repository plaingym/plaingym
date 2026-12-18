// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { bootstrapKey, ShellServicesContext } from '../../../app/context.js';
import { createShellServices } from '../../../app/services.js';
import type { ShellBootstrap } from '@plaingym/shared/contracts';
import { canStaff } from '@plaingym/shared';
import { InvoiceList, InvoicePage } from './page.js';
import { InvoiceDetails } from './detail.js';
import { HouseholdCards } from './customer-cards.js';
import { CardList } from './card-list.js';
import { OneOffEditor } from './editor.js';
import { createInvoiceClient, InvoiceRequestError } from './api.js';
import { registration } from './registrations.js';
import type { Invoice, InvoiceDetail, MaskedPaymentMethod, GymSettings, Payment } from '@plaingym/shared/contracts';

/** An invoice action's button, named for its result. */
const submitAction = /^(Record \S+ payment|Charge \S+|Record \S+ refund|Send pay link|Show pay link|Void invoice|Refund payment|Release review hold|Stop waiting|Record debit|Resend receipt)$/;
const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const createdAt = '2026-10-25T12:00:00Z', gymId = id(1), home = id(2);
const invoice: Invoice = { id: id(3), createdAt, householdId: home, kind: 'one_off', status: 'open', number: 42,
  dueOn: '2026-10-25', periodStartsOn: null, periodEndsOn: null, amountCents: 2500, currency: 'USD', paidAt: null, needsReview: false, disputeId: null, disputeStatus: null };
const payment: Payment = { id: id(4), createdAt, invoiceId: invoice.id, amountCents: 2500, currency: 'USD', method: 'cash', reference: null, paidAt: createdAt };
const card: MaskedPaymentMethod = { id: id(5), createdAt, householdId: home, type: 'card', bankName: null, brand: 'Visa', last4: '4242', expiryMonth: 12, expiryYear: 2030, isDefault: true, revokedAt: null };
const settings: GymSettings = { id: gymId, name: 'Gym', slug: 'gym', currency: 'USD', timezone: 'America/Vancouver', address: {}, branding: {}, websiteEnabled: false, existingSiteUrl: null,
  bookingWindowDays: 7, cancellationCutoffMinutes: 0, billingEnabled: true, bankDebitsEnabled: false, memberEmailsEnabled: true, memberSmsEnabled: false, smsDailyCap: 1000, retryDays: [3, 7], dropInChargeTypeId: null, revision: 1, createdAt, updatedAt: createdAt };
const desk = { record: true, refund: false, links: true }, admin = { ...desk, refund: true };

it('groups invoice line quantities while keeping invoice identifiers unchanged', async () => {
  const f = transport();
  start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} client={f.client} access={desk}/>);
  expect(await screen.findByText(/1,200 ×/)).toBeDefined();
});
it('shows a muted Processing badge in the invoice list and detail', async () => {
  const f = transport({ invoice: { ...invoice, status: 'processing' } });
  start(<InvoiceList gymId={gymId} householdId={home} access={desk} custom catalog client={f.client}/>);
  const row = await screen.findByRole('listitem');
  expect(within(row).getByText('Processing').classList.contains('bg-muted')).toBe(true);
  fireEvent.click(within(row).getByRole('button', { name: 'View invoice ' + invoice.number }));
  const dialog = await screen.findByRole('dialog');
  expect((await within(dialog).findByText('Processing')).classList.contains('bg-muted')).toBe(true);
});
it('marks a held invoice in the list with the review hold badge, and no other row', async () => {
  const f = transport({ invoice: { ...invoice, needsReview: true } }), other = { ...invoice, id: id(30), number: 43 };
  const client = createInvoiceClient(async (path, options) => {
    const url = new URL(String(path), 'http://gym.test');
    if (url.pathname === '/api/billing/invoices' && (options?.method ?? 'GET') === 'GET') {
      return Response.json({ data: [f.detail.invoice, other], pagination: { limit: 25, offset: 0, total: 2 } });
    }
    return f.fetcher(path, options);
  });
  start(<InvoiceList gymId={gymId} householdId={home} access={desk} custom catalog client={client}/>);
  const [held, plain] = await screen.findAllByRole('listitem');
  expect(within(held!).getByText('Review hold').classList.contains('bg-warning/10')).toBe(true);
  expect(within(held!).getByText('Open')).toBeDefined();
  expect(within(plain!).queryByText('Review hold')).toBeNull();
});
it.each([
  { status: 'open', shown: true }, { status: 'processing', shown: true }, { status: 'past_due', shown: true },
  { status: 'void', shown: false }, { status: 'paid', shown: false },
  { status: 'partially_refunded', shown: false }, { status: 'refunded', shown: false },
] as const)('shows a $status held invoice\'s review hold in the list and on the invoice: $shown', async ({ status, shown }) => {
  const f = transport({ invoice: { ...invoice, status, needsReview: true } });
  start(<InvoiceList gymId={gymId} householdId={home} access={desk} custom catalog client={f.client}/>);
  const row = await screen.findByRole('listitem');
  expect(within(row).queryByText('Review hold') !== null).toBe(shown);
  fireEvent.click(within(row).getByRole('button', { name: 'View invoice ' + invoice.number }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByRole('heading', { level: 2, name: 'Rivera household' });
  expect(within(dialog).queryByText('Review hold') !== null).toBe(shown);
  expect(within(dialog).queryByText('This invoice needs staff review before another charge.') !== null).toBe(shown);
});
it('requests Processing invoices when staff select that status', async () => {
  const f = transport();
  start(<InvoiceList gymId={gymId} householdId={home} access={desk} custom catalog client={f.client}/>);
  const filter = screen.getByRole('combobox', { name: 'Status' });
  expect(within(filter).getByRole('option', { name: 'Processing' })).toHaveProperty('value', 'processing');
  fireEvent.change(filter, { target: { value: 'processing' } });
  await waitFor(() => expect(f.fetcher.mock.calls.some(([path]) =>
    new URL(String(path), 'http://gym.test').searchParams.get('status') === 'processing')).toBe(true));
});
/** The query parameters of each invoice list request, in order. */
const listRequests = (fetcher: ReturnType<typeof transport>['fetcher']) => fetcher.mock.calls
  .map(([path, options]) => ({ url: new URL(String(path), 'http://gym.test'), method: options?.method ?? 'GET' }))
  .filter(({ url, method }) => url.pathname === '/api/billing/invoices' && method === 'GET').map(({ url }) => url.searchParams);
it('requests only the invoices owed back in cash when staff check that filter on the gym list', async () => {
  const f = transport();
  function Filtered() {
    const [owed, setOwed] = useState(false);
    return <InvoiceList gymId={gymId} access={desk} custom catalog refundOwed={owed} onRefundOwedChange={setOwed} client={f.client}/>;
  }
  start(<Filtered/>);
  const owed = screen.getByRole('checkbox', { name: 'Only lessons owed back' });
  expect(owed).toHaveProperty('checked', false);
  await waitFor(() => expect(listRequests(f.fetcher)).not.toHaveLength(0));
  expect(listRequests(f.fetcher)[0]!.has('refundOwed')).toBe(false);
  fireEvent.click(owed);
  await waitFor(() => expect(listRequests(f.fetcher).some(params =>
    params.get('refundOwed') === 'cash' && params.get('offset') === '0')).toBe(true));
  expect(screen.getByRole('checkbox', { name: 'Only lessons owed back' })).toHaveProperty('checked', true);
});
it('requests only the invoices with a lost dispute when staff check that filter, from the first page', async () => {
  const f = transport();
  function Filtered() {
    const [lost, setLost] = useState(false);
    return <InvoiceList gymId={gymId} access={desk} custom catalog lostDispute={lost} onLostDisputeChange={setLost} client={f.client}/>;
  }
  start(<Filtered/>);
  const lost = screen.getByRole('checkbox', { name: 'Only lost disputes' });
  expect(lost).toHaveProperty('checked', false);
  await waitFor(() => expect(listRequests(f.fetcher)).not.toHaveLength(0));
  expect(listRequests(f.fetcher)[0]!.has('dispute')).toBe(false);
  fireEvent.click(lost);
  await waitFor(() => expect(listRequests(f.fetcher).some(params =>
    params.get('dispute') === 'lost' && params.get('offset') === '0' && !params.has('refundOwed'))).toBe(true));
  expect(screen.getByRole('checkbox', { name: 'Only lost disputes' })).toHaveProperty('checked', true);
});
it.each([
  { reversedCents: 2500, badge: 'Reversed' }, { reversedCents: 1000, badge: 'Partly reversed' }, { reversedCents: undefined, badge: null },
] as const)('marks an invoice a lost dispute took $reversedCents of with the badge $badge beside its status', async ({ reversedCents, badge }) => {
  const f = transport({ invoice: { ...invoice, status: 'paid', paidAt: createdAt, ...(reversedCents ? { reversedCents } : {}) } });
  start(<InvoiceList gymId={gymId} householdId={home} access={desk} custom catalog client={f.client}/>);
  const row = await screen.findByRole('listitem');
  expect(within(row).getByText('Paid')).toBeDefined();
  expect(within(row).queryByText(/^(Partly r|R)eversed$/)?.textContent ?? null).toBe(badge);
  expect(screen.queryByRole('checkbox', { name: 'Only lost disputes' })).toBeNull();
});
it('offers no cash owed back filter on a household invoice list', async () => {
  const f = transport();
  start(<InvoiceList gymId={gymId} householdId={home} access={desk} custom catalog refundOwed={false}
    onRefundOwedChange={() => {}} client={f.client}/>);
  await screen.findByRole('listitem');
  expect(screen.queryByRole('checkbox', { name: 'Only lessons owed back' })).toBeNull();
});
it('titles one invoice\'s page with its number, from the one detail request', async () => {
  const f = transport();
  start(<InvoicePage client={f.client} invoiceId={invoice.id}/>);
  expect(await screen.findByRole('heading', { level: 1, name: 'Invoice #42' })).toBeDefined();
  expect(f.fetcher.mock.calls.filter(([path]) => String(path).endsWith('/invoices/' + invoice.id))).toHaveLength(1);
});
it('lists the invoices owed back in cash while the page\'s filter is on, and every invoice from the first page once it is off', async () => {
  const f = transport(), changes = vi.fn();
  let setOwed: (owed: boolean) => void = () => {};
  function Routed() {
    const [owed, set] = useState(true);
    setOwed = set;
    return <InvoicePage client={f.client} refundOwed={owed} onRefundOwedChange={changes}/>;
  }
  start(<Routed/>);
  const box = await screen.findByRole('checkbox', { name: 'Only lessons owed back' });
  expect(box).toHaveProperty('checked', true);
  await waitFor(() => expect(listRequests(f.fetcher)).not.toHaveLength(0));
  expect(listRequests(f.fetcher)[0]!.get('refundOwed')).toBe('cash');
  fireEvent.click(box);
  expect(changes).toHaveBeenLastCalledWith(false);
  expect(box).toHaveProperty('checked', true);
  fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
  await waitFor(() => expect(listRequests(f.fetcher).some(params =>
    params.get('refundOwed') === 'cash' && params.get('offset') === '25')).toBe(true));
  const before = listRequests(f.fetcher).length;
  act(() => setOwed(false));
  await waitFor(() => expect(listRequests(f.fetcher).length).toBeGreaterThan(before));
  expect(listRequests(f.fetcher).at(-1)!.has('refundOwed')).toBe(false);
  expect(listRequests(f.fetcher).at(-1)!.get('offset')).toBe('0');
  expect(listRequests(f.fetcher).slice(before).some(params => params.has('refundOwed'))).toBe(false);
  expect(screen.getByRole('checkbox', { name: 'Only lessons owed back' })).toHaveProperty('checked', false);
});
it.each(['card', 'us_bank_account'] as const)('offers to charge the saved payment method for a %s default', async type => {
  const method: MaskedPaymentMethod = type === 'card' ? card : {
    ...card, type, bankName: 'Example Bank', brand: null, expiryMonth: null, expiryYear: null,
  };
  const f = transport({}, [method]);
  start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={admin} client={f.client}/>);
  const button = await screen.findByRole('button', { name: 'Charge saved payment method' });
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  fireEvent.click(button);
  expect(screen.getByText(/^Charges \S+ to the household’s default saved payment method now\.$/)).toBeDefined();
});
it('shows a two-digit expiry month only when the card has both expiry fields', async () => {
  const f = transport({}, [
    { ...card, expiryMonth: 8 },
    { ...card, id: id(11), last4: '1111', expiryMonth: null, expiryYear: null, isDefault: false },
    { ...card, id: id(12), last4: '2222', expiryMonth: 8, expiryYear: null, isDefault: false },
    { ...card, id: id(13), last4: '3333', expiryMonth: null, isDefault: false },
  ]);
  start(<CardList gymId={gymId} householdId={home} allowed={false} client={f.client}/>);
  expect(await screen.findByText('Visa ending 4242 · 08/2030')).toBeDefined();
  for (const last4 of ['1111', '2222', '3333']) {
    expect(screen.getByText('Visa ending ' + last4)).toBeDefined();
  }
});
function transport(initial: Partial<InvoiceDetail> = {}, methods: MaskedPaymentMethod[] = [card]) {
  const detail: InvoiceDetail = { invoice, lineItems: [{ id: id(7), createdAt, householdId: home, invoiceId: invoice.id, kind: 'charge', description: 'Drop-in',
    membershipId: null, chargeTypeId: null, planId: null, billedUnitAmountCents: null, billedDiscount: null,
    amountCents: 2500, currency: 'USD', quantity: 1200, taxRateId: null, taxRateMillionths: null, taxInclusive: null }], payments: [], refunds: [], ...initial };
  const page = (data: unknown[], total = data.length) => ({ data, pagination: { limit: 25, offset: 0, total } });
  const fetcher = vi.fn(async (path: string | URL | Request, options?: RequestInit) => {
    const url = new URL(String(path), 'http://gym.test'), method = options?.method ?? 'GET';
    if (url.pathname === '/api/billing/invoices' && method === 'GET') return Response.json(page([detail.invoice], 26));
    if (url.pathname === '/api/billing/invoices/one-off') return Response.json({ data: detail.invoice }, { status: 201 });
    if (url.pathname === '/api/billing/invoices/' + invoice.id && method === 'GET') return Response.json({ data: detail });
    if (url.pathname.endsWith('/release-hold')) { detail.invoice = { ...detail.invoice, needsReview: false }; return Response.json({ data: detail.invoice }); }
    if (url.pathname.endsWith('/void')) { detail.invoice = { ...detail.invoice, status: 'void' }; return Response.json({ data: detail.invoice }); }
    if (url.pathname.endsWith('/payment-methods')) return Response.json(page(methods));
    if (url.pathname === '/api/members') return Response.json(page([]));
    if (url.pathname === '/api/households/' + home) return Response.json({ data: { id: home, name: 'Rivera household', email: null, phone: null, sms: { phoneValid: false, phoneE164: null, notices: null }, address: {}, pinSet: false, revision: 1, createdAt } });
    if (url.pathname.endsWith('/payments') && method === 'POST') {
      detail.invoice = { ...invoice, status: 'paid', paidAt: createdAt }; detail.payments = [payment]; return Response.json({ data: payment }, { status: 201 });
    }
    if (url.pathname === '/api/billing/charge-types') return Response.json(page([]));
    if (url.pathname === '/api/billing/tax-rates') return Response.json(page([]));
    if (url.pathname === '/api/settings') return Response.json({}, { status: 403 });
    if (url.pathname === '/api/households') return Response.json(page([{ id: home, name: 'Rivera household', email: null, phone: null, sms: { phoneValid: false, phoneE164: null, notices: null }, address: {}, pinSet: false, revision: 1, createdAt }]));
    if (url.pathname === '/api/links/send') return Response.json({ data: {
      id: id(9), createdAt, householdId: home, campaignId: null, purpose: 'pay_invoice', invoiceId: invoice.id, memberId: null,
      expiresAt: '2026-11-01T12:00:00Z', usedAt: null, revokedAt: null, createdBy: id(10),
    } });
    return Response.json({}, { status: 503 });
  });
  return { fetcher, client: createInvoiceClient(fetcher), detail };
}
it('offers one import control when opening an invoice from household billing', async () => {
  const f = transport();
  start(<><HouseholdCards gymId={gymId} householdId={home} allowed client={f.client}/>
    <InvoiceList gymId={gymId} householdId={home} access={desk} custom catalog client={f.client}/></>);
  fireEvent.click(await screen.findByRole('button', { name: 'View invoice ' + invoice.number }));
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByRole('button', { name: 'Remove payment method' });
  expect(within(dialog).queryByRole('button', { name: 'Import cards from Stripe' })).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Import cards from Stripe', hidden: true })).toHaveLength(1);
});
const bootstrap: ShellBootstrap = { gym: { id: gymId, name: 'Gym', timezone: settings.timezone, currency: 'USD', enabledModules: [] }, session: { userId: id(10), displayName: 'Test User', roles: ['front_desk'], member: false }, login: { password: true, magicLink: false } };
function start(view: React.ReactNode, cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })) {
  return render(<QueryClientProvider client={cache}><ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>{view}</ShellServicesContext.Provider></QueryClientProvider>);
}
afterEach(cleanup);
it.each([false, true])('lists payer text recipients with reasons when billing phone consent is %s', async billingPhone => {
  const f = transport(), original = f.fetcher.getMockImplementation()!;
  const page = (data: unknown[]) => ({ data, pagination: { limit: 100, offset: 0, total: data.length } });
  const consent = { at: createdAt, source: 'staff' };
  f.fetcher.mockImplementation(async (path, options) => {
    const url = new URL(String(path), 'http://gym.test');
    if (url.pathname === '/api/households/' + home) return Response.json({ data: { id: home, name: 'Rivera household', email: 'payer@example.test',
      phone: '+12025550123', sms: { phoneE164: '+12025550123', phoneValid: true, notices: billingPhone ? consent : null }, address: {}, pinSet: false, revision: 1, createdAt } });
    if (url.pathname === '/api/members') return Response.json(page([
      { id: id(101), firstName: 'Ready', lastName: 'Recipient', anonymizedAt: null, sms: { phoneValid: true, notices: consent } },
      { id: id(102), firstName: 'No', lastName: 'Consent', anonymizedAt: null, sms: { phoneValid: true, notices: null } },
      { id: id(103), firstName: 'Bad', lastName: 'Phone', anonymizedAt: null, sms: { phoneValid: false, notices: consent } },
      { id: id(104), firstName: 'Erased', lastName: 'Member', anonymizedAt: createdAt, sms: { phoneValid: true, notices: consent } },
      { id: id(105), firstName: 'Other', lastName: 'Adult', anonymizedAt: null, sms: { phoneValid: true, notices: consent } },
      { id: id(106), firstName: 'Other', lastName: 'Child', anonymizedAt: null, sms: { phoneValid: true, notices: consent } },
    ].map(person => ({ ...person, householdId: home, email: person.id === id(105) ? 'other@example.test' : person.id === id(106) ? null : 'PAYER@example.test', phone: '+12025550123', photoKey: null, dateOfBirth: null,
      status: 'active', emergencyContacts: [], emailOptOut: false, emailDeliverable: true, revision: 1, createdAt,
      sms: { ...person.sms, phoneE164: person.sms.phoneValid ? '+12025550123' : null, announcements: null } }))));
    return original(path, options);
  });
  start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={desk} client={f.client}/>);
  fireEvent.click(await screen.findByRole('button', { name: 'Send or share pay link' }));
  expect(await screen.findByRole('option', { name: billingPhone ? 'Send by text: Ready Recipient — Payer only' : 'Send by text: Ready Recipient' })).toHaveProperty('disabled', billingPhone);
  expect(screen.getByRole('option', { name: /Other Adult — Payer only/ })).toHaveProperty('disabled', true);
  expect(screen.getByRole('option', { name: /Other Child — Payer only/ })).toHaveProperty('disabled', true);
  expect(screen.getByRole('option', { name: /Send by text: Household billing phone/ })).toHaveProperty('disabled', !billingPhone);
  expect(screen.getByRole('option', { name: /No Consent — No notices consent/ })).toHaveProperty('disabled', true);
  expect(screen.getByRole('option', { name: /Bad Phone — Invalid or missing phone/ })).toHaveProperty('disabled', true);
  expect(screen.getByRole('option', { name: /Erased Member — Member erased/ })).toHaveProperty('disabled', true);
  fireEvent.change(screen.getByLabelText('Delivery'), { target: { value: billingPhone ? 'sms:household' : 'sms:' + id(101) } });
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await screen.findByText('Pay link sent to the household.');
  const request = f.fetcher.mock.calls.find(([path]) => String(path) === '/api/links/send');
  expect(JSON.parse(String(request?.[1]?.body))).toMatchObject({ channel: 'sms', householdId: home });
  expect(JSON.parse(String(request?.[1]?.body)).recipientMemberId).toBe(billingPhone ? undefined : id(101));
});
it('shows a retryable error when the household behind the text recipients fails to load', async () => {
  const f = transport(), original = f.fetcher.getMockImplementation()!;
  let fail = true;
  f.fetcher.mockImplementation(async (path, options) => {
    if (fail && new URL(String(path), 'http://gym.test').pathname === '/api/households/' + home) return Response.json({}, { status: 500 });
    return original(path, options);
  });
  start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={desk} client={f.client}/>);
  fireEvent.click(await screen.findByRole('button', { name: 'Send or share pay link' }));
  expect(await screen.findByText('Text recipients could not be loaded.')).toBeTruthy();
  fail = false;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.queryByText('Text recipients could not be loaded.')).toBeNull());
});
it.each(['open', 'past_due'] as const)('voids an %s invoice with a reason and removes collection actions', async status => {
  const f = transport({ invoice: { ...invoice, status } });
  start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={admin} client={f.client}/>);
  fireEvent.click(await screen.findByRole('button', { name: 'Void invoice' }));
  const reason = screen.getByRole('textbox', { name: 'Reason (kept in the audit log)' });
  expect(reason).toHaveProperty('required', true);
  fireEvent.change(reason, { target: { value: 'Issued in error' } });
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await screen.findByText('Invoice voided. No payment is owed on this invoice.');
  expect(f.fetcher).toHaveBeenCalledWith('/api/billing/invoices/' + invoice.id + '/void', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ reason: 'Issued in error' }),
  }));
  expect(screen.queryByRole('button', { name: 'Void invoice' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Charge saved payment method' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Record cash or check' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Send or share pay link' })).toBeNull();
});
it.each([
  ['checkout_reserved', 'A Checkout payment is reserved for this invoice. Resolve it before voiding the invoice.'],
  ['void_links_changed', 'Payment links changed while this invoice was being voided. Reload the invoice and try again.'],
])('keeps a failed void open and explains %s', async (reason, explanation) => {
  const f = transport();
  f.client.call = vi.fn(async () => { throw new InvoiceRequestError(reason); }) as typeof f.client.call;
  start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={admin} client={f.client}/>);
  fireEvent.click(await screen.findByRole('button', { name: 'Void invoice' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Reason (kept in the audit log)' }), { target: { value: 'Mistake' } });
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', explanation);
  expect(screen.getByRole('textbox', { name: 'Reason (kept in the audit log)' })).toHaveProperty('value', 'Mistake');
});
it('does not offer invoice voiding to front desk', async () => {
  const f = transport();
  start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={{ record: true, links: true, refund: false }} client={f.client}/>);
  await screen.findByRole('button', { name: 'Charge saved payment method' });
  expect(screen.queryByRole('button', { name: 'Void invoice' })).toBeNull();
});
it.each(['succeeded', 'failed', 'pending', 'requires_action'] as const)('follows credits only for a successful charge: %s', async status => {
  const f = transport(), changed = vi.fn();
  const call = f.client.call.bind(f.client);
  f.client.call = ((name, ...args) => name === 'chargeInvoice'
    ? Promise.resolve({ data: { status } }) : call(name, ...args)) as typeof f.client.call;
  start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={admin} client={f.client} onCreditChange={changed}/>);
  const charge = await screen.findByRole('button', { name: 'Charge saved payment method' });
  await waitFor(() => expect(charge).toHaveProperty('disabled', false));
  fireEvent.click(charge);
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await waitFor(() => expect(screen.queryByRole('button', { name: submitAction })).toBeNull());
  expect(changed).toHaveBeenCalledTimes(status === 'succeeded' ? 1 : 0);
});
it.each(['succeeded', 'failed', 'pending', 'canceled'] as const)('follows credits only for a successful refund: %s', async status => {
  const f = transport({ invoice: { ...invoice, status: 'paid', paidAt: createdAt }, payments: [payment] }), changed = vi.fn();
  const call = f.client.call.bind(f.client);
  f.client.call = ((name, ...args) => name === 'createRefund'
    ? Promise.resolve({ data: { status } }) : call(name, ...args)) as typeof f.client.call;
  start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={admin} client={f.client} onCreditChange={changed}/>);
  fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await waitFor(() => expect(screen.queryByRole('button', { name: submitAction })).toBeNull());
  expect(changed).toHaveBeenCalledTimes(status === 'succeeded' ? 1 : 0);
});
it('reports credit-affecting collection, while viewing an invoice reports no change', async () => {
  const f = transport(), changed = vi.fn();
  start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={admin} client={f.client} onCreditChange={changed}/>);
  fireEvent.click(await screen.findByRole('button', { name: 'Record cash or check' }));
  expect(changed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: submitAction }));
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(await screen.findByText('Paid')).toBeDefined();
});
describe('invoice and household payment UI', () => {
  it('selects the household in one searchable control and submits that household on a one-off invoice', async () => {
    const f = transport(); start(<InvoiceList gymId={gymId} access={admin} custom={true} catalog={true} client={f.client} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add one-off charge' }));
    const dialog = screen.getByRole('dialog'), combo = await within(dialog).findByRole('combobox', { name: 'Search households' });
    fireEvent.change(combo, { target: { value: 'Rivera' } }); fireEvent.focus(combo);
    await within(dialog).findByRole('option', { name: 'Rivera household' }); fireEvent.keyDown(combo, { key: 'Enter' });
    expect((combo as HTMLInputElement).value).toBe('Rivera household');
    expect(within(dialog).queryByRole('combobox', { name: 'Household' })).toBeNull();
    fireEvent.change(within(dialog).getByLabelText('Amount from'), { target: { value: 'custom' } });
    fireEvent.change(within(dialog).getByLabelText('Description'), { target: { value: 'Equipment' } });
    fireEvent.change(within(dialog).getByLabelText('Amount (USD)'), { target: { value: '10.29' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add one-off charge' }));
    await waitFor(() => expect(f.fetcher.mock.calls.some(([path]) => String(path).endsWith('/one-off'))).toBe(true));
    const sent = f.fetcher.mock.calls.find(([path]) => String(path).endsWith('/one-off'));
    expect(JSON.parse(String(sent?.[1]?.body)).householdId).toBe(home);
  });
  it('keeps receipt and payment steps inside the invoice dialog, restores focus and preserves charge errors', async () => {
    const f = transport({ invoice: { ...invoice, status: 'paid', paidAt: createdAt }, payments: [payment] });
    start(<InvoiceList gymId={gymId} access={admin} custom={true} catalog={true} client={f.client} />);
    fireEvent.click(await screen.findByRole('button', { name: 'View invoice 42' }));
    const receipt = await screen.findByRole('button', { name: 'View receipt' }); receipt.focus(); fireEvent.click(receipt);
    expect(screen.getAllByRole('dialog')).toHaveLength(1); expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'View receipt' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to invoice' })); expect(document.activeElement).toBe(receipt);
    fireEvent.click(screen.getByRole('button', { name: 'Refund' })); expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: submitAction })); expect(await screen.findByRole('alert')).toBeDefined();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '10.29' } });
    fireEvent.click(screen.getByRole('button', { name: 'Back to invoice' }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect((screen.getByLabelText('Amount') as HTMLInputElement).value).toBe('10.29');
    fireEvent.click(screen.getByRole('button', { name: 'Back to invoice' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1); expect(screen.queryByRole('region')).toBeNull();
  });
  it('registers the invoice navigation and member profile tab', () => {
    expect(registration.adminNav?.[0]).toMatchObject({ enabled: true, href: '/admin/billing/invoices' });
    expect(registration.memberTabs?.[0]).toMatchObject({ enabled: true });
  });
  it('scopes the member invoice list to its household, filters and paginates', async () => {
    const f = transport(); start(<InvoiceList gymId={gymId} householdId={home} access={desk} custom={false} catalog={false} client={f.client}/>);
    await screen.findByRole('button', { name: 'View invoice 42' });
    expect(f.fetcher.mock.calls[0]?.[0]).toContain('householdId=' + home);
    expect(within(screen.getByLabelText('Status')).getAllByRole('option').map(option => (option as HTMLOptionElement).value))
      .toEqual(['', 'draft', 'open', 'processing', 'past_due', 'paid', 'void', 'partially_refunded', 'refunded']);
    // The due date reads as a date, not as YYYY-MM-DD.
    expect(screen.getByText(/Oct 25, 2026/)).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(f.fetcher.mock.calls.some(([path]) => String(path).includes('offset=25'))).toBe(true));
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'paid' } });
    await waitFor(() => expect(f.fetcher.mock.calls.some(([path]) => String(path).includes('status=paid') && String(path).includes('offset=0'))).toBe(true));
  });
  it('lets front desk record a check and does not offer a refund', async () => {
    const f = transport(); start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={desk} client={f.client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Record cash or check' }));
    const dialog = screen.getByRole('region');
    expect(within(dialog).getByRole('heading', { name: 'Record cash or check' })).toBeDefined();
    fireEvent.change(within(dialog).getByLabelText('Payment method'), { target: { value: 'check' } });
    fireEvent.change(within(dialog).getByLabelText('Reference (optional)'), { target: { value: 'Check 204' } });
    fireEvent.click(within(dialog).getByRole('button', { name: submitAction }));
    await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
    const sent = f.fetcher.mock.calls.find(([path]) => String(path).endsWith('/payments'));
    expect(JSON.parse(String(sent?.[1]?.body))).toMatchObject({ method: 'check', reference: 'Check 204', amountCents: 2500, currency: 'USD' });
    expect(screen.queryByRole('button', { name: 'Refund' })).toBeNull();
    expect(await screen.findByRole('button', { name: 'View receipt' })).toBeDefined();
  });
  it('offers refund to an admin, keeps errors and draft amounts inside the shared dialog', async () => {
    const f = transport({ invoice: { ...invoice, status: 'paid', paidAt: createdAt }, payments: [payment] });
    start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={admin} client={f.client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
    const dialog = screen.getByRole('region'); fireEvent.change(within(dialog).getByLabelText('Amount'), { target: { value: '10.29' } });
    fireEvent.click(within(dialog).getByRole('button', { name: submitAction }));
    expect(await within(dialog).findByRole('alert')).toBeDefined();
    expect((within(dialog).getByLabelText('Amount') as HTMLInputElement).value).toBe('10.29');
    const sent = f.fetcher.mock.calls.find(([path]) => String(path).endsWith('/refunds'));
    expect(JSON.parse(String(sent?.[1]?.body))).toMatchObject({ amountCents: 1029, currency: 'USD' });
  });
  it('uses the signed-link service to email a link bound to this invoice and household', async () => {
    const f = transport(); start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={desk} client={f.client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Send or share pay link' }));
    fireEvent.click(within(screen.getByRole('region')).getByRole('button', { name: submitAction }));
    await screen.findByText('Pay link sent to the household.');
    const sent = f.fetcher.mock.calls.find(([path]) => String(path) === '/api/links/send');
    expect(JSON.parse(String(sent?.[1]?.body))).toMatchObject({ purpose: 'pay_invoice', invoiceId: invoice.id, householdId: home });
  });
  it('describes a below-minimum invoice send as manual-payment instructions', async () => {
    const f = transport({ invoice: { ...invoice, amountCents: 32 } });
    vi.spyOn(f.client, 'link').mockResolvedValue({ data: { id: id(9), createdAt, householdId: home, campaignId: null,
      purpose: 'pay_invoice', invoiceId: invoice.id, memberId: null, expiresAt: '2026-11-01T12:00:00Z',
      usedAt: null, revokedAt: createdAt, createdBy: id(10) } });
    start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={desk} client={f.client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Send or share pay link' }));
    fireEvent.click(within(screen.getByRole('region')).getByRole('button', { name: submitAction }));
    await screen.findByText('Manual-payment instructions sent to the household.');
    expect(screen.queryByText('Pay link sent to the household.')).toBeNull();
  });
  it('describes a card-payable send replay as a pay link even after its credential was revoked', async () => {
    const f = transport();
    vi.spyOn(f.client, 'link').mockResolvedValue({ data: { id: id(9), createdAt, householdId: home, campaignId: null,
      purpose: 'pay_invoice', invoiceId: invoice.id, memberId: null, expiresAt: '2026-11-01T12:00:00Z',
      usedAt: null, revokedAt: createdAt, createdBy: id(10) } });
    start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={desk} client={f.client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Send or share pay link' }));
    fireEvent.click(within(screen.getByRole('region')).getByRole('button', { name: submitAction }));
    await screen.findByText('Pay link sent to the household.');
    expect(screen.queryByText('Manual-payment instructions sent to the household.')).toBeNull();
  });
  it('offers no pay-link action for a zero invoice', async () => {
    const f = transport({ invoice: { ...invoice, amountCents: 0 } });
    start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={desk} client={f.client}/>);
    await screen.findByRole('button', { name: 'Record cash or check' });
    expect(screen.queryByRole('button', { name: 'Send or share pay link' })).toBeNull();
  });
  it('offers front desk only catalog charge types, with no custom amount', async () => {
    expect(canStaff(bootstrap.session!.roles, 'payments.record')).toBe(true);
    expect(canStaff(bootstrap.session!.roles, 'payments.custom')).toBe(false);
    const f = transport(); start(<InvoiceList gymId={gymId} householdId={home} access={desk} custom={false} catalog={false} client={f.client}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Add one-off charge' }));
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByLabelText('Charge type');
    expect(within(dialog).queryByLabelText('Amount from')).toBeNull();
    expect(within(dialog).queryByLabelText('Amount (USD)')).toBeNull();
    expect(within(dialog).queryByLabelText('Description')).toBeNull();
    // The fixture has no charge types, so front desk is told whom to ask instead of facing an empty list.
    expect(within(dialog).getByText('No charge types are set up. Ask an owner or admin to add one.')).toBeDefined();
  });
  it('tells an owner or admin with no charge types to add one or use a custom amount', async () => {
    const f = transport(); start(<InvoiceList gymId={gymId} householdId={home} access={admin} custom={true} catalog={true} client={f.client}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Add one-off charge' }));
    const dialog = screen.getByRole('dialog');
    // With no charge type the form starts on a custom amount, so the hint shows only once the user picks a charge type.
    fireEvent.change(await within(dialog).findByLabelText('Amount from'), { target: { value: 'charge_type' } });
    expect(within(dialog).getByText('No charge types are set up. Add one in the billing catalog, or use a custom amount.')).toBeDefined();
    expect(within(dialog).queryByText('No charge types are set up. Ask an owner or admin to add one.')).toBeNull();
    fireEvent.change(within(dialog).getByLabelText('Amount from'), { target: { value: 'custom' } });
    expect(within(dialog).queryByText('No charge types are set up. Add one in the billing catalog, or use a custom amount.')).toBeNull();
    expect(within(dialog).getByRole('status').textContent).toBe('No charge types are set up. Add one in the billing catalog.');
  });
  it.each([
    { name: 'with the right to add one, saying where', catalog: true, hints: ['No charge types are set up. Add one in the billing catalog.'] },
    { name: 'without that right, with no hint', catalog: false, hints: [] },
  ])('starts the one-off editor on a custom amount when no charge type is active, $name', async ({ catalog, hints }) => {
    const f = transport(), inactive = { id: id(21), createdAt, name: 'Old fee', amountCents: 500, currency: 'USD', active: false, revision: 1, taxRateIds: [] };
    const client = createInvoiceClient(async (path, options) => String(path).startsWith('/api/billing/charge-types')
      ? Response.json({ data: [inactive], pagination: { limit: 100, offset: 0, total: 1 } }) : f.fetcher(path, options));
    start(<OneOffEditor gymId={gymId} householdId={home} custom catalog={catalog} client={client} close={() => {}} created={() => {}}/>);
    const dialog = screen.getByRole('dialog');
    expect((await within(dialog).findByLabelText('Amount from') as HTMLSelectElement).value).toBe('custom');
    expect(within(dialog).getByLabelText('Amount (USD)')).toBeDefined();
    expect(within(dialog).queryByLabelText('Charge type')).toBeNull();
    expect(within(dialog).queryAllByRole('status').map(alert => alert.textContent)).toEqual(hints);
  });
  it('starts the one-off editor on a charge type when one is active', async () => {
    const f = transport(), charge = { id: id(20), createdAt, name: 'Mat fee', amountCents: 1000, currency: 'USD', active: true, revision: 1, taxRateIds: [] };
    const client = createInvoiceClient(async (path, options) => String(path).startsWith('/api/billing/charge-types')
      ? Response.json({ data: [charge], pagination: { limit: 100, offset: 0, total: 1 } }) : f.fetcher(path, options));
    start(<OneOffEditor gymId={gymId} householdId={home} custom catalog client={client} close={() => {}} created={() => {}}/>);
    const dialog = screen.getByRole('dialog');
    expect((await within(dialog).findByLabelText('Amount from') as HTMLSelectElement).value).toBe('charge_type');
    expect(within(dialog).getByLabelText('Charge type')).toBeDefined();
    expect(within(dialog).queryByLabelText('Amount (USD)')).toBeNull();
    // With an active charge type, neither source hints at the catalog.
    fireEvent.change(within(dialog).getByLabelText('Amount from'), { target: { value: 'custom' } });
    expect(within(dialog).queryByRole('status')).toBeNull();
  });
  it('picks the one-off editor start from fresh charge types, not a stale cached copy without one', async () => {
    const f = transport(), charge = { id: id(20), createdAt, name: 'Mat fee', amountCents: 1000, currency: 'USD', active: true, revision: 1, taxRateIds: [] };
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    cache.setQueryData(['billing', gymId, 'invoice-editor'], { charges: [], taxes: [] });
    const client = createInvoiceClient(async (path, options) => String(path).startsWith('/api/billing/charge-types')
      ? Response.json({ data: [charge], pagination: { limit: 100, offset: 0, total: 1 } }) : f.fetcher(path, options));
    start(<OneOffEditor gymId={gymId} householdId={home} custom catalog client={client} close={() => {}} created={() => {}}/>, cache);
    const dialog = screen.getByRole('dialog');
    expect((await within(dialog).findByLabelText('Amount from') as HTMLSelectElement).value).toBe('charge_type');
    expect(within(dialog).getByRole('option', { name: /Mat fee/ })).toBeDefined();
  });
  it.each([
    { name: 'the right to add a charge type, with a custom amount', custom: true, catalog: true,
      hint: 'No charge types are set up. Add one in the billing catalog, or use a custom amount.' },
    { name: 'the right to add a charge type, without a custom amount', custom: false, catalog: true,
      hint: 'No charge types are set up. Add one in the billing catalog.' },
    { name: 'a custom amount but not the right to add a charge type', custom: true, catalog: false,
      hint: 'No charge types are set up. Ask an owner or admin to add one, or use a custom amount.' },
    { name: 'neither', custom: false, catalog: false, hint: 'No charge types are set up. Ask an owner or admin to add one.' },
  ])('picks the empty-catalog hint by plans.manage, not payments.custom: $name', async ({ custom, catalog, hint }) => {
    const f = transport(); start(<InvoiceList gymId={gymId} householdId={home} access={admin} custom={custom} catalog={catalog} client={f.client}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Add one-off charge' }));
    const dialog = screen.getByRole('dialog');
    // With a custom amount allowed the form starts there, so the hint needs the charge type picked first.
    if (custom) fireEvent.change(await within(dialog).findByLabelText('Amount from'), { target: { value: 'charge_type' } });
    await within(dialog).findByLabelText('Charge type');
    expect(within(dialog).getAllByRole('status').map(alert => alert.textContent)).toEqual([hint]);
  });
  it('reads the hint capability from the signed-in roles: owners and admins can add a charge type, front desk and coaches cannot', () => {
    for (const role of ['owner', 'admin'] as const) expect(canStaff([role], 'plans.manage')).toBe(true);
    for (const role of ['coach', 'front_desk'] as const) expect(canStaff([role], 'plans.manage')).toBe(false);
  });
  it('lets front desk create a one-off from a catalog charge type', async () => {
    const f = transport(), charge = { id: id(20), createdAt, name: 'Mat fee', amountCents: 1000, currency: 'USD', active: true, revision: 1, taxRateIds: [] };
    const client = createInvoiceClient(async (path, options) => String(path).startsWith('/api/billing/charge-types')
      ? Response.json({ data: [charge], pagination: { limit: 100, offset: 0, total: 1 } }) : f.fetcher(path, options));
    start(<InvoiceList gymId={gymId} householdId={home} access={desk} custom={false} catalog={false} client={client}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Add one-off charge' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(await within(dialog).findByLabelText('Charge type'), { target: { value: charge.id } });
    expect(within(dialog).queryByText('No charge types are set up. Ask an owner or admin to add one.')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add one-off charge' }));
    await waitFor(() => expect(f.fetcher.mock.calls.some(([path]) => String(path).endsWith('/one-off'))).toBe(true));
    const sent = f.fetcher.mock.calls.find(([path]) => String(path).endsWith('/one-off'));
    expect(JSON.parse(String(sent?.[1]?.body))).toEqual({ source: 'charge_type', householdId: home, dueOn: expect.any(String), chargeTypeId: charge.id });
  });
  it('posts a catalog charge when custom-amount access is lost after choosing a custom amount', async () => {
    const f = transport(), charge = { id: id(20), createdAt, name: 'Mat fee', amountCents: 1000, currency: 'USD', active: true, revision: 1, taxRateIds: [] };
    const client = createInvoiceClient(async (path, options) => String(path).startsWith('/api/billing/charge-types')
      ? Response.json({ data: [charge], pagination: { limit: 100, offset: 0, total: 1 } }) : f.fetcher(path, options));
    function Editor() {
      const [custom, setCustom] = useState(true);
      return <><button type="button" onClick={() => setCustom(false)}>Lose access</button>
        <OneOffEditor gymId={gymId} householdId={home} custom={custom} catalog client={client} close={() => {}} created={() => {}}/></>;
    }
    start(<Editor/>);
    const dialog = screen.getByRole('dialog');
    fireEvent.change(await within(dialog).findByLabelText('Amount from'), { target: { value: 'custom' } });
    expect(within(dialog).getByLabelText('Amount (USD)')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Lose access' }));
    fireEvent.change(within(dialog).getByLabelText('Charge type'), { target: { value: charge.id } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add one-off charge' }));
    await waitFor(() => expect(f.fetcher.mock.calls.some(([path]) => String(path).endsWith('/one-off'))).toBe(true));
    const sent = f.fetcher.mock.calls.find(([path]) => String(path).endsWith('/one-off'));
    expect(JSON.parse(String(sent?.[1]?.body))).toEqual({ source: 'charge_type', householdId: home, dueOn: expect.any(String), chargeTypeId: charge.id });
  });
  it('keeps the one-off form with no error when a background summary read fails', async () => {
    const f = transport(), cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    start(<OneOffEditor gymId={gymId} householdId={home} custom catalog client={f.client} close={() => {}} created={() => {}}/>, cache);
    const dialog = screen.getByRole('dialog');
    const source = await within(dialog).findByLabelText('Amount from');
    await act(() => cache.fetchQuery({ queryKey: bootstrapKey, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
    // The query cache tells the screen about the failure on the next timer turn.
    await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
    expect(cache.getQueryState(bootstrapKey)?.status).toBe('error');
    expect(cache.getQueryData(bootstrapKey)).toBeDefined();
    expect(within(dialog).queryByText('Something went wrong. Please try again.')).toBeNull();
    expect(within(dialog).getByLabelText('Amount from')).toBe(source);
  });
  it('keeps the one-off form with no error when a background read of its charge types and taxes fails', async () => {
    const f = transport(), cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    start(<OneOffEditor gymId={gymId} householdId={home} custom catalog client={f.client} close={() => {}} created={() => {}}/>, cache);
    const dialog = screen.getByRole('dialog');
    const source = await within(dialog).findByLabelText('Amount from');
    const key = ['billing', gymId, 'invoice-editor'];
    await waitFor(() => expect(cache.getQueryState(key)?.status).toBe('success'));
    await act(() => cache.fetchQuery({ queryKey: key, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
    // The query cache tells the screen about the failure on the next timer turn.
    await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
    expect(cache.getQueryState(key)?.status).toBe('error');
    expect(cache.getQueryData(key)).toBeDefined();
    expect(within(dialog).queryByText('Something went wrong. Please try again.')).toBeNull();
    expect(within(dialog).getByLabelText('Amount from')).toBe(source);
  });
  it('keeps the household search with no error when a background read of it fails', async () => {
    const f = transport(), cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    start(<OneOffEditor gymId={gymId} custom catalog client={f.client} close={() => {}} created={() => {}}/>, cache);
    const dialog = screen.getByRole('dialog');
    const combo = await within(dialog).findByRole('combobox', { name: 'Search households' });
    const key = ['billing', gymId, 'household-search', ''];
    await waitFor(() => expect(cache.getQueryState(key)?.status).toBe('success'));
    await act(() => cache.fetchQuery({ queryKey: key, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
    await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
    expect(cache.getQueryState(key)?.status).toBe('error');
    expect(cache.getQueryData(key)).toBeDefined();
    expect(within(dialog).queryByText('Something went wrong. Please try again.')).toBeNull();
    expect(within(dialog).getByRole('combobox', { name: 'Search households' })).toBe(combo);
  });
  it('lets an owner or admin create a one-off custom invoice from bootstrap without reading settings', async () => {
    expect(canStaff(['owner'], 'payments.custom') && canStaff(['admin'], 'payments.custom')).toBe(true);
    const f = transport(); start(<InvoiceList gymId={gymId} householdId={home} access={admin} custom={true} catalog={true} client={f.client}/>);
    fireEvent.click(screen.getByRole('button', { name: 'Add one-off charge' }));
    const dialog = screen.getByRole('dialog');
    fireEvent.change(await within(dialog).findByLabelText('Amount from'), { target: { value: 'custom' } });
    fireEvent.change(within(dialog).getByLabelText('Description'), { target: { value: 'Equipment' } });
    fireEvent.change(within(dialog).getByLabelText('Amount (USD)'), { target: { value: '10.29' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add one-off charge' }));
    await waitFor(() => expect(f.fetcher.mock.calls.some(([path]) => String(path).endsWith('/one-off'))).toBe(true));
    const sent = f.fetcher.mock.calls.find(([path]) => String(path).endsWith('/one-off'));
    expect(JSON.parse(String(sent?.[1]?.body))).toMatchObject({ source: 'custom', householdId: home, amountCents: 1029, currency: 'USD' });
    expect(f.fetcher.mock.calls.some(([path]) => String(path) === '/api/settings')).toBe(false);
  });
  it('shows a real error state and retries a failed invoice read', async () => {
    const f = transport(); f.fetcher.mockResolvedValueOnce(Response.json({}, { status: 500 }));
    start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={desk} client={f.client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Record cash or check' })).toBeDefined();
  });
  it.each([
    ['billing_disabled', 'Billing is disabled. Enable billing before charging a saved payment method.'],
    ['not_payable', 'This invoice is no longer available for collection. Reload it to see its status.'],
    ['needs_review', 'An owner or admin must release the review hold before charging a saved payment method.'],
    ['pending_attempt', 'The payment is still being resolved. A card payment usually settles within minutes; a bank debit can take a few business days.'],
    ['no_saved_card', 'Add an active default payment method for this household before charging.'],
    ['already_attempted', 'Automatic collection has already been attempted for this invoice.'],
    ['outside_retry_window', 'This invoice is outside the scheduled retry window.'],
    ['not_auto_collectable', 'This invoice requires a staff payment action.'],
    ['not_due', 'This invoice is not due yet.'],
    ['checkout_changed', 'The pay link changed during collection. Reload the invoice before trying again.'],
    ['reservation_lost', 'The charge reservation changed. Check back shortly.'],
    ['action_required', 'The existing card payment needs the payer’s authentication.'],
    ['collection_changed', 'The invoice, customer or saved payment method changed before confirmation. Reload the invoice.'],
    ['below_minimum', 'This invoice is below the smallest card charge Stripe takes in its currency. Record a cash or check payment instead.'],
    ['off_step', 'This invoice amount is finer than a card charge in its currency allows. Record a cash or check payment instead.'],
    ['already_paid', 'This invoice is already paid. Do not take another payment.'],
  ])('shows the translated server reason for %s', async (reason, message) => {
    const f = transport(), original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (path, options) => String(path).endsWith('/charge')
      ? Response.json({ error: { code: 'conflict', message: 'Server-only message', details: { reason: [reason] } }, requestId: 'request' }, { status: 409 })
      : original(path, options));
    start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={desk} client={f.client}/>);
    const charge = await screen.findByRole('button', { name: 'Charge saved payment method' });
    await waitFor(() => expect((charge as HTMLButtonElement).disabled).toBe(false)); fireEvent.click(charge);
    fireEvent.click(within(screen.getByRole('region')).getByRole('button', { name: submitAction }));
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(screen.queryByText('Server-only message')).toBeNull();
  });
  it.each([desk, admin])('restricts release confirmation to refund-level access: %j', async access => {
    const f = transport({ invoice: { ...invoice, needsReview: true } });
    start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={access} client={f.client}/>);
    const charge = await screen.findByRole('button', { name: 'Charge saved payment method' }); expect((charge as HTMLButtonElement).disabled).toBe(true);
    const release = screen.queryByRole('button', { name: 'Release review hold' });
    if (!access.refund) { expect(release).toBeNull(); return; }
    await waitFor(() => expect(f.fetcher.mock.calls.filter(([path]) => String(path).includes('/payment-methods')).length).toBe(2));
    fireEvent.click(release!);
    expect(screen.getByText(/^This invoice can be collected again\. The next billing run will charge \S+ to the saved payment method unless you charge it now or record a payment first\.$/)).toBeDefined();
    fireEvent.click(within(screen.getByRole('region')).getByRole('button', { name: submitAction }));
    await screen.findByText('Review hold released. The next billing run will charge the saved payment method unless you charge it now or record a payment first.');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Release review hold' })).toBeNull());
    expect(f.fetcher.mock.calls.some(([path]) => String(path).endsWith('/charge'))).toBe(false);
  });
  it('says the billing run will not charge a household with no default payment method it can charge when the hold is released', async () => {
    const f = transport({ invoice: { ...invoice, needsReview: true } }), original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (path, options) => String(path).includes('/payment-methods')
      ? Response.json({ data: [], pagination: { offset: 0, limit: 25, total: 0 } }) : original(path, options));
    start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={admin} client={f.client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Release review hold' }));
    await screen.findByText(/This household has no default payment method the billing run can charge, so send a pay link or record a payment/);
    expect(screen.queryByText(/will charge the saved payment method/)).toBeNull();
    fireEvent.click(within(screen.getByRole('region')).getByRole('button', { name: submitAction }));
    await screen.findByText('Review hold released. This household has no default payment method the billing run can charge, so send a pay link or record a payment.');
  });
  it.each(['missing', 'revoked', 'not_default'])('disables card charging for a %s default card', async state => {
    const f = transport(), original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (path, options) => String(path).includes('/payment-methods') ? Response.json({
      data: state === 'missing' ? [] : [{ ...card, revokedAt: state === 'revoked' ? createdAt : null, isDefault: state !== 'not_default' }],
      pagination: { offset: 0, limit: 25, total: state === 'missing' ? 0 : 1 },
    }) : original(path, options));
    start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={desk} client={f.client}/>);
    const button = await screen.findByRole('button', { name: 'Charge saved payment method' });
    await waitFor(() => expect(f.fetcher.mock.calls.filter(([path]) => String(path).includes('/payment-methods')).length).toBe(2));
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });
  it.each([['card', false], ['cash', true]] as const)('takes a %s refund of 1.255 KWD only when it is manual (%s)', async (method, sends) => {
    const paid = { ...invoice, status: 'paid' as const, paidAt: createdAt, amountCents: 12_500, currency: 'KWD' };
    const kwd = { ...payment, method, amountCents: 12_500, currency: 'KWD' };
    const f = transport({ invoice: paid, payments: [kwd], lineItems: [] });
    start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={admin} client={f.client}/>);
    fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
    const dialog = screen.getByRole('region'); fireEvent.change(within(dialog).getByLabelText('Amount'), { target: { value: '1.255' } });
    fireEvent.click(within(dialog).getByRole('button', { name: submitAction }));
    const alert = await within(dialog).findByRole('alert');
    const sent = f.fetcher.mock.calls.find(([path]) => String(path).endsWith('/refunds'));
    if (sends) expect(JSON.parse(String(sent?.[1]?.body))).toMatchObject({ amountCents: 1255, currency: 'KWD' });
    else {
      expect(sent).toBeUndefined();
      expect(alert.textContent).toBe('Stripe refunds this currency to the card only in whole steps: whole ISK or UGX, or a last decimal of 0 in a three-decimal currency such as KWD. Enter a rounded amount.');
    }
  });
  it('shows the remaining refundable amount after pending and successful refunds, releasing failed and canceled ones', async () => {
    const f = transport({ invoice: { ...invoice, status: 'paid', paidAt: createdAt }, payments: [payment], refunds: [
      { id: id(20), createdAt, paymentId: payment.id, amountCents: 500, currency: 'USD', reason: null, resolvedAt: createdAt, status: 'succeeded' },
      { id: id(21), createdAt, paymentId: payment.id, amountCents: 300, currency: 'USD', reason: null, resolvedAt: null, status: 'pending' },
      { id: id(22), createdAt, paymentId: payment.id, amountCents: 400, currency: 'USD', reason: null, resolvedAt: createdAt, status: 'failed' },
      { id: id(23), createdAt, paymentId: payment.id, amountCents: 600, currency: 'USD', reason: null, resolvedAt: createdAt, status: 'canceled' },
    ] });
    start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={admin} client={f.client}/>);
    expect(await screen.findByText('$6.00 · Canceled')).toBeDefined();
    fireEvent.click(await screen.findByRole('button', { name: 'Refund' }));
    expect(screen.getByText('Remaining refundable amount: $17.00')).toBeDefined();
    expect((within(screen.getByRole('region')).getByLabelText('Amount') as HTMLInputElement).value).toBe('17.00');
  });
  it('shows a pending provider result as still being resolved', async () => {
    const f = transport(), original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (path, options) => String(path).endsWith('/charge') ? Response.json({ data: {
      id: id(30), createdAt, invoiceId: invoice.id, attemptNumber: 1, amountCents: 2500, currency: 'USD', status: 'pending', declineCode: null, resolvedAt: null,
    } }) : original(path, options));
    start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={desk} client={f.client}/>);
    const charge = await screen.findByRole('button', { name: 'Charge saved payment method' });
    await waitFor(() => expect((charge as HTMLButtonElement).disabled).toBe(false)); fireEvent.click(charge);
    fireEvent.click(within(screen.getByRole('region')).getByRole('button', { name: submitAction }));
    await screen.findByText('The payment is still being resolved. A card payment usually settles within minutes; a bank debit can take a few business days.');
  });
});

it('shows an uncertain pay-link replay and changes generation only on a deliberate resend', async () => {
  sessionStorage.clear();
  const f = transport(), base = f.fetcher.getMockImplementation()!;
  let uncertain = true;
  f.fetcher.mockImplementation(async (path, options) => {
    const response = await base(path, options);
    if (String(path) !== '/api/links/send' || !uncertain) return response;
    const body = await response.json() as { data: Record<string, unknown> };
    return Response.json({ data: { ...body.data, outcome: 'unknown' } });
  });
  start(<InvoiceDetails gymId={gymId} invoiceId={invoice.id} access={desk} client={f.client}/>);
  fireEvent.click(await screen.findByRole('button', { name: 'Send or share pay link' }));
  fireEvent.click(within(screen.getByRole('region')).getByRole('button', { name: submitAction }));
  await screen.findByText(/earlier message may have been delivered/);
  expect(screen.queryByText('Pay link sent to the household.')).toBeNull();
  uncertain = false;
  fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
  await screen.findByText('Pay link sent to the household.');
  const sends = f.fetcher.mock.calls.filter(([path]) => String(path) === '/api/links/send').map(([, options]) => JSON.parse(String(options?.body)) as { sendGeneration: string });
  expect(sends).toHaveLength(2); expect(sends[1]!.sendGeneration).not.toBe(sends[0]!.sendGeneration);
  sessionStorage.clear();
});
it('shows the invoice page range with English grouping', async () => {
  const f = transport(), original = f.fetcher.getMockImplementation()!;
  f.fetcher.mockImplementation(async (path, options) => new URL(String(path), 'http://gym.test').pathname === '/api/billing/invoices'
    ? Response.json({ data: [f.detail.invoice], pagination: { limit: 25, offset: 0, total: 1234 } }) : original(path, options));
  start(<InvoiceList gymId={gymId} householdId={home} access={desk} custom catalog client={f.client}/>);
  await screen.findByText('1–25 of 1,234');
});
