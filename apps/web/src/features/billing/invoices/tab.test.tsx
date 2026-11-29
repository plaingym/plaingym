// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ShellBootstrap } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../../app/context.js';
import { createShellServices } from '../../../app/services.js';
import { InvoiceTab } from './page.js';

// Only the member lookup and the invoice list answer: every other client call fails, so each part of the tab shows its
// own state and nothing reaches the network.
const stub = vi.hoisted(() => {
  const member = vi.fn();
  return { member, client: new Proxy({}, { get: (_target, name) => name === 'member' ? member
    : name === 'invoices' ? async () => ({ data: [], pagination: { limit: 25, offset: 0, total: 0 } })
      : async () => { throw new Error('offline'); } }) };
});
vi.mock('./api.js', async (importOriginal) => ({ ...await importOriginal<typeof import('./api.js')>(), invoiceClient: stub.client }));

const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const gymId = id(1), homeId = id(2), memberId = id(3);
const bootstrap: ShellBootstrap = { gym: { id: gymId, name: 'Gym', timezone: 'America/Vancouver', currency: 'USD', enabledModules: [] }, session: { userId: id(10), displayName: 'Test User', roles: ['owner'], member: false }, login: { password: true, magicLink: false } };
function start(cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })) {
  return render(<QueryClientProvider client={cache}><ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>
    <InvoiceTab memberId={memberId}/></ShellServicesContext.Provider></QueryClientProvider>);
}
afterEach(() => { cleanup(); stub.member.mockReset(); });

it('keeps an open one-off charge dialog when a background read of the member fails', async () => {
  stub.member.mockResolvedValue({ householdId: homeId, anonymizedAt: null });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  start(cache);
  fireEvent.click(await screen.findByRole('button', { name: 'Add one-off charge' }));
  const dialog = screen.getByRole('dialog');
  const key = ['billing', gymId, 'invoice-member', memberId];
  await waitFor(() => expect(cache.getQueryState(key)?.status).toBe('success'));
  await act(() => cache.fetchQuery({ queryKey: key, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
  // The query cache tells the screen about the failure on the next timer turn.
  await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
  expect(cache.getQueryState(key)?.status).toBe('error');
  expect(cache.getQueryData(key)).toBeDefined();
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(screen.getByRole('button', { name: 'Add one-off charge' })).toBeDefined();
});
it('shows the load error and a retry, with no way to add a charge, when the member was never read', async () => {
  stub.member.mockRejectedValue(new Error('offline'));
  start();
  expect(await screen.findByText('Something went wrong. Please try again.')).toBeDefined();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Add one-off charge' })).toBeNull();
});
