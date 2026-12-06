// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- EXPLAIN inspects the production lookup on the disposable database.
import { eq, sql } from 'drizzle-orm';
import { auditEvents, members, publicRequests, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- ANALYZE needs the table owner on the disposable database.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createMembersService } from '../../areas/members/members.js';
import { createWaiversService } from '../../areas/waivers/waivers.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { createPublicPagesService, requestLookup } from './service.js';
import { publicPrivatesReceived } from './privates.js';

const db = useTestDatabase(), factory = createFactories(db);
const timezone = 'America/New_York';
const contact = { name: 'Alex Visitor', email: 'alex@example.invalid' };
const student = { firstName: 'Alex', lastName: 'Visitor', dateOfBirth: '1990-01-02' };

/** Two gyms and the public pages service; `make` is one public intake under a request ID, as the private lesson page runs it. */
async function fixture() {
  const gymId = uuidv7(), otherGym = uuidv7(), clock = new TestClock('2026-12-01T12:00:00Z');
  await factory('gyms', gymId, { timezone });
  await factory('gyms', otherGym, { timezone });
  const uploadsFor = async (id: string) => new FakeUploads(id, clock);
  const pages = createPublicPagesService({ scope: db.forGym, clock, notifyStaff: async () => {},
    waivers: createWaiversService({ scope: db.forGym, clock, uploadsFor }) });
  const make = (requestId: string, lastName = 'Visitor', gym = gymId) => pages.prospect(gym, { contact, member: { ...student, lastName } },
    timezone, { action: publicPrivatesReceived, source: 'private_lesson', requestId });
  const edit = (id: string, values: Partial<typeof members.$inferInsert>, gym = gymId) =>
    db.forGym(gym, tx => tx.update(members).set(values).where(eq(members.id, id)));
  const people = (gym = gymId) => db.forGym(gym, tx => tx.select().from(members));
  const requests = (gym = gymId) => db.forGym(gym, tx => tx.select().from(publicRequests));
  return { gymId, otherGym, clock, pages, make, edit, people, requests };
}

describe('a repeated public request', () => {
  it('finds the one member its first submission made, for the same details, and makes nothing more', async () => {
    const f = await fixture(), requestId = uuidv7();
    const first = await f.make(requestId);
    f.clock.advance(60_000);
    expect(await f.make(requestId)).toBe(first);
    expect((await f.people()).map(m => m.id)).toEqual([first]);
  });

  it('refuses other details under a request ID while its member is untouched, and makes nothing', async () => {
    const f = await fixture(), requestId = uuidv7();
    await f.make(requestId);
    await expect(f.make(requestId, 'Other')).rejects.toMatchObject({ code: 'conflict', details: { reason: ['request_id_reused'] } });
    expect(await f.people()).toHaveLength(1);
  });

  it('answers with the latest of several members that match, by intake time', async () => {
    const f = await fixture(), requestId = uuidv7();
    const first = await f.make(requestId);
    await f.edit(first, { lastName: 'Visiter', revision: 2 });
    f.clock.advance(1000);
    const second = await f.make(requestId);
    expect(second).not.toBe(first);
    // Both now hold the request's details: the later intake answers.
    await f.edit(first, { lastName: 'Visitor', revision: 3 });
    expect(await f.make(requestId)).toBe(second);
    // A third, made at an earlier clock time than the second, comes after it.
    await f.edit(second, { lastName: 'Visiter', revision: 2 });
    await f.edit(first, { lastName: 'Visiter', revision: 4 });
    f.clock.set(new Date('2026-12-01T11:00:00Z'));
    const third = await f.make(requestId);
    await f.edit(second, { lastName: 'Visitor', revision: 3 });
    await f.edit(third, { revision: 2 });
    expect(await f.make(requestId)).toBe(second);
    expect(await f.people()).toHaveLength(3);
  });

  it('answers with the later of two members made at the same time', async () => {
    const f = await fixture(), requestId = uuidv7();
    const first = await f.make(requestId);
    await f.edit(first, { lastName: 'Visiter', revision: 2 });
    const second = await f.make(requestId);
    await f.edit(first, { lastName: 'Visitor', revision: 3 });
    expect(await f.make(requestId)).toBe(second);
  });

  it('makes a new member once every earlier one was erased, and refuses no other details for an erased one', async () => {
    const f = await fixture(), requestId = uuidv7();
    const first = await f.make(requestId);
    await f.edit(first, { anonymizedAt: f.clock.now(), revision: 2 });
    const second = await f.make(requestId, 'Other');
    expect(second).not.toBe(first);
    expect(await f.make(requestId, 'Other')).toBe(second);
    // The erased member is never an answer, even for its old details.
    await f.edit(second, { revision: 2 });
    const third = await f.make(requestId);
    expect([first, second]).not.toContain(third);
  });

  it('never finds another gym\'s member under the same request ID', async () => {
    const f = await fixture(), requestId = uuidv7();
    const own = await f.make(requestId);
    // Other details under the ID are no reuse in the other gym, and the same details make that gym its own member.
    const foreign = await f.make(requestId, 'Other', f.otherGym);
    expect(foreign).not.toBe(own);
    const otherRequest = uuidv7(), theirs = await f.make(otherRequest, 'Visitor', f.otherGym);
    expect(theirs).not.toBe(own);
    expect(await f.make(otherRequest)).not.toBe(theirs);
    expect(await f.make(requestId)).toBe(own);
    expect(await f.people()).toHaveLength(2);
    expect(await f.people(f.otherGym)).toHaveLength(2);
  });
});

