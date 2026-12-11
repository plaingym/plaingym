// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { StaffRole } from '@plaingym/shared';
import type { CredentialType, ShellBootstrap } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../app/context.js';
import { createShellServices } from '../../app/services.js';
import type { CredentialClient } from './api.js';
import WarnOption from './options/warn.type.js';
import { typeOptionPanels } from './options.js';
import { MemberCredentialWarnings, StaffCredentialWarnings } from './warning-badge.js';
import { stubWarnings, warning } from './warnings.test-helper.js';

const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
function bootstrap(role: StaffRole): ShellBootstrap {
  return { gym: { id: id(1), name: 'Academy', timezone: 'America/New_York', currency: 'USD', enabledModules: [] },
    session: { userId: id(6), displayName: 'Test User', roles: [role], member: false }, login: { password: true, magicLink: false } } as ShellBootstrap;
}
function view(node: ReactNode, role: StaffRole = 'front_desk') {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={cache}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap(role))}>{node}</ShellServicesContext.Provider>
  </QueryClientProvider>);
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('credential warning badges', () => {
  it('reads every row of a screen in one request and badges each lapsed holder by state', async () => {
    const ada = id(2), bo = id(3), cy = id(4), sam = id(5);
    const { requests } = stubWarnings([
      warning('member', ada, { state: 'expired', expiresOn: '2026-03-01', typeName: 'Governing body membership' }),
      warning('member', ada, { state: 'missing', typeId: id(901) }),
      warning('member', bo, { state: 'expiring', expiresOn: '2026-03-20', typeName: 'Governing body membership' }),
      warning('member', cy, { state: 'pending' }),
      warning('staff', sam, { state: 'expired', typeName: 'First aid' }),
    ]);
    const batch = [ada, bo, cy];
    view(<ul>{batch.map(memberId => <li key={memberId} data-testid={memberId}><MemberCredentialWarnings memberId={memberId} batch={batch}/></li>)}
      <li><StaffCredentialWarnings staffProfileId={sam}/></li></ul>);
    expect(await screen.findByText('Governing body membership: expired Mar 1, 2026')).toBeDefined();
    expect(screen.getByText('Safeguarding course: missing')).toBeDefined();
    expect(screen.getByText('Governing body membership: expires Mar 20, 2026')).toBeDefined();
    expect(screen.getByText('Safeguarding course: waiting for review')).toBeDefined();
    expect(await screen.findByText('First aid: expired')).toBeDefined();
    // The three member rows share one read; the staff badge, read on its own, makes the second.
    expect(requests).toEqual([{ memberIds: [ada, bo, cy].sort(), staffProfileIds: [] }, { memberIds: [], staffProfileIds: [sam] }]);
  });

  it('reads a holder the batch leaves out together with the batch, such as a coach no longer on offer', async () => {
    const { requests } = stubWarnings([warning('staff', id(7), { typeName: 'First aid' })]);
    view(<StaffCredentialWarnings staffProfileId={id(7)} batch={[id(5), id(6)]}/>);
    expect(await screen.findByText('First aid: missing')).toBeDefined();
    expect(requests).toEqual([{ memberIds: [], staffProfileIds: [id(5), id(6), id(7)] }]);
  });
  it('keeps the rows\' badges while a batch that grew (a check-in just recorded) loads', async () => {
    const ada = id(2), bo = id(3);
    stubWarnings([warning('member', ada, { state: 'expired' })]);
    function Roster() {
      const [batch, setBatch] = useState([ada]);
      return <><button type="button" onClick={() => setBatch([ada, bo])}>Grow</button>
        <MemberCredentialWarnings memberId={ada} batch={batch}/></>;
    }
    view(<Roster/>);
    expect(await screen.findByText('Safeguarding course: expired')).toBeDefined();
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    await userEvent.setup().click(screen.getByRole('button', { name: 'Grow' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(screen.getByText('Safeguarding course: expired')).toBeDefined();
  });
  it('shows nothing for a holder without warnings, for no holder, or without the app around it', async () => {
    const { requests } = stubWarnings([warning('member', id(2))]);
    const { container } = view(<><MemberCredentialWarnings memberId={id(3)}/><StaffCredentialWarnings staffProfileId={null}/></>);
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(container.querySelector('[data-credential-warnings]')).toBeNull();
    cleanup();
    const bare = render(<MemberCredentialWarnings memberId={id(2)}/>);
    expect(bare.container.innerHTML).toBe('');
    expect(requests).toHaveLength(1);
  });
});

describe('the warn option', () => {
  const type: CredentialType = { id: id(10), name: 'First aid', holders: 'staff', hasNumber: false, expires: true, validityMonths: 36,
    restricted: false, allowsProof: false, allowsSelfSubmission: false, proofRetention: 'keep', reminderDays: [], remindOnDay: false, warn: false,
    requiredToCheckIn: false, checkInGraceDays: 14, checkInRequiredSince: null, requiredForPromotion: false, requiredToCoach: 'off',
    classTagIds: [], archivedAt: null, createdAt: '2026-03-01T15:00:00Z', revision: 4, inUse: false };

  it('is one of the type editor panels', () => {
    expect(typeOptionPanels().map(panel => panel.id)).toContain('./options/warn.type.tsx');
  });

  it('saves warn with the type revision, and says so', async () => {
    const user = userEvent.setup(), saved = vi.fn(), calls: { url: string; body: unknown; method: string | undefined }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ data: { ...type, warn: true, revision: 5 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    render(<WarnOption type={type} client={{} as CredentialClient} saved={saved}/>);
    const save = screen.getByRole('button', { name: 'Save warnings' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: 'Warn staff' }));
    await user.click(save);
    expect(await screen.findByRole('status')).toHaveProperty('textContent', 'Warnings saved.');
    expect(calls).toEqual([{ url: `/api/credentials/types/${type.id}/warn`, method: 'PUT', body: { revision: 4, warn: true } }]);
    expect(saved).toHaveBeenCalledOnce();
    // Before the reloaded type arrives, a second save sends the revision the first one returned.
    expect(save.disabled).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: 'Warn staff' }));
    await user.click(save);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]!.body).toEqual({ revision: 5, warn: false });
  });

  it('explains a conflict, and that a restricted type warns only owners and admins', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'conflict', message: 'Conflict' } }), { status: 409 })));
    render(<WarnOption type={{ ...type, restricted: true }} client={{} as CredentialClient} saved={vi.fn()}/>);
    expect(screen.getByText(/Only owners and admins see warnings for a restricted type\./)).toBeDefined();
    await user.click(screen.getByRole('checkbox', { name: 'Warn staff' }));
    await user.click(screen.getByRole('button', { name: 'Save warnings' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Someone else changed this type. Close it and open it again.');
  });
});
