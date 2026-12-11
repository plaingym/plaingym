// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { StaffRole } from '@plaingym/shared';
import type { CoachLapse, CredentialType, ShellBootstrap } from '@plaingym/shared/contracts';
import { ShellServicesContext } from '../../app/context.js';
import { createShellServices } from '../../app/services.js';
import type { CredentialClient } from './api.js';
import RequirementsOption from './options/requirements.type.js';
import { typeOptionPanels } from './options.js';
import { CoachLapseBadges, refusalText, requirementErrorOf, RequirementOverride, useCoachLapses, withOverrideReason } from './requirements.js';

const id = (n: number) => '019a0af0-9c00-7000-8000-' + String(n).padStart(12, '0');
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const type: CredentialType = { id: id(10), name: 'Coaching certificate', holders: 'both', hasNumber: false, expires: true, validityMonths: 36,
  restricted: false, allowsProof: false, allowsSelfSubmission: false, proofRetention: 'keep', reminderDays: [], remindOnDay: false, warn: false,
  requiredToCheckIn: false, checkInGraceDays: 14, checkInRequiredSince: null, requiredForPromotion: false, requiredToCoach: 'off',
  classTagIds: [], archivedAt: null, createdAt: '2026-03-01T15:00:00Z', revision: 4, inUse: false };
const tags = [{ id: id(20), name: 'Kids', createdAt: '2026-03-01T15:00:00Z', revision: 1 }, { id: id(21), name: 'Adults', createdAt: '2026-03-01T15:00:00Z', revision: 1 }];
function bootstrap(role: StaffRole): ShellBootstrap {
  return { gym: { id: id(1), name: 'Academy', timezone: 'America/New_York', currency: 'USD', enabledModules: [] },
    session: { userId: id(6), displayName: 'Test User', roles: [role], member: false }, login: { password: true, magicLink: false } } as ShellBootstrap;
}
function view(node: ReactNode, role: StaffRole = 'owner') {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={cache}>
    <ShellServicesContext.Provider value={createShellServices(async () => bootstrap(role))}>{node}</ShellServicesContext.Provider>
  </QueryClientProvider>);
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('the requirements option', () => {
  it('is one of the type editor panels', () => {
    expect(typeOptionPanels().map(panel => panel.id)).toContain('./options/requirements.type.tsx');
  });

  it('saves promotion and tagged coaching with the type revision, and asks for a tag first', async () => {
    const user = userEvent.setup(), saved = vi.fn(), puts: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/schedule/tags')) return json({ data: tags, pagination: { limit: 100, offset: 0, total: 2 } });
      puts.push({ url, method: init?.method, body: JSON.parse(String(init?.body)) });
      return json({ data: { ...type, requiredForPromotion: true, requiredToCoach: 'tags', classTagIds: [id(20)], revision: 5 } });
    }));
    view(<RequirementsOption type={type} client={{} as CredentialClient} saved={saved}/>);
    const save = screen.getByRole('button', { name: 'Save requirements' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: 'Required for promotion' }));
    await user.selectOptions(screen.getByLabelText('Required to coach'), 'tags');
    await user.click(save);
    expect((await screen.findByRole('alert')).textContent).toBe('Choose at least one class tag.');
    expect(puts).toEqual([]);
    await user.click(await screen.findByRole('checkbox', { name: 'Kids' }));
    await user.click(save);
    expect(await screen.findByRole('status')).toHaveProperty('textContent', 'Requirements saved.');
    expect(puts).toEqual([{ url: `/api/credentials/types/${type.id}/requirements`, method: 'PUT',
      body: { revision: 4, requiredForPromotion: true, requiredToCoach: 'tags', classTagIds: [id(20)] } }]);
    expect(saved).toHaveBeenCalledOnce();
  });

  it('offers only the requirement a type\'s holders can meet, and says how a restricted type shows', () => {
    view(<RequirementsOption type={{ ...type, holders: 'members', restricted: true }} client={{} as CredentialClient} saved={vi.fn()}/>);
    expect(screen.getByRole('checkbox', { name: 'Required for promotion' })).toBeDefined();
    expect(screen.queryByLabelText('Required to coach')).toBeNull();
    expect(screen.getByText('A coaching requirement needs a type that holds staff.')).toBeDefined();
    expect(screen.getByText(/only owners and admins see its name/)).toBeDefined();
    cleanup();
    view(<RequirementsOption type={{ ...type, holders: 'staff' }} client={{} as CredentialClient} saved={vi.fn()}/>);
    expect(screen.queryByRole('checkbox', { name: 'Required for promotion' })).toBeNull();
    expect(screen.getByLabelText('Required to coach')).toBeDefined();
  });
});

