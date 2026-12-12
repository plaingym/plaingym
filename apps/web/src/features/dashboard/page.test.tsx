// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import type { StaffRole } from '@plaingym/shared';
import type { MatDashboardWidget } from '@plaingym/shared/contracts';
import type { ShellBootstrap } from '../../app/services.js';
import { useBootstrap } from '../../app/context.js';
import { api } from '../../lib/api.js';
import { DashboardPage } from './page.js';
import { DashboardWidgets } from './widgets.js';
import { registration } from './registrations.js';

vi.mock('../../app/context.js', () => ({ useBootstrap: vi.fn() }));
vi.mock('../../lib/api.js', () => ({ api: { GET: vi.fn() } }));
// Billing has its own request, permission, cache and rendering coverage in billing.test.tsx.
vi.mock('./billing.widgets.js', () => ({ BillingDashboardPanel: () => null, billingWidgetViews: [] }));
const generatedAt = '2026-10-22T12:00:00Z';
const memberId = '01900000-0000-7000-8000-000000000010';
const widgets: MatDashboardWidget[] = [
  { id: 'active_members', titleKey: 'dashboard/dashboard:widget.active_members', status: 'ready', count: 12 },
  { id: 'not_seen', titleKey: 'dashboard/dashboard:widget.not_seen', status: 'ready', days: 14, count: 1200,
    members: [{ memberId, firstName: 'Alex', lastName: 'River', lastSeenAt: null }] },
  { id: 'promotion_ready', titleKey: 'dashboard/dashboard:widget.promotion_ready', status: 'ready', count: 0, members: [] },
];
function bootstrap(roles: StaffRole[] = ['owner'], gymId = 'gym-a', timezone = 'UTC') {
  const data: ShellBootstrap = { gym: { id: gymId, name: 'Academy', timezone, currency: 'USD', enabledModules: [] }, session: { userId: 'user', displayName: 'Test User', roles, member: false }, login: { password: true, magicLink: false } };
  vi.mocked(useBootstrap).mockReturnValue(new QueryObserver(new QueryClient(), { queryKey: ['bootstrap'], queryFn: async () => data, initialData: data }).getCurrentResult());
}
function start() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><DashboardPage/></QueryClientProvider>);
  return { ...view, client };
}
beforeEach(() => {
  bootstrap();
  vi.mocked(api.GET).mockResolvedValue({ response: new Response(), data: { data: { generatedAt, hasRankedPrograms: true, widgets } } } as Awaited<ReturnType<typeof api.GET>>);
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });
describe('dashboard page', () => {
  it('uses the bootstrap timezone for last visits as well as the header', async () => {
    bootstrap(['owner'], 'gym-a', 'America/Los_Angeles');
    vi.mocked(api.GET).mockResolvedValue({ response: new Response(), data: { data: { generatedAt, hasRankedPrograms: true, widgets: [
      { id: 'not_seen', titleKey: 'dashboard/dashboard:widget.not_seen', status: 'ready', days: 14, count: 1,
        members: [{ memberId, firstName: 'Alex', lastName: 'River', lastSeenAt: '2026-11-02T00:30:00Z' }] },
    ] } } } as Awaited<ReturnType<typeof api.GET>>);
    start();
    expect(await screen.findByText('Nov 1, 2026')).toBeDefined();
  });
  it('renders live mat metrics, member links, empty states and truncation, and refreshes', async () => {
    start();
    await screen.findByRole('heading', { name: 'Active members' });
    expect(screen.getByText('12')).toBeDefined();
    expect(screen.getByRole('link', { name: 'Alex River' }).getAttribute('href')).toBe('/admin/members/' + memberId);
    expect(screen.getByText('Showing 1 of 1,200 members.')).toBeDefined();
    expect(screen.getByText('No members are ready for promotion yet.')).toBeDefined();
    expect(document.body.textContent).not.toContain('dashboard/dashboard:');
    expect(api.GET).toHaveBeenCalledWith('/api/dashboard', expect.objectContaining({ cache: 'no-store', signal: expect.any(AbortSignal) }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.GET).toHaveBeenCalledTimes(2));
    expect(registration.adminNav?.[0]?.enabled).toBe(true);
  });
  it('titles the country item for an established gym only once the dashboard is read', async () => {
    let answer!: (value: Awaited<ReturnType<typeof api.GET>>) => void;
    vi.mocked(api.GET).mockReturnValue(new Promise(resolve => { answer = resolve; }) as ReturnType<typeof api.GET>);
    start();
    const link = () => screen.getByRole('link', { name: 'Choose your country' }).getAttribute('href');
    // A new gym's first steps may still follow.
    expect(screen.getByRole('heading', { name: 'Get your gym ready' })).toBeDefined();
    expect(link()).toBe('/admin/settings#settingsSections.settings.general');
    answer({ response: new Response(), data: { data: { generatedAt, hasRankedPrograms: true, widgets } } } as Awaited<ReturnType<typeof api.GET>>);
    expect(await screen.findByRole('heading', { name: 'Add your gym\'s country' })).toBeDefined();
    expect(link()).toBe('/admin/settings#language-and-region');
  });
  it.each(['owner', 'coach'] as const)('shows a %s of a new gym no zero tiles', async role => {
    bootstrap([role]);
    vi.mocked(api.GET).mockImplementation((async (path: string) => path === '/api/settings/go-live'
      ? { response: new Response(), data: { data: { revision: 1, billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false,
        items: [{ id: 'members_imported', status: 'needs_attention', message: 'Members' }] } } }
      : { response: new Response(), data: { data: { generatedAt, hasRankedPrograms: true, widgets: [
        { id: 'active_members', titleKey: 'dashboard/dashboard:widget.active_members', status: 'ready', count: 0 },
        { id: 'not_seen', titleKey: 'dashboard/dashboard:widget.not_seen', status: 'ready', days: 14, count: 0, members: [] },
        { id: 'promotion_ready', titleKey: 'dashboard/dashboard:widget.promotion_ready', status: 'ready', count: 0, members: [] },
      ] } } }) as never);
    start();
    if (role === 'owner') {
      await screen.findByRole('link', { name: 'Add classes' });
      expect(screen.queryByText('No active members yet')).toBeNull();
    } else {
      // A role that gets no first steps is told why the page is empty, with the next step.
      await screen.findByText('No active members yet');
    }
    for (const name of ['Active members', 'Not seen in 14+ days', 'Promotion ready'])
      expect(screen.queryByRole('heading', { name })).toBeNull();
    expect(screen.queryByText('0')).toBeNull();
  });
  it('keeps a new gym\'s tiles that have something to count', async () => {
    vi.mocked(api.GET).mockResolvedValue({ response: new Response(), data: { data: { generatedAt, hasRankedPrograms: true, widgets: [
      { id: 'active_members', titleKey: 'dashboard/dashboard:widget.active_members', status: 'ready', count: 0 },
      { id: 'sample.waiting', kind: 'count', titleKey: 'portal/access:waitingTitle', status: 'ready', count: 2 },
    ] } } } as Awaited<ReturnType<typeof api.GET>>);
    start();
    await screen.findByRole('heading', { name: 'Households awaiting portal confirmation' });
    expect(screen.queryByRole('heading', { name: 'Active members' })).toBeNull();
    expect(screen.queryByText('No active members yet')).toBeNull();
  });
  it('leaves the promotion widget out in a gym without a ranked program', async () => {
    vi.mocked(api.GET).mockResolvedValue({ response: new Response(), data: { data: { generatedAt, hasRankedPrograms: false, widgets } } } as Awaited<ReturnType<typeof api.GET>>);
    start();
    await screen.findByRole('heading', { name: 'Active members' });
    expect(screen.getByRole('heading', { name: 'Not seen in 14+ days' })).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'Promotion ready' })).toBeNull();
    expect(screen.queryByText('No members are ready for promotion yet.')).toBeNull();
  });
  it('hides promotion data from front desk even if a stale response contains it', async () => {
    bootstrap(['front_desk']); start();
    await screen.findByRole('heading', { name: 'Active members' });
    expect(screen.queryByRole('heading', { name: 'Promotion ready' })).toBeNull();
  });
  it.each(['owner', 'admin', 'coach', 'front_desk'] as const)('shows %s the classes needing cover only with schedule management', async role => {
    bootstrap([role]);
    const classHref = '/admin/schedule?session=' + memberId;
    vi.mocked(api.GET).mockResolvedValue({ response: new Response(), data: { data: { generatedAt, hasRankedPrograms: true, widgets: [widgets[0]!,
      { id: 'schedule.cover-requests', titleKey: 'schedule/schedule:coverTile.title', status: 'ready', kind: 'count', count: 21,
        items: [{ label: 'Fundamentals · 2026-12-03 18:00', href: classHref }] },
    ] } } } as Awaited<ReturnType<typeof api.GET>>);
    start();
    await screen.findByRole('heading', { name: 'Active members' });
    if (role === 'front_desk') {
      expect(screen.queryByRole('region', { name: 'Classes needing cover' })).toBeNull();
      return;
    }
    const card = within(screen.getByRole('region', { name: 'Classes needing cover' }));
    expect(card.queryByText('Classes whose coach asked for cover. Open one to take it.')).toBeNull();
    fireEvent.click(card.getByRole('button', { name: 'More about Classes needing cover' }));
    expect(card.getByText('Classes whose coach asked for cover. Open one to take it.')).toBeDefined();
    expect(card.getByRole('link', { name: 'Fundamentals · 2026-12-03 18:00' }).getAttribute('href')).toBe(classHref);
    expect(card.getByText('Showing 1 of 21.')).toBeDefined();
    expect(card.getByRole('link', { name: 'Schedule' }).getAttribute('href')).toBe('/admin/schedule');
  });
  it('denies portal-only identities before fetching', () => {
    bootstrap([]); start();
    expect(screen.getByRole('alert').textContent).toContain('do not have permission');
    expect(api.GET).not.toHaveBeenCalled();
  });
  it('shows safe load errors and retries', async () => {
    vi.mocked(api.GET).mockRejectedValueOnce(new Error('private database detail'));
    start();
    expect((await screen.findByRole('alert')).textContent).toContain('Unable to load');
    expect(document.body.textContent).not.toContain('private database');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByRole('heading', { name: 'Active members' });
  });
  it('isolates cached queries by gym and role when bootstrap changes', async () => {
    const view = start(); await screen.findByRole('heading', { name: 'Active members' });
    bootstrap(['front_desk'], 'gym-a');
    view.rerender(<QueryClientProvider client={view.client}><DashboardPage/></QueryClientProvider>);
    await waitFor(() => expect(api.GET).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('heading', { name: 'Promotion ready' })).toBeNull();
    bootstrap(['owner'], 'gym-b');
    view.rerender(<QueryClientProvider client={view.client}><DashboardPage/></QueryClientProvider>);
    await waitFor(() => expect(api.GET).toHaveBeenCalledTimes(3));
    expect(view.client.getQueryData(['dashboard', 'gym-a', ['owner']])).toBeDefined();
    await waitFor(() => expect(view.client.getQueryData(['dashboard', 'gym-b', ['owner']])).toBeDefined());
  });
  it('lists an extension widget\'s items as links, says how many more there are, and hides it once nothing is waiting', () => {
    const waiting = { id: 'sample.waiting', kind: 'count' as const, titleKey: 'portal/access:waitingTitle', status: 'ready' as const };
    const view = render(<DashboardWidgets timezone="UTC" roles={['owner']} widgets={[{ ...waiting, count: 25, items: [{ label: 'Adams household', href: '/admin/members/m1#memberTabs.portal-access' }] }]}/>);
    expect(screen.getByRole('heading', { name: 'Households awaiting portal confirmation' })).toBeDefined();
    expect(screen.getByRole('link', { name: 'Adams household' }).getAttribute('href')).toBe('/admin/members/m1#memberTabs.portal-access');
    expect(screen.getByText('Showing 1 of 25.')).toBeDefined();
    view.rerender(<DashboardWidgets timezone="UTC" roles={['owner']} widgets={[{ ...waiting, count: 0, items: [] }]}/>);
    expect(screen.queryByRole('heading', { name: 'Households awaiting portal confirmation' })).toBeNull();
    // A count-only extension widget (no items) still shows with a zero.
    view.rerender(<DashboardWidgets timezone="UTC" roles={['owner']} widgets={[{ ...waiting, count: 0 }]}/>);
    expect(screen.getByRole('heading', { name: 'Households awaiting portal confirmation' })).toBeDefined();
  });
  it('renders unavailable status without false zeroes and accepts extension renderers', () => {
    render(<DashboardWidgets timezone="UTC" roles={['owner']} widgets={[
      { id: 'active_members', titleKey: widgets[0]!.titleKey, status: 'unavailable', count: 0 },
      { id: 'sample.count', kind: 'count', titleKey: 'dashboard/dashboard:title', status: 'ready', count: 5 },
      { id: 'mrr', titleKey: 'dashboard/dashboard:title', status: 'ready', money: { currency: 'USD', amountCents: 12345 } },
    ]} views={[{ id: 'mrr', permission: 'billing.read', render: () => <p>USD 123.45</p> }]}/>);
    expect(screen.getByText('Temporarily unavailable')).toBeDefined();
    expect(screen.queryByText('0')).toBeNull();
    expect(screen.getByText('5')).toBeDefined();
    expect(screen.getByText('USD 123.45')).toBeDefined();
  });
});
