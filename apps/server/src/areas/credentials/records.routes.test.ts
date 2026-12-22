// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, credentialRecords, householdUsers, members, staffProfiles } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- A maintenance connection shows that the queries name the gym themselves.
import { openConnection, scopedDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { canStaff, staffRoles, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { createCredentialRecordsService } from './records.js';
import { actorFor, credentialApp, credentialGyms, send, timezone, type CredentialGyms } from './fixture.test-helper.js';

const db = useTestDatabase();
let gyms: CredentialGyms;
let national: string, regional: string, check: string, coachCert: string;
beforeAll(async () => {
  gyms = await credentialGyms(db);
  const type = async (values: Record<string, unknown>, gymId = gyms.a.gymId) => (await gyms.factory('credentialTypes', gymId, values)).id;
  national = await type({ name: 'National governing body', holders: 'members', hasNumber: true, expires: true, validityMonths: 12 });
  regional = await type({ name: 'Regional association', holders: 'both', hasNumber: true, expires: true, reminderDays: [60, 7] });
  check = await type({ name: 'Background check', holders: 'staff', restricted: true, expires: true });
  coachCert = await type({ name: 'Coaching certificate', holders: 'staff', hasNumber: false, expires: false });
});
const app = (role: StaffRole = 'owner', gym = gyms.a) => credentialApp(db, gyms, role, gym);
async function member(gymId = gyms.a.gymId) { return gyms.factory('members', gymId, { firstName: 'Kim', lastName: 'Lee', status: 'active' }); }
async function coach(memberId?: string, gymId = gyms.a.gymId) {
  return gyms.factory('staffProfiles', gymId, { displayName: 'Coach Sam', ...(memberId ? { memberId } : {}) });
}
async function add(body: Record<string, unknown>, role: StaffRole = 'owner') {
  const response = await send(app(role), 'POST', '/api/credentials/records', body);
  expect(response.status, JSON.stringify(await response.clone().json())).toBe(200);
  return c.credentialRecordResponseSchema.parse(await response.json()).data;
}
async function holder(path: string, role: StaffRole = 'owner', gym = gyms.a) {
  const response = await send(app(role, gym), 'GET', path);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return c.credentialHolderResponseSchema.parse(await response.json()).data;
}
const byType = (view: c.CredentialHolderResponse['data'], typeId: string) => view.credentials.find(item => item.type.id === typeId);

describe('credential records against PostgreSQL and forced RLS', () => {
  it('records numbers and dates on a member and a coach, renews one with history, and shows each state', async () => {
    const kim = await member(), sam = await coach();
    // Today is 2026-03-09 in New York.
    const first = await add({ typeId: national, memberId: kim.id, number: ' A-123 ', issuedOn: '2025-03-01', expiresOn: '2026-02-28' });
    expect(first).toMatchObject({ number: 'A-123', status: 'current', state: 'expired', verifiedBy: gyms.a.users.owner,
      verifiedByName: 'owner user', verifiedAt: gyms.clock.now().toISOString(), hasProof: false, memberId: kim.id, staffProfileId: null });
    const renewed = await add({ typeId: national, memberId: kim.id, number: 'A-123', issuedOn: '2026-03-01', expiresOn: '2027-02-28', renews: first.id });
    await add({ typeId: regional, memberId: kim.id, number: 'R-9', expiresOn: '2026-05-01' });
    await add({ typeId: check, staffProfileId: sam.id, provider: 'Screening provider', reference: 'REF-1', issuedOn: '2026-01-10', expiresOn: '2029-01-10' });
    await add({ typeId: coachCert, staffProfileId: sam.id, issuedOn: '2024-06-01' });
    const kimView = await holder(`/api/credentials/members/${kim.id}`);
    expect(kimView).toMatchObject({ holder: { kind: 'member', id: kim.id, name: 'Kim Lee', staffProfileId: null }, today: '2026-03-09' });
    expect(byType(kimView, national)).toMatchObject({ state: 'current', record: { id: renewed.id }, history: [{ id: renewed.id }, { id: first.id, state: 'expired' }] });
    // The regional type's longest reminder (60 days) is its window.
    expect(byType(kimView, regional)).toMatchObject({ state: 'expiring', record: { number: 'R-9' } });
    expect(kimView.credentials.map(item => item.type.id)).not.toContain(check);
    const samView = await holder(`/api/credentials/staff/${sam.id}`);
    expect(samView.holder).toEqual({ kind: 'staff', id: sam.id, name: 'Coach Sam', memberId: null });
    expect(byType(samView, check)).toMatchObject({ state: 'current', record: { provider: 'Screening provider', reference: 'REF-1', number: null } });
    expect(byType(samView, coachCert)).toMatchObject({ state: 'current', record: { expiresOn: null } });
    // Types that apply but have no record show as missing; member-only types aren't offered to an unlinked coach.
    expect(byType(samView, regional)).toMatchObject({ state: 'missing', record: null, history: [] });
    expect(byType(samView, national)).toBeUndefined();
    const audits = await db.forGym(gyms.a.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, renewed.id)));
    expect(audits).toMatchObject([{ action: 'credential.record.renewed', actorUserId: gyms.a.users.owner, before: { renews: first.id },
      after: { typeId: national, memberId: kim.id, status: 'current', expiresOn: '2027-02-28', revision: 1 } }]);
    expect(JSON.stringify(audits)).not.toContain('A-123');
  });
  it('edits and revokes a record with revision checks, and keeps a revoked one as history only', async () => {
    const kim = await member(), owner = app();
    const record = await add({ typeId: national, memberId: kim.id, number: 'N-1', expiresOn: '2027-01-01' });
    const edited = await send(owner, 'PATCH', `/api/credentials/records/${record.id}`, { revision: 1, number: 'N-2', provider: '' });
    expect(c.credentialRecordResponseSchema.parse(await edited.json()).data).toMatchObject({ number: 'N-2', provider: null, revision: 2 });
    expect((await send(owner, 'PATCH', `/api/credentials/records/${record.id}`, { revision: 1, number: 'N-3' })).status).toBe(409);
    expect((await send(owner, 'PATCH', `/api/credentials/records/${record.id}`, { revision: 2, expiresOn: null })).status).toBe(400);
    expect((await send(owner, 'PATCH', `/api/credentials/records/${record.id}`, { revision: 2, issuedOn: '2027-06-01' })).status).toBe(400);
    const revoked = c.credentialRecordResponseSchema.parse(await (await send(owner, 'POST', `/api/credentials/records/${record.id}/revoke`, { revision: 2 })).json()).data;
    expect(revoked).toMatchObject({ status: 'revoked', state: null, revision: 3 });
    expect((await send(owner, 'POST', `/api/credentials/records/${record.id}/revoke`, { revision: 3 })).status).toBe(409);
    expect((await send(owner, 'PATCH', `/api/credentials/records/${record.id}`, { revision: 3, number: 'N-4' })).status).toBe(409);
    expect(byType(await holder(`/api/credentials/members/${kim.id}`), national)).toMatchObject({ state: 'missing', record: null, history: [{ id: record.id, status: 'revoked' }] });
    expect((await db.forGym(gyms.a.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, record.id)))).map(event => event.action))
      .toEqual(['credential.record.added', 'credential.record.updated', 'credential.record.revoked']);
  });
  it('clears an expiry date a waiting submission kept from before its type stopped expiring, and keeps it otherwise', async () => {
    const sam = await coach();
    const pending = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: coachCert, staffProfileId: sam.id, status: 'pending',
      expiresOn: '2027-06-30', submittedBy: gyms.a.users.coach });
    const owner = app();
    // Another date is refused; an edit that leaves the date alone keeps it; clearing it is allowed.
    expect((await send(owner, 'PATCH', `/api/credentials/records/${pending.id}`, { revision: 1, expiresOn: '2028-01-01' })).status).toBe(400);
    const kept = await send(owner, 'PATCH', `/api/credentials/records/${pending.id}`, { revision: 1, issuedOn: '2025-06-30' });
    expect(c.credentialRecordResponseSchema.parse(await kept.json()).data).toMatchObject({ expiresOn: '2027-06-30', revision: 2 });
    const cleared = await send(owner, 'PATCH', `/api/credentials/records/${pending.id}`, { revision: 2, expiresOn: null });
    expect(c.credentialRecordResponseSchema.parse(await cleared.json()).data).toMatchObject({ expiresOn: null, status: 'pending', revision: 3 });
    expect((await send(app('owner', gyms.b), 'PATCH', `/api/credentials/records/${pending.id}`, { revision: 3, expiresOn: null })).status).toBe(404);
  });
  it('refuses a number on a type without one, a number or file on a restricted type, and a wrong holder or expiry', async () => {
    const kim = await member(), sam = await coach();
    const refused = async (body: Record<string, unknown>, status = 400) => {
      const response = await send(app(), 'POST', '/api/credentials/records', body);
      expect(response.status, JSON.stringify(body)).toBe(status);
      return response.json();
    };
    expect(await refused({ typeId: check, staffProfileId: sam.id, number: '123', expiresOn: '2027-01-01' }))
      .toMatchObject({ error: { details: { reason: ['restricted'] } } });
    await refused({ typeId: check, staffProfileId: sam.id, expiresOn: '2027-01-01', proofKey: `${gyms.a.gymId}/proof.pdf` });
    await refused({ typeId: coachCert, staffProfileId: sam.id, number: 'X' });
    expect(await refused({ typeId: national, staffProfileId: sam.id, expiresOn: '2027-01-01' })).toMatchObject({ error: { details: { reason: ['holder'] } } });
    expect(await refused({ typeId: check, memberId: kim.id, expiresOn: '2027-01-01' })).toMatchObject({ error: { details: { reason: ['holder'] } } });
    expect(await refused({ typeId: national, memberId: kim.id })).toMatchObject({ error: { details: { reason: ['expiry_required'] } } });
    expect(await refused({ typeId: coachCert, staffProfileId: sam.id, expiresOn: '2027-01-01' })).toMatchObject({ error: { details: { reason: ['no_expiry'] } } });
    await refused({ typeId: national, memberId: kim.id, staffProfileId: sam.id, expiresOn: '2027-01-01' });
    const other = await add({ typeId: regional, memberId: kim.id, expiresOn: '2027-01-01' });
    expect(await refused({ typeId: national, memberId: kim.id, expiresOn: '2027-01-01', renews: other.id })).toMatchObject({ error: { details: { reason: ['renews'] } } });
    const archived = await gyms.factory('credentialTypes', gyms.a.gymId, { holders: 'members', archivedAt: new Date('2026-01-01Z') });
    expect(await refused({ typeId: archived.id, memberId: kim.id, expiresOn: '2027-01-01' }, 409)).toMatchObject({ error: { details: { reason: ['archived'] } } });
    await db.forGym(gyms.a.gymId, tx => tx.update(members).set({ anonymizedAt: new Date('2026-03-01Z') }).where(eq(members.id, kim.id)));
    expect(await refused({ typeId: national, memberId: kim.id, expiresOn: '2027-01-01' }, 409)).toMatchObject({ error: { details: { reason: ['anonymized'] } } });
  });
  it('keeps a coach linked to a member on the member: records land there and both views show the same records', async () => {
    const kim = await member(), sam = await coach(kim.id), unlinked = await member(), earlier = await coach();
    const onProfile = await add({ typeId: coachCert, staffProfileId: earlier.id, issuedOn: '2025-01-01' });
    // Linked after it held a record of its own: the member and the profile share it.
    await db.forGym(gyms.a.gymId, tx => tx.update(staffProfiles).set({ memberId: unlinked.id }).where(eq(staffProfiles.id, earlier.id)));
    const check1 = await add({ typeId: check, staffProfileId: sam.id, expiresOn: '2028-01-01' });
    expect(check1).toMatchObject({ memberId: kim.id, staffProfileId: null });
    const fromMember = await add({ typeId: regional, memberId: kim.id, expiresOn: '2028-01-01' });
    // The member is linked to a coach, so staff types are offered on the member too.
    const memberView = await holder(`/api/credentials/members/${kim.id}`);
    expect(memberView.holder).toMatchObject({ staffProfileId: sam.id });
    expect(byType(memberView, check)).toMatchObject({ state: 'current', record: { id: check1.id } });
    const staffView = await holder(`/api/credentials/staff/${sam.id}`);
    expect(staffView.holder).toMatchObject({ memberId: kim.id });
    expect(byType(staffView, regional)).toMatchObject({ record: { id: fromMember.id } });
    expect(byType(staffView, national)).toMatchObject({ state: 'missing' });
    expect(byType(await holder(`/api/credentials/members/${unlinked.id}`), coachCert)).toMatchObject({ record: { id: onProfile.id } });
    const renewed = await add({ typeId: coachCert, memberId: unlinked.id, issuedOn: '2026-01-01', renews: onProfile.id });
    expect(renewed.memberId).toBe(unlinked.id);
  });
  it('hides restricted records from coach and front desk on every route and view', async () => {
    const kim = await member(), sam = await coach(kim.id);
    const restricted = await add({ typeId: check, staffProfileId: sam.id, provider: 'Screening provider', expiresOn: '2028-01-01' });
    const open = await add({ typeId: regional, memberId: kim.id, number: 'OPEN-1', expiresOn: '2028-01-01' });
    for (const role of staffRoles) {
      const sees = canStaff([role], 'credentials.restricted');
      for (const path of [`/api/credentials/members/${kim.id}`, `/api/credentials/staff/${sam.id}`]) {
        const response = await send(app(role), 'GET', path), text = await response.clone().text();
        expect(response.status, `${role} ${path}`).toBe(200);
        expect(text.includes(restricted.id), `${role} ${path}`).toBe(sees);
        expect(text.includes(check), `${role} ${path}`).toBe(sees);
        expect(text.includes('Screening provider'), `${role} ${path}`).toBe(sees);
        expect(text.includes(open.id), `${role} ${path}`).toBe(true);
      }
      if (!canStaff([role], 'credentials.manage')) continue;
      const hidden = sees ? 409 : 404;
      // A stale revision shows the record exists (409) only to those who may read it.
      expect((await send(app(role), 'PATCH', `/api/credentials/records/${restricted.id}`, { revision: 99, provider: 'Changed' })).status, role).toBe(hidden);
      expect((await send(app(role), 'POST', `/api/credentials/records/${restricted.id}/revoke`, { revision: 99 })).status, role).toBe(hidden);
      expect((await send(app(role), 'POST', '/api/credentials/records', { typeId: check, staffProfileId: sam.id, expiresOn: '2029-01-01' })).status, role)
        .toBe(sees ? 200 : 404);
    }
    const [row] = await db.forGym(gyms.a.gymId, tx => tx.select().from(credentialRecords).where(eq(credentialRecords.id, restricted.id)));
    expect(row).toMatchObject({ provider: 'Screening provider', status: 'current', revision: 1 });
  });
  it('lets every role read, front desk record, and only owners, admins and front desk change records', async () => {
    const kim = await member(), sam = await coach();
    const record = await add({ typeId: regional, memberId: kim.id, expiresOn: '2028-01-01' });
    for (const role of staffRoles) {
      const server = app(role), manage = canStaff([role], 'credentials.manage');
      expect((await send(server, 'GET', `/api/credentials/members/${kim.id}`)).status, role).toBe(200);
      expect((await send(server, 'GET', `/api/credentials/staff/${sam.id}`)).status, role).toBe(200);
      expect((await send(server, 'POST', '/api/credentials/records', { typeId: regional, memberId: kim.id, expiresOn: '2028-01-01' })).status, role)
        .toBe(manage ? 200 : 403);
      expect((await send(server, 'PATCH', `/api/credentials/records/${record.id}`, { revision: 99, number: 'X' })).status, role).toBe(manage ? 409 : 403);
      expect((await send(server, 'POST', `/api/credentials/records/${record.id}/revoke`, { revision: 99 })).status, role).toBe(manage ? 409 : 403);
    }
  });
  it('never reads or changes another gym\'s holders, records or types', async () => {
    const kim = await member(), foreignMember = await member(gyms.b.gymId), foreignCoach = await coach(undefined, gyms.b.gymId);
    const foreignType = await gyms.factory('credentialTypes', gyms.b.gymId, { holders: 'both', expires: false });
    const foreignRecord = await gyms.factory('credentialRecords', gyms.b.gymId, { typeId: foreignType.id, memberId: foreignMember.id });
    const owner = app();
    for (const [method, path, body] of [['GET', `/api/credentials/members/${foreignMember.id}`, undefined],
      ['GET', `/api/credentials/staff/${foreignCoach.id}`, undefined],
      ['POST', '/api/credentials/records', { typeId: regional, memberId: foreignMember.id, expiresOn: '2028-01-01' }],
      ['POST', '/api/credentials/records', { typeId: regional, staffProfileId: foreignCoach.id, expiresOn: '2028-01-01' }],
      ['POST', '/api/credentials/records', { typeId: foreignType.id, memberId: kim.id }],
      ['PATCH', `/api/credentials/records/${foreignRecord.id}`, { revision: 1, number: 'X' }],
      ['POST', `/api/credentials/records/${foreignRecord.id}/revoke`, { revision: 1 }]] as const)
      expect((await send(owner, method, path, body)).status, `${method} ${path}`).toBe(404);
    expect((await db.forGym(gyms.b.gymId, tx => tx.select().from(credentialRecords).where(eq(credentialRecords.id, foreignRecord.id))))[0])
      .toMatchObject({ status: 'current', revision: 1, number: null });
    expect(await db.forGym(gyms.a.gymId, tx => tx.select().from(credentialRecords).where(eq(credentialRecords.memberId, foreignMember.id)))).toEqual([]);
  });
  it('lets only owners and admins record or correct a credential of their own: on their profile, its member or their portal login', async () => {
    const own = async (role: StaffRole) => (await db.forGym(gyms.a.gymId, tx => tx.select().from(staffProfiles)
      .where(eq(staffProfiles.userId, gyms.a.users[role]))))[0]!;
    const reasonOf = async (response: Response) => ((await response.json()) as { error: { details?: { reason?: string[] } } }).error.details?.reason;
    const body = { typeId: regional, expiresOn: '2028-01-01' }, desk = await own('front_desk'), kim = await member();
    const refused = async (holder: Record<string, string>) => {
      const response = await send(app('front_desk'), 'POST', '/api/credentials/records', { ...body, ...holder });
      expect(response.status, JSON.stringify(holder)).toBe(403);
      expect(await reasonOf(response)).toEqual(['own_credential']);
    };
    await refused({ staffProfileId: desk.id });
    // Their portal login is this member's, with no profile linked.
    const login = await gyms.factory('householdUsers', gyms.a.gymId, { householdId: kim.householdId, userId: gyms.a.users.front_desk, scope: 'member', memberId: kim.id });
    await refused({ memberId: kim.id });
    await db.forGym(gyms.a.gymId, tx => tx.delete(householdUsers).where(eq(householdUsers.id, login.id)));
    await db.forGym(gyms.a.gymId, tx => tx.update(staffProfiles).set({ memberId: kim.id }).where(eq(staffProfiles.id, desk.id)));
    try {
      await refused({ memberId: kim.id });
      await refused({ staffProfileId: desk.id });
      // One an admin checked: front desk can't extend their own, and can for anyone else.
      const checked = await add({ ...body, memberId: kim.id }, 'admin');
      const extend = (role: StaffRole) => send(app(role), 'PATCH', `/api/credentials/records/${checked.id}`, { revision: 1, expiresOn: '2030-01-01' });
      const response = await extend('front_desk');
      expect(response.status).toBe(403);
      expect(await reasonOf(response)).toEqual(['own_credential']);
      expect((await extend('admin')).status).toBe(200);
      const other = await add({ ...body, memberId: (await member()).id }, 'front_desk');
      expect((await send(app('front_desk'), 'PATCH', `/api/credentials/records/${other.id}`, { revision: 1, expiresOn: '2030-01-01' })).status).toBe(200);
      // What waits for someone else's review is theirs to correct or withdraw.
      const waiting = await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: regional, memberId: kim.id, status: 'pending',
        expiresOn: '2027-01-01', submittedBy: gyms.a.users.front_desk });
      expect((await send(app('front_desk'), 'PATCH', `/api/credentials/records/${waiting.id}`, { revision: 1, expiresOn: '2027-02-01' })).status).toBe(200);
      expect((await send(app('front_desk'), 'POST', `/api/credentials/records/${waiting.id}/revoke`, { revision: 2 })).status).toBe(200);
    } finally {
      await db.forGym(gyms.a.gymId, tx => tx.update(staffProfiles).set({ memberId: null }).where(eq(staffProfiles.id, desk.id)));
    }
    // Someone else's that they sent in, a child's say: not recorded past its review while it waits, of that type only.
    const child = await member();
    await gyms.factory('credentialRecords', gyms.a.gymId, { typeId: regional, memberId: child.id, status: 'pending', expiresOn: '2027-01-01',
      submittedBy: gyms.a.users.front_desk });
    await refused({ memberId: child.id });
    await add({ typeId: national, memberId: child.id, expiresOn: '2028-01-01' }, 'front_desk');
    await add({ ...body, memberId: child.id }, 'admin');
    for (const role of ['owner', 'admin'] as const) await add({ ...body, staffProfileId: (await own(role)).id }, role);
  });
  it('keeps front desk staff from checking a credential of anyone in a household they have a portal login for, a payer login naming no member included', async () => {
    const reasonOf = async (response: Response) => ((await response.json()) as { error: { details?: { reason?: string[] } } }).error.details?.reason;
    const body = { typeId: regional, expiresOn: '2028-01-01' }, parent = await member(), child = await member();
    const home = await gyms.factory('households', gyms.a.gymId);
    await db.forGym(gyms.a.gymId, tx => tx.update(members).set({ householdId: home.id }).where(eq(members.id, child.id)));
    await gyms.factory('householdUsers', gyms.a.gymId, { householdId: home.id, userId: gyms.a.users.front_desk, scope: 'payer', memberId: null });
    const refused = async (holder: Record<string, string>) => {
      const response = await send(app('front_desk'), 'POST', '/api/credentials/records', { ...body, ...holder });
      expect(response.status, JSON.stringify(holder)).toBe(403);
      expect(await reasonOf(response)).toEqual(['own_credential']);
    };
    // A child's record they never sent in: not recorded, not corrected, and not approved when someone else sent it.
    await refused({ memberId: child.id });
    const checked = await add({ ...body, memberId: child.id }, 'admin');
    const edit = (role: StaffRole) => send(app(role), 'PATCH', `/api/credentials/records/${checked.id}`, { revision: 1, expiresOn: '2030-01-01' });
    expect((await edit('front_desk')).status).toBe(403);
    expect((await edit('admin')).status).toBe(200);
    // Another household is theirs to check.
    await add({ ...body, memberId: parent.id }, 'front_desk');
    // Another gym's front desk, with a login there, reaches nothing of this gym's household.
    const foreignHome = await gyms.factory('households', gyms.b.gymId);
    await gyms.factory('householdUsers', gyms.b.gymId, { householdId: foreignHome.id, userId: gyms.b.users.front_desk, scope: 'payer', memberId: null });
    expect((await send(app('front_desk', gyms.b), 'POST', '/api/credentials/records', { ...body, memberId: child.id })).status).toBe(404);
  });
  it('keeps front desk staff without a portal login from checking a credential of anyone in the household of the member their staff profile is linked to', async () => {
    const reasonOf = async (response: Response) => ((await response.json()) as { error: { details?: { reason?: string[] } } }).error.details?.reason;
    const body = { typeId: regional, expiresOn: '2028-01-01' };
    const parent = await member(), child = await member(), stranger = await member();
    await db.forGym(gyms.a.gymId, tx => tx.update(members).set({ householdId: parent.householdId }).where(eq(members.id, child.id)));
    // A coach who lives there too: their record sits on a profile linked to a member of the household.
    const partner = await member();
    await db.forGym(gyms.a.gymId, tx => tx.update(members).set({ householdId: parent.householdId }).where(eq(members.id, partner.id)));
    const partnerProfile = await coach(partner.id);
    // The user's portal logins from the tests above would refuse some of these by themselves.
    const deskUser = (await gyms.factory('authUser', gyms.a.gymId)).id;
    await gyms.factory('staffRoles', gyms.a.gymId, { userId: deskUser, role: 'front_desk' });
    const deskProfile = await gyms.factory('staffProfiles', gyms.a.gymId, { userId: deskUser, displayName: 'Desk parent', memberId: parent.id });
    const desk = credentialApp(db, gyms, 'front_desk', { ...gyms.a, users: { ...gyms.a.users, front_desk: deskUser } });
    const refused = async (response: Response) => {
      expect(response.status).toBe(403);
      expect(await reasonOf(response)).toEqual(['own_credential']);
    };
    for (const holder of [{ memberId: parent.id }, { memberId: child.id }, { memberId: partner.id }, { staffProfileId: partnerProfile.id }])
      await refused(await send(desk, 'POST', '/api/credentials/records', { ...body, ...holder }));
    const checked = await add({ ...body, memberId: child.id }, 'admin');
    const edit = (as: ReturnType<typeof credentialApp>) => send(as, 'PATCH', `/api/credentials/records/${checked.id}`, { revision: 1, expiresOn: '2030-01-01' });
    await refused(await edit(desk));
    expect((await edit(app('admin'))).status).toBe(200);
    // Another household is theirs to check, and so is this one once the profile is no longer linked to its member.
    expect((await send(desk, 'POST', '/api/credentials/records', { ...body, memberId: stranger.id })).status).toBe(200);
    await db.forGym(gyms.a.gymId, tx => tx.update(staffProfiles).set({ memberId: null }).where(eq(staffProfiles.id, deskProfile.id)));
    expect((await send(desk, 'POST', '/api/credentials/records', { ...body, memberId: child.id })).status).toBe(200);
  });
  it('counts only this gym\'s profile link when it reads the household, also where row-level security doesn\'t apply', async () => {
    const login = await gyms.factory('authUser', gyms.a.gymId), kim = await member(), other = await member(gyms.b.gymId);
    // The same login is staff in both gyms and linked to a member of the other one only.
    await gyms.factory('staffProfiles', gyms.a.gymId, { userId: login.id, displayName: 'Here' });
    await gyms.factory('staffProfiles', gyms.b.gymId, { userId: login.id, displayName: 'Elsewhere', memberId: other.id });
    const theirs = await gyms.factory('credentialTypes', gyms.b.gymId, { name: 'Regional association', holders: 'both', expires: true });
    const actor = (gymId: string) => ({ gymId, userId: login.id, roles: ['front_desk'] as const, timezone });
    const open = openConnection(db.maintenanceUrl, 1);
    try {
      const unguarded = createCredentialRecordsService({ scope: scopedDatabase(open.db).forGym, clock: gyms.clock });
      expect((await unguarded.create(actor(gyms.a.gymId), { typeId: regional, memberId: kim.id, expiresOn: '2028-01-01' })).data.status).toBe('current');
      await expect(unguarded.create(actor(gyms.b.gymId), { typeId: theirs.id, memberId: other.id, expiresOn: '2028-01-01' }))
        .rejects.toMatchObject({ code: 'forbidden', details: { reason: ['own_credential'] } });
    } finally { await open.close(); }
    // Through the routes, the other gym's household answers as missing here.
    expect((await send(app('front_desk'), 'POST', '/api/credentials/records', { typeId: regional, memberId: other.id, expiresOn: '2028-01-01' })).status).toBe(404);
  });
  it('renews a checked or a rejected record, never a submission still waiting for review', async () => {
    const kim = await member();
    const earlier = (status: string, values: Record<string, unknown> = {}) => gyms.factory('credentialRecords', gyms.a.gymId, { typeId: regional,
      memberId: kim.id, status, expiresOn: '2026-04-01', proofKey: `${gyms.a.gymId}/credentials/${status}/proof`, ...values });
    const pending = await earlier('pending', { submittedBy: gyms.a.users.coach });
    const renew = (id: string) => send(app('front_desk'), 'POST', '/api/credentials/records', { typeId: regional, memberId: kim.id, expiresOn: '2028-01-01', renews: id });
    const row = async (id: string) => (await db.forGym(gyms.a.gymId, tx => tx.select().from(credentialRecords).where(eq(credentialRecords.id, id))))[0]!;
    const response = await renew(pending.id);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { details: { reason: ['renews_pending'] } } });
    expect(await row(pending.id)).toMatchObject({ status: 'pending', proofKey: pending.proofKey, revision: 1 });
    for (const decided of [await earlier('current', { verifiedBy: gyms.a.users.owner, verifiedAt: new Date('2025-04-01Z') }),
      await earlier('rejected', { rejectionReason: 'Unreadable' })]) {
      expect((await renew(decided.id)).status, decided.status).toBe(200);
      expect(await row(decided.id)).toMatchObject({ status: decided.status, proofKey: null });
    }
    expect(await row(pending.id)).toMatchObject({ status: 'pending', proofKey: pending.proofKey, revision: 1 });
  });
  it('names the gym when it reads who checked a record and who is asking, also where row-level security doesn\'t apply', async () => {
    const login = await gyms.factory('authUser', gyms.a.gymId), kim = await member();
    // The same login is staff in both gyms; the other gym's profile is the older one.
    await gyms.factory('staffProfiles', gyms.b.gymId, { userId: login.id, displayName: 'Elsewhere' });
    await gyms.factory('staffProfiles', gyms.a.gymId, { userId: login.id, displayName: 'Here' });
    const actor = { gymId: gyms.a.gymId, userId: login.id, roles: ['front_desk'] as const, timezone };
    const open = openConnection(db.maintenanceUrl, 1);
    try {
      const unguarded = createCredentialRecordsService({ scope: scopedDatabase(open.db).forGym, clock: gyms.clock });
      const { data } = await unguarded.create(actor, { typeId: regional, memberId: kim.id, expiresOn: '2028-01-01' });
      expect(data.verifiedByName).toBe('Here');
      expect(byType((await unguarded.holder(actor, { memberId: kim.id })).data, regional)!.record!.verifiedByName).toBe('Here');
      // The holder's page keeps the last name it reads for a login, so there the other gym's profile has to be the newer one.
      const later = await gyms.factory('authUser', gyms.a.gymId), lee = await member();
      await gyms.factory('staffProfiles', gyms.a.gymId, { userId: later.id, displayName: 'Here too' });
      await gyms.factory('staffProfiles', gyms.b.gymId, { userId: later.id, displayName: 'Elsewhere too' });
      await unguarded.create({ ...actor, userId: later.id }, { typeId: regional, memberId: lee.id, expiresOn: '2028-01-01' });
      expect(byType((await unguarded.holder(actor, { memberId: lee.id })).data, regional)!.record!.verifiedByName).toBe('Here too');
    } finally { await open.close(); }
  });
  it('judges the day in the gym zone: a record expiring today stays current until the gym\'s midnight', async () => {
    const kim = await member();
    await add({ typeId: regional, memberId: kim.id, expiresOn: '2026-03-09' });
    const at = (instant: string) => createCredentialRecordsService({ scope: db.forGym, clock: new TestClock(instant) })
      .holder(actorFor(gyms, 'owner'), { memberId: kim.id });
    // 23:59 in New York on the expiry date.
    expect(byType((await at('2026-03-10T03:59:00Z')).data, regional)).toMatchObject({ state: 'expiring' });
    expect(byType((await at('2026-03-10T04:00:00Z')).data, regional)).toMatchObject({ state: 'expired' });
  });
});
