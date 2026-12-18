// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, credentialRecords, credentialReminderSends, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createMembersService } from '../members/members.js';
import { releaseErasedFilesJob } from '../members/members.routes.js';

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
  // Made on the coach's profile before it was linked to the member.
  const coach = await factory('staffProfiles', gymA, { memberId: member.id }), coachProof = `${gymA}/credentials/${uuidv7()}.pdf`;
  const onProfile = await factory('credentialRecords', gymA, { typeId: type.id, memberId: null, staffProfileId: coach.id, proofKey: coachProof });
  const otherCoach = await factory('staffProfiles', gymA);
  const onOtherProfile = await factory('credentialRecords', gymA, { typeId: type.id, memberId: null, staffProfileId: otherCoach.id,
    proofKey: `${gymA}/credentials/${uuidv7()}.pdf` });
  return { member, proof, coachProof, other, onProfile, onOtherProfile };
}
/** Another gym's coach linked to a member, with a record on the profile. */
async function foreignCoach() {
  const member = await factory('members', gymB), type = await factory('credentialTypes', gymB);
  const coach = await factory('staffProfiles', gymB, { memberId: member.id });
  return factory('credentialRecords', gymB, { typeId: type.id, memberId: null, staffProfileId: coach.id, proofKey: `${gymB}/credentials/${uuidv7()}.pdf` });
}
const records = () => db.forGym(gymA, tx => tx.select().from(credentialRecords));

describe('credential records on erasure and deletion', () => {
  it('erasing a member deletes their records, those on their linked coach profile and reminder sends, and releases the proof files', async () => {
    const { member, proof, coachProof, other, onProfile, onOtherProfile } = await holderWithRecords(), foreign = await foreignCoach();
    const jobs = new FakeJobs(clock);
    const result = await members.eraseMember(context, member.id, { revision: 1 }, { jobs, timezone: 'UTC' });
    expect([...result.files].sort()).toEqual([proof, coachProof].sort());
    // The job committed with the erasure deletes both files.
    const released = jobs.jobs.filter(job => job.name === releaseErasedFilesJob).flatMap(job => (job.payload as { keys: string[] }).keys);
    expect(released.sort()).toEqual([proof, coachProof].sort());
    const left = await records();
    expect(left.some(row => row.memberId === member.id || row.id === onProfile.id)).toBe(false);
    // Another member's records, another coach's and another gym's stay.
    expect(left).toEqual(expect.arrayContaining([other, onOtherProfile]));
    expect(await db.forGym(gymB, tx => tx.select().from(credentialRecords).where(eq(credentialRecords.id, foreign.id)))).toEqual([foreign]);
    expect(await db.forGym(gymA, tx => tx.select().from(credentialReminderSends))).toEqual([]);
    expect((await db.forGym(gymA, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, member.id)))).map(event => event.action))
      .toContain('member.credentials.deleted');
  });
  it('deleting a member added by mistake deletes their records and releases their proof files', async () => {
    const { member, proof, other, onProfile } = await holderWithRecords();
    const result = await members.deleteMember(context, member.id, 1, { jobs: new FakeJobs(clock), timezone: 'UTC' });
    expect(result.files).toContain(proof);
    const left = await records();
    expect(left.some(row => row.memberId === member.id)).toBe(false);
    // The coach stays, with the records on their profile.
    expect(left.map(row => row.id)).toEqual(expect.arrayContaining([other.id, onProfile.id]));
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
