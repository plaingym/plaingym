// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, eq } from 'drizzle-orm';
import { auditEvents, householdUsers, members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { staffRoles, type StaffRole } from '@plaingym/shared';
import { membersContracts, portalAccessContracts } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler, respondError } from '../../core/errors.js';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { authConfig } from '../../infra/auth/config.js';
import { createPortalInvitationStore } from '../../infra/auth/portal-invitations.js';
import { createLeaderboardSettingsService } from '../displays/leaderboard.js';
import { createPortalAccessRoutes, createPortalInvitationRoutes } from '../portal/access.routes.js';
import { createPortalAuthorization } from '../portal/auth.permissions.js';
import { createHouseholdUsersService } from './household-users.js';
import { createMemberHouseholdContext } from './household-users.context.js';
import { createPortalInvitationService } from './household-users.invitations.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-21T12:00:00Z');
const store = createPortalInvitationStore(() => db.system.db), context = createMemberHouseholdContext(db.forGym);
const service = createHouseholdUsersService({ scope: db.forGym, clock, loginEmails: store.loginEmails, staffEmail: store.staffEmail, linkLogin: store.linkLogin });
const invitations = createPortalInvitationService({ config: authConfig({ AUTH_SECRET: 'portal-test-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on' }, false),
  database: () => db.system.db, scope: db.forGym, householdScope: db.forHousehold, smtpConfigured: async () => false, mailer: async () => null, loginLink: async () => {} });
const gym = uuidv7(), otherGym = uuidv7();
const users = {} as Record<StaffRole, string>;
let foreignOwner: string;
beforeAll(async () => {
  await factory('gyms', gym); await factory('gyms', otherGym);
  for (const role of staffRoles) users[role] = (await factory('staffRoles', gym, { role })).userId;
  foreignOwner = (await factory('staffRoles', otherGym, { role: 'owner' })).userId;
});
function app(principal: Principal, gymId = gym) {
  const server = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  server.use('*', async (ctx, next) => { ctx.set('context', { principal, gym: { gymId, timezone: 'UTC', enabledModules: new Set() }, clock, requestId: 'test' }); await next(); });
  server.onError(errorHandler);
  createServerRegistry({ routes: [...createPortalAccessRoutes(service), ...createPortalInvitationRoutes({ service: invitations, origin: () => 'https://gym.example.test' })] })
    .mount(server, createPortalAuthorization(context), new Set());
  return server;
}
const staff = (role: StaffRole) => app({ kind: 'staff', userId: users[role], gymId: gym, roles: [role] });
const send = (server: ReturnType<typeof app>, path: string, method: string, body?: unknown) => server.request(path, { method,
  ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const reasonOf = async (response: Response) => ((await response.json()) as { error: { details?: { reason?: string[] } } }).error.details?.reason;
const birth = { adult: '1990-05-01', child: '2016-05-01' };
/** A household whose payer login names nobody. */
async function home(gymId = gym) {
  const household = await factory('households', gymId), householdId = household.id;
  const person = (dateOfBirth: string | null, extra: Record<string, unknown> = {}) => factory('members', gymId, { householdId, dateOfBirth, status: 'active', ...extra });
  const login = await factory('householdUsers', gymId, { householdId, scope: 'payer', memberId: null });
  return { householdId, person, login, path: `/api/households/${householdId}/users/${login.id}/member` };
}
const linked = async (id: string, gymId = gym) => (await db.forGym(gymId, tx => tx.select().from(householdUsers).where(eq(householdUsers.id, id))))[0]!.memberId;
const audits = (id: string) => db.forGym(gym, tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.targetId, id), eq(auditEvents.action, 'household_user.member_changed'))).orderBy(auditEvents.id));

