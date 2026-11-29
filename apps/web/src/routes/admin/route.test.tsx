// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { Route } from './route.js';
const AdminLayout = Route.options.component!;

const boot = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock('../../app/context.js', () => ({ useBootstrap: () => boot.state, useShellServices: () => ({ signOut: vi.fn() }) }));
vi.mock('../../app/admin-shell.js', () => ({ AdminShell: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('../../features/health/update-banner.js', () => ({ UpdateBanner: () => null }));
vi.mock('@tanstack/react-router', async (original) => ({ ...await original<typeof import('@tanstack/react-router')>(),
  Outlet: () => <input aria-label="Typed"/>, Navigate: ({ to }: { to: string }) => <p>{'to ' + to}</p> }));

const data = { gym: { id: '01900000-0000-7000-8000-000000000001' }, session: { roles: ['owner'], member: null } };
const cache = new QueryClient();
const layout = () => <QueryClientProvider client={cache}><AdminLayout/></QueryClientProvider>;
const failed = 'Unable to load your gym. Please try again.';
afterEach(cleanup);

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
});