interface PlanNode { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; Plans?: PlanNode[] }
const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];

describe('the public_requests table', () => {
  it('holds one row per intake with a request ID, written with its member, and none for an intake without one', async () => {
    const f = await fixture(), requestId = uuidv7();
    const first = await f.make(requestId);
    expect(await f.requests()).toEqual([expect.objectContaining({ gymId: f.gymId, action: publicPrivatesReceived, requestId, memberId: first,
      createdAt: f.clock.now() })]);
    f.clock.advance(1000);
    expect(await f.make(requestId)).toBe(first);
    const untracked = await f.pages.prospect(f.gymId, { contact, member: student }, timezone, { action: 'public.trial.received', source: 'trial_form' });
    expect(untracked).not.toBe(first);
    expect((await f.requests()).map(row => row.memberId)).toEqual([first]);
  });

  it('finds no member by an intake audit alone', async () => {
    const f = await fixture(), requestId = uuidv7();
    const home = await factory('households', f.gymId, { name: contact.name, email: contact.email });
    const old = await factory('members', f.gymId, { householdId: home.id, ...student, email: contact.email, status: 'prospect' });
    await db.forGym(f.gymId, tx => tx.insert(auditEvents).values({ gymId: f.gymId, actorKind: 'system', action: publicPrivatesReceived,
      targetType: 'member', targetId: old.id, after: { requestId }, occurredAt: f.clock.now() }));
    const made = await f.make(requestId);
    expect(made).not.toBe(old.id);
    expect(await f.make(requestId)).toBe(made);
  });

  it('shows one gym none of another\'s rows and refuses a row written for another gym', async () => {
    const f = await fixture(), requestId = uuidv7();
    const own = await f.make(requestId);
    const theirs = await f.make(requestId, 'Visitor', f.otherGym);
    expect((await f.requests()).map(row => row.memberId)).toEqual([own]);
    expect((await f.requests(f.otherGym)).map(row => row.memberId)).toEqual([theirs]);
    expect(await db.forGym(f.otherGym, tx => requestLookup(tx, publicPrivatesReceived, requestId))).toEqual([{ id: theirs }]);
    await expect(db.forGym(f.otherGym, tx => tx.insert(publicRequests).values({ gymId: f.gymId, action: publicPrivatesReceived,
      requestId: uuidv7(), memberId: own }))).rejects.toThrow();
    // A row in its own gym can't name another gym's member.
    await expect(db.forGym(f.otherGym, tx => tx.insert(publicRequests).values({ gymId: f.otherGym, action: publicPrivatesReceived,
      requestId: uuidv7(), memberId: own }))).rejects.toThrow();
    expect(await f.requests(f.otherGym)).toHaveLength(1);
  });

  it('loses a member\'s row when staff erase or delete the member, and a later resubmission makes a new member', async () => {
    for (const change of ['erase', 'delete'] as const) {
      const f = await fixture(), requestId = uuidv7();
      const service = createMembersService({ scope: db.forGym, clock: f.clock });
      const context = { gymId: f.gymId, actor: { kind: 'system' as const } }, cleanup = { jobs: new FakeJobs(f.clock), timezone };
      const kept = await f.make(uuidv7(), 'Kept');
      const first = await f.make(requestId);
      if (change === 'erase') await service.eraseMember(context, first, { revision: 1 }, cleanup);
      else await service.deleteMember(context, first, 1, cleanup);
      expect((await f.requests()).map(row => row.memberId), change).toEqual([kept]);
      const again = await f.make(requestId);
      expect(again, change).not.toBe(first);
      expect((await f.requests()).map(row => row.memberId).sort(), change).toEqual([kept, again].sort());
      expect(await f.make(requestId)).toBe(again);
    }
  });

  it('finds a request through its index', async () => {
    const f = await fixture(), requestId = uuidv7();
    const home = await factory('households', f.gymId);
    for (const gym of [f.gymId, f.otherGym]) {
      const household = gym === f.gymId ? home.id : (await factory('households', gym)).id;
      const ids = Array.from({ length: 1000 }, () => uuidv7());
      await db.forGym(gym, async tx => {
        await tx.insert(members).values(ids.map(id => ({ id, gymId: gym, householdId: household, firstName: 'Earlier', lastName: 'Visitor' })));
        await tx.insert(publicRequests).values(ids.map(id => ({ gymId: gym, action: publicPrivatesReceived, requestId: uuidv7(), memberId: id })));
      });
    }
    const made = await f.make(requestId);
    const maintenance = openConnection(db.maintenanceUrl, 1);
    try { await maintenance.sql`analyze public_requests`; } finally { await maintenance.close(); }
    const [row] = await db.forGym(f.gymId, tx =>
      // eslint-disable-next-line database/system-tables -- Explain the gym-scoped production query under forced RLS.
      tx.execute(sql`explain (format json) ${requestLookup(tx, publicPrivatesReceived, requestId).getSQL()}`));
    const raw = row?.['QUERY PLAN'];
    const [{ Plan: plan }] = (typeof raw === 'string' ? JSON.parse(raw) : raw) as [{ Plan: PlanNode }];
    expect(nodes(plan).filter(node => node['Node Type'] === 'Seq Scan')).toEqual([]);
    expect(nodes(plan).map(node => node['Index Name'])).toContain('public_requests_lookup_idx');
    expect(await db.forGym(f.gymId, tx => requestLookup(tx, publicPrivatesReceived, requestId))).toEqual([{ id: made }]);
  });
});