describe('a requirement\'s refusal', () => {
  it('names the types the user may read, and says the rest without a name', () => {
    expect(refusalText({ typeNames: ['Coaching certificate'], unnamed: false }, 'coach')).toBe('This coach doesn\'t hold a credential this class requires: Coaching certificate.');
    expect(refusalText({ typeNames: [], unnamed: true }, 'coach')).toBe('This coach doesn\'t meet this class\'s requirements.');
    expect(refusalText({ typeNames: ['Mat insurance'], unnamed: true }, 'promotion'))
      .toBe('This member doesn\'t hold a credential required for promotion: Mat insurance. This member doesn\'t meet the gym\'s promotion requirements.');
  });

  it('reads a refusal from a 409 without consuming it, and nothing from other answers', async () => {
    const refused = json({ error: { code: 'conflict', message: 'x', details: { reason: ['credential_requirement'], typeNames: ['Card'] } } }, 409);
    expect((await requirementErrorOf(refused))?.refusal).toEqual({ typeNames: ['Card'], unnamed: false });
    expect(await refused.json()).toBeDefined();
    expect(await requirementErrorOf(json({ error: { code: 'conflict', message: 'x', details: { reason: ['in_use'] } } }, 409))).toBeNull();
    expect(await requirementErrorOf(json({ data: {} }))).toBeNull();
  });

  it('asks for a reason, and sends one only when given', () => {
    render(<form><RequirementOverride refusal={{ typeNames: [], unnamed: true }} kind="promotion"/></form>);
    expect(screen.getByRole('alert').textContent).toBe('This member doesn\'t meet the gym\'s promotion requirements.');
    expect((screen.getByLabelText('Reason to go ahead anyway') as HTMLInputElement).required).toBe(true);
    const parsed: { coachId: string | null; overrideReason?: string | undefined } = { coachId: null, overrideReason: undefined };
    expect(withOverrideReason(parsed, '')).toEqual({ coachId: null });
    expect(withOverrideReason(parsed, 'Approved')).toEqual({ coachId: null, overrideReason: 'Approved' });
  });
});

describe('a class\'s coach lapse', () => {
  const lapse: CoachLapse = { sessionId: id(30), coachId: id(31), unnamed: true,
    types: [{ typeId: id(10), typeName: 'Coaching certificate', state: 'expired' }] };
  function Lapse({ sessionId }: { sessionId: string }) {
    return <CoachLapseBadges lapse={useCoachLapses([sessionId])(sessionId)}/>;
  }

  it('shows each named type and one unnamed badge, read once for the class', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return json({ data: { lapses: [lapse] } });
    }));
    view(<Lapse sessionId={id(30)}/>, 'front_desk');
    expect(await screen.findByText('Coach: Coaching certificate: expired')).toBeDefined();
    expect(screen.getByText('Coach doesn\'t meet this class\'s requirements')).toBeDefined();
    expect(bodies).toEqual([{ sessionIds: [id(30)] }]);
  });

  it('shows nothing for a class without a lapse, or when the read fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ data: { lapses: [] } })));
    const { container } = view(<Lapse sessionId={id(32)}/>);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(container.textContent).toBe('');
    cleanup();
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: { code: 'internal', message: 'x' } }, 500)));
    const failed = view(<Lapse sessionId={id(33)}/>);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(failed.container.textContent).toBe('');
  });
});
