// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CredentialType, ShellBootstrap } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../app/context.js';
import { createShellServices } from '../../app/services.js';
import type { CredentialClient } from './api.js';
import CheckinOption from './options/checkin.type.js';
import { typeOptionPanels } from './options.js';

const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const bootstrap = { gym: { id: id(1), name: 'Academy', timezone: 'America/New_York', currency: 'USD', enabledModules: [] },
  session: { userId: id(6), displayName: 'Owner', roles: ['owner'], member: false }, login: { password: true, magicLink: false } } as unknown as ShellBootstrap;
function view(node: ReactNode) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={cache}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap)}>{node}</ShellServicesContext.Provider>
  </QueryClientProvider>);
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const type: CredentialType = { id: id(10), name: 'Governing body membership', holders: 'members', hasNumber: true, expires: true, validityMonths: 12,
  restricted: false, allowsProof: false, allowsSelfSubmission: false, proofRetention: 'keep', reminderDays: [], remindOnDay: false, warn: false,
  requiredToCheckIn: false, checkInGraceDays: 14, checkInRequiredSince: null, requiredForPromotion: false, requiredToCoach: 'off',
  classTagIds: [], archivedAt: null, createdAt: '2026-03-01T15:00:00Z', revision: 4, inUse: false };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('the check-in requirement option', () => {
  it('is one of the type editor panels', () => {
    expect(typeOptionPanels().map(panel => panel.id)).toContain('./options/checkin.type.tsx');
  });

  it('turns the requirement on with its grace period and the type revision, and says so', async () => {
    const user = userEvent.setup(), saved = vi.fn(), calls: { url: string; method: string | undefined; body: unknown }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: JSON.parse(String(init?.body)) });
      return json({ data: { ...type, requiredToCheckIn: true, checkInGraceDays: 7, checkInRequiredSince: '2026-03-10T15:00:00.000Z', revision: 5 } });
    }));
    view(<CheckinOption type={type} client={{} as CredentialClient} saved={saved}/>);
    const save = screen.getByRole('button', { name: 'Save check-in requirement' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: 'Required to check in' }));
    const grace = screen.getByLabelText('Grace period (days)');
    await user.clear(grace);
    expect(save.disabled).toBe(true);
    await user.type(grace, '7');
    await user.click(save);
    expect(await screen.findByRole('status')).toHaveProperty('textContent', 'Check-in requirement saved.');
    expect(calls).toEqual([{ url: `/api/credentials/types/${type.id}/checkin`, method: 'PUT',
      body: { revision: 4, requiredToCheckIn: true, checkInGraceDays: 7 } }]);
    expect(saved).toHaveBeenCalledOnce();
    expect(screen.getByText(/^Required since /)).toBeDefined();
    // Before the reloaded type arrives, a second save sends the revision the first one returned.
    await user.click(screen.getByRole('checkbox', { name: 'Required to check in' }));
    await user.click(save);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.body).toEqual({ revision: 5, requiredToCheckIn: false, checkInGraceDays: 7 });
  });

  it('refuses a grace period out of range before sending it, and explains a conflict', async () => {
    const user = userEvent.setup(), fetch = vi.fn(async () => json({ error: { code: 'conflict', message: 'Conflict' } }, 409));
    vi.stubGlobal('fetch', fetch);
    view(<CheckinOption type={{ ...type, restricted: true }} client={{} as CredentialClient} saved={vi.fn()}/>);
    expect(screen.getByText(/The kiosk never names the credential\./)).toBeDefined();
    const grace = screen.getByLabelText('Grace period (days)'), save = screen.getByRole('button', { name: 'Save check-in requirement' }) as HTMLButtonElement;
    await user.clear(grace); await user.type(grace, '366');
    expect(save.disabled).toBe(true);
    expect(grace.getAttribute('aria-invalid')).toBe('true');
    await user.clear(grace); await user.type(grace, '0');
    await user.click(save);
    expect((await screen.findByRole('alert')).textContent).toBe('Someone else changed this type. Close it and open it again.');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('explains that a type holding only staff can\'t be required to check in', () => {
    view(<CheckinOption type={{ ...type, holders: 'staff' }} client={{} as CredentialClient} saved={vi.fn()}/>);
    expect(screen.getByText('This type holds only staff, so it can\'t be required to check in.')).toBeDefined();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});
