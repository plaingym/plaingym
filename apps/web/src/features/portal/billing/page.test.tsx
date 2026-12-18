// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { PortalInvoice, PortalPaymentMethod } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../../app/context.js';
import type { ShellServices } from '../../../app/services.js';
import { portalHouseholdsKey, portalLoginKey } from '../household/api.js';
import { portalTestCache } from '../household/test-cache.test-helper.js';
import { PortalBillingPage } from './page.js';
import { registration } from './registrations.js';

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const gymId = id(1), userId = id(2), householdId = id(3);
const row = { memberId: id(4), firstName: 'Alex', lastName: 'Rivera', balance: 1200, soonestExpiry: '2026-11-12T08:00:00Z' };
const bank: PortalPaymentMethod = { id: id(5), type: 'acss_debit', bankName: null, brand: null, last4: '6789', expiryMonth: null, expiryYear: null, isDefault: true };
const card: PortalPaymentMethod = { id: id(6), type: 'card', bankName: null, brand: 'visa', last4: '4242', expiryMonth: 8, expiryYear: 2030, isDefault: false };
const bankNote = 'Automatic payments will use this card instead of your bank account.';
function mount({ data = [row], methods = [], invoices = [], checkout, cardCheckout, role = 'payer', answeredFor = householdId, fail = false, contextResponse }: {
  data?: (typeof row | Omit<typeof row, 'soonestExpiry'> & { soonestExpiry: null })[];
  methods?: PortalPaymentMethod[];
  invoices?: PortalInvoice[]; checkout?: () => Response; cardCheckout?: () => Response;
  role?: 'payer' | 'member'; answeredFor?: string; fail?: boolean; contextResponse?: () => Promise<Response>;
} = {}) {
  const cache = portalTestCache(gymId, userId, householdId, { defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(portalHouseholdsKey(portalLoginKey(gymId, userId)), { current: householdId, households: [{ householdId, name: 'Rivera', role }] });
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const path = String(input);
    if (path === '/api/portal/context') return contextResponse ? contextResponse() : Response.json({ data: { role, memberId: role === 'member' ? row.memberId : null }, householdId });
    if (path === '/api/portal/credits') return fail ? new Response(null, { status: 503 }) : Response.json({ data, householdId: answeredFor });
    if (path.startsWith('/api/portal/invoices?')) return Response.json({ data: invoices, pagination: { limit: 20, offset: 0, total: invoices.length }, householdId });
    if (checkout && /^\/api\/portal\/invoices\/[^/]+\/checkout$/.test(path)) return checkout();
    if (cardCheckout && path === '/api/portal/payment-methods/checkout') return cardCheckout();
    if (path === '/api/portal/payment-methods') return Response.json({ data: methods, householdId });
    return new Response(null, { status: 503 });
  });
  vi.stubGlobal('fetch', fetcher);
  const services: ShellServices = { loadBootstrap: async () => ({ gym: { id: gymId, name: 'Test Gym', timezone: 'America/Los_Angeles', currency: 'USD', enabledModules: [] },
    session: { userId, displayName: 'Alex', roles: [], member: true }, login: { password: true, magicLink: false } }),
    signOut: vi.fn(), signInWithPassword: vi.fn(), requestMagicLink: vi.fn() };
  render(<ShellServicesContext.Provider value={services}><QueryClientProvider client={cache}><PortalBillingPage /></QueryClientProvider></ShellServicesContext.Provider>);
  return { cache, fetcher };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([false, true])('explains adding a card when a bank account is saved: %s', async savedBank => {
  mount({ methods: savedBank ? [bank] : [] });
  const button = await screen.findByRole('button', { name: savedBank ? 'Use a card instead' : 'Add a card' });
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  const note = screen.queryByText(bankNote);
  expect(Boolean(note)).toBe(savedBank);
});

it('shows a bank account as the default without expiry and keeps the card label and expiry', async () => {
  mount({ data: [], methods: [bank, card] });
  const bankLabel = await screen.findByText('Bank account ending 6789');
  const method = within(bankLabel.closest('li')!);
  expect(screen.getByRole('heading', { name: 'Payment methods' })).toBeTruthy();
  expect(method.getByText('Default payment method')).toBeTruthy();
  expect(method.queryByText(/expir/i)).toBeNull();
  expect(screen.getByText('Visa •••• 4242')).toBeTruthy();
  expect(screen.getByText('Expires 08/2030')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Use a card instead' })).toBeTruthy();
  expect(screen.getByText(bankNote)).toBeTruthy();
});

it.each([
  { name: 'a card default and a saved bank account', methods: [{ ...bank, isDefault: false }, { ...card, isDefault: true }] },
  { name: 'only a card without a default', methods: [card] },
])('offers Update card for $name without the bank note', async ({ methods }) => {
  mount({ methods });
  const button = await screen.findByRole('button', { name: 'Update card' });
  expect(button).toHaveProperty('disabled', false);
  expect(screen.queryByText(bankNote)).toBeNull();
});

it('says what the bank returned of a paid invoice and asks only for the invoice that is open', async () => {
  const paid: PortalInvoice = { id: id(7), number: 7, kind: 'one_off', status: 'paid', dueOn: '2026-10-20', amountCents: 2500, currency: 'USD',
    paidAt: '2026-10-20T12:00:00Z' };
  mount({ data: [], invoices: [{ ...paid, id: id(8), number: 8, status: 'open', amountCents: 1500, paidAt: null }, { ...paid, reversedCents: 1500 },
    { ...paid, id: id(9), number: 6 }] });
  const lines = await screen.findAllByText('Your bank returned $15.00 of this payment to you.');
  expect(lines).toHaveLength(1);
  const item = within(lines[0]!.closest('li')!);
  expect(item.getByText('Paid')).toBeTruthy();
  expect(item.queryByRole('button', { name: 'Pay now' })).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Pay now' })).toHaveLength(1);
});

it.each([
  ['checkout_in_progress', 'A payment was started at the same time, perhaps in another tab. Please try again.'],
  ['checkout_review', "Your payment arrived and the gym is checking it. You don't need to pay again."],
  ['other_reason', "That didn't work. Please try again."],
])('words a 409 Checkout refusal with reason %s', async (reason, alert) => {
  const invoice: PortalInvoice = { id: id(7), number: 7, kind: 'one_off', status: 'open', dueOn: '2026-10-20', amountCents: 2500, currency: 'USD', paidAt: null };
  mount({ data: [], invoices: [invoice],
    checkout: () => Response.json({ error: { code: 'conflict', message: 'Busy.', details: { reason: [reason] } }, requestId: 'r' }, { status: 409 }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Pay now' }));
  expect((await screen.findByRole('alert')).textContent).toBe(alert);
});

it.each([
  ['checkout_in_progress', 'A card update was started at the same time, perhaps in another tab. Please try again.'],
  ['other_reason', "That didn't work. Please try again."],
])('words a 409 card Checkout refusal with reason %s as a card update', async (reason, alert) => {
  mount({ methods: [card],
    cardCheckout: () => Response.json({ error: { code: 'conflict', message: 'Busy.', details: { reason: [reason] } }, requestId: 'r' }, { status: 409 }) });
  const button = await screen.findByRole('button', { name: 'Update card' });
  await waitFor(() => expect(button).toHaveProperty('disabled', false));
  fireEvent.click(button);
  expect((await screen.findByRole('alert')).textContent).toBe(alert);
});

it('waits for the role before showing either billing layout, and retries a failed context alone', async () => {
  let release!: (response: Response) => void;
  mount({ data: [], contextResponse: () => new Promise(resolve => { release = resolve; }) });
  await waitFor(() => expect(release).toBeTypeOf('function'));
  expect(screen.queryByRole('heading', { name: 'Class credits' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Invoices' })).toBeNull();
  await act(async () => release(new Response(null, { status: 500 })));
  expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Class credits' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Invoices' })).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await act(async () => release(Response.json({ data: { role: 'payer', memberId: null }, householdId })));
  expect(await screen.findByRole('heading', { name: 'Invoices' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: 'Class credits' })).toBeNull();
});

it('shows each balance and the soonest expiry in the gym timezone beside payer billing', async () => {
  mount({ data: [row, { ...row, memberId: id(5), firstName: 'Kim', balance: 1, soonestExpiry: null }] });
  expect(await screen.findByText('1,200 classes left')).toBeTruthy();
  expect(screen.getByText('Alex Rivera')).toBeTruthy();
  expect(screen.getByText('Kim Rivera')).toBeTruthy();
  expect(screen.getByText('1 class left')).toBeTruthy();
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'America/Los_Angeles' }).format(new Date(Date.parse(row.soonestExpiry) - 1));
  expect(screen.getByText('Next credits expire: use by ' + date)).toBeTruthy();
  expect(screen.getAllByText(/^Next credits expire:/)).toHaveLength(1);
  expect(screen.getByRole('heading', { name: 'Invoices' })).toBeTruthy();
});

it('lets adult members read credits without fetching or showing invoices, cards or payment actions', async () => {
  const f = mount({ role: 'member' });
  expect(await screen.findByText('1,200 classes left')).toBeTruthy();
  expect(f.fetcher.mock.calls.map(([path]) => String(path))).toEqual(expect.arrayContaining(['/api/portal/credits', '/api/portal/context']));
  expect(screen.queryByRole('heading', { name: 'Invoices' })).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Payment methods' })).toBeNull();
  expect(screen.queryByRole('button', { name: /Pay|card/ })).toBeNull();
  expect(registration.portalNav?.[0]?.permission).toEqual({ kind: 'member', capability: 'profile.read' });
  expect(registration.portalPages?.[0]?.permission).toEqual({ kind: 'member', capability: 'profile.read' });
});

it('hides the credits card when no visible member has usable credits', async () => {
  const f = mount({ data: [] });
  await waitFor(() => expect(f.cache.getQueryData(['portal', gymId, userId, 'household', householdId, 'billing', 'credits'])).toEqual([]));
  expect(screen.queryByRole('heading', { name: 'Class credits' })).toBeNull();
  expect(screen.queryByText(/classes? left/)).toBeNull();
});

it('tells an adult member without credits so, instead of leaving the page blank', async () => {
  mount({ role: 'member', data: [] });
  expect(await screen.findByText('No class credits')).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Class credits' })).toBeTruthy();
});

it('offers retry for a failed balance read', async () => {
  const f = mount({ role: 'member', fail: true });
  const retry = await screen.findByRole('button', { name: 'Try again' });
  fireEvent.click(retry);
  await waitFor(() => expect(f.fetcher.mock.calls.filter(([path]) => path === '/api/portal/credits')).toHaveLength(2));
});

it('never displays or caches a balance answered for another household', async () => {
  const f = mount({ role: 'member', answeredFor: id(99) });
  await waitFor(() => expect(f.fetcher.mock.calls.some(([path]) => path === '/api/portal/households')).toBe(true));
  expect(screen.queryByText('1,200 classes left')).toBeNull();
  expect(f.cache.getQueryData(['portal', gymId, userId, 'household', householdId, 'billing', 'credits'])).toBeUndefined();
});

it.each(['2026-03-09T07:00:00Z', '2026-11-02T08:00:00Z'])('names the last usable gym-local day across DST for %s', async soonestExpiry => {
  mount({ data: [{ ...row, soonestExpiry }] });
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'America/Los_Angeles' }).format(new Date(Date.parse(soonestExpiry) - 1));
  expect(await screen.findByText('Next credits expire: use by ' + date)).toBeDefined();
});
const open: PortalInvoice = { id: id(20), number: 42, kind: 'one_off', status: 'open', amountCents: 5000, currency: 'USD', dueOn: '2026-11-01', paidAt: null };
const paid: PortalInvoice = { ...open, id: id(21), number: 41, status: 'paid', paidAt: '2026-10-01T10:00:00Z' };
const billingKey = ['portal', gymId, userId, 'household', householdId, 'billing'];
/** Fails every read of one query while it holds its data, and answers how to let the reads work again. */
async function failRead(f: ReturnType<typeof mount>, queryKey: unknown[], path: string) {
  const answer = f.fetcher.getMockImplementation()!;
  f.fetcher.mockImplementation(async input => String(input).startsWith(path) ? new Response(null, { status: 503 }) : answer(input));
  await act(() => f.cache.invalidateQueries({ queryKey }));
  expect(f.cache.getQueryCache().findAll({ queryKey })[0]!.state).toMatchObject({ status: 'error' });
  expect(f.cache.getQueryData(f.cache.getQueryCache().findAll({ queryKey })[0]!.queryKey)).toBeDefined();
  // The cache tells the page on a later timer.
  await act(() => new Promise<void>(resolve => setTimeout(resolve, 10)));
  return () => f.fetcher.mockImplementation(answer);
}
const moneyButtons = () => screen.queryAllByRole('button', { name: /^(Pay now|Download receipt|Update card|Add a card|Use a card instead)$/ });

it('keeps the invoices when their read fails while held, and offers no payment or receipt until a read works', async () => {
  const f = mount({ data: [], invoices: [open, paid], methods: [card] });
  await screen.findByRole('button', { name: 'Pay now' });
  await screen.findByRole('button', { name: 'Update card' });
  const works = await failRead(f, [...billingKey, 'invoices'], '/api/portal/invoices?');
  expect(screen.getByText('Invoice #42')).toBeDefined();
  expect(screen.getByText("Your invoices couldn't be loaded again")).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Pay now' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Download receipt' })).toBeNull();
  // The cards were not read again, so their action stays.
  expect(screen.getByRole('button', { name: 'Update card' })).toBeDefined();
  works();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('button', { name: 'Pay now' })).toBeDefined();
  expect(screen.getByRole('button', { name: 'Download receipt' })).toBeDefined();
  expect(screen.queryByText("Your invoices couldn't be loaded again")).toBeNull();
});

