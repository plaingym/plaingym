// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { bootstrapKey, ShellServicesContext } from '../../../app/context.js';
import { createShellServices, type ShellBootstrap, type ShellServices } from '../../../app/services.js';
import { PortalClaim } from './claim.js';

const bootstrap: ShellBootstrap = {
  gym: { id: '01900000-0000-7000-8000-000000000001', name: 'Training Academy', timezone: 'UTC', currency: 'USD', enabledModules: [] },
  session: null, login: { password: true, magicLink: false },
};

beforeEach(() => { history.replaceState(null, '', '/portal/claim#invite-token'); });
afterEach(() => { cleanup(); history.replaceState(null, '', '/'); });
function start(loadBootstrap: ShellServices['loadBootstrap']) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={cache}>
    <ShellServicesContext.Provider value={createShellServices(loadBootstrap)}><PortalClaim /></ShellServicesContext.Provider>
  </QueryClientProvider>);
  return cache;
}

it('keeps a typed password when a background read of the gym fails', async () => {
  const cache = start(async () => bootstrap);
  const field = await screen.findByLabelText('Password (12–128 characters)') as HTMLInputElement;
  await userEvent.type(field, 'a-long-password-1');
  await act(() => cache.fetchQuery({ queryKey: bootstrapKey, queryFn: async () => { throw new Error('offline'); } }).catch(() => undefined));
  // The query cache tells the screen about the failure on the next timer turn.
  await act(() => new Promise<void>(resolve => { setTimeout(resolve); }));
  expect(cache.getQueryState(bootstrapKey)?.status).toBe('error');
  expect(cache.getQueryData(bootstrapKey)).toBeDefined();
  expect(screen.getByLabelText('Password (12–128 characters)')).toBe(field);
  expect(field.value).toBe('a-long-password-1');
  expect(screen.queryByText('Something went wrong. Please try again.')).toBeNull();
});

it('offers a retry when the first read of the gym fails', async () => {
  start(async () => { throw new Error('offline'); });
  expect(await screen.findByText('Something went wrong. Please try again.')).toBeDefined();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeDefined();
});
