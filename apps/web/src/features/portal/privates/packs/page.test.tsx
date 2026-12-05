// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import type { PortalPrivatePacks } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../../../app/context.js';
import type { ShellServices } from '../../../../app/services.js';
import { portalHouseholdsKey, portalLoginKey } from '../../household/api.js';
import { portalTestCache } from '../../household/test-cache.test-helper.js';
import { PortalPrivatePacksPage } from './page.js';
import { registration } from './registrations.js';

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const gymId = id(1), userId = id(2), householdId = id(3), payer = id(4), child = id(5), packId = id(6), typeId = id(7), invoiceId = id(8);
const pack = { id: packId, lessonTypeId: typeId, lessonTypeName: 'One-to-one', name: 'Five privates', lessons: 5, amountCents: 35000, totalCents: 38500, currency: 'USD', expiryDays: 90 };
const data = (memberId: string, extra: Partial<PortalPrivatePacks> = {}): PortalPrivatePacks => ({ memberId, packs: [pack], credits: [], ...extra });
type Buy = (body: { requestId: string; memberId: string }) => Response;
function mount({ role = 'payer', read = (memberId: string) => data(memberId), buy, noMembers = false }: {
  role?: 'payer' | 'member'; read?: (memberId: string) => PortalPrivatePacks; buy?: Buy; noMembers?: boolean;
} = {}) {
  const cache = portalTestCache(gymId, userId, householdId, { defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(portalHouseholdsKey(portalLoginKey(gymId, userId)), { current: householdId, households: [{ householdId, name: 'Rivera', role }] });
  const bodies: { requestId: string; memberId: string }[] = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = String(input);
    if (path === '/api/portal/context') return Response.json({ data: { role, memberId: payer }, householdId });
    if (path === '/api/portal/schedule/members') return Response.json({ data: noMembers ? [] : role === 'payer'
      ? [{ id: payer, name: 'Pat Rivera' }, { id: child, name: 'Kim Rivera' }] : [{ id: payer, name: 'Pat Rivera' }], householdId });
    if (path.startsWith('/api/portal/privates/packs?')) return Response.json({ data: read(new URL(path, 'http://localhost').searchParams.get('memberId')!), householdId });
    if (path === `/api/portal/privates/packs/${packId}/buy`) {
      const body = JSON.parse(String(init?.body)) as { requestId: string; memberId: string };
      bodies.push(body);
      return buy ? buy(body) : Response.json({ data: { checkoutUrl: 'https://checkout.invalid/session', expiresAt: '2027-03-02T17:00:00.000Z', invoiceId }, householdId });
    }
    return new Response(null, { status: 503 });
  });
  vi.stubGlobal('fetch', fetcher);
  const navigate = vi.fn();
  const services: ShellServices = { loadBootstrap: async () => ({ gym: { id: gymId, name: 'Test Gym', timezone: 'America/Los_Angeles', currency: 'USD', enabledModules: ['privates'] },
    session: { userId, displayName: 'Pat', roles: [], member: true }, login: { password: true, magicLink: false } }),
    signOut: vi.fn(), signInWithPassword: vi.fn(), requestMagicLink: vi.fn() };
  render(<ShellServicesContext.Provider value={services}><QueryClientProvider client={cache}><PortalPrivatePacksPage navigate={navigate} /></QueryClientProvider></ShellServicesContext.Provider>);
  return { cache, fetcher, navigate, bodies };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([['private-packs', '/api/portal/privates/packs?'], ['context', '/api/portal/context'], ['act-for', '/api/portal/schedule/members']])(
  'keeps the packs when the %s read fails while held, and offers no purchase until a read works', async (part, path) => {
    const { cache, fetcher } = mount();
    const buy = { name: 'Buy Five privates for Pat Rivera' };
    await screen.findByRole('button', buy);
    const answer = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (input, init) => String(input).startsWith(path) ? new Response(null, { status: 503 }) : answer(input, init));
    const queryKey = ['portal', gymId, userId, 'household', householdId, part];
    await act(() => cache.invalidateQueries({ queryKey }));
    expect(cache.getQueryCache().findAll({ queryKey }).filter(query => query.state.data !== undefined).map(query => query.state.status)).toEqual(['error']);
    // The cache tells the page on a later timer.
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 10)));
    expect(screen.getByText('Five privates')).toBeTruthy();
    expect(screen.getByText('$385.00')).toBeTruthy();
    expect(screen.queryByRole('button', buy)).toBeNull();
    expect(screen.queryByText("We couldn't load private lesson packs. Please try again.")).toBeNull();
    fetcher.mockImplementation(answer);
    // One retry: the page's own for its packs, `PortalRecovery`'s for the household reads.
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', buy)).toBeTruthy();
  });