describe('whose login a payer login is', () => {
  it.each(staffRoles)('is set by owners and admins only (%s)', async (role) => {
    const f = await home(), adult = await f.person(birth.adult), allowed = role === 'owner' || role === 'admin';
    expect((await send(staff(role), f.path, 'PUT', { memberId: adult.id })).status).toBe(allowed ? 200 : 403);
    expect(await linked(f.login.id)).toBe(allowed ? adult.id : null);
  });
  it('is set, changed and cleared with an audit row each, and keeps the login\'s access', async () => {
    const f = await home(), first = await f.person(birth.adult), second = await f.person(null), owner = staff('owner');
    const identity = { gymId: gym, householdId: f.householdId, userId: f.login.userId }, before = await context.resolve(identity);
    const set = async (memberId: string | null) => {
      const response = await send(owner, f.path, 'PUT', { memberId });
      expect(response.status).toBe(200);
      return membersContracts.setHouseholdUserMember.response.parse(await response.json()).data;
    };
    expect(await set(first.id)).toMatchObject({ id: f.login.id, scope: 'payer', memberId: first.id });
    const during = await context.resolve(identity);
    expect(during).toMatchObject({ role: 'payer', memberId: first.id });
    expect(during.visibleMemberIds).toEqual(before.visibleMemberIds);
    await set(first.id);
    expect(await set(second.id)).toMatchObject({ memberId: second.id });
    expect(await set(null)).toMatchObject({ memberId: null });
    expect(await context.resolve(identity)).toEqual(before);
    // Saving the same choice again wrote nothing.
    expect(await audits(f.login.id)).toEqual([[null, first.id], [first.id, second.id], [second.id, null]].map(([from, to]) =>
      expect.objectContaining({ actorKind: 'user', actorUserId: users.owner, targetType: 'household_user', before: { memberId: from }, after: { memberId: to } })));
  });
  it('refuses a recorded child, a member with another login, an erased member and a member-only login', async () => {
    const f = await home(), child = await f.person(birth.child), adult = await f.person(birth.adult), owner = staff('owner');
    const erased = await f.person(null, { anonymizedAt: clock.now() });
    const own = await factory('householdUsers', gym, { householdId: f.householdId, scope: 'member', memberId: adult.id });
    const refusedChild = await send(owner, f.path, 'PUT', { memberId: child.id });
    expect([refusedChild.status, await reasonOf(refusedChild)]).toEqual([400, ['recorded_child']]);
    const second = await send(owner, f.path, 'PUT', { memberId: adult.id });
    expect([second.status, await reasonOf(second)]).toEqual([409, ['member_has_login']]);
    expect((await send(owner, f.path, 'PUT', { memberId: erased.id })).status).toBe(404);
    const memberOnly = await send(owner, `/api/households/${f.householdId}/users/${own.id}/member`, 'PUT', { memberId: null });
    expect([memberOnly.status, await reasonOf(memberOnly)]).toEqual([409, ['not_payer_login']]);
    expect((await send(owner, f.path, 'PUT', {})).status).toBe(400);
    expect([await linked(f.login.id), await linked(own.id)]).toEqual([null, adult.id]);
    expect(await audits(f.login.id)).toEqual([]);
  });
  it('gives one member to only one of two logins chosen at once', async () => {
    const f = await home(), adult = await f.person(birth.adult), other = await factory('householdUsers', gym, { householdId: f.householdId, scope: 'payer', memberId: null });
    const statuses = (await Promise.all([f.login.id, other.id].map(id => send(staff('owner'), `/api/households/${f.householdId}/users/${id}/member`, 'PUT', { memberId: adult.id })))).map(row => row.status);
    expect(statuses.sort()).toEqual([200, 409]);
  });
  it('never crosses a household or a gym', async () => {
    const a = await home(), b = await home(), foreign = await home(otherGym), owner = staff('owner');
    await a.person(birth.adult);
    const [memberB, memberForeign] = [await b.person(birth.adult), await foreign.person(birth.adult)];
    const visitor = app({ kind: 'staff', userId: foreignOwner, gymId: otherGym, roles: ['owner'] }, otherGym);
    for (const [server, path, memberId] of [
      [owner, a.path, memberB.id], [owner, a.path, memberForeign.id],
      [owner, `/api/households/${a.householdId}/users/${b.login.id}/member`, null], [owner, `/api/households/${b.householdId}/users/${a.login.id}/member`, memberB.id],
      [owner, foreign.path, memberForeign.id], [owner, `/api/households/${a.householdId}/users/${foreign.login.id}/member`, null],
      [visitor, a.path, null], [visitor, foreign.path, memberB.id],
    ] as const) expect((await send(server, path, 'PUT', { memberId })).status).toBe(404);
    expect([await linked(a.login.id), await linked(b.login.id), await linked(foreign.login.id, otherGym)]).toEqual([null, null, null]);
  });
  it('is closed to portal logins, the kiosk and anonymous callers', async () => {
    const f = await home(), adult = await f.person(birth.adult);
    for (const principal of [
      { kind: 'member', userId: f.login.userId, scope: { role: 'payer', gymId: gym, householdId: f.householdId } },
      { kind: 'kiosk', gymId: gym, deviceId: uuidv7() }, { kind: 'anonymous' },
    ] satisfies Principal[]) expect([401, 403, 404]).toContain((await send(app(principal), f.path, 'PUT', { memberId: adult.id })).status);
    expect(await linked(f.login.id)).toBeNull();
  });
  it('counts an adult without a birth date on the leaderboard once chosen, and no longer once cleared', async () => {
    const settings = createLeaderboardSettingsService({ scope: db.forGym, clock });
    const f = await home(), adult = await f.person(null), undated = await settings.undatedMembers(gym);
    await send(staff('admin'), f.path, 'PUT', { memberId: adult.id });
    expect(await settings.undatedMembers(gym)).toBe(undated - 1);
    await send(staff('admin'), f.path, 'PUT', { memberId: null });
    expect(await settings.undatedMembers(gym)).toBe(undated);
  });
});

