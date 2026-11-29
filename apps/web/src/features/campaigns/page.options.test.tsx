// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LinkCampaignDetail } from '@plaingym/shared/contracts';
import { CampaignPage } from './page.js';
import type { CampaignClient } from './api.js';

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
  const id = '01900000-0000-7000-8000-000000000001', householdId = '01900000-0000-7000-8000-000000000002';
  const detail: LinkCampaignDetail = { campaign: { id, name: 'October welcome', purpose: 'onboarding', createdBy: null,
    reminderSchedule: [3, 7], completedAt: null, createdAt: '2026-10-26T12:00:00Z' },
    progress: { total: 1, pending: 1, completed: 0, expired: 0, revoked: 0 } };
  const campaignClient: CampaignClient = {
    needsCard: async () => [householdId],
    needsWaiver: async () => [],
    list: async () => ({ data: [detail], pagination: { total: 1, limit: 20, offset: 0 } }),
    get: async () => detail,
    recipients: async () => ({ data: [], pagination: { total: 0, limit: 20, offset: 0 } }),
    create: async () => detail, remind: async () => ({ queued: 1 }),
    households: async () => [{ id: householdId, name: 'Chen household', email: 'payer@example.test', phone: null,
      sms: { phoneValid: false, phoneE164: null, notices: null }, address: {}, pinSet: false, revision: 1, createdAt: '2026-10-26T12:00:00Z' }],
  };
  return { ...await importOriginal<typeof import('./api.js')>(), campaignClient };
});

beforeEach(() => {
  get.mockReset().mockImplementation(async (path: string) => path === '/api/schedule/options'
    ? { response: { ok: true, status: 200 }, data: { data: { timezone: 'America/Los_Angeles' } } }
    : { response: { ok: false, status: 404 } });
});
afterEach(cleanup);
function start() {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={cache}><CampaignPage /></QueryClientProvider>);
  return cache;
}

it('keeps the campaigns when a background read of the gym options fails', async () => {
  const cache = start();
  const view = await screen.findByRole('button', { name: 'View October welcome' });
  const queryKey = ['campaigns', gymId, 'formatting'];
  await act(() => cache.fetchQuery({ queryKey, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
  // The query cache tells the screen about the failure on the next timer turn.
  await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
  expect(cache.getQueryState(queryKey)?.status).toBe('error');
  expect(cache.getQueryData(queryKey)).toBeDefined();
  expect(screen.getByRole('button', { name: 'View October welcome' })).toBe(view);
  expect(screen.queryByText('Something went wrong. Please try again.')).toBeNull();
});

it('offers a retry when the first read of the gym options fails', async () => {
  get.mockResolvedValue({ response: { ok: false, status: 500 } });
  start();
  expect(await screen.findByText('Something went wrong. Please try again.')).toBeDefined();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeDefined();
});
