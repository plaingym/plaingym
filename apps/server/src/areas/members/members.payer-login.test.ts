// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, householdUsers, members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createLoginIdentityReader } from '../../infra/auth/login-identities.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createMemberHouseholdContext } from './household-users.context.js';
import { createHouseholdUsersService } from './household-users.js';
import { createMembersService, removeErasedLoginsJob } from './members.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-12-21T12:00:00Z');
const gym = uuidv7(), otherGym = uuidv7(), context = { gymId: gym, actor: { kind: 'system' as const } };
const service = createMembersService({ scope: database.forGym, clock, loginIdentities: createLoginIdentityReader(() => database.system.db) });
const access = createMemberHouseholdContext(database.forGym);
beforeAll(async () => { await factory('gyms', gym); await factory('gyms', otherGym); });

/** A household of `others` members beside the one its payer login names. */
async function family({ others = 1, gymId = gym, erased = false }: { others?: number; gymId?: string; erased?: boolean } = {}) {
  const home = await factory('households', gymId), householdId = home.id;
  const person = await factory('members', gymId, { householdId, dateOfBirth: '1990-05-01', status: 'active' });
  for (let i = 0; i < others; i++) await factory('members', gymId, { householdId, dateOfBirth: '1991-05-01', status: 'active', ...(erased ? { anonymizedAt: clock.now() } : {}) });
  const login = await factory('householdUsers', gymId, { householdId, scope: 'payer', memberId: person.id });
  return { householdId, person, login };
}
const logins = (householdId: string, gymId = gym) => database.forGym(gymId, tx => tx.select({ id: householdUsers.id, scope: householdUsers.scope, memberId: householdUsers.memberId })
  .from(householdUsers).where(eq(householdUsers.householdId, householdId)).orderBy(householdUsers.id));
const changes = (loginId: string) => database.forGym(gym, tx => tx.select().from(auditEvents)
  .where(and(eq(auditEvents.targetId, loginId), eq(auditEvents.action, 'household_user.member_changed'))));
/** Removes the member and returns the logins whose sign-in the cleanup job checks. */
async function remove(how: 'delete' | 'erase', memberId: string) {
  const jobs = new FakeJobs(clock), cleanup = { jobs, timezone: 'UTC' };
  if (how === 'delete') await service.deleteMember(context, memberId, 1, cleanup);
  else await service.eraseMember(context, memberId, { revision: 1 }, cleanup);
  return jobs.jobs.filter(job => job.name === removeErasedLoginsJob).map(job => (job.payload as { userIds: string[] }).userIds);
}