describe('naming the member when a payer login is made', () => {
  const invite = (f: Awaited<ReturnType<typeof home>>, role: StaffRole, memberId: string | null) => send(staff(role), `/api/households/${f.householdId}/portal-invitations`, 'POST',
    { email: `${uuidv7()}@example.invalid`, scope: 'payer', memberId, delivery: 'print' });
  it('carries an owner\'s choice from the invitation to the accepted login', async () => {
    const f = await home(), adult = await f.person(null), response = await invite(f, 'owner', adult.id);
    expect(response.status).toBe(200);
    const printed = portalAccessContracts.invite.response.parse(await response.json()).data;
    if (printed.delivery !== 'print') throw new Error('Expected a printed invitation');
    expect(printed.invitation).toMatchObject({ scope: 'payer', memberId: adult.id });
    await invitations.accept(gym, { token: new URL(printed.invitationUrl).hash.slice(1), password: 'portal-member-password-123' }, clock);
    expect((await service.list(gym, f.householdId, { limit: 50, offset: 0 })).data).toContainEqual(expect.objectContaining({ userId: printed.invitation.userId, scope: 'payer', memberId: adult.id }));
  });
  it.each(['another adult', 'nobody'])('replaces the earlier invitation when the payer is invited again for %s', async (corrected) => {
    const f = await home(), wrong = await f.person(birth.adult), right = corrected === 'nobody' ? null : (await f.person(null)).id, email = `${uuidv7()}@example.invalid`;
    const print = async (memberId: string | null, householdId = f.householdId) => {
      const response = await send(staff('owner'), `/api/households/${householdId}/portal-invitations`, 'POST', { email, scope: 'payer', memberId, delivery: 'print' });
      const { data } = portalAccessContracts.invite.response.parse(await response.json());
      if (data.delivery !== 'print') throw new Error('Expected a printed invitation');
      return { userId: data.invitation.userId, token: new URL(data.invitationUrl).hash.slice(1) };
    };
    const other = await home(), elsewhere = await other.person(birth.adult);
    await print(elsewhere.id, other.householdId);
    const first = await print(wrong.id), second = await print(right), password = 'portal-member-password-123';
    await expect(invitations.accept(gym, { token: first.token, password }, clock)).rejects.toMatchObject({ code: 'not_found' });
    await invitations.accept(gym, { token: second.token, password }, clock);
    expect((await service.list(gym, f.householdId, { limit: 50, offset: 0 })).data).toContainEqual(expect.objectContaining({ userId: second.userId, memberId: right }));
    // The same address's invitation to another household stays.
    expect((await invitations.outstanding({ gymId: gym, userId: users.owner, clock }, other.householdId)).data).toMatchObject([{ email, memberId: elsewhere.id }]);
  });
  it('keeps the choice when the payer uses their onboarding link again', async () => {
    const f = await home(), adult = await f.person(null), body = { email: `${uuidv7()}@example.invalid`, password: 'portal-member-password-123' };
    const link = await factory('signedLinks', gym, { householdId: f.householdId, purpose: 'onboarding', expiresAt: new Date('2027-01-01T00:00:00Z') });
    const claim = () => invitations.claimOnboarding(gym, link.id, body, clock);
    await claim();
    const claimed = (await service.list(gym, f.householdId, { limit: 50, offset: 0 })).data.find(row => row.id !== f.login.id)!;
    expect(claimed).toMatchObject({ scope: 'payer', memberId: null });
    await send(staff('owner'), `/api/households/${f.householdId}/users/${claimed.id}/member`, 'PUT', { memberId: adult.id });
    expect(await claim()).toEqual({ data: { status: 'claimed' } });
    expect(await linked(claimed.id)).toBe(adult.id);
  });
  describe('with an onboarding link and an invitation that names them both open', () => {
    const claims = (loginId: string) => db.forGym(gym, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.targetId, loginId), eq(auditEvents.action, 'household_user.claimed'))));
    const print = async (householdId: string, email: string, memberId: string | null, services = invitations) => {
      const { data } = await services.invite({ gymId: gym, userId: users.owner, clock }, householdId, { email, scope: 'payer', memberId, delivery: 'print' }, 'https://gym.example.test');
      if (data.delivery !== 'print') throw new Error('Expected a printed invitation');
      return { userId: data.invitation.userId, token: new URL(data.invitationUrl).hash.slice(1) };
    };
    /**
     * The household's onboarding link, and an owner's printed invitation naming `memberId`, for one address. With passwords,
     * the address already has one from another household: the invitation gives a new account none, so the link would refuse it.
     */
    async function both(f: Awaited<ReturnType<typeof home>>, memberId: string, services = invitations) {
      const email = `${uuidv7()}@example.invalid`;
      if (services === invitations) {
        const elsewhere = await home();
        await elsewhere.person(birth.adult);
        await invitations.accept(gym, { token: (await print(elsewhere.householdId, email, null)).token, password }, clock);
      }
      const link = await factory('signedLinks', gym, { householdId: f.householdId, purpose: 'onboarding', expiresAt: new Date('2027-01-01T00:00:00Z') });
      const { userId, token } = await print(f.householdId, email, memberId, services);
      const login = async () => (await service.list(gym, f.householdId, { limit: 50, offset: 0 })).data.find(row => row.userId === userId);
      return { email, link, token, login };
    }
    const userAt = async (email: string) => (await db.system.sql<{ id: string }[]>`select id from auth_user where email = ${email}`)[0]!.id;
    const password = 'portal-member-password-123';
    it('accepts the invitation after the link and leaves the login as it is, for an owner to choose', async () => {
      const f = await home(), adult = await f.person(null), open = await both(f, adult.id);
      await invitations.claimOnboarding(gym, open.link.id, { email: open.email, password }, clock);
      const claimed = (await open.login())!;
      expect(claimed).toMatchObject({ scope: 'payer', memberId: null });
      expect(await invitations.accept(gym, { token: open.token, password }, clock)).toEqual({ data: { status: 'claimed' } });
      expect(await open.login()).toEqual(claimed);
      expect(await claims(claimed.id)).toEqual([expect.objectContaining({ actorKind: 'user', actorUserId: claimed.userId, targetType: 'household_user',
        after: { memberId: null, invitedMemberId: adult.id } })]);
      // The invitation is used up, and the owner can still choose.
      await expect(invitations.accept(gym, { token: open.token, password }, clock)).rejects.toMatchObject({ code: 'not_found' });
      expect((await send(staff('owner'), `/api/households/${f.householdId}/users/${claimed.id}/member`, 'PUT', { memberId: adult.id })).status).toBe(200);
    });
    it('keeps the member an owner chose in between', async () => {
      const f = await home(), adult = await f.person(null), chosen = await f.person(birth.adult), open = await both(f, adult.id);
      await invitations.claimOnboarding(gym, open.link.id, { email: open.email, password }, clock);
      const claimed = (await open.login())!;
      await send(staff('owner'), `/api/households/${f.householdId}/users/${claimed.id}/member`, 'PUT', { memberId: chosen.id });
      await invitations.accept(gym, { token: open.token, password }, clock);
      expect(await open.login()).toMatchObject({ memberId: chosen.id });
    });
    it('keeps the invitation\'s member when it is accepted before the link', async () => {
      const f = await home(), adult = await f.person(null), open = await both(f, adult.id);
      await invitations.accept(gym, { token: open.token, password }, clock);
      await invitations.claimOnboarding(gym, open.link.id, { email: open.email, password }, clock);
      expect(await open.login()).toMatchObject({ scope: 'payer', memberId: adult.id });
      expect((await claims((await open.login())!.id))[0]!.after).toBeNull();
    });
    it('does the same through emailed login links', async () => {
      const sent: string[] = [];
      const passwordless = createPortalInvitationService({ config: authConfig({ AUTH_SECRET: 'portal-test-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'off' }, false),
        database: () => db.system.db, scope: db.forGym, householdScope: db.forHousehold, smtpConfigured: async () => true, mailer: async () => null,
        loginLink: async ({ claim }) => { sent.push(claim); } });
      const f = await home(), adult = await f.person(null), open = await both(f, adult.id, passwordless);
      const userId = await userAt(open.email);
      await passwordless.claimOnboarding(gym, open.link.id, { email: open.email }, clock);
      await passwordless.accept(gym, { token: open.token }, clock);
      for (const claim of sent) expect(await passwordless.completeClaim(gym, userId, { claim }, clock)).toBe(f.householdId);
      expect(sent).toHaveLength(2);
      expect(await open.login()).toMatchObject({ scope: 'payer', memberId: null });
    });
    it('still refuses a login with another role, a member another login has, and anyone else\'s household or gym', async () => {
      const f = await home(), adult = await f.person(birth.adult), other = await f.person(birth.adult), open = await both(f, adult.id);
      const userId = await userAt(open.email);
      const own = await factory('householdUsers', gym, { householdId: f.householdId, userId, scope: 'member', memberId: other.id });
      await expect(invitations.accept(gym, { token: open.token, password }, clock)).rejects.toMatchObject({ code: 'conflict' });
      expect(await linked(own.id)).toBe(other.id);
      const taken = await both(f, adult.id);
      await factory('householdUsers', gym, { householdId: f.householdId, scope: 'payer', memberId: adult.id });
      await expect(invitations.accept(gym, { token: taken.token, password }, clock)).rejects.toMatchObject({ code: 'conflict' });
      expect(await taken.login()).toBeUndefined();
      // The login of the same address in another household is that household's: the invitation makes its own.
      const beside = await home(), theirs = await beside.person(null), here = await both(beside, theirs.id), elsewhere = await home();
      const outside = await factory('householdUsers', gym, { householdId: elsewhere.householdId, userId: await userAt(here.email), scope: 'payer', memberId: null });
      await expect(invitations.accept(otherGym, { token: here.token, password }, clock)).rejects.toMatchObject({ code: 'not_found' });
      await invitations.accept(gym, { token: here.token, password }, clock);
      expect(await here.login()).toMatchObject({ householdId: beside.householdId, memberId: theirs.id });
      expect(await linked(outside.id)).toBeNull();
    });
  });
  it('refuses front desk a name, and everyone a recorded child, on invitations and direct logins', async () => {
    const f = await home(), adult = await f.person(birth.adult), child = await f.person(birth.child), user = await factory('authUser', gym);
    const create = (role: StaffRole, memberId: string | null) => send(staff(role), `/api/households/${f.householdId}/users`, 'POST', { userId: user.id, scope: 'payer', memberId });
    for (const request of [invite(f, 'front_desk', adult.id), create('front_desk', adult.id)]) {
      const response = await request;
      expect([response.status, await reasonOf(response)]).toEqual([403, ['names_payer']]);
    }
    const refused = await invite(f, 'owner', child.id);
    expect([refused.status, await reasonOf(refused)]).toEqual([400, ['recorded_child']]);
    expect((await create('owner', child.id)).status).toBe(400);
    expect((await invite(f, 'front_desk', null)).status).toBe(200);
    expect((await create('front_desk', null)).status).toBe(200);
  });
});

