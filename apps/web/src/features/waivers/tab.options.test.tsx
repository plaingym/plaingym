// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { WaiversTab } from './screens.js';
import type { WaiversClient } from './api.js';

const { gymId, get } = vi.hoisted(() => ({ gymId: '01900000-0000-7000-8000-000000000003', get: vi.fn() }));
vi.mock('../../app/context.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../app/context.js')>(),
  useBootstrap: () => ({ isPending: false, isError: false, data: { gym: { id: gymId }, session: { roles: ['owner'] } } }),
}));
vi.mock('../../lib/api.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../lib/api.js')>();
  return { ...original, api: { ...original.api, GET: get } };
});
vi.mock('./api.js', async importOriginal => {
  const template = { id: '01900000-0000-7000-8000-000000000001', name: 'Adult waiver', kind: 'waiver', version: 1, body: 'Waiver text',
    retiredAt: null, createdAt: '2026-10-24T12:00:00Z' };
  const call = async (operation: string) => {
    const data = operation === 'listTemplates' ? [template] : [];
    return { data, pagination: { limit: 20, offset: 0, total: data.length } };
  };
  return { ...await importOriginal<typeof import('./api.js')>(), waiversClient: { call } as unknown as WaiversClient };
});

afterEach(cleanup);

it('keeps the waivers when a background read of the gym options fails', async () => {
  get.mockResolvedValue({ response: { ok: true, status: 200 }, data: { data: { timezone: 'America/Los_Angeles' } } });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={cache}><WaiversTab memberId="01900000-0000-7000-8000-000000000002" /></QueryClientProvider>);
  const row = await screen.findByText(/Adult waiver/);
  const queryKey = ['waivers', gymId, 'formatting'];
  await act(() => cache.fetchQuery({ queryKey, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
  // The query cache tells the screen about the failure on the next timer turn.
  await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
  expect(cache.getQueryState(queryKey)?.status).toBe('error');
  expect(cache.getQueryData(queryKey)).toBeDefined();
  expect(screen.getByText(/Adult waiver/)).toBe(row);
  expect(screen.queryByText('Something went wrong. Please try again.')).toBeNull();
});
