// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { auditEvents } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports -- Initialize the default app-role pools for the production registrations; no raw queries.
import { initializeDatabase, closeDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { portalContracts as contracts, portalLeaderboardContracts } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { areaContributions } from '../../core/registry-areas.js';
import type { Principal } from '../../core/context.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { createMembersService } from '../members/members.js';
import { isPortalRoute } from './auth.permissions.js';
import { createPortalHouseholdService } from './household.js';
import { createPortalHouseholdProfileRoutes } from './household.routes.js';
import { adultPrincipal, answerFor, otherPayerPrincipal, outsidePrincipals, payerPrincipal, portalApp, portalFixture, send, type PortalFixture } from './household.fixture.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-02T16:00:00Z');
beforeAll(() => initializeDatabase(db.appUrl));
afterAll(closeDatabase);
const staff = createMembersService({ scope: db.forGym, clock });
function app(f: PortalFixture, principal: Principal, production = false) {
  const service = createPortalHouseholdService({ households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold, members: staff, clock });
  return portalApp(db, f, principal, production ? areaContributions.routes ?? [] : createPortalHouseholdProfileRoutes(service), clock);
}
const path = (memberId: string) => `/api/portal/members/${memberId}/leaderboard`;
const photoPath = (memberId: string) => `/api/portal/members/${memberId}/leaderboard-photo`;
const response = portalLeaderboardContracts.changeMemberHidden.response;
/** A member's leaderboard audits of one kind, oldest first. */
const audits = (gymId: string, memberId: string, action = 'member.leaderboard_hidden_changed') => db.forGym(gymId, async tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.action, action), eq(auditEvents.targetId, memberId))).orderBy(asc(auditEvents.id)));
const photoAudits = (gymId: string, memberId: string) => audits(gymId, memberId, 'member.leaderboard_photo_changed');
const profile = async (server: ReturnType<typeof app>, f: PortalFixture, memberId: string) =>
  contracts.profile.response.parse(await answerFor(await server.request(`/api/portal/members/${memberId}`), f.household.id, 'profile'));
const revision = async (f: PortalFixture, memberId: string) => (await staff.getMember(f.gymId, memberId)).revision;
const staffActor = (f: PortalFixture) => ({ gymId: f.gymId, actor: { kind: 'user' as const, userId: f.staffUser.id } });
/** A login of the household's child, linked to the child as a member. */
async function childLogin(f: PortalFixture) {
  const childUser = await factory('authUser', f.gymId);
  await factory('householdUsers', f.gymId, { householdId: f.household.id, userId: childUser.id, memberId: f.child.id, scope: 'member' });
  return app(f, { kind: 'member', userId: childUser.id, scope: { gymId: f.gymId, householdId: f.household.id, memberId: f.child.id, role: 'member' } });
}

