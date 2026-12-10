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
