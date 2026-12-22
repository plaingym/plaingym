// SPDX-License-Identifier: AGPL-3.0-only
// A staff profile's member link, edited: the coach's credential records on the old member move with the profile.
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, eq, inArray } from 'drizzle-orm';
import { auditEvents, credentialRecords, credentialReminderSends, credentialTypes, staffProfiles, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { StaffRole } from '@plaingym/shared';
import { staffProfileDetailResponseSchema } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { errorHandler } from '../../core/errors.js';
import { createServerRegistry } from '../../core/registry.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { moveStaffCredentials } from '../credentials/erasure.js';
import { createCredentialRecordsService } from '../credentials/records.js';
import { createMembersService } from '../members/members.js';
import { authorize } from './auth.permissions.js';
import { createStaffProfileService } from './profiles.js';
import { createStaffProfileRoutes } from './profiles.routes.js';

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

describe('choosing which shared records move', () => {
  /** A linked coach with a second record of the shared type, sent in and still waiting, and one that lapsed. */
  async function sharing(gymId = gymA) {
    const coach = await linkedCoach(gymId), shared = { typeId: coach.both.typeId, memberId: coach.member.id };
    const waiting = await factory('credentialRecords', gymId, { ...shared, status: 'pending' });
    const lapsed = await factory('credentialRecords', gymId, { ...shared, issuedOn: '2025-03-01', expiresOn: '2026-03-08' });
    return { ...coach, waiting, lapsed, all: [coach.both.id, waiting.id, lapsed.id] };
  }
  const read = async (id: string, by = actor()) => (await service.readProfile(by, id, 'UTC')).data.sharedCredentials;
  const unlink = (profile: { id: string; revision: number }, credentials: { move: string[]; keep: string[] }, memberId: string | null = null) =>
    service.updateProfile(actor(), profile.id, { revision: profile.revision, memberId, credentials });
  const on = (ids: readonly string[], gymId = gymA) => db.forGym(gymId, async tx => {
    const rows = await tx.select().from(credentialRecords).where(inArray(credentialRecords.id, [...ids]));
    return ids.map(id => rows.find(row => row.id === id)!);
  });
  const movedIds = (ids: readonly string[]) => db.forGym(gymA, async tx => (await tx.select().from(auditEvents)
    .where(and(eq(auditEvents.action, 'credential.record.moved'), inArray(auditEvents.targetId, [...ids])))).map(row => row.targetId).sort());
  /** Nothing of a refused save stays: not the link, not a move, not an audit row. */
  async function unchanged(coach: Awaited<ReturnType<typeof sharing>>) {
    expect((await service.getProfile(gymA, coach.coach.id)).data).toMatchObject({ memberId: coach.member.id, revision: coach.coach.revision });
    for (const row of await on([coach.staff.id, ...coach.all])) expect(row).toMatchObject(onMember(coach));
    expect(await movedIds([coach.staff.id, ...coach.all])).toEqual([]);
  }

  it('lists only the linked member\'s records of a shared type, with their dates and standing', async () => {
    const coach = await sharing(), found = (await read(coach.coach.id))!;
    expect(found.movesByDefault).toBe(true);
    expect(found.records.map(row => row.id).sort()).toEqual([...coach.all].sort());
    expect(found.records.find(row => row.id === coach.waiting.id)).toMatchObject({ status: 'pending', state: 'pending', issuedOn: null, expiresOn: null });
    expect(found.records.find(row => row.id === coach.lapsed.id)).toMatchObject({ state: 'expired', expires: true, issuedOn: '2025-03-01', expiresOn: '2026-03-08' });
    // Once the type stops expiring, the date kept on the record doesn't lapse it.
    await db.forGym(gymA, tx => tx.update(credentialTypes).set({ expires: false }).where(eq(credentialTypes.id, coach.both.typeId)));
    expect((await read(coach.coach.id))!.records.find(row => row.id === coach.lapsed.id)).toMatchObject({ state: 'current', expires: false });
    // A profile without a member has nothing to ask.
    expect(await read((await factory('staffProfiles', gymA)).id)).toBeUndefined();
  });
  it('moves the chosen ones, with one audit row each, and leaves the rest on the member', async () => {
    const coach = await sharing(), proofKey = `${gymA}/credentials/${uuidv7()}.pdf`;
    await db.forGym(gymA, tx => tx.update(credentialRecords).set({ proofKey }).where(eq(credentialRecords.id, coach.lapsed.id)));
    await factory('credentialReminderSends', gymA, { recordId: coach.lapsed.id });
    await unlink(coach.coach, { move: [coach.lapsed.id], keep: [coach.both.id, coach.waiting.id] });
    const [both, waiting, lapsed, staff, own] = await on([...coach.all, coach.staff.id, coach.own.id]);
    expect(lapsed).toMatchObject({ ...onProfile(coach), proofKey, revision: coach.lapsed.revision + 1 });
    expect(await db.forGym(gymA, tx => tx.select().from(credentialReminderSends).where(eq(credentialReminderSends.recordId, coach.lapsed.id)))).toHaveLength(1);
    for (const [row, before] of [[both, coach.both], [waiting, coach.waiting], [own, coach.own]] as const) expect(row).toEqual(before);
    // A record of a type only staff hold isn't asked about: it moves as before.
    expect(staff).toMatchObject(onProfile(coach));
    expect(await movedIds([...coach.all, coach.staff.id, coach.own.id])).toEqual([coach.lapsed.id, coach.staff.id].sort());
  });
  it('moves all or none of them when so chosen, also on a change to another member', async () => {
    const every = await sharing(), next = await factory('members', gymA);
    expect((await unlink(every.coach, { move: every.all, keep: [] }, next.id)).data.memberId).toBe(next.id);
    for (const row of await on(every.all)) expect(row).toMatchObject(onProfile(every));
    const none = await sharing();
    expect((await unlink(none.coach, { move: [], keep: none.all }, next.id)).data.memberId).toBe(next.id);
    for (const row of await on(none.all)) expect(row).toMatchObject(onMember(none));
    expect((await on([none.staff.id]))[0]).toMatchObject(onProfile(none));
  });
  it('while another profile stays linked, starts from none and moves only the chosen shared ones', async () => {
    const coach = await sharing(), second = await factory('staffProfiles', gymA, { memberId: coach.member.id });
    expect((await read(coach.coach.id))!.movesByDefault).toBe(false);
    await unlink(coach.coach, { move: [coach.both.id], keep: [coach.waiting.id, coach.lapsed.id] });
    const [both, waiting, lapsed, staff] = await on([...coach.all, coach.staff.id]);
    expect(both).toMatchObject(onProfile(coach));
    for (const row of [waiting, lapsed, staff]) expect(row).toMatchObject(onMember(coach));
    // The last to leave is asked about what is still there.
    const left = (await read(second.id))!;
    expect(left.movesByDefault).toBe(true);
    expect(left.records.map(row => row.id).sort()).toEqual([coach.waiting.id, coach.lapsed.id].sort());
  });
  it('refuses a choice that isn\'t exactly the member\'s records now, and saves nothing', async () => {
    const coach = await sharing(), stranger = await sharing(), foreign = await sharing(gymB), [first, ...rest] = coach.all;
    const refused = { code: 'conflict', details: { reason: ['credentials_changed'] } };
    for (const choice of [
      { move: rest, keep: [] }, { move: [], keep: [] }, { move: coach.all, keep: [first!] }, { move: [first!, first!], keep: rest.slice(1) },
      { move: [...coach.all, stranger.both.id], keep: [] }, { move: [stranger.both.id, ...rest], keep: [] },
      { move: [foreign.both.id, ...rest], keep: [] }, { move: [coach.own.id, ...rest], keep: [] }, { move: [...coach.all, coach.staff.id], keep: [] },
      { move: coach.all, keep: [uuidv7()] },
    ]) await expect(unlink(coach.coach, choice), JSON.stringify(choice)).rejects.toMatchObject(refused);
    await unchanged(coach);
    for (const row of await on(foreign.all, gymB)) expect(row).toMatchObject(onMember(foreign));
    for (const row of await on(stranger.all)) expect(row).toMatchObject(onMember(stranger));
    // A stale profile says so first, and a choice without a change of member is no request at all.
    await expect(unlink({ ...coach.coach, revision: coach.coach.revision + 1 }, { move: [], keep: [] })).rejects.toMatchObject({ code: 'conflict', details: undefined });
    await expect(unlink(coach.coach, { move: coach.all, keep: [] }, coach.member.id)).rejects.toMatchObject({ code: 'invalid_request' });
    await unchanged(coach);
  });
  it('refuses the save when a record being added commits first', async () => {
    const coach = await sharing(), held = heldScope(), found = (await read(coach.coach.id))!.records.map(row => row.id);
    const adding = createCredentialRecordsService({ scope: held.scope, clock }).create({ gymId: gymA, userId: owners.get(gymA)!, roles: ['owner'], timezone: 'UTC' },
      { memberId: coach.member.id, typeId: coach.both.typeId, expiresOn: '2029-03-01' });
    await held.held;
    const saving = unlink(coach.coach, { move: found, keep: [] }).then(() => 'saved', (error: unknown) => error);
    try { await waitingOn('%from "members"%for update%'); } finally { held.release(); }
    const added = (await adding).data.id;
    expect(await saving).toMatchObject({ code: 'conflict', details: { reason: ['credentials_changed'] } });
    await unchanged(coach);
    // Read again, the list has the new record, and the save goes through.
    const again = (await read(coach.coach.id))!.records.map(row => row.id);
    expect([...again].sort()).toEqual([...found, added].sort());
    await unlink(coach.coach, { move: found, keep: [added] });
    expect((await on([added]))[0]).toMatchObject(onMember(coach));
  });
  it('shows a reader only the types their role may see, and moves the others by the default', async () => {
    const coach = await sharing();
    const restricted = await factory('credentialTypes', gymA, { holders: 'both', restricted: true });
    const hidden = await factory('credentialRecords', gymA, { typeId: restricted.id, memberId: coach.member.id });
    const coachUser = (await factory('staffRoles', gymA, { role: 'coach' })).userId, nobody = (await factory('authUser', gymA)).id;
    expect((await read(coach.coach.id))!.records.map(row => row.id)).toContain(hidden.id);
    expect((await read(coach.coach.id, { ...actor(), actorUserId: coachUser }))!.records.map(row => row.id).sort()).toEqual([...coach.all].sort());
    expect(await read(coach.coach.id, { ...actor(), actorUserId: nobody })).toBeUndefined();
    const move = (roles: readonly StaffRole[], byDefault: boolean, choice?: { move: string[]; keep: string[] }) => db.forGym(gymA, tx =>
      moveStaffCredentials(tx, { gymId: gymA, actor: { kind: 'system' } }, coach.member.id, coach.coach.id, clock.now(), { byDefault, choice, roles }));
    // Naming a hidden record is refused like any other that isn't on the list, so the answer never confirms it.
    const refused = { details: { reason: ['credentials_changed'] } };
    await expect(move(['coach'], true, { move: [...coach.all, hidden.id], keep: [] })).rejects.toMatchObject(refused);
    await expect(move([], true, { move: coach.all, keep: [] })).rejects.toMatchObject(refused);
    expect(await move(['coach'], false, { move: [], keep: coach.all })).toEqual([]);
    expect((await move(['coach'], true, { move: [], keep: coach.all })).sort()).toEqual([coach.staff.id, hidden.id].sort());
  });
  it('serves the list to owners and admins of the gym only, judged on the gym\'s date', async () => {
    const coach = await sharing();
    await db.forGym(gymA, tx => tx.update(credentialRecords).set({ expiresOn: '2026-03-09' }).where(eq(credentialRecords.id, coach.lapsed.id)));
    const users = new Map<StaffRole, string>([['owner', owners.get(gymA)!]]);
    for (const role of ['admin', 'coach', 'front_desk'] as const) users.set(role, (await factory('staffRoles', gymA, { role })).userId);
    const get = (role: StaffRole, timezone = 'UTC', gymId = gymA) => {
      const app = new OpenAPIHono<RequestEnvironment>();
      app.use('*', async (c, next) => {
        c.set('context', { gym: { gymId, timezone, enabledModules: new Set() }, clock, requestId: 'shared-credentials',
          principal: { kind: 'staff', userId: gymId === gymA ? users.get(role)! : owners.get(gymB)!, gymId, roles: [role] } });
        await next();
      });
      app.onError(errorHandler);
      createServerRegistry({ routes: createStaffProfileRoutes(service) }).mount(app, authorize, new Set());
      return app.request('/api/staff/profiles/' + coach.coach.id);
    };
    const state = async (response: Response) => staffProfileDetailResponseSchema.parse(await response.json()).data.sharedCredentials!.records.find(row => row.id === coach.lapsed.id)!.state;
    expect(await state(await get('owner'))).toBe('expiring');
    // Already the 10th there.
    expect(await state(await get('admin', 'Pacific/Kiritimati'))).toBe('expired');
    for (const role of ['coach', 'front_desk'] as const) expect((await get(role)).status).toBe(403);
    expect((await get('owner', 'UTC', gymB)).status).toBe(404);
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