it('lists the packs with their terms and the chosen member\'s credits, and reads again for another member', async () => {
  const { fetcher } = mount({ read: memberId => data(memberId, memberId === child
    ? { credits: [{ lessonTypeId: typeId, lessonTypeName: 'One-to-one', balance: 3, soonestExpiry: '2027-06-01T07:00:00.000Z' }] } : {}) });
  expect(await screen.findByText('Five privates')).toBeTruthy();
  expect(screen.getByText('5 lessons of One-to-one')).toBeTruthy();
  expect(screen.getByText('Use within 90 days of payment')).toBeTruthy();
  // The price shown is the taxed total the invoice charges, not the pack's price before tax.
  expect(screen.getByText('$385.00')).toBeTruthy();
  expect(screen.queryByText('$350.00')).toBeNull();
  expect(screen.getByText('Prices include any tax. The credits are added once the invoice is paid.')).toBeTruthy();
  expect(screen.getByText('No private lesson credits')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Packs for'), { target: { value: child } });
  expect(await screen.findByText('3 lessons left')).toBeTruthy();
  // A lot is usable until its exact expiry, here midnight starting June 1 in the gym's timezone.
  expect(screen.getByText(/Some expire after May 31, 2027/)).toBeTruthy();
  expect(fetcher.mock.calls.map(([input]) => String(input)).filter(path => path.startsWith('/api/portal/privates/packs?')))
    .toEqual([`/api/portal/privates/packs?memberId=${payer}`, `/api/portal/privates/packs?memberId=${child}`]);
});

it('buys for the chosen member through Checkout, keeping one request ID across a retry', async () => {
  let calls = 0;
  const { navigate, bodies } = mount({ buy: () => ++calls === 1 ? new Response(null, { status: 500 })
    : Response.json({ data: { checkoutUrl: 'https://checkout.invalid/session', expiresAt: '2027-03-02T17:00:00.000Z', invoiceId }, householdId }) });
  fireEvent.change(await screen.findByLabelText('Packs for'), { target: { value: child } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Buy Five privates for Kim Rivera' })).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: 'Buy Five privates for Kim Rivera' }));
  expect((await screen.findByRole('alert')).textContent).toBe('We couldn\'t start the payment. Please try again.');
  expect(navigate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Buy Five privates for Kim Rivera' }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith('https://checkout.invalid/session'));
  expect(bodies).toHaveLength(2);
  expect(bodies[0]!.memberId).toBe(child);
  expect(bodies[1]).toEqual(bodies[0]);
});

it('tells the payer to ask the gym while billing is off', async () => {
  mount({ buy: () => Response.json({ error: { code: 'conflict', message: 'Online payments are off.', details: { reason: ['billing_not_live'] } }, requestId: 'r' }, { status: 409 }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Buy Five privates for Pat Rivera' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Ask the gym to sell you a pack.');
});

it('tells the payer to ask the gym when a pack\'s tax rate was turned off', async () => {
  mount({ buy: () => Response.json({ error: { code: 'conflict', message: 'Tax rate off.', details: { reason: ['tax_rate_inactive'] } }, requestId: 'r' }, { status: 409 }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Buy Five privates for Pat Rivera' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Ask the gym to sell you a pack.');
});

it('tells the payer to ask the gym while the invoice of an earlier purchase is held for review', async () => {
  mount({ buy: () => Response.json({ error: { code: 'conflict', message: 'Held.', details: { reason: ['invoice_held'] } }, requestId: 'r' }, { status: 409 }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Buy Five privates for Pat Rivera' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Ask the gym to sell you a pack.');
});

it('asks the payer to try again when another purchase of the pack started at the same time', async () => {
  mount({ buy: () => Response.json({ error: { code: 'conflict', message: 'Busy.', details: { reason: ['checkout_in_progress'] } }, requestId: 'r' }, { status: 409 }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Buy Five privates for Pat Rivera' }));
  expect((await screen.findByRole('alert')).textContent).toBe('A payment for this pack was started at the same time, perhaps in another tab. Please try again.');
});

it('says a payment of the pack is still processing rather than starting another', async () => {
  mount({ buy: () => Response.json({ error: { code: 'conflict', message: 'Processing.', details: { reason: ['payment_processing'] } }, requestId: 'r' }, { status: 409 }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Buy Five privates for Pat Rivera' }));
  expect((await screen.findByRole('alert')).textContent).toBe('A payment for this pack is still processing. Check Billing before buying it again.');
});

it('says there is no member to show, rather than loading forever, when the household lists none', async () => {
  const { fetcher } = mount({ noMembers: true });
  expect(await screen.findByText('No members to show')).toBeTruthy();
  expect(screen.queryByText('Loading private lesson packs…')).toBeNull();
  expect(fetcher.mock.calls.some(([input]) => String(input).startsWith('/api/portal/privates/packs?'))).toBe(false);
});

it('shows an adult member their credits and the packs, with no buy button', async () => {
  mount({ role: 'member' });
  expect(await screen.findByText('Five privates')).toBeTruthy();
  expect(screen.getByText('The household\'s payer buys packs.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Buy/ })).toBeNull();
  expect(screen.queryByLabelText('Packs for')).toBeNull();
});

it('says when the gym sells no pack online', async () => {
  mount({ read: memberId => data(memberId, { packs: [] }) });
  expect(await screen.findByText('No packs to buy online')).toBeTruthy();
  expect(screen.getByText('Ask the gym about private lessons.')).toBeTruthy();
});

it('registers the page in the portal navigation only with private lessons', () => {
  expect(registration.portalNav).toEqual([expect.objectContaining({ href: '/portal/privates/packs', moduleId: 'privates', labelKey: 'privates/portal-packs:nav',
    permission: { kind: 'member', capability: 'bookings.self' } })]);
});
