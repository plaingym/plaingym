// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CredentialType, ShellBootstrap } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../app/context.js';
import { createShellServices } from '../../app/services.js';
import type { CredentialClient } from './api.js';
import { CredentialTypeEditor } from './type-editor.js';

const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const bootstrap = { gym: { id: id(1), name: 'Academy', timezone: 'America/New_York', currency: 'USD', enabledModules: [] },
  session: { userId: id(6), displayName: 'Owner', roles: ['owner'], member: false }, login: { password: true, magicLink: false } } as unknown as ShellBootstrap;
const cache = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function app(client: QueryClient, node: ReactNode) {
  return <QueryClientProvider client={client}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>{node}</ShellServicesContext.Provider>
  </QueryClientProvider>;
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const type: CredentialType = { id: id(10), name: 'Governing body membership', holders: 'members', hasNumber: true, expires: true, validityMonths: 12,
  restricted: false, allowsProof: false, allowsSelfSubmission: false, proofRetention: 'keep', reminderDays: [], remindOnDay: false, warn: false,
  requiredToCheckIn: false, checkInGraceDays: 14, checkInRequiredSince: null, requiredForPromotion: false, requiredToCoach: 'off',
  classTagIds: [], archivedAt: null, createdAt: '2026-03-01T15:00:00Z', revision: 4, inUse: false };

describe('the credential type editor', () => {
  const editor = (record: CredentialType) => <CredentialTypeEditor record={record} canRestrict client={{} as CredentialClient}
    close={vi.fn()} saved={vi.fn()} changed={vi.fn()}/>;
  const warn = () => screen.getByRole('checkbox', { name: 'Warn staff' }) as HTMLInputElement;
  const required = () => screen.getByRole('checkbox', { name: 'Required to check in' }) as HTMLInputElement;
  const grace = () => screen.getByRole('spinbutton', { name: 'Grace period (days)' }) as HTMLInputElement;

  it('shows another admin\'s change in its option panels once the types reload, and saves with it', async () => {
    const user = userEvent.setup(), client = cache(), calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ data: { ...type, warn: false, requiredToCheckIn: true, checkInGraceDays: 7, revision: 6 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    const view = render(app(client, editor(type)));
    expect(warn().checked).toBe(false);
    expect(required().checked).toBe(false);
    expect(grace().value).toBe('14');
    // Another admin turned warnings and the check-in requirement on; the section reloads its types.
    view.rerender(app(client, editor({ ...type, warn: true, requiredToCheckIn: true, checkInGraceDays: 7, revision: 5 })));
    expect(warn().checked).toBe(true);
    expect(required().checked).toBe(true);
    expect(grace().value).toBe('7');
    expect((screen.getByRole('button', { name: 'Save warnings' }) as HTMLButtonElement).disabled).toBe(true);
    // A save now starts from what the other admin saved, with its revision.
    await user.click(warn());
    await user.click(screen.getByRole('button', { name: 'Save warnings' }));
    expect(await screen.findByText('Warnings saved.')).toBeDefined();
    expect(calls).toEqual([{ url: `/api/credentials/types/${type.id}/warn`, body: { revision: 5, warn: false } }]);
  });

  it('starts from the saved values after a save, so a later reload still shows another admin\'s change', async () => {
    const user = userEvent.setup(), client = cache();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: { ...type, checkInGraceDays: 7, revision: 5 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } })));
    const view = render(app(client, editor(type)));
    await user.clear(grace());
    await user.type(grace(), '007');
    await user.click(screen.getByRole('button', { name: 'Save check-in requirement' }));
    expect(await screen.findByText('Check-in requirement saved.')).toBeDefined();
    expect(grace().value).toBe('7');
    // The section reloads the saved type, then another admin changes the grace period.
    view.rerender(app(client, editor({ ...type, checkInGraceDays: 7, revision: 5 })));
    view.rerender(app(client, editor({ ...type, checkInGraceDays: 30, revision: 6 })));
    expect(grace().value).toBe('30');
  });

  it('keeps an edit in progress when the types reload', async () => {
    const user = userEvent.setup(), client = cache();
    const view = render(app(client, editor(type)));
    await user.clear(grace());
    await user.type(grace(), '30');
    view.rerender(app(client, editor({ ...type, warn: true, revision: 5 })));
    expect(grace().value).toBe('30');
    expect(warn().checked).toBe(true);
  });
});