it('keeps the payment methods when their read fails while held, and offers no card change until a read works', async () => {
  const f = mount({ data: [], methods: [bank] });
  await screen.findByRole('button', { name: 'Use a card instead' });
  const works = await failRead(f, [...billingKey, 'cards'], '/api/portal/payment-methods');
  expect(screen.getByText('Bank account ending 6789')).toBeDefined();
  expect(screen.getByText("Your payment methods couldn't be loaded again")).toBeDefined();
  expect(moneyButtons()).toHaveLength(0);
  expect(screen.queryByText(bankNote)).toBeNull();
  works();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('button', { name: 'Use a card instead' })).toBeDefined();
});

it('offers no money action while the role could not be read again', async () => {
  const f = mount({ data: [], invoices: [open], methods: [card] });
  await screen.findByRole('button', { name: 'Pay now' });
  await screen.findByRole('button', { name: 'Update card' });
  const works = await failRead(f, ['portal', gymId, userId, 'household', householdId, 'context'], '/api/portal/context');
  expect(screen.getByText('Invoice #42')).toBeDefined();
  expect(moneyButtons()).toHaveLength(0);
  works();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('button', { name: 'Pay now' })).toBeDefined();
});

it('keeps the class credits when their read fails while held', async () => {
  const f = mount();
  await screen.findByText('1,200 classes left');
  await failRead(f, [...billingKey, 'credits'], '/api/portal/credits');
  expect(screen.getByText('1,200 classes left')).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it('uses the current context role while the household list still caches a payer role', async () => {
  const f = mount({ role: 'member' });
  f.cache.setQueryData(portalHouseholdsKey(portalLoginKey(gymId, userId)), { current: householdId, households: [{ householdId, name: 'Rivera', role: 'payer' }] });
  await screen.findByText('1,200 classes left');
  await waitFor(() => expect(f.cache.getQueryData(['portal', gymId, userId, 'household', householdId, 'context'])).toMatchObject({ role: 'member' }));
  expect(screen.queryByRole('heading', { name: 'Invoices' })).toBeNull();
  expect(f.fetcher.mock.calls.some(([path]) => String(path).startsWith('/api/portal/invoices'))).toBe(false);
});
