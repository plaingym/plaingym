// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, asc, eq } from 'drizzle-orm';
import { auditEvents, households, householdUsers, memberships, members as memberRows } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports -- Initialize the default app-role pools for the production registrations; no raw queries.
import { initializeDatabase, closeDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { bookingsContracts, portalContracts as contracts } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { areaContributions } from '../../core/registry-areas.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { createMembersService } from '../members/members.js';
import { createPortalHouseholdService } from './household.js';
import { createPortalHouseholdProfileRoutes } from './household.routes.js';
import { adultPrincipal, answerFor, bothHouseholds, otherPayerPrincipal, outsidePrincipals, payerPrincipal, portalApp, portalFixture, send, type PortalFixture } from './household.fixture.js';
import type { Principal } from '../../core/context.js';
import { isPortalRoute, portalRoute } from './auth.permissions.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-10-29T16:00:00Z');
beforeAll(() => initializeDatabase(db.appUrl));
afterAll(closeDatabase);
function app(f: PortalFixture, principal: Principal, production = false, at = clock) {
  const service = createPortalHouseholdService({ households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold,
    members: createMembersService({ scope: db.forGym, clock: at }), clock: at });
  return portalApp(db, f, principal, production ? areaContributions.routes ?? [] : createPortalHouseholdProfileRoutes(service), at);
}
/** A record's number-changed audits from one change source, oldest first. */
const numberChanges = (gymId: string, type: 'member' | 'household', targetId: string, source: string) => db.forGym(gymId, async tx =>
  (await tx.select().from(auditEvents).where(and(eq(auditEvents.action, type + '.sms_number_changed'), eq(auditEvents.targetId, targetId)))
    .orderBy(asc(auditEvents.id))).filter(row => (row.after as { changeSource?: string } | null)?.changeSource === source));
const json = async <T>(response: Response, schema: { parse(value: unknown): T }) => { expect(response.status).toBe(200); return schema.parse(await response.json()); };
/** Every household route for a member ID, with a valid body, so a denial cannot be a validation error. */
function memberRoutes(memberId: string, revision = 1) {
  return [['GET', `/api/portal/members/${memberId}`], ['GET', `/api/portal/members/${memberId}/memberships`],
    ['PUT', `/api/portal/members/${memberId}/sms-consent`, { kind: 'notices', consent: false, revision }],
    ['PATCH', `/api/portal/members/${memberId}`, { firstName: 'Changed', revision }]] as const;
}