describe('logins that hide staff notes', () => {
  /** Whether the login listing marks each of the household's logins, by login ID. */
  async function marked(householdId: string) {
    const response = await send(staff('front_desk'), `/api/households/${householdId}/portal-logins`, 'GET');
    expect(response.status).toBe(200);
    return portalAccessContracts.logins.response.parse(await response.json()).data.filter(row => row.hidesStaffNotes).map(row => row.id);
  }
  it('marks a coach\'s or front desk user\'s, named or not, until their staff profile names the same member', async () => {
    for (const role of ['coach', 'front_desk'] as const) for (const named of [true, false]) {
      const f = await home(), adult = await f.person(birth.adult);
      await factory('staffRoles', gym, { userId: f.login.userId, role });
      if (named) await send(staff('owner'), f.path, 'PUT', { memberId: adult.id });
      expect(await marked(f.householdId)).toEqual([f.login.id]);
      await factory('staffProfiles', gym, { userId: f.login.userId, memberId: adult.id });
      expect(await marked(f.householdId)).toEqual([]);
    }
  });
  it('marks one whose staff profile names another member of the household', async () => {
    const f = await home(), adult = await f.person(birth.adult), other = await f.person(birth.adult);
    await factory('staffRoles', gym, { userId: f.login.userId, role: 'coach' });
    await factory('staffProfiles', gym, { userId: f.login.userId, memberId: other.id });
    expect(await marked(f.householdId)).toEqual([]);
    await send(staff('owner'), f.path, 'PUT', { memberId: adult.id });
    expect(await marked(f.householdId)).toEqual([f.login.id]);
  });
  it('marks no member\'s, owner\'s or admin\'s login, nor one that hides nothing', async () => {
    const plain = await home(); await plain.person(birth.adult);
    expect(await marked(plain.householdId)).toEqual([]);
    for (const role of ['owner', 'admin'] as const) {
      const f = await home(); await f.person(birth.adult);
      await factory('staffRoles', gym, { userId: f.login.userId, role });
      expect(await marked(f.householdId)).toEqual([]);
    }
    // A parent who coaches, beside two recorded children: the login keeps no notes from them, until one has its address.
    const parent = await home(), child = await parent.person(birth.child); await parent.person(birth.child);
    await factory('staffRoles', gym, { userId: parent.login.userId, role: 'coach' });
    expect(await marked(parent.householdId)).toEqual([]);
    const email = (await store.loginEmails(gym, parent.householdId))[0]!.email;
    await db.forGym(gym, tx => tx.update(members).set({ email: email.toUpperCase() }).where(eq(members.id, child.id)));
    expect(await marked(parent.householdId)).toEqual([parent.login.id]);
  });
});
