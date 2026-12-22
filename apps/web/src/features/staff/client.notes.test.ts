// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStaffClient, type OpenedNotes } from './client.js';

const NativeRequest = Request;
beforeEach(() => { vi.stubGlobal('Request', class extends NativeRequest {
  constructor(input: RequestInfo | URL, init?: RequestInit) { super(typeof input === 'string' ? new URL(input, 'https://gym.example.test') : input, init); }
}); });
afterEach(() => vi.unstubAllGlobals());

const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`, createdAt = '2026-12-21T12:00:00Z';
const [user, member, relative, stranger, home, otherHome] = [id(1), id(2), id(3), id(4), id(5), id(6)];
const profile = { userId: user, memberId: member }, cleared = { userId: user, memberId: null }, none = { userId: null, memberId: null };
const nothing: OpenedNotes = { linked: false, others: false }, linked: OpenedNotes = { linked: true, others: false }, others: OpenedNotes = { linked: false, others: true };
interface Login { scope: 'payer' | 'member'; memberId: string | null; email?: string }
interface Person { id: string; householdId: string; dateOfBirth?: string | null; email?: string; anonymizedAt?: string | null }
const child = '2020-01-01', nameless: Login = { scope: 'payer', memberId: null };
/** The member and a relative in one household, and a stranger alone in another. */
const family: Person[] = [{ id: member, householdId: home }, { id: relative, householdId: home }, { id: stranger, householdId: otherHome }];
/** The gym as the client reads it: the user's roles, their logins by household, and its members. */
function gym({ roles = ['coach'], logins = {}, people = family }: { roles?: string[]; logins?: Record<string, Login>; people?: Person[] } = {}) {
  const requests: string[] = [];
  const list = (data: unknown[], url: URL) => {
    const offset = Number(url.searchParams.get('offset'));
    return Response.json({ data: data.slice(offset, offset + 100), pagination: { limit: 100, offset, total: data.length } });
  };
  const row = ({ id: memberId, householdId, dateOfBirth = null, email, anonymizedAt = null }: Person) => ({ id: memberId, householdId, firstName: 'Alex', lastName: 'Smith',
    email: email ?? null, phone: null, photoKey: null, sms: { phoneValid: false, phoneE164: null, notices: null, announcements: null }, dateOfBirth, status: 'active',
    emergencyContacts: [], emailOptOut: false, emailDeliverable: true, anonymizedAt, revision: 1, createdAt });
  const client = createStaffClient(async input => {
    const url = new URL((input as Request).url);
    requests.push(url.pathname);
    if (url.pathname === '/api/staff/roles') return list([{ id: id(20), userId: stranger, role: 'owner', revision: 1, createdAt },
      ...roles.map((role, i) => ({ id: id(21 + i), userId: user, role, revision: 1, createdAt }))], url);
    if (url.pathname === '/api/members') return list(people.filter(person => person.householdId === url.searchParams.get('householdId')).map(row), url);
    const householdId = /^\/api\/households\/([^/]+)\/portal-logins$/.exec(url.pathname)?.[1];
    if (householdId) return list([{ id: id(30), householdId, userId: stranger, scope: 'payer', memberId: null, createdAt },
      ...(logins[householdId] ? [{ id: id(31), householdId, userId: user, createdAt, ...logins[householdId] }] : [])], url);
    return Response.json({ data: row(people.find(person => person.id === url.pathname.split('/').at(-1))!) });
  });
  return { client, requests };
}

describe('the notes on the member the profile named', () => {
  it('open when only the profile says who the coach or front desk user is', async () => {
    for (const role of ['coach', 'front_desk']) for (const next of [cleared, { userId: user, memberId: stranger }, { userId: null, memberId: member }])
      expect(await gym({ roles: [role] }).client.opensStaffNotes(profile, next)).toEqual(linked);
    // A login that names another member doesn't hide them either.
    expect(await gym({ logins: { [home]: { scope: 'payer', memberId: relative } } }).client.opensStaffNotes(profile, cleared)).toEqual(linked);
  });
  it('stay hidden while their login names the member, and never open to an owner, an admin or an account without a role', async () => {
    for (const scope of ['payer', 'member'] as const) expect(await gym({ logins: { [home]: { scope, memberId: member } } }).client.opensStaffNotes(profile, cleared)).toEqual(nothing);
    for (const roles of [['owner'], ['coach', 'admin'], ['admin', 'coach'], []]) expect(await gym({ roles }).client.opensStaffNotes(profile, cleared)).toEqual(nothing);
  });
  it('count a payer login that names nobody, which hides every adult until the profile names another member of the household', async () => {
    const logins = { [home]: nameless };
    expect(await gym({ logins }).client.opensStaffNotes(profile, cleared)).toEqual(nothing);
    expect(await gym({ logins }).client.opensStaffNotes(profile, { userId: user, memberId: stranger })).toEqual(nothing);
    // The rest of the household's notes were open already.
    expect(await gym({ logins }).client.opensStaffNotes(profile, { userId: user, memberId: relative })).toEqual(linked);
    const people = [{ ...family[0]!, dateOfBirth: child }, ...family.slice(1)];
    expect(await gym({ logins, people }).client.opensStaffNotes(profile, cleared)).toEqual(linked);
  });
  it('count 18 on the gym\'s own date', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T02:00:00Z') });
    try {
      // Eighteen on the 22nd, which has begun in UTC and not in Los Angeles, where the login doesn't hide the child's notes yet.
      const { client } = gym({ logins: { [home]: nameless }, people: [{ id: member, householdId: home, dateOfBirth: '2008-12-22' }] });
      expect(await client.opensStaffNotes(profile, cleared, 'UTC')).toEqual(nothing);
      expect(await client.opensStaffNotes(profile, cleared, 'America/Los_Angeles')).toEqual(linked);
    } finally { vi.useRealTimers(); }
  });
});

describe('the notes on the new member\'s household', () => {
  const logins = { [home]: nameless };
  it('open on a first link while the account\'s login there names nobody: a new profile, or a saved one', async () => {
    for (const role of ['coach', 'front_desk']) for (const saved of [none, cleared, { userId: null, memberId: member }, { userId: stranger, memberId: member }])
      expect(await gym({ roles: [role], logins }).client.opensStaffNotes(saved, profile)).toEqual(others);
  });
  it('open on a move from another household, beside those on the member the profile leaves', async () => {
    const saved = { userId: user, memberId: stranger };
    expect(await gym({ logins }).client.opensStaffNotes(saved, profile)).toEqual({ linked: true, others: true });
    expect(await gym({ logins: { ...logins, [otherHome]: nameless } }).client.opensStaffNotes(saved, profile)).toEqual(others);
  });
  it('open nothing when the login names someone, there is none, or the account is an owner\'s, an admin\'s or has no role', async () => {
    for (const login of [{ scope: 'payer', memberId: relative }, { scope: 'member', memberId: member }] as const)
      expect(await gym({ logins: { [home]: login } }).client.opensStaffNotes(none, profile)).toEqual(nothing);
    expect(await gym({ logins: { [otherHome]: nameless } }).client.opensStaffNotes(none, profile)).toEqual(nothing);
    for (const roles of [['owner'], ['coach', 'admin'], []]) expect(await gym({ roles, logins }).client.opensStaffNotes(none, profile)).toEqual(nothing);
  });
  it('count the other adults, and a child with the login\'s address, whose notes the login hid', async () => {
    const beside = (person: Partial<Person>, email?: string) => gym({ logins: { [home]: { ...nameless, ...(email ? { email } : {}) } },
      people: [family[0]!, { ...family[1]!, ...person }] }).client.opensStaffNotes(none, profile);
    expect(await gym({ logins, people: [family[0]!] }).client.opensStaffNotes(none, profile)).toEqual(nothing);
    expect(await beside({ anonymizedAt: createdAt })).toEqual(nothing);
    expect(await beside({ dateOfBirth: '1990-01-01' })).toEqual(others);
    expect(await beside({ dateOfBirth: child, email: 'child@example.test' }, 'parent@example.test')).toEqual(nothing);
    expect(await beside({ dateOfBirth: child, email: 'Family@example.test' }, 'family@example.test')).toEqual(others);
  });
  it('are read to the last page', async () => {
    const children = Array.from({ length: 100 }, (_, i) => ({ id: id(100 + i), householdId: home, dateOfBirth: child }));
    const { client, requests } = gym({ logins, people: [family[0]!, ...children, family[1]!] });
    expect(await client.opensStaffNotes(none, profile)).toEqual(others);
    expect(requests.filter(path => path === '/api/members')).toHaveLength(2);
  });
});

it('reads nothing when the links stay, or neither the old nor the new ones name both a user and a member', async () => {
  const { client, requests } = gym();
  expect(await client.opensStaffNotes(profile, profile)).toEqual(nothing);
  expect(await client.opensStaffNotes(none, cleared)).toEqual(nothing);
  expect(await client.opensStaffNotes({ userId: null, memberId: member }, cleared)).toEqual(nothing);
  expect(requests).toEqual([]);
});