describe('portal household routes', () => {
  it('lets a member consent for themselves and a payer for a child, and clears both on portal phone edits', async () => {
    const f = await portalFixture(factory, { address: { country: 'US' } }), payer = app(f, payerPrincipal(f)), adult = app(f, adultPrincipal(f));
    const staff = createMembersService({ scope: db.forGym, clock }), actor = { gymId: f.gymId, actor: { kind: 'user' as const, userId: f.staffUser.id } };
    for (const [server, person] of [[payer, f.child], [adult, f.adult]] as const) {
      const edited = await staff.updateMember(actor, person.id, { revision: 1, phone: '202-555-0123' });
      let revision = edited.revision;
      for (const kind of ['notices', 'announcements'] as const) {
        const on = await json(await send(server, 'PUT', `/api/portal/members/${person.id}/sms-consent`, { kind, consent: true, revision }), contracts.changeMemberSmsConsent.response);
        expect(on.data.sms[kind]).toEqual({ at: clock.now().toISOString(), source: 'portal' }); revision = on.data.revision;
        const off = await json(await send(server, 'PUT', `/api/portal/members/${person.id}/sms-consent`, { kind, consent: false, revision }), contracts.changeMemberSmsConsent.response);
        expect(off.data.sms[kind]).toBeNull(); revision = off.data.revision;
        const again = await json(await send(server, 'PUT', `/api/portal/members/${person.id}/sms-consent`, { kind, consent: true, revision }), contracts.changeMemberSmsConsent.response);
        revision = again.data.revision;
      }
      if (person.id === f.child.id) {
        const formatted = await json(await send(server, 'PATCH', `/api/portal/members/${person.id}`, { revision, phone: '(202) 555-0123' }), contracts.updateMember.response);
        expect(formatted.data.sms.notices?.source).toBe('portal');
        expect(formatted.data.sms.announcements?.source).toBe('portal'); revision = formatted.data.revision;
        const changed = await json(await send(server, 'PATCH', `/api/portal/members/${person.id}`, { revision, phone: '202-555-0199' }), contracts.updateMember.response);
        expect(changed.data.sms).toEqual({ phoneValid: true, phoneE164: '+12025550199', notices: null, announcements: null, optedOutAt: null });
        // The reformatted number kept its consent; only the new number is audited as a number change, without the phone.
        const changes = await numberChanges(f.gymId, 'member', person.id, 'portal');
        expect(changes).toEqual([expect.objectContaining({ actorKind: 'user', actorUserId: f.payerUser.id, after: { changeSource: 'portal' } })]);
        expect(JSON.stringify(changes)).not.toMatch(/555-?0123|555-?0199|1202555/);
      } else {
        expect((await send(server, 'PATCH', `/api/portal/members/${person.id}`, { revision, phone: '202-555-0199' })).status).toBe(404);
      }
    }
    for (const person of [f.child, f.payer, f.outsider])
      expect((await send(adult, 'PUT', `/api/portal/members/${person.id}/sms-consent`, { kind: 'announcements', consent: true, revision: 1 })).status).toBe(404);
    expect((await send(payer, 'PUT', `/api/portal/members/${f.adult.id}/sms-consent`, { kind: 'announcements', consent: true, revision: 1 })).status).toBe(403);
  });
  it('reserves billing-phone notices consent for the payer and clears it on a portal phone edit', async () => {
    const f = await portalFixture(factory), payer = app(f, payerPrincipal(f)), adult = app(f, adultPrincipal(f));
    const path = '/api/portal/household/sms-consent';
    expect((await send(adult, 'PUT', path, { consent: true, revision: 1 })).status).toBe(404);
    expect((await send(payer, 'PUT', path, { consent: true, revision: 1 })).status).toBe(400);
    const edited = await json(await send(payer, 'PATCH', '/api/portal/household', { phone: '+12025550123', revision: 1 }), contracts.updateHousehold.response);
    const on = await json(await send(payer, 'PUT', path, { consent: true, revision: edited.data.revision }), contracts.changeHouseholdSmsConsent.response);
    expect(on.data.sms.notices?.source).toBe('portal');
    expect((await send(payer, 'PUT', path, { consent: false, revision: 1 })).status).toBe(409);
    const off = await json(await send(payer, 'PUT', path, { consent: false, revision: on.data.revision }), contracts.changeHouseholdSmsConsent.response);
    expect(off.data.sms.notices).toBeNull();
    const again = await json(await send(payer, 'PUT', path, { consent: true, revision: off.data.revision }), contracts.changeHouseholdSmsConsent.response);
    const before = (await numberChanges(f.gymId, 'household', f.household.id, 'portal')).length;
    const formatted = await json(await send(payer, 'PATCH', '/api/portal/household', { phone: '+1 (202) 555-0123', revision: again.data.revision }), contracts.updateHousehold.response);
    expect(formatted.data.sms.notices?.source).toBe('portal');
    expect(await numberChanges(f.gymId, 'household', f.household.id, 'portal')).toHaveLength(before);
    const changed = await json(await send(payer, 'PATCH', '/api/portal/household', { phone: '+12025550199', revision: formatted.data.revision }), contracts.updateHousehold.response);
    expect(changed.data.sms.notices).toBeNull();
    const changes = await numberChanges(f.gymId, 'household', f.household.id, 'portal');
    expect(changes).toHaveLength(before + 1);
    expect(changes.at(-1)).toMatchObject({ actorKind: 'user', actorUserId: f.payerUser.id, after: { changeSource: 'portal' } });
    expect(JSON.stringify(changes)).not.toMatch(/555-?0123|555-?0199|1202555/);
    const other = app(f, otherPayerPrincipal(f));
    const otherRead = await json(await other.request('/api/portal/household'), contracts.household.response);
    expect(otherRead.data.sms).toEqual({ phoneValid: false, phoneE164: null, notices: null, optedOutAt: null });
    expect((await send(other, 'PUT', path, { consent: true, revision: 1 })).status).toBe(400);
    const logs = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'household.sms_consent_changed')));
    expect(logs).toHaveLength(4); expect(JSON.stringify(logs.map(log => [log.before, log.after]))).not.toContain('1202555');
  });
  it('refuses a date of birth before 1900 on portal writes, while a stored year 12 stays readable and editable', async () => {
    const f = await portalFixture(factory), server = app(f, payerPrincipal(f)), path = `/api/portal/members/${f.payer.id}`;
    const stored = async () => (await db.forGym(f.gymId, tx => tx.select().from(memberRows).where(eq(memberRows.id, f.payer.id))))[0]!;
    await db.forGym(f.gymId, tx => tx.update(memberRows).set({ dateOfBirth: '0012-05-05' }).where(eq(memberRows.id, f.payer.id)));
    const read = await json(await server.request(path), contracts.profile.response);
    expect(read.data.dateOfBirth).toBe('0012-05-05');
    const edited = await json(await send(server, 'PATCH', path, { revision: read.data.revision, firstName: 'Renamed' }), contracts.updateMember.response);
    expect(await stored()).toMatchObject({ firstName: 'Renamed', dateOfBirth: '0012-05-05' });
    expect((await send(server, 'PATCH', path, { revision: edited.data.revision, dateOfBirth: '1899-12-31' })).status).toBe(400);
    expect(await stored()).toMatchObject({ dateOfBirth: '0012-05-05', revision: edited.data.revision });
    await json(await send(server, 'PATCH', path, { revision: edited.data.revision, dateOfBirth: '1900-01-01' }), contracts.updateMember.response);
    expect((await stored()).dateOfBirth).toBe('1900-01-01');
  });
  // At 10:30 UTC both gyms are on another date than UTC: one a day ahead, one a day behind.
  it.each([['Pacific/Kiritimati', '2026-10-30', '2026-10-31'], ['Pacific/Pago_Pago', '2026-10-28', '2026-10-29']])(
    'refuses a date of birth after the local date of a gym in %s on portal writes, while a stored future one stays editable', async (timezone, today, tomorrow) => {
      const f = await portalFixture(factory, { timezone }), path = `/api/portal/members/${f.child.id}`;
      const server = app(f, payerPrincipal(f), false, new TestClock('2026-10-29T10:30:00Z'));
      const stored = async () => (await db.forGym(f.gymId, tx => tx.select().from(memberRows).where(eq(memberRows.id, f.child.id))))[0]!;
      await db.forGym(f.gymId, tx => tx.update(memberRows).set({ dateOfBirth: '2102-05-05' }).where(eq(memberRows.id, f.child.id)));
      const read = await json(await server.request(path), contracts.profile.response);
      expect(read.data.dateOfBirth).toBe('2102-05-05');
      const edited = await json(await send(server, 'PATCH', path, { revision: read.data.revision, firstName: 'Renamed' }), contracts.updateMember.response);
      expect(await stored()).toMatchObject({ firstName: 'Renamed', dateOfBirth: '2102-05-05' });
      expect((await send(server, 'PATCH', path, { revision: edited.data.revision, dateOfBirth: tomorrow })).status).toBe(400);
      expect(await stored()).toMatchObject({ dateOfBirth: '2102-05-05', revision: edited.data.revision });
      await json(await send(server, 'PATCH', path, { revision: edited.data.revision, dateOfBirth: today }), contracts.updateMember.response);
      expect((await stored()).dateOfBirth).toBe(today);
    });
  it('projects extended stored emergency contacts and still refuses extensions on portal writes', async () => {
    const f = await portalFixture(factory), server = app(f, payerPrincipal(f));
    const contact = { name: 'Grandparent', relationship: null, phone: '555-0100', email: null, future: true };
    await db.forGym(f.gymId, tx => tx.update(memberRows).set({ emergencyContacts: [contact] }).where(eq(memberRows.id, f.child.id)));
    const child = await json(await server.request(`/api/portal/members/${f.child.id}`), contracts.profile.response);
    expect(child.data.emergencyContacts).toEqual([{ name: 'Grandparent', relationship: null, phone: '555-0100' }]);
    expect(contracts.updateMember.body.safeParse({ revision: 1, emergencyContacts: [{ ...contact, email: 'contact@example.test' }] }).success).toBe(false);
    await json(await send(server, 'PATCH', `/api/portal/members/${f.child.id}`, { revision: child.data.revision, firstName: 'Renamed' }), contracts.updateMember.response);
    const [stored] = await db.forGym(f.gymId, tx => tx.select().from(memberRows).where(eq(memberRows.id, f.child.id)));
    expect(stored?.emergencyContacts).toEqual([contact]);
  });
  it('keeps extended stored address keys on a phone-only save after a rollback', async () => {
    const f = await portalFixture(factory), server = app(f, payerPrincipal(f)), address = { line1: '1 Main St', future: true };
    await db.forGym(f.gymId, tx => tx.update(households).set({ address }).where(eq(households.id, f.household.id)));
    const read = await json(await server.request('/api/portal/household'), contracts.household.response);
    expect(read.data.address).toEqual({ line1: '1 Main St' });
    await json(await send(server, 'PATCH', '/api/portal/household', { revision: read.data.revision, phone: '555-0199' }), contracts.updateHousehold.response);
    const [stored] = await db.forGym(f.gymId, tx => tx.select().from(households).where(eq(households.id, f.household.id)));
    expect(stored?.address).toEqual(address);
  });
  it('registers every portal contract through the household answer helper', () => {
    for (const contract of Object.values(contracts)) {
      const registration = areaContributions.routes?.find(route => route.id === `${contract.method.toUpperCase()} ${contract.path}`);
      expect(registration, contract.path).toBeDefined();
      expect(isPortalRoute(registration!), contract.path).toBe(true);
    }
  });
  it('rejects every stale portal write before validation or a handler, including an absent household', async () => {
    const f = await portalFixture(factory), principals = await bothHouseholds(factory, f);
    const server = app(f, principals.other, true);
    for (const contract of [...Object.values(contracts), ...Object.values(bookingsContracts)].filter(contract => contract.method !== 'get' && contract.path.startsWith('/api/portal/'))) {
      const path = contract.path.replace(/\{[^}]+\}/g, () => f.child.id);
      for (const expected of [f.household.id, undefined]) {
        const response = await server.request(path, { method: contract.method.toUpperCase(),
          headers: { origin: 'http://localhost', 'content-type': 'application/json', ...(expected ? { 'X-Portal-Household': expected } : {}) }, body: '{}' });
        expect(response.status, `${contract.method} ${path}`).toBe(409);
        expect(response.headers.get('X-Portal-Household')).toBe(f.otherHousehold.id);
      }
    }
  });
  it('refuses to send an answer that breaks its contract', async () => {
    const f = await portalFixture(factory), contract = contracts.context;
    const leaky = portalRoute({ ...contract, responses: { 200: { description: 'Context', content: { 'application/json': { schema: contract.response } } } } },
      c => c.json({ data: { role: 'payer', memberId: null, privateField: 'hidden' } }, 200));
    const response = await portalApp(db, f, payerPrincipal(f), [leaky], clock).request(contract.path);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('hidden');
  });
  it('does not write one household form into another household at the same revision', async () => {
    const f = await portalFixture(factory), principals = await bothHouseholds(factory, f);
    const server = app(f, principals.other), before = await (await server.request('/api/portal/household')).json();
    const response = await server.request('/api/portal/household', { method: 'PATCH',
      headers: { origin: 'http://localhost', 'content-type': 'application/json', 'X-Portal-Household': f.household.id },
      body: JSON.stringify({ name: 'Stale form', email: 'stale@example.test', phone: '123', address: { city: 'Wrong' }, revision: f.household.revision }) });
    expect(response.status).toBe(409);
    expect(await (await server.request('/api/portal/household')).json()).toEqual(before);
  });
  it('reports the moved household even when its new role cannot perform the stale write', async () => {
    const f = await portalFixture(factory), principals = await bothHouseholds(factory, f);
    const member = await factory('members', f.gymId, { householdId: f.otherHousehold.id, dateOfBirth: '1980-04-02' });
    await db.forGym(f.gymId, tx => tx.update(householdUsers).set({ scope: 'member', memberId: member.id })
      .where(and(eq(householdUsers.householdId, f.otherHousehold.id), eq(householdUsers.userId, f.payerUser.id))));
    const server = app(f, principals.other);
    const request = (expected: string) => server.request('/api/portal/household', { method: 'PATCH',
      headers: { origin: 'http://localhost', 'content-type': 'application/json', 'X-Portal-Household': expected }, body: '{}' });
    const moved = await request(f.household.id);
    expect(moved.status).toBe(409);
    expect(moved.headers.get('X-Portal-Household')).toBe(f.otherHousehold.id);
    // Once the page names the current household, its member role still cannot edit household contacts.
    expect((await request(f.otherHousehold.id)).status).toBe(404);
  });
  it('lets the payer read the household, its current members, profiles and read-only memberships', async () => {
    const f = await portalFixture(factory), server = app(f, payerPrincipal(f));
    await factory('memberships', f.gymId, { householdId: f.household.id, memberId: f.child.id, status: 'active' });
    const household = await json(await server.request('/api/portal/household'), contracts.household.response);
    expect(household.data).toMatchObject({ id: f.household.id, name: 'Rivera household', billingDay: f.household.billingDay });
    const members = await json(await server.request('/api/portal/members'), contracts.members.response);
    expect(members.data.map(row => row.id).sort()).toEqual([f.payer.id, f.child.id, f.adult.id].sort());
    expect(members.data[0]).not.toHaveProperty('medicalNotes');
    const child = await json(await server.request(`/api/portal/members/${f.child.id}`), contracts.profile.response);
    expect(child.data.emergencyContacts).toEqual([{ name: 'Grandparent', relationship: null, phone: '555-0100' }]);
    const listed = await json(await server.request(`/api/portal/members/${f.child.id}/memberships`), contracts.memberships.response);
    expect(listed.data).toHaveLength(1);
    expect(listed.data[0]).toMatchObject({ memberId: f.child.id, status: 'active' });
    expect((await server.request('/api/portal/members?limit=1&offset=1')).status).toBe(200);
  });
  it('lets the payer edit household contacts and children, but never memberships, status, billing or other adults', async () => {
    const f = await portalFixture(factory), server = app(f, payerPrincipal(f));
    const saved = await json(await send(server, 'PATCH', '/api/portal/household', { phone: '555-0199', address: { line1: '1 Main St' }, revision: f.household.revision }), contracts.updateHousehold.response);
    expect(saved.data).toMatchObject({ phone: '555-0199', address: { line1: '1 Main St' }, revision: f.household.revision + 1 });
    expect((await send(server, 'PATCH', '/api/portal/household', { phone: '555-0000', revision: f.household.revision })).status).toBe(409);
    expect((await send(server, 'PATCH', '/api/portal/household', { billingDay: 3, revision: saved.data.revision })).status).toBe(400);
    const child = await json(await send(server, 'PATCH', `/api/portal/members/${f.child.id}`, { firstName: 'Kimberly',
      emergencyContacts: [{ name: 'Grandparent', relationship: null, phone: '555-0101' }, { name: 'Aunt', relationship: 'Aunt', phone: '555-0102', email: 'aunt@example.test' }],
      revision: f.child.revision }), contracts.updateMember.response);
    expect(child.data).toMatchObject({ firstName: 'Kimberly', revision: f.child.revision + 1 });
    expect(child.data.emergencyContacts[1]).toEqual({ name: 'Aunt', relationship: 'Aunt', phone: '555-0102', email: 'aunt@example.test' });
    // A missing relationship round-trips as missing.
    const stored = await createMembersService({ scope: db.forGym, clock }).getMember(f.gymId, f.child.id);
    expect(stored.emergencyContacts[0]).toEqual({ name: 'Grandparent', relationship: null, phone: '555-0101', email: null });
    expect((await send(server, 'PATCH', `/api/portal/members/${f.payer.id}`, { phone: '555-0103', revision: f.payer.revision })).status).toBe(200);
    expect((await send(server, 'PATCH', `/api/portal/members/${f.adult.id}`, { phone: '555-0104', revision: f.adult.revision })).status).toBe(403);
    for (const forbidden of [{ status: 'cancelled' }, { emailOptOut: true }, { medicalNotes: 'x' }, { householdId: f.otherHousehold.id }])
      expect((await send(server, 'PATCH', `/api/portal/members/${f.child.id}`, { ...forbidden, revision: child.data.revision })).status).toBe(400);
    expect((await send(server, 'PATCH', `/api/portal/members/${f.child.id}`, { photoKey: `${f.gymId}/photo.png`, revision: child.data.revision })).status).toBe(400);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(and(eq(auditEvents.action, 'member.updated'), eq(auditEvents.targetId, f.child.id))));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorKind: 'user', actorUserId: f.payerUser.id });
  });
  it('refuses the payer for an adult whose birth date was never recorded', async () => {
    const f = await portalFixture(factory), server = app(f, payerPrincipal(f));
    const unknown = await factory('members', f.gymId, { householdId: f.household.id, firstName: 'Imported', lastName: 'Adult', dateOfBirth: null });
    for (const body of [{ email: 'payer-controlled@example.test' }, { dateOfBirth: '2015-01-01' }, { emergencyContacts: [] }, { phone: '1' }])
      expect((await send(server, 'PATCH', `/api/portal/members/${unknown.id}`, { ...body, revision: unknown.revision })).status).toBe(403);
    const after = await createMembersService({ scope: db.forGym, clock }).getMember(f.gymId, unknown.id);
    expect(after).toMatchObject({ email: null, dateOfBirth: null, revision: unknown.revision });
    // Still readable as a household member; only acting for them is refused.
    expect((await server.request(`/api/portal/members/${unknown.id}`)).status).toBe(200);
  });
  it('has no route that changes a membership', async () => {
    const f = await portalFixture(factory), server = app(f, payerPrincipal(f));
    const row = await factory('memberships', f.gymId, { householdId: f.household.id, memberId: f.child.id, status: 'active' });
    const path = `/api/portal/members/${f.child.id}/memberships`;
    for (const method of ['POST', 'PATCH', 'PUT', 'DELETE']) expect([404, 405]).toContain((await send(server, method, path, { status: 'cancelled' })).status);
    expect((await send(server, 'PATCH', `${path}/${row.id}`, { status: 'cancelled' })).status).toBe(404);
    const [after] = await db.forGym(f.gymId, tx => tx.select().from(memberships).where(eq(memberships.id, row.id)));
    expect(after).toMatchObject({ status: 'active', revision: row.revision });
  });
  it('shows an adult non-payer only their own profile and memberships', async () => {
    const f = await portalFixture(factory), server = app(f, adultPrincipal(f));
    await factory('memberships', f.gymId, { householdId: f.household.id, memberId: f.adult.id });
    await factory('memberships', f.gymId, { householdId: f.household.id, memberId: f.child.id });
    expect((await json(await server.request(`/api/portal/members/${f.adult.id}`), contracts.profile.response)).data.id).toBe(f.adult.id);
    expect((await json(await server.request(`/api/portal/members/${f.adult.id}/memberships`), contracts.memberships.response)).data.map(row => row.memberId)).toEqual([f.adult.id]);
    for (const [method, path, body] of [...memberRoutes(f.payer.id), ...memberRoutes(f.child.id),
      ['GET', '/api/portal/members'], ['GET', '/api/portal/household'], ['PATCH', '/api/portal/household', { phone: '1', revision: 1 }],
      ['PATCH', `/api/portal/members/${f.adult.id}`, { phone: '1', revision: f.adult.revision }]] as const)
      expect((await send(server, method, path, body)).status, `${method} ${path}`).toBe(404);
  });
  it('returns 404 for other households, other gyms and non-member sessions on every route', async () => {
    const f = await portalFixture(factory), foreign = await portalFixture(factory);
    const all = (memberId: string) => [...memberRoutes(memberId), ['GET', '/api/portal/members'], ['GET', '/api/portal/household'],
      ['PUT', '/api/portal/household/sms-consent', { consent: false, revision: 1 }],
      ['PATCH', '/api/portal/household', { phone: '1', revision: 1 }]] as const;
    const payer = app(f, payerPrincipal(f));
    for (const memberId of [f.outsider.id, foreign.child.id])
      for (const [method, path, body] of memberRoutes(memberId)) expect((await send(payer, method, path, body)).status, `${method} ${path}`).toBe(404);
    // The other household's payer sees only its own household.
    const other = app(f, otherPayerPrincipal(f));
    expect((await json(await other.request('/api/portal/members'), contracts.members.response)).data.map(row => row.id)).toEqual([f.outsider.id]);
    for (const [method, path, body] of memberRoutes(f.child.id)) expect((await send(other, method, path, body)).status).toBe(404);
    // A principal from another gym never resolves here, even for its own IDs.
    for (const principal of [payerPrincipal(foreign), ...outsidePrincipals(f)]) {
      const server = app(f, principal);
      for (const [method, path, body] of all(f.child.id)) expect([404], `${method} ${path}`).toContain((await send(server, method, path, body)).status);
    }
    const before = await createMembersService({ scope: db.forGym, clock }).getMember(f.gymId, f.child.id);
    expect(before).toMatchObject({ firstName: 'Kim', revision: f.child.revision });
  });
  it('rechecks a revoked payer login on every request', async () => {
    const f = await portalFixture(factory), server = app(f, payerPrincipal(f));
    await db.forGym(f.gymId, tx => tx.delete(householdUsers).where(eq(householdUsers.userId, f.payerUser.id)));
    expect((await server.request('/api/portal/household')).status).toBe(404);
    expect((await send(server, 'PATCH', `/api/portal/members/${f.child.id}`, { firstName: 'X', revision: f.child.revision })).status).toBe(404);
  });
  it('serves the production registrations', async () => {
    const f = await portalFixture(factory), server = app(f, payerPrincipal(f), true);
    expect((await server.request('/api/portal/household')).status).toBe(200);
    expect((await send(server, 'PATCH', `/api/portal/members/${f.child.id}`, { lastName: 'Rivera-Lee', revision: f.child.revision })).status).toBe(200);
  });
  it('names the household the session has open on every answer, for a login with two households', async () => {
    const f = await portalFixture(factory), { home, other } = await bothHouseholds(factory, f), server = app(f, home);
    for (const [method, path, body] of [['GET', '/api/portal/household'], ['GET', '/api/portal/members'], ['GET', `/api/portal/members/${f.child.id}`],
      ['GET', `/api/portal/members/${f.child.id}/memberships`], ['PATCH', `/api/portal/members/${f.child.id}`, { firstName: 'Kimberly', revision: f.child.revision }],
      ['PATCH', '/api/portal/household', { phone: '555-0199', revision: f.household.revision }]] as const)
      await answerFor(await send(server, method, path, body), f.household.id, `${method} ${path}`);
    const elsewhere = app(f, other);
    for (const path of ['/api/portal/household', '/api/portal/members', `/api/portal/members/${f.outsider.id}`])
      await answerFor(await elsewhere.request(path), f.otherHousehold.id, path);
    await answerFor(await send(elsewhere, 'PATCH', '/api/portal/household', { phone: '555-0198', revision: f.otherHousehold.revision }), f.otherHousehold.id);
  });
});
