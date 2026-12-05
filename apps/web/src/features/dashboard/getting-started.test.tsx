// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { StaffRole } from '@plaingym/shared';
import { api } from '../../lib/api.js';
import { GettingStarted } from './getting-started.js';

vi.mock('../../lib/api.js', () => ({ api: { GET: vi.fn() } }));
const checklist = (status = 'needs_attention') => ({ data: { revision: 3, billingEnabled: false, memberEmailsEnabled: false,
  memberSmsEnabled: false,
  items: [{ id: 'members_imported', status, message: 'Members' }] } });
/** `region: null` is a gym without a country. */
function start(roles: StaffRole[] = ['owner'], gymId = 'gym-a', options: { region?: string | null; newGym?: boolean } = {}) {
  const region = options.region === null ? undefined : options.region ?? 'CA', newGym = options.newGym ?? true;
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return { cache, ...render(<QueryClientProvider client={cache}><GettingStarted gymId={gymId} roles={roles} region={region} newGym={newGym}/></QueryClientProvider>) };
}
beforeEach(() => { vi.mocked(api.GET).mockReset().mockResolvedValue({ response: new Response(), data: checklist() } as Awaited<ReturnType<typeof api.GET>>); });
afterEach(cleanup);
describe('getting started on an empty gym dashboard', () => {
  it('offers classes, plans, adding or importing members and the go-live checklist', async () => {
    start();
    await screen.findByRole('heading', { name: 'Get your gym ready' });
    for (const [name, href] of [['Add classes', '/admin/schedule'], ['Add membership plans', '/admin/billing/plans'],
      ['Add members', '/admin/members'], ['Import members', '/admin/imports'], ['Review go-live checklist', '/admin/settings#settingsSections.settings.go-live']] as const) {
      expect(screen.getByRole('link', { name }).getAttribute('href')).toBe(href);
    }
    expect(api.GET).toHaveBeenCalledWith('/api/settings/go-live', expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }));
  });
  it('hides once the gym has members, including a roster with no active members', async () => {
    vi.mocked(api.GET).mockResolvedValue({ response: new Response(), data: checklist('ready') } as Awaited<ReturnType<typeof api.GET>>);
    const { cache } = start();
    await waitFor(() => expect(cache.getQueryState(['dashboard-getting-started', 'gym-a', ['owner']])?.status).toBe('success'));
    expect(screen.queryByRole('heading')).toBeNull();
    // A roster with members stops polling the checklist.
    const query = cache.getQueryCache().find({ queryKey: ['dashboard-getting-started', 'gym-a', ['owner']] })!;
    const interval = query.observers[0]!.options.refetchInterval;
    expect(typeof interval === 'function' ? interval(query) : interval).toBe(false);
  });
  it.each<StaffRole[]>([['coach'], ['front_desk']])('does not read owner readiness for %s', (role) => {
    start([role]);
    expect(api.GET).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading')).toBeNull();
  });
  it('hides instead of inventing readiness after a failed read', async () => {
    vi.mocked(api.GET).mockRejectedValue(new Error('private detail'));
    const { cache } = start();
    await waitFor(() => expect(cache.getQueryState(['dashboard-getting-started', 'gym-a', ['owner']])?.status).toBe('error'));
    expect(screen.queryByRole('heading')).toBeNull();
    expect(document.body.textContent).not.toContain('private detail');
  });
  it('uses a new cache entry when the gym changes', async () => {
    const view = start(); await screen.findByRole('heading');
    view.rerender(<QueryClientProvider client={view.cache}><GettingStarted gymId="gym-b" roles={['owner']} region="CA" newGym/></QueryClientProvider>);
    await waitFor(() => expect(api.GET).toHaveBeenCalledTimes(2));
    expect(view.cache.getQueryData(['dashboard-getting-started', 'gym-a', ['owner']])).toBeDefined();
  });
});
describe('choosing the country on the dashboard', () => {
  const country = () => screen.queryByRole('link', { name: 'Choose your country' });
  it('offers it to a gym without a country, even once it has members, and links to the general settings', async () => {
    const view = start(['owner'], 'gym-a', { region: null, newGym: false });
    expect(screen.getByRole('heading', { name: 'Add your gym\'s country' })).toBeDefined();
    expect(screen.getByText('Your gym has no country yet. Choose it under Language and region in Gym details.')).toBeDefined();
    expect(screen.queryByText(/first members/)).toBeNull();
    expect(country()!.getAttribute('href')).toBe('/admin/settings#language-and-region');
    expect(screen.queryByRole('link', { name: 'Add classes' })).toBeNull();
    // An upgraded gym's readiness isn't read just for the country.
    expect(api.GET).not.toHaveBeenCalled();
    // Once a country is saved, the item goes, and with nothing else to do so does the panel.
    view.rerender(<QueryClientProvider client={view.cache}><GettingStarted gymId="gym-a" roles={['owner']} region="BR" newGym={false}/></QueryClientProvider>);
    expect(screen.queryByRole('heading')).toBeNull();
  });
  it('shows beside the first steps of a new gym', async () => {
    start(['admin'], 'gym-a', { region: null });
    // The title holds while the first steps are still being read.
    expect(screen.getByRole('heading', { name: 'Get your gym ready' })).toBeDefined();
    expect(await screen.findByRole('link', { name: 'Add classes' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Get your gym ready' })).toBeDefined();
    expect(screen.getByText('Start with these steps to welcome your first members.')).toBeDefined();
    expect(country()!.getAttribute('href')).toBe('/admin/settings#settingsSections.settings.general');
  });
  it('is the only item for a gym with no active members whose roster is already filled', async () => {
    vi.mocked(api.GET).mockResolvedValue({ response: new Response(), data: checklist('ready') } as Awaited<ReturnType<typeof api.GET>>);
    start(['owner'], 'gym-a', { region: null });
    expect(await screen.findByRole('heading', { name: 'Add your gym\'s country' })).toBeDefined();
    expect(country()!.getAttribute('href')).toBe('/admin/settings#language-and-region');
  });
  it.each<StaffRole[]>([['coach'], ['front_desk']])('is not offered to %s, who can\'t change it', (role) => {
    start([role], 'gym-a', { region: null, newGym: false });
    expect(screen.queryByRole('heading')).toBeNull();
  });
});
