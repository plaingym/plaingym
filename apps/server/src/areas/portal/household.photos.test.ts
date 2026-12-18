// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq, like } from 'drizzle-orm';
import { auditEvents, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports -- Initialize the default app-role pools for the production registrations; no raw queries.
import { initializeDatabase, closeDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { portalContracts as contracts } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import type { Principal } from '../../core/context.js';
import { areaContributions } from '../../core/registry-areas.js';
import { DemoUploads } from '../../demo/uploads.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { createHouseholdAdultFacts, createMemberHouseholdContext } from '../members/household-users.context.js';
import { createMembersService } from '../members/members.js';
import type { MemberUploads } from '../members/photos.js';
import { isPortalRoute } from './auth.permissions.js';
import { createPortalHouseholdService, householdAdult, managesMember } from './household.js';
import { createPortalHouseholdProfileRoutes } from './household.routes.js';
import { adultPrincipal, answerFor, otherPayerPrincipal, outsidePrincipals, payerPrincipal, portalApp, portalFixture, send, type PortalFixture } from './household.fixture.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-02T16:00:00Z');
beforeAll(() => initializeDatabase(db.appUrl));
afterAll(closeDatabase);
const staff = createMembersService({ scope: db.forGym, clock });
const stores = new Map<string, FakeUploads>();
const uploadsFor: MemberUploads = async gymId => {
  if (!stores.has(gymId)) stores.set(gymId, new FakeUploads(gymId, clock));
  return stores.get(gymId)!;
};
const demoUploads: MemberUploads = async gymId => new DemoUploads(await uploadsFor(gymId));
function app(f: PortalFixture, principal: Principal, uploads: MemberUploads = uploadsFor) {
  const service = createPortalHouseholdService({ households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold, members: staff,
    clock, adultFacts: createHouseholdAdultFacts(db.forGym), uploadsFor: uploads });
  return portalApp(db, f, principal, createPortalHouseholdProfileRoutes(service), clock);
}
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const photo = (revision: number, bytes: Buffer = png, contentType = 'image/png') => ({ revision, contentType, base64: bytes.toString('base64') });
const path = (memberId: string) => `/api/portal/members/${memberId}/photo`;
const revision = async (f: PortalFixture, memberId: string) => (await staff.getMember(f.gymId, memberId)).revision;
const stored = async (f: PortalFixture, memberId: string) => (await staff.getMember(f.gymId, memberId)).photoKey;
/** A member's photo audits, oldest first. */
const audits = (gymId: string, memberId: string) => db.forGym(gymId, async tx => tx.select().from(auditEvents)
  .where(and(like(auditEvents.action, 'member.photo.%'), eq(auditEvents.targetId, memberId))).orderBy(asc(auditEvents.id)));
const upload = async (server: ReturnType<typeof app>, f: PortalFixture, memberId: string, body?: unknown) =>
  send(server, 'POST', path(memberId), body ?? photo(await revision(f, memberId)));
const remove = async (server: ReturnType<typeof app>, f: PortalFixture, memberId: string) =>
  send(server, 'DELETE', path(memberId), { revision: await revision(f, memberId) });
const members = async (server: ReturnType<typeof app>, f: PortalFixture) => Object.fromEntries(contracts.members.response
  .parse(await answerFor(await server.request('/api/portal/members?limit=100&offset=0'), f.household.id, 'members')).data.map(row => [row.id, row.manageable]));

describe('portal photos', () => {
  it('lets the payer upload, replace and remove a child\'s photo, releasing each old file and auditing the portal as the source', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f));
    const first = contracts.uploadMemberPhoto.response.parse(await answerFor(await upload(payer, f, f.child.id), f.household.id, 'upload'));
    expect(first.data).toMatchObject({ id: f.child.id, manageable: true, revision: f.child.revision + 1 });
    expect(first.data.photoKey).toMatch(new RegExp(`^${f.gymId}/members/${f.child.id}/`));
    const read = await payer.request(path(f.child.id));
    expect(read.status).toBe(200);
    expect(read.headers.get('content-type')).toBe('image/png');
    expect(read.headers.get('cache-control')).toBe('private, no-store');
    expect(Buffer.from(await read.arrayBuffer())).toEqual(png);
    const store = await uploadsFor(f.gymId);
    const second = contracts.uploadMemberPhoto.response.parse(await answerFor(await upload(payer, f, f.child.id), f.household.id, 'replace'));
    expect(second.data.photoKey).not.toBe(first.data.photoKey);
    expect((await store.head(first.data.photoKey!))?.deletedAt).toEqual(clock.now());
    const removed = contracts.removeMemberPhoto.response.parse(await answerFor(await remove(payer, f, f.child.id), f.household.id, 'remove'));
    expect(removed.data).toMatchObject({ photoKey: null, manageable: true });
    expect(await stored(f, f.child.id)).toBeNull();
    expect((await store.head(second.data.photoKey!))?.deletedAt).toEqual(clock.now());
    expect((await payer.request(path(f.child.id))).status).toBe(404);
    expect((await audits(f.gymId, f.child.id)).map(row => ({ action: row.action, actorUserId: row.actorUserId, after: row.after }))).toEqual([
      { action: 'member.photo.updated', actorUserId: f.payerUser.id, after: { changeSource: 'portal' } },
      { action: 'member.photo.updated', actorUserId: f.payerUser.id, after: { changeSource: 'portal' } },
      { action: 'member.photo.removed', actorUserId: f.payerUser.id, after: { changeSource: 'portal' } }]);
  });

  it('lets an adult non-payer change only their own photo; others in the household are not found', async () => {
    const f = await portalFixture(factory), adult = app(f, adultPrincipal(f));
    const own = contracts.uploadMemberPhoto.response.parse(await answerFor(await upload(adult, f, f.adult.id), f.household.id, 'own'));
    expect(own.data.photoKey).not.toBeNull();
    expect((await adult.request(path(f.adult.id))).status).toBe(200);
    for (const other of [f.child.id, f.payer.id]) {
      expect((await upload(adult, f, other)).status).toBe(404);
      expect((await remove(adult, f, other)).status).toBe(404);
      expect((await adult.request(path(other))).status).toBe(404);
    }
    await answerFor(await remove(adult, f, f.adult.id), f.household.id, 'remove own');
    expect(await stored(f, f.adult.id)).toBeNull();
    expect((await audits(f.gymId, f.adult.id)).map(row => [row.action, row.actorUserId])).toEqual([
      ['member.photo.updated', f.adultUser.id], ['member.photo.removed', f.adultUser.id]]);
  });

  it('refuses the payer another adult\'s photo, whether or not that adult has a login, and leaves it as staff set it', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f));
    const noLogin = await factory('members', f.gymId, { householdId: f.household.id, firstName: 'Sam', lastName: 'Rivera', dateOfBirth: '1960-05-05' });
    const staffSet = await staff.attachPhoto({ gymId: f.gymId, actor: { kind: 'user', userId: f.staffUser.id } }, noLogin.id, noLogin.revision, `${f.gymId}/members/${noLogin.id}/${uuidv7()}`);
    for (const id of [f.adult.id, noLogin.id]) {
      expect((await upload(payer, f, id)).status).toBe(403);
      expect((await remove(payer, f, id)).status).toBe(403);
    }
    expect(await stored(f, noLogin.id)).toBe(staffSet.photoKey);
    expect(await stored(f, f.adult.id)).toBeNull();
    // The payer's list says whom they decide for: themselves and the child, not the other adults.
    expect(await members(payer, f)).toEqual({ [f.payer.id]: true, [f.child.id]: true, [f.adult.id]: false, [noLogin.id]: false });
    // Staff audited their own upload; the refused requests wrote nothing.
    expect((await audits(f.gymId, noLogin.id)).map(row => row.after)).toEqual([{ changeSource: 'staff' }]);
  });

  it('shows a child\'s own login its photo without letting it change the photo', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f));
    const childUser = await factory('authUser', f.gymId);
    await factory('householdUsers', f.gymId, { householdId: f.household.id, userId: childUser.id, memberId: f.child.id, scope: 'member' });
    const child = app(f, { kind: 'member', userId: childUser.id, scope: { gymId: f.gymId, householdId: f.household.id, memberId: f.child.id, role: 'member' } });
    await answerFor(await upload(payer, f, f.child.id), f.household.id, 'payer upload');
    const key = await stored(f, f.child.id);
    const profile = contracts.profile.response.parse(await answerFor(await child.request(`/api/portal/members/${f.child.id}`), f.household.id, 'profile'));
    expect(profile.data).toMatchObject({ photoKey: key, manageable: false });
    expect((await child.request(path(f.child.id))).status).toBe(200);
    expect((await upload(child, f, f.child.id)).status).toBe(403);
    expect((await remove(child, f, f.child.id)).status).toBe(403);
    expect(await stored(f, f.child.id)).toBe(key);
  });

  it('lets the payer manage a member with no birth date in a household of several, unless a payer login is theirs', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f));
    const undated = await factory('members', f.gymId, { householdId: f.household.id, firstName: 'Lee', lastName: 'Rivera', dateOfBirth: null });
    await answerFor(await upload(payer, f, undated.id), f.household.id, 'undated');
    expect(await stored(f, undated.id)).not.toBeNull();
    // A second payer login linked to another undated member makes that member an adult who decides for themselves.
    const partner = await factory('members', f.gymId, { householdId: f.household.id, firstName: 'Jo', lastName: 'Rivera', dateOfBirth: null });
    const partnerUser = await factory('authUser', f.gymId);
    await factory('householdUsers', f.gymId, { householdId: f.household.id, userId: partnerUser.id, memberId: partner.id, scope: 'payer' });
    expect((await upload(payer, f, partner.id)).status).toBe(403);
    const own = app(f, { kind: 'member', userId: partnerUser.id, scope: { gymId: f.gymId, householdId: f.household.id, memberId: partner.id, role: 'payer' } });
    await answerFor(await upload(own, f, partner.id), f.household.id, 'partner own');
    expect(await members(payer, f)).toMatchObject({ [undated.id]: true, [partner.id]: false });
  });

  it('counts a household\'s only member without a birth date as a child, unless the payer login is linked to them', async () => {
    const f = await portalFixture(factory);
    const alone = async (linked: boolean) => {
      const home = await factory('households', f.gymId), user = await factory('authUser', f.gymId);
      const only = await factory('members', f.gymId, { householdId: home.id, dateOfBirth: null });
      await factory('householdUsers', f.gymId, { householdId: home.id, userId: user.id, memberId: linked ? only.id : null, scope: 'payer' });
      return { home, only, server: app(f, { kind: 'member', userId: user.id,
        scope: { gymId: f.gymId, householdId: home.id, role: 'payer', ...(linked ? { memberId: only.id } : {}) } }) };
    };
    // The parent's login isn't linked to the child, so the payer decides for them: an adult would be refused.
    const child = await alone(false), self = await alone(true);
    await answerFor(await upload(child.server, f, child.only.id), child.home.id, 'lone child');
    expect(await stored(f, child.only.id)).not.toBeNull();
    await answerFor(await upload(self.server, f, self.only.id), self.home.id, 'lone adult');
    const facts = createHouseholdAdultFacts(db.forGym), undated = (id: string) => ({ id, dateOfBirth: null });
    expect(householdAdult(undated(child.only.id), await facts(f.gymId, child.home.id), '2026-12-02')).toBe(false);
    expect(householdAdult(undated(self.only.id), await facts(f.gymId, self.home.id), '2026-12-02')).toBe(true);
    // A sibling beside the payer is a child as well.
    const sibling = await factory('members', f.gymId, { householdId: self.home.id, dateOfBirth: null });
    expect(householdAdult(undated(sibling.id), await facts(f.gymId, self.home.id), '2026-12-02')).toBe(false);
  });

  it('decides adulthood by the leaderboard\'s rule on the gym\'s local date', () => {
    const facts = { payerMemberIds: new Set(['linked']) }, none = { payerMemberIds: new Set<string>() };
    expect(householdAdult({ id: 'a', dateOfBirth: '2008-12-02' }, none, '2026-12-02')).toBe(true);
    expect(householdAdult({ id: 'a', dateOfBirth: '2008-12-03' }, none, '2026-12-02')).toBe(false);
    expect(householdAdult({ id: 'linked', dateOfBirth: '2016-01-01' }, facts, '2026-12-02')).toBe(false);
    expect(householdAdult({ id: 'a', dateOfBirth: null }, none, '2026-12-02')).toBe(false);
    expect(householdAdult({ id: 'linked', dateOfBirth: null }, facts, '2026-12-02')).toBe(true);
    const child = { id: 'a', dateOfBirth: '2016-01-01' }, adult = { id: 'b', dateOfBirth: '1990-01-01' };
    expect(managesMember({ role: 'payer', memberId: 'p' }, child, none, '2026-12-02')).toBe(true);
    expect(managesMember({ role: 'payer' }, adult, none, '2026-12-02')).toBe(false);
    expect(managesMember({ role: 'member', memberId: 'b' }, adult, none, '2026-12-02')).toBe(true);
    expect(managesMember({ role: 'member', memberId: 'a' }, child, none, '2026-12-02')).toBe(false);
  });

  it('refuses a wrong type and a file over 512 KB with 400, storing nothing', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f)), current = await revision(f, f.child.id);
    const large = Buffer.concat([png.subarray(0, 8), Buffer.alloc(512 * 1024 + 1 - 8)]);
    for (const body of [photo(current, png, 'image/gif'), photo(current, Buffer.from('<svg/>'), 'image/png'), photo(current, png, 'image/jpeg'), photo(current, large)])
      expect((await send(payer, 'POST', path(f.child.id), body)).status).toBe(400);
    expect(await (await uploadsFor(f.gymId)).list()).toEqual([]);
    expect(await revision(f, f.child.id)).toBe(current);
    // A stale revision is a conflict, refused before anything is stored.
    expect((await send(payer, 'POST', path(f.child.id), photo(current + 1))).status).toBe(409);
    expect(await (await uploadsFor(f.gymId)).list()).toEqual([]);
  });

  it('gives another household\'s login, another gym\'s login and non-members not found', async () => {
    const f = await portalFixture(factory), foreign = await portalFixture(factory), payer = app(f, payerPrincipal(f));
    await answerFor(await upload(payer, f, f.child.id), f.household.id, 'payer upload');
    const key = await stored(f, f.child.id);
    for (const principal of [otherPayerPrincipal(f), payerPrincipal(foreign), ...outsidePrincipals(f)]) {
      const server = app(f, principal);
      expect((await upload(server, f, f.child.id)).status).toBe(404);
      expect((await remove(server, f, f.child.id)).status).toBe(404);
      expect((await server.request(path(f.child.id))).status).toBe(404);
    }
    expect(await stored(f, f.child.id)).toBe(key);
    expect(await audits(f.gymId, f.child.id)).toHaveLength(1);
  });

  it('refuses uploads and removals in the demo before touching the photo', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f));
    await answerFor(await upload(payer, f, f.child.id), f.household.id, 'payer upload');
    const key = await stored(f, f.child.id), demo = app(f, payerPrincipal(f), demoUploads);
    expect((await upload(demo, f, f.child.id)).status).toBe(403);
    expect((await upload(demo, f, f.child.id, photo(await revision(f, f.child.id), Buffer.from('not a photo')))).status).toBe(403);
    expect((await remove(demo, f, f.child.id)).status).toBe(403);
    expect(await stored(f, f.child.id)).toBe(key);
    expect(await audits(f.gymId, f.child.id)).toHaveLength(1);
  });

  it('keeps the profile edit refusing a new photo key, and registers the routes as portal routes', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f));
    const refused = await send(payer, 'PATCH', `/api/portal/members/${f.child.id}`, { revision: f.child.revision, photoKey: `${f.gymId}/members/${f.child.id}/${uuidv7()}` });
    expect(refused.status).toBe(400);
    for (const contract of [contracts.uploadMemberPhoto, contracts.removeMemberPhoto]) {
      const registration = areaContributions.routes?.find(route => route.id === `${contract.method.toUpperCase()} ${contract.path}`);
      expect(isPortalRoute(registration!), contract.path).toBe(true);
    }
    expect(areaContributions.routes?.some(route => route.id === 'GET /api/portal/members/{memberId}/photo')).toBe(true);
  });

  it('fails closed without the gym\'s uploads', async () => {
    const f = await portalFixture(factory);
    const service = createPortalHouseholdService({ households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold, members: staff,
      clock, adultFacts: createHouseholdAdultFacts(db.forGym) });
    const server = portalApp(db, f, payerPrincipal(f), createPortalHouseholdProfileRoutes(service), clock);
    expect((await upload(server, f, f.child.id)).status).toBe(503);
    expect(await stored(f, f.child.id)).toBeNull();
  });
});
