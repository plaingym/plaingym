// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, credentialRecords, members, staffProfiles } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { canStaff, staffRoles, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { createCredentialRecordsService } from './records.js';
import { actorFor, credentialApp, credentialGyms, send, type CredentialGyms } from './fixture.test-helper.js';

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