describe('a payer login that names a member who leaves', () => {
  it('stays with the household when the member is deleted, naming nobody, with an audit row', async () => {
    const f = await family(), sibling = await family(), foreign = await family({ gymId: otherGym });
    const identity = { gymId: gym, householdId: f.householdId, userId: f.login.userId };
    expect(await remove('delete', f.person.id)).toEqual([[]]);
    expect(await logins(f.householdId)).toEqual([{ id: f.login.id, scope: 'payer', memberId: null }]);
    expect(await changes(f.login.id)).toEqual([expect.objectContaining({ targetType: 'household_user', before: { memberId: f.person.id }, after: { memberId: null } })]);
    // Still the household's payer, without anything of the deleted member's.
    const resolved = await access.resolve(identity);
    expect(resolved).toMatchObject({ role: 'payer' });
    expect(resolved.visibleMemberIds).not.toContain(f.person.id);
    expect(await logins(sibling.householdId)).toEqual([{ id: sibling.login.id, scope: 'payer', memberId: sibling.person.id }]);
    expect(await logins(foreign.householdId, otherGym)).toEqual([{ id: foreign.login.id, scope: 'payer', memberId: foreign.person.id }]);
  });
  it('goes with the member when they are erased, others remaining or not', async () => {
    for (const others of [1, 0]) {
      const f = await family({ others }), beside = others ? await factory('householdUsers', gym, { householdId: f.householdId, scope: 'payer', memberId: null }) : null;
      expect(await remove('erase', f.person.id)).toEqual([[f.login.userId]]);
      expect(await logins(f.householdId)).toEqual(beside ? [{ id: beside.id, scope: 'payer', memberId: null }] : []);
      expect(await changes(f.login.id)).toEqual([]);
    }
  });
  it.each([['the household\'s last member', { others: 0 }], ['its last one who isn\'t erased', { others: 1, erased: true }]] as const)('goes when they are deleted as %s', async (_who, setup) => {
    const f = await family(setup);
    expect(await remove('delete', f.person.id)).toEqual([[f.login.userId]]);
    expect(await logins(f.householdId)).toEqual([]);
    expect(await changes(f.login.id)).toEqual([]);
  });
  // What the profile of an erased member reads to tell staff one may remain: a payer login naming nobody, older than the erasure.
  it('can be told apart after an erasure from the reads the profile makes, in its own gym only', async () => {
    const users = createHouseholdUsersService({ scope: database.forGym, clock });
    const remaining = async (householdId: string, erasedId: string) => {
      const [erased] = await database.forGym(gym, tx => tx.select({ at: members.anonymizedAt }).from(members).where(eq(members.id, erasedId)));
      const { data } = await users.list(gym, householdId, { limit: 100, offset: 0 });
      return data.map(row => ({ id: row.id, scope: row.scope, memberId: row.memberId, older: Date.parse(row.createdAt) <= erased!.at!.getTime() }));
    };
    /** A parent, a child and the parent's payer login, naming nobody as `/join` creates it unless `memberId` says whose. */
    async function joined(named: 'nobody' | 'parent' | 'child', gymId = gym, childStays = true) {
      const home = await factory('households', gymId), householdId = home.id;
      const parent = await factory('members', gymId, { householdId, dateOfBirth: '1990-05-01', status: 'active' });
      const child = childStays ? await factory('members', gymId, { householdId, dateOfBirth: '2016-05-01', status: 'active' }) : undefined;
      const login = await factory('householdUsers', gymId, { householdId, scope: 'payer',
        memberId: named === 'parent' ? parent.id : named === 'child' ? child!.id : null });
      return { householdId, parent, child, login };
    }
    const online = await joined('nobody'), foreign = await joined('nobody', otherGym);
    await remove('erase', online.parent.id);
    expect(await remaining(online.householdId, online.parent.id)).toEqual([{ id: online.login.id, scope: 'payer', memberId: null, older: true }]);
    const own = await joined('parent');
    await remove('erase', own.parent.id);
    expect(await remaining(own.householdId, own.parent.id)).toEqual([]);
    const stays = await joined('child');
    await remove('erase', stays.parent.id);
    expect(await remaining(stays.householdId, stays.parent.id)).toEqual([{ id: stays.login.id, scope: 'payer', memberId: stays.child!.id, older: true }]);
    const last = await joined('nobody', gym, false);
    await remove('erase', last.parent.id);
    expect(await remaining(last.householdId, last.parent.id)).toEqual([]);
    // Another gym's household is neither listed here nor touched by these erasures.
    await expect(users.list(gym, foreign.householdId, { limit: 100, offset: 0 })).rejects.toMatchObject({ code: 'not_found' });
    await expect(users.list(otherGym, online.householdId, { limit: 100, offset: 0 })).rejects.toMatchObject({ code: 'not_found' });
    expect(await logins(foreign.householdId, otherGym)).toEqual([{ id: foreign.login.id, scope: 'payer', memberId: null }]);
  });
  it.each(['delete', 'erase'] as const)('never keeps the member\'s own login (%s)', async how => {
    const home = await factory('households', gym), person = await factory('members', gym, { householdId: home.id, dateOfBirth: '1990-05-01' });
    await factory('members', gym, { householdId: home.id });
    const own = await factory('householdUsers', gym, { householdId: home.id, scope: 'member', memberId: person.id });
    expect(await remove(how, person.id)).toEqual([[own.userId]]);
    expect(await logins(home.id)).toEqual([]);
  });
});
