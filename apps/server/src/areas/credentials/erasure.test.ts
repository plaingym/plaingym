// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, credentialRecords, credentialReminderSends, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createMembersService } from '../members/members.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-03-09T15:00:00Z');
const gymA = uuidv7(), gymB = uuidv7();
const members = createMembersService({ scope: db.forGym, clock });
const context = { gymId: gymA, actor: { kind: 'system' as const } };
beforeAll(async () => { await factory('gyms', gymA); await factory('gyms', gymB); });

async function holderWithRecords() {
  const member = await factory('members', gymA), type = await factory('credentialTypes', gymA);
  const proof = `${gymA}/credentials/${uuidv7()}.pdf`;
  const kept = await factory('credentialRecords', gymA, { typeId: type.id, memberId: member.id, proofKey: proof });
  await factory('credentialRecords', gymA, { typeId: type.id, memberId: member.id, status: 'revoked' });
  await factory('credentialReminderSends', gymA, { recordId: kept.id });
  const other = await factory('credentialRecords', gymA, { typeId: type.id });
  const coach = await factory('staffProfiles', gymA, { memberId: member.id });
  const onProfile = await factory('credentialRecords', gymA, { typeId: type.id, memberId: null, staffProfileId: coach.id });
  return { member, proof, other, onProfile };
}
const records = () => db.forGym(gymA, tx => tx.select().from(credentialRecords));

describe('credential records on erasure and deletion', () => {
  it('erasing a member deletes their records and reminder sends, and releases their proof files after commit', async () => {
    const { member, proof, other, onProfile } = await holderWithRecords();
    const result = await members.eraseMember(context, member.id, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' });
    expect(result.files).toContain(proof);
    const left = await records();
    expect(left.some(row => row.memberId === member.id)).toBe(false);
    // Another member's records, and the records on the coach profile the erasure unlinks, stay.
    expect(left.map(row => row.id)).toEqual(expect.arrayContaining([other.id, onProfile.id]));
    expect(await db.forGym(gymA, tx => tx.select().from(credentialReminderSends))).toEqual([]);
    expect((await db.forGym(gymA, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, member.id)))).map(event => event.action))
      .toContain('member.credentials.deleted');
  });
  it('deleting a member added by mistake deletes their records and releases their proof files', async () => {
    const { member, proof, other } = await holderWithRecords();
    const result = await members.deleteMember(context, member.id, 1, { jobs: new FakeJobs(clock), timezone: 'UTC' });
    expect(result.files).toContain(proof);
    const left = await records();
    expect(left.some(row => row.memberId === member.id)).toBe(false);
    expect(left.map(row => row.id)).toContain(other.id);
  });
});

/** A member linked to a coach, holding one record of a staff, a both and a member type (the coach's records land on the member). */
async function linkedCoach(gymId: string, profiles = 1) {
  const member = await factory('members', gymId);
  const coaches = [];
  for (let index = 0; index < profiles; index++) coaches.push(await factory('staffProfiles', gymId, { memberId: member.id }));
  const staffType = await factory('credentialTypes', gymId, { holders: 'staff', restricted: true });
  const bothType = await factory('credentialTypes', gymId, { holders: 'both', allowsProof: true });
  const memberType = await factory('credentialTypes', gymId, { holders: 'members', allowsProof: true });
  const proof = `${gymId}/credentials/${uuidv7()}.pdf`, memberProof = `${gymId}/credentials/${uuidv7()}.pdf`;
  const staff = await factory('credentialRecords', gymId, { typeId: staffType.id, memberId: member.id, expiresOn: '2026-12-31' });
  const both = await factory('credentialRecords', gymId, { typeId: bothType.id, memberId: member.id, proofKey: proof });
  const own = await factory('credentialRecords', gymId, { typeId: memberType.id, memberId: member.id, proofKey: memberProof });
  await factory('credentialReminderSends', gymId, { recordId: staff.id });
  return { member, coaches, staff, both, own, proof, memberProof };
}
const recordsOf = (gymId: string) => db.forGym(gymId, tx => tx.select().from(credentialRecords));
const auditsOf = (gymId: string, targetId: string) =>
  db.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, targetId)));

describe('a linked coach keeps their records when a member added by mistake is deleted', () => {
  it('moves records of a staff and a both type to the staff profile with an audit row each, and deletes a member type\'s', async () => {
    const { member, coaches: [coach], staff, both, own, proof, memberProof } = await linkedCoach(gymA);
    const result = await members.deleteMember(context, member.id, 1, { jobs: new FakeJobs(clock), timezone: 'UTC' });
    // The moved record keeps its proof file; the member type's file is released.
    expect(result.files).toContain(memberProof);
    expect(result.files).not.toContain(proof);
    const left = await recordsOf(gymA);
    for (const kept of [staff, both]) {
      const row = left.find(record => record.id === kept.id)!;
      expect(row).toMatchObject({ memberId: null, staffProfileId: coach!.id, status: kept.status, expiresOn: kept.expiresOn,
        proofKey: kept.proofKey, revision: kept.revision + 1 });
      const audits = (await auditsOf(gymA, kept.id)).filter(event => event.action === 'credential.record.moved');
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ targetType: 'credential_record', actorKind: 'system',
        before: expect.objectContaining({ memberId: member.id, staffProfileId: null }),
        after: expect.objectContaining({ memberId: null, staffProfileId: coach!.id }) });
    }
    expect(left.some(record => record.id === own.id || record.memberId === member.id)).toBe(false);
    // The moved record's reminder history moves with it.
    expect((await db.forGym(gymA, tx => tx.select().from(credentialReminderSends).where(eq(credentialReminderSends.recordId, staff.id)))))
      .toHaveLength(1);
  });
  it('erasure on request still removes every record, whatever its type', async () => {
    const { member, staff, both, own, proof, memberProof } = await linkedCoach(gymA);
    const result = await members.eraseMember(context, member.id, { revision: 1 }, { jobs: new FakeJobs(clock), timezone: 'UTC' });
    expect(result.files).toEqual(expect.arrayContaining([proof, memberProof]));
    const left = (await recordsOf(gymA)).map(record => record.id);
    for (const gone of [staff, both, own]) expect(left).not.toContain(gone.id);
    expect((await auditsOf(gymA, staff.id)).some(event => event.action === 'credential.record.moved')).toBe(false);
  });
  it('gives the records to the oldest staff profile when several are linked', async () => {
    const { member, coaches, staff, both } = await linkedCoach(gymA, 2);
    const oldest = coaches.map(coach => coach.id).sort()[0];
    await members.deleteMember(context, member.id, 1, { jobs: new FakeJobs(clock), timezone: 'UTC' });
    const left = await recordsOf(gymA);
    for (const kept of [staff, both]) expect(left.find(record => record.id === kept.id)?.staffProfileId).toBe(oldest);
  });
  it('moves records only within the deleting gym, and another gym\'s member is not found', async () => {
    const foreign = await linkedCoach(gymB), local = await linkedCoach(gymA);
    await expect(members.deleteMember(context, foreign.member.id, 1, { jobs: new FakeJobs(clock), timezone: 'UTC' }))
      .rejects.toMatchObject({ code: 'not_found' });
    await members.deleteMember(context, local.member.id, 1, { jobs: new FakeJobs(clock), timezone: 'UTC' });
    const theirs = await recordsOf(gymB);
    for (const record of [foreign.staff, foreign.both, foreign.own])
      expect(theirs.find(row => row.id === record.id)).toMatchObject({ memberId: foreign.member.id, staffProfileId: null, revision: record.revision });
    expect(await auditsOf(gymB, foreign.staff.id)).toEqual([]);
  });
});
