// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStaffClient } from './client.js';

const NativeRequest = Request;
beforeEach(() => { vi.stubGlobal('Request', class extends NativeRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) { super(typeof input === 'string' ? new URL(input, 'https://gym.example.test') : input, init); }
}); });
afterEach(() => vi.unstubAllGlobals());

const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`, createdAt = '2026-12-21T12:00:00Z';
const [user, member, relative, stranger, home, otherHome] = [id(1), id(2), id(3), id(4), id(5), id(6)];
const profile = { userId: user, memberId: member }, cleared = { userId: user, memberId: null };
/** The gym as the client reads it: the user's roles, their login in the member's household, and the member's birth date. */
function gym({ roles = ['coach'], login, dateOfBirth = null }: { roles?: string[]; login?: { scope: 'payer' | 'member'; memberId: string | null }; dateOfBirth?: string | null } = {}) {
  const requests: string[] = [];
  const list = (data: unknown[], url: URL) => Response.json({ data, pagination: { limit: 100, offset: Number(url.searchParams.get('offset')), total: data.length } });
  const client = createStaffClient(async input => {
    const url = new URL((input as Request).url);
    requests.push(url.pathname);
    if (url.pathname === '/api/staff/roles') return list([{ id: id(20), userId: stranger, role: 'owner', revision: 1, createdAt },
      ...roles.map((role, i) => ({ id: id(21 + i), userId: user, role, revision: 1, createdAt }))], url);
    if (url.pathname === `/api/households/${home}/portal-logins`) return list([{ id: id(30), householdId: home, userId: stranger, scope: 'payer', memberId: null, createdAt },
      ...(login ? [{ id: id(31), householdId: home, userId: user, createdAt, ...login }] : [])], url);
    const memberId = url.pathname.split('/').at(-1)!;
    return Response.json({ data: { id: memberId, householdId: memberId === stranger ? otherHome : home, firstName: 'Alex', lastName: 'Smith', email: null, phone: null, photoKey: null,
      sms: { phoneValid: false, phoneE164: null, notices: null, announcements: null }, dateOfBirth, status: 'active', emergencyContacts: [], emailOptOut: false, emailDeliverable: true,
      anonymizedAt: null, revision: 1, createdAt } });
  });
  return { client, requests };
}

it('opens the notes when only the profile says who the coach or front desk user is', async () => {
  for (const role of ['coach', 'front_desk']) for (const next of [cleared, { userId: user, memberId: stranger }, { userId: null, memberId: member }])
    expect(await gym({ roles: [role] }).client.opensStaffNotes(profile, next)).toBe(true);
  // A login that names another member doesn't hide them either.
  expect(await gym({ login: { scope: 'payer', memberId: relative } }).client.opensStaffNotes(profile, cleared)).toBe(true);
});
it('opens nothing while their login names the member, nor for an owner, an admin or an account without a role', async () => {
  for (const scope of ['payer', 'member'] as const) expect(await gym({ login: { scope, memberId: member } }).client.opensStaffNotes(profile, cleared)).toBe(false);
  for (const roles of [['owner'], ['coach', 'admin'], []]) expect(await gym({ roles }).client.opensStaffNotes(profile, cleared)).toBe(false);
});
it('counts a payer login that names nobody, which hides every adult until the profile names another member of the household', async () => {
  const login = { scope: 'payer', memberId: null } as const;
  expect(await gym({ login }).client.opensStaffNotes(profile, cleared)).toBe(false);
  expect(await gym({ login }).client.opensStaffNotes(profile, { userId: user, memberId: stranger })).toBe(false);
  expect(await gym({ login }).client.opensStaffNotes(profile, { userId: user, memberId: relative })).toBe(true);
  expect(await gym({ login, dateOfBirth: '2020-01-01' }).client.opensStaffNotes(profile, cleared)).toBe(true);
});
it('counts 18 on the gym\'s own date', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T02:00:00Z') });
  try {
    // Eighteen on the 22nd, which has begun in UTC and not in Los Angeles, where the login doesn't hide the child's notes yet.
    const { client } = gym({ login: { scope: 'payer', memberId: null }, dateOfBirth: '2008-12-22' });
    expect(await client.opensStaffNotes(profile, cleared, 'UTC')).toBe(false);
    expect(await client.opensStaffNotes(profile, cleared, 'America/Los_Angeles')).toBe(true);
  } finally { vi.useRealTimers(); }
});
it('reads nothing when the links stay, or the profile hides nothing', async () => {
  const { client, requests } = gym();
  expect(await client.opensStaffNotes(profile, profile)).toBe(false);
  expect(await client.opensStaffNotes(cleared, profile)).toBe(false);
  expect(await client.opensStaffNotes({ userId: null, memberId: member }, cleared)).toBe(false);
  expect(requests).toEqual([]);
});
