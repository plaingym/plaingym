// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { householdUsers, households, auditEvents, uuidv7, writeAudit } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { staffRoles, type StaffRole } from '@plaingym/shared';
import { portalAccessContracts } from '@plaingym/shared/contracts';
import { FakeMemberHouseholdContext } from '../../core/interfaces/member-household.js';
import { createMemberHouseholdContext, createPortalPrincipalLoader } from './household-users.context.js';
import { createHouseholdUsersService, requestPortalConfirmation } from './household-users.js';
import { createPortalAccessRoutes, createPortalInvitationRoutes } from '../portal/access.routes.js';
import { createPortalAuthRoutes } from '../portal/auth.routes.js';
import { createPortalAuthorization } from '../portal/auth.permissions.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler, respondError } from '../../core/errors.js';
import { TestClock } from '../../core/clock.js';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { householdContextContract } from './household-users.contract.js';
import { createPortalInvitationStore } from '../../infra/auth/portal-invitations.js';
import { authConfig } from '../../infra/auth/config.js';
import { createPortalInvitationService } from './household-users.invitations.js';
import { createMembersService } from './members.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-10-28T12:00:00Z');
const store = createPortalInvitationStore(() => db.system.db);
const gym = uuidv7(), otherGym = uuidv7(), context = createMemberHouseholdContext(db.forGym), service = createHouseholdUsersService({ scope: db.forGym, clock, loginEmails: store.loginEmails, staffEmail: store.staffEmail, linkLogin: store.linkLogin });
let staffUser: string;
beforeAll(async () => { await factory('gyms', gym); await factory('gyms', otherGym); staffUser = (await factory('authUser', gym)).id; });
async function createStaffLogin(gymId: string, email: string) {
  const user = await factory('authUser', gymId, { email: email.trim().toLowerCase() });
  await factory('staffRoles', gymId, { userId: user.id, role: 'coach' });
  return user;
}
async function fixture() {
  const household = await factory('households', gym), otherHousehold = await factory('households', gym);
  const member = await factory('members', gym, { householdId: household.id }), sibling = await factory('members', gym, { householdId: household.id }), foreign = await factory('members', gym, { householdId: otherHousehold.id });
  const payer = await factory('householdUsers', gym, { householdId: household.id, scope: 'payer', memberId: null });
  const adult = await factory('householdUsers', gym, { householdId: household.id, scope: 'member', memberId: member.id });
  return { household, otherHousehold, member, sibling, foreign, payer, adult };
}
householdContextContract('database household context', async () => {
  const f = await fixture();
  const erased = await factory('members', gym, { householdId: f.household.id, anonymizedAt: clock.now() });
  const erasedAdult = await factory('householdUsers', gym, { householdId: f.household.id, scope: 'member', memberId: erased.id });
  return { context, payer: f.payer, adult: f.adult, erased: erased.id, erasedAdult, member: f.member.id, sibling: f.sibling.id, foreign: f.foreign.id, otherGym, otherHousehold: f.otherHousehold.id,
    revoke: async () => { await db.forGym(gym, tx => tx.delete(householdUsers).where(eq(householdUsers.id, f.payer.id))); } };
});
householdContextContract('fake household context', async () => {
  const householdId = uuidv7(), otherHousehold = uuidv7(), member = uuidv7(), sibling = uuidv7(), foreign = uuidv7(), erased = uuidv7();
  const payer = { gymId: gym, householdId, userId: uuidv7(), role: 'payer' as const, memberId: null }, adult = { ...payer, userId: uuidv7(), role: 'member' as const, memberId: member };
  const erasedAdult = { ...adult, userId: uuidv7(), memberId: erased };
  const fake = new FakeMemberHouseholdContext([{ gymId: gym, householdId, id: member }, { gymId: gym, householdId, id: sibling }, { gymId: gym, householdId: otherHousehold, id: foreign }, { gymId: gym, householdId, id: erased, anonymizedAt: clock.now() }], [payer, adult, erasedAdult]);
  return { context: fake, payer, adult, erased, erasedAdult, member, sibling, foreign, otherGym, otherHousehold, revoke: async () => fake.revoke(payer) };
});
function app(principal: Principal, gymId = gym, extraRoutes: ReturnType<typeof createPortalInvitationRoutes> = []) {
  const app = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, ctx) => { if (!result.success) return respondError(ctx, result.error); } });
  app.use('*', async (ctx, next) => { ctx.set('context', { principal, gym: { gymId, timezone: 'UTC', enabledModules: new Set() }, clock, requestId: 'household-test' }); await next(); });
  app.onError(errorHandler); createServerRegistry({ routes: [...createPortalAccessRoutes(service), ...createPortalAuthRoutes(context), ...extraRoutes] }).mount(app, createPortalAuthorization(context), new Set()); return app;
}
const staff = (role: StaffRole, gymId = gym): Extract<Principal, { kind: 'staff' }> => ({ kind: 'staff', userId: staffUser, gymId, roles: [role] });
const send = (server: ReturnType<typeof app>, path: string, method = 'GET', body?: unknown) => server.request(path, { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
describe('household login routes', () => {
  it('requires an adult birth date before granting a member-only login', async () => {
    const home = await factory('households', gym), actor = { gymId: gym, actor: { kind: 'system' as const } };
    for (const dateOfBirth of [null, '2015-01-01']) {
      const person = await factory('members', gym, { householdId: home.id, dateOfBirth }), user = await factory('authUser', gym);
      await expect(service.create(actor, home.id, { userId: user.id, scope: 'member', memberId: person.id })).rejects.toMatchObject({ code: 'invalid_request' });
    }
    const adult = await factory('members', gym, { householdId: home.id, dateOfBirth: '1990-01-01' }), user = await factory('authUser', gym);
    await expect(service.create(actor, home.id, { userId: user.id, scope: 'member', memberId: adult.id })).resolves.toMatchObject({ scope: 'member' });
  });
  it.each(staffRoles)('allows and denies every management route for %s', async role => {
    const f = await fixture(), user = await factory('authUser', gym), server = app(staff(role)), base = `/api/households/${f.household.id}/users`, allowed = role !== 'coach';
    expect((await send(server, base)).status).toBe(allowed ? 200 : 403);
    expect((await send(server, `/api/households/${f.household.id}/portal-logins`)).status).toBe(allowed ? 200 : 403);
    expect((await send(server, base, 'POST', { userId: user.id, scope: 'payer' })).status).toBe(allowed ? 200 : 403);
    expect((await send(server, base + '/' + f.adult.id, 'DELETE')).status).toBe(allowed ? 200 : 403);
  });
  it('rejects cross-gym household and cross-household member/link IDs on all management routes', async () => {
    const f = await fixture(), server = app(staff('owner', otherGym), otherGym), base = `/api/households/${f.household.id}/users`;
    expect((await send(server, base)).status).toBe(404);
    expect((await send(server, `/api/households/${f.household.id}/portal-logins`)).status).toBe(404);
    expect((await send(server, base, 'POST', { userId: f.adult.userId, scope: 'member', memberId: f.member.id })).status).toBe(404);
    expect((await send(server, base + '/' + f.adult.id, 'DELETE')).status).toBe(404);
    expect((await send(app(staff('owner')), base, 'POST', { userId: f.adult.userId, scope: 'member', memberId: f.foreign.id })).status).toBe(404);
    expect((await send(app(staff('owner')), `/api/households/${f.otherHousehold.id}/users/${f.adult.id}`, 'DELETE')).status).toBe(404);
  });
  it('shows a password-mode join address awaiting confirmation on its own household until it has a payer login', async () => {
    const f = await fixture(), server = app(staff('front_desk'));
    const joined = await factory('households', gym, { email: 'joined@example.invalid' });
    await db.forGym(gym, tx => requestPortalConfirmation(tx, gym, joined.id, clock));
    const logins = async (householdId: string, target = server) => {
      const response = await send(target, `/api/households/${householdId}/portal-logins`);
      expect(response.status).toBe(200);
      return portalAccessContracts.logins.response.parse(await response.json());
    };
    expect(await logins(joined.id)).toEqual({ data: [], pagination: { limit: 50, offset: 0, total: 0 }, awaitingConfirmation: { email: 'joined@example.invalid' } });
    // Never on another household, and never across gyms or for coaches.
    expect(await logins(f.household.id)).not.toHaveProperty('awaitingConfirmation');
    expect((await send(app(staff('owner', otherGym), otherGym), `/api/households/${joined.id}/portal-logins`)).status).toBe(404);
    expect((await send(app(staff('coach')), `/api/households/${joined.id}/portal-logins`)).status).toBe(403);
    // An issued invitation (possibly never claimed) or a member-only login keeps it awaiting; a payer login confirms it.
    await db.forGym(gym, tx => writeAudit(tx, { gymId: gym, actorKind: 'user', actorUserId: staffUser,
      action: 'household_user.invited', targetType: 'household', targetId: joined.id, occurredAt: clock.now() }));
    const child = await factory('members', gym, { householdId: joined.id, dateOfBirth: '1990-01-01' });
    await factory('householdUsers', gym, { householdId: joined.id, scope: 'member', memberId: child.id });
    expect(await logins(joined.id)).toHaveProperty('awaitingConfirmation');
    await factory('householdUsers', gym, { householdId: joined.id, scope: 'payer', memberId: null });
    expect(await logins(joined.id)).not.toHaveProperty('awaitingConfirmation');
    // An erased household keeps its marker but has no address left to confirm.
    const erased = await factory('households', gym, { email: null });
    await db.forGym(gym, tx => requestPortalConfirmation(tx, gym, erased.id, clock));
    expect(await logins(erased.id)).not.toHaveProperty('awaitingConfirmation');
  });
  it('shows the latest household invitation refusal until a successful invitation or payer login', async () => {
    await createStaffLogin(gym, 'staff@example.invalid');
    const household = await factory('households', gym, { email: 'staff@example.invalid' }), householdId = household.id;
    const path = `/api/households/${householdId}/portal-logins`;
    const frontDesk = staff('front_desk'), server = app(frontDesk);
    const hint = { reason: 'staff_identity' };
    const refused = 'household_user.invite_refused', invited = 'household_user.invited';
    const record = (gymId: string, action: string, occurredAt: Date, id = uuidv7(), targetType = 'household') =>
      db.forGym(gymId, tx => writeAudit(tx, { id, gymId, actorKind: 'system', action, targetType, targetId: householdId, occurredAt }));
    const logins = async () => {
      const response = await send(server, path);
      expect(response.status).toBe(200);
      return portalAccessContracts.logins.response.parse(await response.json());
    };
    const first = clock.now();
    const later = new Date(first.getTime() + 1000);
    const latest = new Date(later.getTime() + 1000);

    expect(await service.inviteRefused(gym, householdId)).toBeNull();
    expect(await logins()).not.toHaveProperty('inviteRefused');
    await record(otherGym, refused, latest);
    await record(gym, refused, latest, uuidv7(), 'member');
    expect(await service.inviteRefused(gym, householdId)).toBeNull();
    await record(gym, refused, first);
    expect(await service.inviteRefused(gym, householdId)).toEqual(hint);
    expect(await logins()).toHaveProperty('inviteRefused', hint);
    expect((await send(app({ ...frontDesk, roles: [] }), path)).status).toBe(403);
    expect((await send(app(staff('coach')), path)).status).toBe(403);
    expect((await send(app(staff('owner', otherGym), otherGym), path)).status).toBe(404);

    await record(gym, invited, later);
    expect(await service.inviteRefused(gym, householdId)).toBeNull();
    expect(await logins()).not.toHaveProperty('inviteRefused');
    const [lowerId, higherId] = [uuidv7(), uuidv7()].sort() as [string, string];
    await record(gym, refused, latest, higherId);
    await record(gym, invited, latest, lowerId);
    expect(await service.inviteRefused(gym, householdId)).toEqual(hint);
    await factory('householdUsers', gym, { householdId, scope: 'payer', memberId: null });
    expect(await service.inviteRefused(gym, householdId)).toBeNull();
    expect(await logins()).not.toHaveProperty('inviteRefused');
  });
  it('drops the join refusal hint when the household is erased or its email changes, while keeping it for phone-only or case-only updates', async () => {
    const localClock = new TestClock(clock.now()), membersService = createMembersService({ scope: db.forGym, clock: localClock });
    const actor = { gymId: gym, actor: { kind: 'system' as const } };
    await createStaffLogin(gym, 'Before@Example.invalid');
    const home = await factory('households', gym, { email: 'Before@Example.invalid' });
    const erased = await factory('households', gym, { email: null });
    const refuse = (targetId: string) => db.forGym(gym, tx => writeAudit(tx, {
      gymId: gym, actorKind: 'system', action: 'household_user.invite_refused', targetType: 'household', targetId, occurredAt: localClock.now(),
    }));
    await refuse(erased.id);
    expect(await service.inviteRefused(gym, erased.id)).toBeNull();
    expect(await service.inviteRefused(gym, uuidv7())).toBeNull();

    await refuse(home.id);
    expect(await service.inviteRefused(gym, home.id)).toEqual({ reason: 'staff_identity' });

    localClock.advance(1000);
    const phoneOnly = await membersService.updateHousehold(actor, home.id, { revision: home.revision, phone: '555-0100' });
    expect(await service.inviteRefused(gym, home.id)).toEqual({ reason: 'staff_identity' });

    localClock.advance(1000);
    const sameEmailCase = await membersService.updateHousehold(actor, home.id, { revision: phoneOnly.revision, email: 'BEFORE@example.invalid' });
    expect(await service.inviteRefused(gym, home.id)).toEqual({ reason: 'staff_identity' });

    localClock.advance(1000);
    const nonStaff = await membersService.updateHousehold(actor, home.id, { revision: sameEmailCase.revision, email: 'after@example.invalid' });
    expect(await service.inviteRefused(gym, home.id)).toBeNull();

    const emailAudits = await db.forGym(gym, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, home.id)));
    const emailChanges = emailAudits.filter(row => row.action === 'household.email_changed');
    expect(emailChanges).toHaveLength(1);
    expect(emailChanges[0]).toMatchObject({ targetType: 'household', targetId: home.id, before: null, after: null });
    expect(JSON.stringify(emailChanges[0])).not.toMatch(/before@example\.invalid|after@example\.invalid/i);

    localClock.advance(1000);
    const backToStaff = await membersService.updateHousehold(actor, home.id, { revision: nonStaff.revision, email: 'Before@Example.invalid' });
    expect(await service.inviteRefused(gym, home.id)).toEqual({ reason: 'staff_identity' });

    await db.forGym(gym, tx => tx.update(households).set({ email: null }).where(eq(households.id, home.id)));
    expect(await service.inviteRefused(gym, home.id)).toBeNull();
    localClock.advance(1000);
    await membersService.updateHousehold(actor, home.id, { revision: backToStaff.revision, email: 'before@example.invalid' });
    expect(await service.inviteRefused(gym, home.id)).toEqual({ reason: 'staff_identity' });
  });
  it('shows the join refusal hint only while the household address is a staff login in this gym', async () => {
    const refuse = (householdId: string) => db.forGym(gym, tx => writeAudit(tx, {
      gymId: gym, actorKind: 'system', action: 'household_user.invite_refused', targetType: 'household', targetId: householdId, occurredAt: clock.now(),
    }));
    await factory('authUser', gym, { email: 'non-staff@example.invalid' });
    const nonStaffHome = await factory('households', gym, { email: 'non-staff@example.invalid' });
    await refuse(nonStaffHome.id);
    expect(await service.inviteRefused(gym, nonStaffHome.id)).toBeNull();

    await createStaffLogin(otherGym, 'other-gym-staff@example.invalid');
    const foreignStaffHome = await factory('households', gym, { email: 'other-gym-staff@example.invalid' });
    await refuse(foreignStaffHome.id);
    expect(await service.inviteRefused(gym, foreignStaffHome.id)).toBeNull();
    expect(await store.staffEmail(gym, 'other-gym-staff@example.invalid')).toBe(false);
    expect(await store.staffEmail(otherGym, '  OTHER-GYM-STAFF@Example.invalid  ')).toBe(true);
    expect(await store.staffEmail(otherGym, '   ')).toBe(false);
  });
  it('returns staff-only invitation refusal details and preserves the claim response', async () => {
    const manager = await factory('staffRoles', gym, { role: 'owner' });
    const household = await factory('households', gym), householdId = household.id;
    const adult = await factory('members', gym, { householdId, dateOfBirth: '1990-01-01' });
    const linked = await factory('authUser', gym);
    await factory('householdUsers', gym, { householdId, scope: 'member', memberId: adult.id, userId: linked.id });
    const child = await factory('members', gym, { householdId, dateOfBirth: '2015-01-01' });
    const config = authConfig({ AUTH_SECRET: 'portal-test-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on' }, false);
    const invitations = createPortalInvitationService({ config, database: () => db.system.db, scope: db.forGym,
      smtpConfigured: async () => false, mailer: async () => null, loginLink: async () => {} });
    const extraRoutes = createPortalInvitationRoutes({ service: invitations, origin: () => 'https://gym.example.test' });
    const server = app({ ...staff('owner'), userId: manager.userId }, gym, extraRoutes);
    const path = `/api/households/${householdId}/portal-invitations`;
    const promotedEmail = 'promoted-to-staff@example.invalid';
    const issued = await send(server, path, 'POST', { email: promotedEmail, scope: 'payer', delivery: 'print' });
    expect(issued.status).toBe(200);
    const printed = portalAccessContracts.invite.response.parse(await issued.json()).data;
    if (printed.delivery !== 'print') throw new Error('Expected a printed invitation');
    await factory('staffRoles', gym, { userId: printed.invitation.userId, role: 'coach' });

    for (const [status, code, message, reason, request] of [
      [409, 'conflict', 'Portal login already linked', 'already_linked_household', { email: linked.email, scope: 'payer' }],
      [409, 'conflict', 'Portal login already linked', 'member_has_login', { email: 'new-adult@example.invalid', scope: 'member', memberId: adult.id }],
      [403, 'forbidden', 'Protected account', 'staff_account', { email: promotedEmail, scope: 'payer' }],
      [400, 'invalid_request', 'An adult date of birth is required for a member login', 'adult_birth_date_required', { email: 'child@example.invalid', scope: 'member', memberId: child.id }],
    ] as const) {
      const response = await send(server, path, 'POST', { ...request, delivery: 'print' });
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ requestId: 'household-test', error: { code, message, details: { reason: [reason] } } });
    }
    const claim = await send(app({ kind: 'anonymous' }, gym, extraRoutes), '/api/portal/invitations/accept', 'POST', {
      token: new URL(printed.invitationUrl).hash.slice(1), password: 'portal-member-password-123',
    });
    expect(claim.status).toBe(403);
    expect(await claim.json()).toEqual({ requestId: 'household-test', error: { code: 'forbidden', message: 'Protected account' } });
  });
  it('refuses front desk removing their own login, linked to a member or not, which would open the staff notes about them', async () => {
    const home = await factory('households', gym);
    const own = async (role: StaffRole, linked = true) => {
      const user = await factory('authUser', gym), person = await factory('members', gym, { householdId: home.id });
      await factory('staffRoles', gym, { userId: user.id, role });
      const login = await factory('householdUsers', gym, { householdId: home.id, userId: user.id, scope: 'payer', memberId: linked ? person.id : null });
      return { path: `/api/households/${home.id}/users/${login.id}`, server: app({ kind: 'staff', userId: user.id, gymId: gym, roles: [role] }) };
    };
    const colleague = await own('front_desk');
    for (const linked of [true, false]) {
      const desk = await own('front_desk', linked), refused = await send(desk.server, desk.path, 'DELETE');
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({ error: { code: 'forbidden', details: { reason: ['own_login'] } } });
      // The login is still there, and a colleague may remove it.
      expect((await send(colleague.server, desk.path, 'DELETE')).status).toBe(200);
    }
    for (const role of ['owner', 'admin'] as const) {
      const manager = await own(role);
      expect((await send(manager.server, manager.path, 'DELETE')).status).toBe(200);
    }
  });
  it('separates staff and member routes, reloads scope and immediately denies revoked logins', async () => {
    const f = await fixture(), loader = createPortalPrincipalLoader(db.forGym), principal = await loader(gym, f.adult.userId), server = app(principal);
    expect((await send(server, '/api/portal/context')).status).toBe(200);
    expect((await send(server, `/api/households/${f.otherHousehold.id}/users`)).status).toBe(403);
    expect((await send(app(staff('owner')), '/api/portal/context')).status).toBe(404);
    expect((await send(app(principal, otherGym), '/api/portal/context')).status).toBe(404);
    await db.forGym(gym, tx => tx.update(householdUsers).set({ scope: 'payer' }).where(eq(householdUsers.id, f.adult.id)));
    expect(await (await send(server, '/api/portal/context')).json()).toMatchObject({ data: { role: 'payer' } });
    await service.revoke({ gymId: gym, actor: { kind: 'system' } }, f.household.id, f.adult.id);
    expect((await send(server, '/api/portal/context')).status).toBe(404);
    // Still signed in, without access: a staff principal with no roles reaches neither surface.
    const unlinked = await loader(gym, f.adult.userId);
    expect(unlinked).toEqual({ kind: 'staff', gymId: gym, userId: f.adult.userId, roles: [] });
    expect((await send(app(unlinked), '/api/portal/context')).status).toBe(404);
    expect((await send(app(unlinked), `/api/households/${f.household.id}/users`)).status).toBe(403);
    expect((await db.forGym(gym, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, f.adult.id)))).at(-1)?.action).toBe('household_user.revoked');
  });
  it('keeps members, invoices, waivers and bookings inside forHousehold, including adult-only data', async () => {
    const f = await fixture(), page = { limit: 100, offset: 0 };
    const ownInvoice = await factory('invoices', gym, { householdId: f.household.id }), otherInvoice = await factory('invoices', gym, { householdId: f.otherHousehold.id });
    const ownBooking = await factory('classBookings', gym, { memberId: f.member.id }), siblingBooking = await factory('classBookings', gym, { memberId: f.sibling.id });
    await factory('classBookings', gym, { memberId: f.foreign.id });
    await factory('waiverSignatures', gym, { memberId: f.member.id }); await factory('waiverSignatures', gym, { memberId: f.foreign.id });
    await db.forHousehold({ kind: 'user', ...f.payer }, async q => {
      expect(await q.member(f.foreign.id)).toEqual([]); expect(await q.invoice(otherInvoice.id)).toEqual([]);
      expect((await q.invoice(ownInvoice.id)).map(row => row.id)).toEqual([ownInvoice.id]);
      expect((await q.bookingPage({ memberId: f.member.id }, page)).rows.map(row => row.id)).toEqual([ownBooking.id]);
      expect((await q.bookingPage({ memberId: f.sibling.id }, page)).rows.map(row => row.id)).toEqual([siblingBooking.id]);
      expect(await q.bookingPage({ memberId: f.foreign.id }, page)).toEqual({ rows: [], total: 0 });
      expect((await q.signaturePage([f.member.id, f.foreign.id], page)).rows.map(row => row.memberId)).toEqual([f.member.id]);
    });
    await db.forHousehold({ kind: 'user', ...f.adult }, async q => {
      expect((await q.members()).map(row => row.id)).toEqual([f.member.id]); expect(await q.member(f.sibling.id)).toEqual([]);
      expect((await q.bookingPage({ memberId: f.member.id }, page)).rows.map(row => row.id)).toEqual([ownBooking.id]);
      expect(await q.bookingPage({ memberId: f.sibling.id }, page)).toEqual({ rows: [], total: 0 });
      await expect(q.invoice(ownInvoice.id)).rejects.toThrow('Payer access required');
    });
  });
});