describe('hiding a member from the leaderboard', () => {
  it('shows a staff change in the member\'s own portal, audited with its source', async () => {
    const f = await portalFixture(factory), adult = app(f, adultPrincipal(f));
    expect((await staff.getMember(f.gymId, f.adult.id)).leaderboardHidden).toBe(false);
    const hidden = await staff.updateMember(staffActor(f), f.adult.id, { leaderboardHidden: true, revision: f.adult.revision });
    expect(hidden.leaderboardHidden).toBe(true);
    expect((await staff.getMember(f.gymId, f.adult.id)).leaderboardHidden).toBe(true);
    expect((await profile(adult, f, f.adult.id)).data.leaderboardHidden).toBe(true);
    // An update that leaves the flag as it was writes no leaderboard audit.
    await staff.updateMember(staffActor(f), f.adult.id, { leaderboardHidden: true, firstName: 'Alexis', revision: hidden.revision });
    expect(await audits(f.gymId, f.adult.id)).toEqual([expect.objectContaining({ actorKind: 'user', actorUserId: f.staffUser.id, targetType: 'member',
      before: { hidden: 'false' }, after: { hidden: 'true', changeSource: 'staff' } })]);
  });

  it('lets an adult hide themselves and the payer a child or themselves, each change audited once', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f)), adult = app(f, adultPrincipal(f));
    for (const [server, person, user] of [[adult, f.adult, f.adultUser], [payer, f.child, f.payerUser], [payer, f.payer, f.payerUser]] as const) {
      const current = await revision(f, person.id);
      const on = response.parse(await answerFor(await send(server, 'PUT', path(person.id), { hidden: true, revision: current }), f.household.id, person.firstName));
      expect(on.data).toMatchObject({ id: person.id, leaderboardHidden: true, manageable: true, revision: current + 1 });
      // The same choice again changes nothing and writes no audit.
      const same = response.parse(await answerFor(await send(server, 'PUT', path(person.id), { hidden: true, revision: on.data.revision }), f.household.id));
      expect(same.data.revision).toBe(on.data.revision);
      const off = response.parse(await answerFor(await send(server, 'PUT', path(person.id), { hidden: false, revision: on.data.revision }), f.household.id));
      expect(off.data.leaderboardHidden).toBe(false);
      const rows = (await audits(f.gymId, person.id)).filter(row => row.actorUserId === user.id);
      expect(rows.map(row => row.after)).toEqual([{ hidden: 'true', changeSource: 'portal' }, { hidden: 'false', changeSource: 'portal' }]);
    }
  });

  it('keeps an adult\'s own hide: the payer can neither undo it nor hide another adult', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f)), adult = app(f, adultPrincipal(f));
    const hidden = response.parse(await answerFor(await send(adult, 'PUT', path(f.adult.id), { hidden: true, revision: f.adult.revision }), f.household.id));
    expect((await send(payer, 'PUT', path(f.adult.id), { hidden: false, revision: hidden.data.revision })).status).toBe(403);
    expect((await staff.getMember(f.gymId, f.adult.id)).leaderboardHidden).toBe(true);
    // Shown again by the adult, the payer can't hide them either.
    await answerFor(await send(adult, 'PUT', path(f.adult.id), { hidden: false, revision: hidden.data.revision }), f.household.id);
    expect((await send(payer, 'PUT', path(f.adult.id), { hidden: true, revision: hidden.data.revision + 1 })).status).toBe(403);
    expect((await staff.getMember(f.gymId, f.adult.id)).leaderboardHidden).toBe(false);
    expect((await audits(f.gymId, f.adult.id)).every(row => row.actorUserId === f.adultUser.id)).toBe(true);
    // The payer still reads that adult's choices, without deciding them.
    const listed = contracts.members.response.parse(await answerFor(await payer.request('/api/portal/members?limit=100&offset=0'), f.household.id, 'list'));
    expect(listed.data.find(row => row.id === f.adult.id)).toMatchObject({ leaderboardHidden: false, leaderboardPhoto: false, manageable: false });
  });

  it('refuses a child\'s own login changing its hide', async () => {
    const f = await portalFixture(factory), child = await childLogin(f);
    expect((await send(child, 'PUT', path(f.child.id), { hidden: true, revision: f.child.revision })).status).toBe(403);
    expect((await staff.getMember(f.gymId, f.child.id)).leaderboardHidden).toBe(false);
    expect(await audits(f.gymId, f.child.id)).toEqual([]);
  });

  it('refuses a member acting for anyone else, other households, other gyms and non-member sessions', async () => {
    const f = await portalFixture(factory), foreign = await portalFixture(factory), adult = app(f, adultPrincipal(f));
    // An adult who isn't the payer manages only themselves.
    for (const person of [f.child, f.payer, f.outsider])
      expect((await send(adult, 'PUT', path(person.id), { hidden: true, revision: person.revision })).status, person.firstName).toBe(404);
    const other = app(f, otherPayerPrincipal(f));
    expect((await send(other, 'PUT', path(f.child.id), { hidden: true, revision: f.child.revision })).status).toBe(404);
    expect((await send(app(f, payerPrincipal(f)), 'PUT', path(foreign.child.id), { hidden: true, revision: foreign.child.revision })).status).toBe(404);
    for (const principal of [payerPrincipal(foreign), ...outsidePrincipals(f)])
      expect((await send(app(f, principal), 'PUT', path(f.child.id), { hidden: true, revision: f.child.revision })).status).toBe(404);
    for (const person of [f.child, f.payer, f.outsider, foreign.child]) {
      const gymId = person === foreign.child ? foreign.gymId : f.gymId;
      expect((await staff.getMember(gymId, person.id)).leaderboardHidden).toBe(false);
      expect(await audits(gymId, person.id)).toEqual([]);
    }
  });

  it('refuses a stale revision', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f));
    const stale = await send(payer, 'PUT', path(f.child.id), { hidden: true, revision: f.child.revision + 5 });
    expect(stale.status).toBe(409);
    expect((await staff.getMember(f.gymId, f.child.id)).leaderboardHidden).toBe(false);
    expect(await audits(f.gymId, f.child.id)).toEqual([]);
  });

  it('serves the production registrations as portal routes', async () => {
    for (const contract of [portalLeaderboardContracts.changeMemberHidden, portalLeaderboardContracts.changeMemberPhoto]) {
      const registration = areaContributions.routes?.find(route => route.id === `${contract.method.toUpperCase()} ${contract.path}`);
      expect(registration, contract.path).toBeDefined();
      expect(isPortalRoute(registration!)).toBe(true);
    }
    const f = await portalFixture(factory), server = app(f, adultPrincipal(f), true);
    const answer = response.parse(await answerFor(await send(server, 'PUT', path(f.adult.id), { hidden: true, revision: f.adult.revision }), f.household.id));
    expect(answer.data.leaderboardHidden).toBe(true);
    const photo = response.parse(await answerFor(await send(server, 'PUT', photoPath(f.adult.id), { showPhoto: true, revision: answer.data.revision }), f.household.id));
    expect(photo.data.leaderboardPhoto).toBe(true);
  });
});

