// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { clearStoredReturnTo, readStoredReturnTo, rememberReturnTo } from '../../app/return-to.js';
import { Route } from './route.js';
const AdminLayout = Route.options.component!;

const boot = vi.hoisted(() => ({ state: {} as Record<string, unknown>,
  location: { pathname: '/admin', searchStr: '', hash: '' } }));
vi.mock('../../app/context.js', () => ({ useBootstrap: () => boot.state, useShellServices: () => ({ signOut: vi.fn() }) }));
vi.mock('../../app/admin-shell.js', () => ({ AdminShell: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../../features/health/update-banner.js', () => ({ UpdateBanner: () => null }));
vi.mock('@tanstack/react-router', async (original) => ({ ...await original<typeof import('@tanstack/react-router')>(),
  useRouterState: ({ select }: { select: (state: { location: typeof boot.location }) => unknown }) => select({ location: boot.location }),
  Outlet: () => <input aria-label="Typed"/>,
  Navigate: ({ to, href, search }: { to: string; href?: string; search?: { returnTo?: string } }) =>
    <p>{'to ' + (href ?? to) + (search?.returnTo ? ' returnTo=' + search.returnTo : '')}</p> }));

const data = { gym: { id: '01900000-0000-7000-8000-000000000001' }, session: { roles: ['owner'], member: null } };
const cache = new QueryClient();
const layout = () => <QueryClientProvider client={cache}><AdminLayout/></QueryClientProvider>;
const failed = 'Unable to load your gym. Please try again.';
afterEach(() => { cleanup(); boot.location = { pathname: '/admin', searchStr: '', hash: '' }; clearStoredReturnTo(); });

describe('the admin layout and the shell summary', () => {
  it('keeps the screen and its typed input when a later read fails', async () => {
    boot.state = { isPending: false, isError: false, data, refetch: vi.fn() };
    const user = userEvent.setup(), view = render(layout());
    await user.type(screen.getByRole('textbox', { name: 'Typed' }), 'kept');
    boot.state = { ...boot.state, isError: true };
    view.rerender(layout());
    expect(screen.getByRole('textbox', { name: 'Typed' })).toHaveProperty('value', 'kept');
    expect(screen.queryByText(failed)).toBeNull();
  });
  it('shows its load error with a retry while there is no summary', async () => {
    const refetch = vi.fn();
    boot.state = { isPending: false, isError: true, data: undefined, refetch };
    const user = userEvent.setup(); render(layout());
    expect(screen.getByText(failed)).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });
  it('shows no screen while the first read is pending', () => {
    boot.state = { isPending: true, isError: false, data: undefined, refetch: vi.fn() };
    render(layout());
    expect(screen.queryByRole('textbox', { name: 'Typed' })).toBeNull();
  });
  it('still sends a signed-out session to sign in after a failed read', () => {
    boot.state = { isPending: false, isError: true, data: { ...data, session: null }, refetch: vi.fn() };
    render(layout());
    expect(screen.getByText('to /login')).toBeDefined();
  });
  it('keeps the screen while another page loads, and renders nothing for a signed-out visitor on the way to sign in', async () => {
    boot.state = { isPending: false, isError: false, data, refetch: vi.fn() };
    const user = userEvent.setup(), view = render(layout());
    await user.type(screen.getByRole('textbox', { name: 'Typed' }), 'kept');
    boot.location = { pathname: '/kiosk', searchStr: '', hash: '' };
    view.rerender(layout());
    expect(screen.getByRole('textbox', { name: 'Typed' })).toHaveProperty('value', 'kept');
    cleanup();
    boot.state = { ...boot.state, data: { ...data, session: null } };
    boot.location = { pathname: '/login', searchStr: '?returnTo=%2Fadmin%2Faccount', hash: '' };
    render(layout());
    expect(screen.queryByText(/^to /)).toBeNull();
  });
  it('carries a deep link path and query when redirecting a signed-out visitor to sign in', () => {
    boot.location = { pathname: '/admin/account', searchStr: '?type=t1', hash: '' };
    boot.state = { isPending: false, isError: false, data: { ...data, session: null }, refetch: vi.fn() };
    render(layout());
    expect(screen.getByText('to /login returnTo=/admin/account?type=t1')).toBeDefined();
  });
  it('forwards a signed-in visitor from /admin to a stored return-to for their area and clears it', () => {
    rememberReturnTo(data.gym.id, '/admin/account?type=t1', 'tab');
    boot.state = { isPending: false, isError: false, data, refetch: vi.fn() };
    render(layout());
    expect(screen.getByText('to /admin/account?type=t1')).toBeDefined();
    expect(readStoredReturnTo(data.gym.id)).toBeNull();
  });
  it('forwards a signed-in member from /admin to a stored portal return-to and ignores an admin one', () => {
    rememberReturnTo(data.gym.id, '/portal/credentials?member=m1&type=t1', { email: 'mia@example.test' });
    boot.state = { isPending: false, isError: false, data: { ...data, session: { roles: [], member: true, email: 'mia@example.test' } }, refetch: vi.fn() };
    render(layout());
    expect(screen.getByText('to /portal/credentials?member=m1&type=t1')).toBeDefined();
    expect(readStoredReturnTo(data.gym.id)).toBeNull();
    cleanup();
    rememberReturnTo(data.gym.id, '/admin/account?type=t1', { email: 'mia@example.test' });
    render(layout());
    expect(screen.getByText('to /portal')).toBeDefined();
    expect(readStoredReturnTo(data.gym.id)).toBeNull();
  });
  it('does not forward another person who signs in within 15 minutes, and drops the saved link', () => {
    rememberReturnTo(data.gym.id, '/admin/account?type=t1', { email: 'owner@example.test' });
    boot.state = { isPending: false, isError: false, data: { ...data, session: { ...data.session, email: 'other@example.test' } }, refetch: vi.fn() };
    render(layout());
    expect(screen.queryByText(/^to /)).toBeNull();
    expect(readStoredReturnTo(data.gym.id)).toBeNull();
  });
  it('forwards the same person once, and a second tab holding no copy does not forward later', () => {
    rememberReturnTo(data.gym.id, '/admin/account?type=t1', { email: 'owner@example.test' });
    // The first tab holds no copy of its own: only the browser's entry exists, and the tab that opens the link clears it.
    expect(sessionStorage.length).toBe(0);
    boot.state = { isPending: false, isError: false, data: { ...data, session: { ...data.session, email: 'Owner@example.test' } }, refetch: vi.fn() };
    render(layout());
    expect(screen.getByText('to /admin/account?type=t1')).toBeDefined();
    cleanup();
    render(layout());
    expect(screen.queryByText(/^to /)).toBeNull();
  });
});
