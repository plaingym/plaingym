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
const response = portalLeaderboardContracts.changeMemberHidden.response;
/** A member's leaderboard audits, oldest first. */
const audits = (gymId: string, memberId: string) => db.forGym(gymId, async tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.action, 'member.leaderboard_hidden_changed'), eq(auditEvents.targetId, memberId))).orderBy(asc(auditEvents.id)));
const profile = async (server: ReturnType<typeof app>, f: PortalFixture, memberId: string) =>
  contracts.profile.response.parse(await answerFor(await server.request(`/api/portal/members/${memberId}`), f.household.id, 'profile'));

describe('hiding a member from the leaderboard', () => {
  it('shows a staff change in the member\'s own portal, audited with its source', async () => {
    const f = await portalFixture(factory), adult = app(f, adultPrincipal(f));
    const actor = { gymId: f.gymId, actor: { kind: 'user' as const, userId: f.staffUser.id } };
    expect((await staff.getMember(f.gymId, f.adult.id)).leaderboardHidden).toBe(false);
    const hidden = await staff.updateMember(actor, f.adult.id, { leaderboardHidden: true, revision: f.adult.revision });
    expect(hidden.leaderboardHidden).toBe(true);
    expect((await staff.getMember(f.gymId, f.adult.id)).leaderboardHidden).toBe(true);
    expect((await profile(adult, f, f.adult.id)).data.leaderboardHidden).toBe(true);
    // An update that leaves the flag as it was writes no leaderboard audit.
    await staff.updateMember(actor, f.adult.id, { leaderboardHidden: true, firstName: 'Alexis', revision: hidden.revision });
    expect(await audits(f.gymId, f.adult.id)).toEqual([expect.objectContaining({ actorKind: 'user', actorUserId: f.staffUser.id, targetType: 'member',
      before: { hidden: 'false' }, after: { hidden: 'true', changeSource: 'staff' } })]);
  });

  it('lets a member hide themselves and a payer any member of the household, each change audited once', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f)), adult = app(f, adultPrincipal(f));
    for (const [server, person, user] of [[adult, f.adult, f.adultUser], [payer, f.child, f.payerUser], [payer, f.adult, f.payerUser], [payer, f.payer, f.payerUser]] as const) {
      const current = (await staff.getMember(f.gymId, person.id)).revision;
      const on = response.parse(await answerFor(await send(server, 'PUT', path(person.id), { hidden: true, revision: current }), f.household.id, person.firstName));
      expect(on.data).toMatchObject({ id: person.id, leaderboardHidden: true, revision: current + 1 });
      // The same choice again changes nothing and writes no audit.
      const same = response.parse(await answerFor(await send(server, 'PUT', path(person.id), { hidden: true, revision: on.data.revision }), f.household.id));
      expect(same.data.revision).toBe(on.data.revision);
      const off = response.parse(await answerFor(await send(server, 'PUT', path(person.id), { hidden: false, revision: on.data.revision }), f.household.id));
      expect(off.data.leaderboardHidden).toBe(false);
      const rows = (await audits(f.gymId, person.id)).filter(row => row.actorUserId === user.id);
      expect(rows.slice(-2).map(row => row.after)).toEqual([{ hidden: 'true', changeSource: 'portal' }, { hidden: 'false', changeSource: 'portal' }]);
    }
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

  it('serves the production registration as a portal route', async () => {
    const contract = portalLeaderboardContracts.changeMemberHidden;
    const registration = areaContributions.routes?.find(route => route.id === `${contract.method.toUpperCase()} ${contract.path}`);
    expect(registration).toBeDefined();
    expect(isPortalRoute(registration!)).toBe(true);
    const f = await portalFixture(factory), server = app(f, adultPrincipal(f), true);
    const answer = response.parse(await answerFor(await send(server, 'PUT', path(f.adult.id), { hidden: true, revision: f.adult.revision }), f.household.id));
    expect(answer.data.leaderboardHidden).toBe(true);
  });
});