describe('the leaderboard photo opt-in', () => {
  it('lets an adult opt in and out for themselves and the payer for a child, each change audited with its source', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f)), adult = app(f, adultPrincipal(f));
    expect((await profile(adult, f, f.adult.id)).data.leaderboardPhoto).toBe(false);
    for (const [server, person, user] of [[adult, f.adult, f.adultUser], [payer, f.child, f.payerUser], [payer, f.payer, f.payerUser]] as const) {
      const current = await revision(f, person.id);
      const on = response.parse(await answerFor(await send(server, 'PUT', photoPath(person.id), { showPhoto: true, revision: current }), f.household.id, person.firstName));
      expect(on.data).toMatchObject({ id: person.id, leaderboardPhoto: true, manageable: true, revision: current + 1 });
      expect((await staff.getMember(f.gymId, person.id)).leaderboardPhoto).toBe(true);
      expect((await profile(server, f, person.id)).data.leaderboardPhoto).toBe(true);
      // The same choice again changes nothing and writes no audit.
      const same = response.parse(await answerFor(await send(server, 'PUT', photoPath(person.id), { showPhoto: true, revision: on.data.revision }), f.household.id));
      expect(same.data.revision).toBe(on.data.revision);
      const off = response.parse(await answerFor(await send(server, 'PUT', photoPath(person.id), { showPhoto: false, revision: on.data.revision }), f.household.id));
      expect(off.data.leaderboardPhoto).toBe(false);
      expect((await photoAudits(f.gymId, person.id)).map(row => ({ user: row.actorUserId, before: row.before, after: row.after }))).toEqual([
        { user: user.id, before: { showPhoto: 'false' }, after: { showPhoto: 'true', changeSource: 'portal' } },
        { user: user.id, before: { showPhoto: 'true' }, after: { showPhoto: 'false', changeSource: 'portal' } }]);
    }
  });

  it('refuses the payer changing another adult\'s opt-in and a child\'s own login changing its own', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f)), adult = app(f, adultPrincipal(f)), child = await childLogin(f);
    expect((await send(payer, 'PUT', photoPath(f.adult.id), { showPhoto: true, revision: f.adult.revision })).status).toBe(403);
    const on = response.parse(await answerFor(await send(adult, 'PUT', photoPath(f.adult.id), { showPhoto: true, revision: f.adult.revision }), f.household.id));
    expect((await send(payer, 'PUT', photoPath(f.adult.id), { showPhoto: false, revision: on.data.revision })).status).toBe(403);
    expect((await staff.getMember(f.gymId, f.adult.id)).leaderboardPhoto).toBe(true);
    expect((await send(child, 'PUT', photoPath(f.child.id), { showPhoto: true, revision: f.child.revision })).status).toBe(403);
    expect((await profile(child, f, f.child.id)).data).toMatchObject({ leaderboardPhoto: false, manageable: false });
    expect((await photoAudits(f.gymId, f.adult.id)).map(row => row.actorUserId)).toEqual([f.adultUser.id]);
    expect(await photoAudits(f.gymId, f.child.id)).toEqual([]);
  });

  it('answers not found for other households, other gyms and non-member sessions', async () => {
    const f = await portalFixture(factory), foreign = await portalFixture(factory), adult = app(f, adultPrincipal(f));
    for (const person of [f.child, f.payer, f.outsider])
      expect((await send(adult, 'PUT', photoPath(person.id), { showPhoto: true, revision: person.revision })).status, person.firstName).toBe(404);
    expect((await send(app(f, otherPayerPrincipal(f)), 'PUT', photoPath(f.child.id), { showPhoto: true, revision: f.child.revision })).status).toBe(404);
    expect((await send(app(f, payerPrincipal(f)), 'PUT', photoPath(foreign.child.id), { showPhoto: true, revision: foreign.child.revision })).status).toBe(404);
    for (const principal of [payerPrincipal(foreign), ...outsidePrincipals(f)])
      expect((await send(app(f, principal), 'PUT', photoPath(f.child.id), { showPhoto: true, revision: f.child.revision })).status).toBe(404);
    for (const person of [f.child, f.payer, f.outsider, foreign.child]) {
      const gymId = person === foreign.child ? foreign.gymId : f.gymId;
      expect((await staff.getMember(gymId, person.id)).leaderboardPhoto).toBe(false);
      expect(await photoAudits(gymId, person.id)).toEqual([]);
    }
  });

  it('lets staff turn an opt-in off but never on, audited as staff', async () => {
    const f = await portalFixture(factory), adult = app(f, adultPrincipal(f));
    await expect(staff.updateMember(staffActor(f), f.adult.id, { leaderboardPhoto: true, revision: f.adult.revision })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(staff.changeMemberLeaderboardPhoto(staffActor(f), f.adult.id, { showPhoto: true, revision: f.adult.revision })).rejects.toMatchObject({ code: 'forbidden' });
    expect((await staff.getMember(f.gymId, f.adult.id)).leaderboardPhoto).toBe(false);
    const on = response.parse(await answerFor(await send(adult, 'PUT', photoPath(f.adult.id), { showPhoto: true, revision: f.adult.revision }), f.household.id));
    const off = await staff.updateMember(staffActor(f), f.adult.id, { leaderboardPhoto: false, revision: on.data.revision });
    expect(off.leaderboardPhoto).toBe(false);
    expect((await profile(adult, f, f.adult.id)).data.leaderboardPhoto).toBe(false);
    // Turning it off again, or an update that leaves it alone, writes no audit.
    await staff.updateMember(staffActor(f), f.adult.id, { leaderboardPhoto: false, firstName: 'Alexis', revision: off.revision });
    expect((await photoAudits(f.gymId, f.adult.id)).map(row => ({ user: row.actorUserId, after: row.after }))).toEqual([
      { user: f.adultUser.id, after: { showPhoto: 'true', changeSource: 'portal' } },
      { user: f.staffUser.id, after: { showPhoto: 'false', changeSource: 'staff' } }]);
  });

  it('refuses a stale revision', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f));
    expect((await send(payer, 'PUT', photoPath(f.child.id), { showPhoto: true, revision: f.child.revision + 5 })).status).toBe(409);
    expect((await staff.getMember(f.gymId, f.child.id)).leaderboardPhoto).toBe(false);
    expect(await photoAudits(f.gymId, f.child.id)).toEqual([]);
  });
});
