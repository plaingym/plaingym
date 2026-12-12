// SPDX-License-Identifier: AGPL-3.0-only
// A staff profile's member link, edited: the coach's credential records on the old member move with the profile.
import { beforeAll, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { auditEvents, credentialRecords, staffProfiles, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createMembersService } from '../members/members.js';
import { createStaffProfileService } from './profiles.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-03-09T15:00:00Z');
const gymA = uuidv7(), gymB = uuidv7();
const owners = new Map<string, string>();
const service = createStaffProfileService(db.forGym);
const actor = (gymId = gymA) => ({ gymId, actorUserId: owners.get(gymId)!, clock });
beforeAll(async () => {
  for (const gymId of [gymA, gymB]) {
    await factory('gyms', gymId);
    owners.set(gymId, (await factory('staffRoles', gymId, { role: 'owner' })).userId);
  }
});

/** A coach profile linked to a member holding a staff, a both and a member type record, and a record kept on the profile. */
async function linkedCoach(gymId = gymA) {
  const member = await factory('members', gymId);
  const coach = await factory('staffProfiles', gymId, { memberId: member.id });
  const staffType = await factory('credentialTypes', gymId, { holders: 'staff' });
  const bothType = await factory('credentialTypes', gymId, { holders: 'both' });
  const memberType = await factory('credentialTypes', gymId, { holders: 'members' });
  const record = (typeId: string, holder: { memberId: string } | { staffProfileId: string }) =>
    factory('credentialRecords', gymId, { typeId, memberId: null, staffProfileId: null, ...holder });
  const staff = await record(staffType.id, { memberId: member.id }), both = await record(bothType.id, { memberId: member.id });
  const own = await record(memberType.id, { memberId: member.id });
  const kept = await record(staffType.id, { staffProfileId: coach.id });
  return { gymId, member, coach, staff, both, own, kept };
}
type Coach = Awaited<ReturnType<typeof linkedCoach>>;
const recordsOf = (coach: Coach) => db.forGym(coach.gymId, tx => tx.select().from(credentialRecords)
  .where(inArray(credentialRecords.id, [coach.staff.id, coach.both.id, coach.own.id, coach.kept.id])));
async function holders(coach: Coach) {
  const rows = await recordsOf(coach), of = (id: string) => rows.find(row => row.id === id);
  return { staff: of(coach.staff.id), both: of(coach.both.id), own: of(coach.own.id), kept: of(coach.kept.id) };
}
const moves = (coach: Coach) => db.forGym(coach.gymId, tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.action, 'credential.record.moved'), inArray(auditEvents.targetId, [coach.staff.id, coach.both.id, coach.own.id]))));
const onProfile = (coach: Coach) => ({ memberId: null, staffProfileId: coach.coach.id });
const onMember = (coach: Coach) => ({ memberId: coach.member.id, staffProfileId: null });
/** The same profile scope, holding its transaction open once its work is done, until released. */
function heldScope() {
  let release!: () => void, reached!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), held = new Promise<void>(resolve => { reached = resolve; });
  const scope: typeof db.forGym = (gymId, fn) => db.forGym(gymId, async tx => { const result = await fn(tx); reached(); await gate; return result; });
  return { scope, held, release };
}
const waitingOn = (pattern: string) => expect.poll(async () => {
  const [row] = await db.system.sql`select exists (select 1 from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock' and query ilike ${pattern}) as waiting`;
  return row!.waiting;
}, { timeout: 5000 }).toBe(true);
const deletion = (scope: typeof db.forGym = db.forGym) => createMembersService({ scope, clock });
const context = { gymId: gymA, actor: { kind: 'system' as const } };
const queue = () => ({ jobs: new FakeJobs(clock), timezone: 'UTC' });

describe('editing a staff profile\'s member link', () => {
  it('unlinking moves the staff and both type records to the profile, one audit row each, and leaves the member\'s own', async () => {
    const coach = await linkedCoach();
    const saved = await service.updateProfile(actor(), coach.coach.id, { revision: coach.coach.revision, memberId: null });
    expect(saved.data).toMatchObject({ memberId: null, revision: coach.coach.revision + 1 });
    const after = await holders(coach);
    expect(after.staff).toMatchObject({ ...onProfile(coach), revision: coach.staff.revision + 1 });
    expect(after.both).toMatchObject({ ...onProfile(coach), revision: coach.both.revision + 1 });
    expect(after.own).toMatchObject({ ...onMember(coach), revision: coach.own.revision });
    expect(after.kept).toMatchObject(onProfile(coach));
    const audits = await moves(coach);
    expect(audits.map(row => row.targetId).sort()).toEqual([coach.staff.id, coach.both.id].sort());
    for (const row of audits) {
      expect(row).toMatchObject({ actorKind: 'user', actorUserId: owners.get(gymA), gymId: gymA, targetType: 'credential_record' });
      expect(row.before).toMatchObject({ memberId: coach.member.id, staffProfileId: null });
      expect(row.after).toMatchObject({ memberId: null, staffProfileId: coach.coach.id });
    }
    // The member's later deletion keeps them.
    await deletion().deleteMember(context, coach.member.id, coach.member.revision, queue());
    const kept = await holders(coach);
    expect(kept.staff).toMatchObject(onProfile(coach));
    expect(kept.both).toMatchObject(onProfile(coach));
    expect(kept.own).toBeUndefined();
  });
  it('relinking to another member moves them to the profile too', async () => {
    const coach = await linkedCoach(), next = await factory('members', gymA);
    const saved = await service.updateProfile(actor(), coach.coach.id, { revision: coach.coach.revision, memberId: next.id });
    expect(saved.data.memberId).toBe(next.id);
    const after = await holders(coach);
    expect([after.staff, after.both, after.kept]).toEqual([0, 1, 2].map(() => expect.objectContaining(onProfile(coach))));
    expect(after.own).toMatchObject(onMember(coach));
    expect(await moves(coach)).toHaveLength(2);
  });
  it('moves nothing while the link stays, or while another profile stays linked to the member', async () => {
    const coach = await linkedCoach();
    const renamed = await service.updateProfile(actor(), coach.coach.id, { revision: coach.coach.revision, displayName: 'Renamed', memberId: coach.member.id });
    expect(await moves(coach)).toEqual([]);
    const second = await factory('staffProfiles', gymA, { memberId: coach.member.id });
    await service.updateProfile(actor(), coach.coach.id, { revision: renamed.data.revision, memberId: null });
    // The records stay on the member, which the profile still linked to it reads; its deletion would move them there.
    const after = await holders(coach);
    expect(after.staff).toMatchObject(onMember(coach));
    expect(after.both).toMatchObject(onMember(coach));
    expect(await moves(coach)).toEqual([]);
    await service.updateProfile(actor(), second.id, { revision: second.revision, memberId: null });
    const last = await holders(coach);
    expect(last.staff).toMatchObject({ memberId: null, staffProfileId: second.id });
    expect(last.both).toMatchObject({ memberId: null, staffProfileId: second.id });
  });
  it('keeps each gym to its own profiles, members and records', async () => {
    const coach = await linkedCoach(), other = await linkedCoach(gymB);
    // Gym B's owner can't reach gym A's profile, and gym A's profile can't link to gym B's member.
    await expect(service.updateProfile(actor(gymB), coach.coach.id, { revision: coach.coach.revision, memberId: null }))
      .rejects.toMatchObject({ code: 'not_found' });
    await expect(service.updateProfile(actor(), coach.coach.id, { revision: coach.coach.revision, memberId: other.member.id }))
      .rejects.toMatchObject({ code: 'not_found' });
    expect((await holders(coach)).staff).toMatchObject(onMember(coach));
    expect(await moves(coach)).toEqual([]);
    // Unlinking in gym A moves only gym A's records.
    await service.updateProfile(actor(), coach.coach.id, { revision: coach.coach.revision, memberId: null });
    expect((await holders(coach)).staff).toMatchObject(onProfile(coach));
    const untouched = await holders(other);
    expect(untouched.staff).toMatchObject(onMember(other));
    expect(untouched.both).toMatchObject(onMember(other));
    expect(await moves(other)).toEqual([]);
  });
});

describe('an unlink racing the member\'s deletion', () => {
  it('a deletion that commits first moves the records to the profile, and the waiting unlink is refused', async () => {
    const coach = await linkedCoach(), held = heldScope();
    const deleting = deletion(held.scope).deleteMember(context, coach.member.id, coach.member.revision, queue());
    await held.held;
    const unlinking = service.updateProfile(actor(), coach.coach.id, { revision: coach.coach.revision, memberId: null })
      .then(() => 'saved', (error: unknown) => error);
    try { await waitingOn('%from "members"%for update%'); } finally { held.release(); }
    await deleting;
    expect(await unlinking).toMatchObject({ code: 'conflict' });
    const after = await holders(coach);
    expect(after.staff).toMatchObject(onProfile(coach));
    expect(after.both).toMatchObject(onProfile(coach));
    expect(after.own).toBeUndefined();
    const [profile] = await db.forGym(gymA, tx => tx.select().from(staffProfiles).where(eq(staffProfiles.id, coach.coach.id)));
    expect(profile!.memberId).toBeNull();
  });
  it('an unlink that commits first moves them, and the waiting deletion leaves them on the profile', async () => {
    const coach = await linkedCoach(), held = heldScope();
    const unlinking = createStaffProfileService(held.scope).updateProfile(actor(), coach.coach.id, { revision: coach.coach.revision, memberId: null });
    await held.held;
    const deleting = deletion().deleteMember(context, coach.member.id, coach.member.revision, queue()).then(() => 'deleted', (error: unknown) => error);
    try { await waitingOn('%from "members"%'); } finally { held.release(); }
    expect((await unlinking).data.memberId).toBeNull();
    expect(await deleting).toBe('deleted');
    const after = await holders(coach);
    expect(after.staff).toMatchObject(onProfile(coach));
    expect(after.both).toMatchObject(onProfile(coach));
    expect(after.own).toBeUndefined();
    expect(await moves(coach)).toHaveLength(2);
  });
});
