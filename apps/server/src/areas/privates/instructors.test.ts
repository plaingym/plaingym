// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, privateInstructors, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { createPrivateInstructorService, instructorCreated, instructorUpdated } from './instructors.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-11-10T12:00:00Z');
async function fixture() {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const user = await factory('authUser', gymId), profile = await factory('staffProfiles', gymId, { displayName: 'Jordan' });
  const context = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  return { gymId, profile, context, service: createPrivateInstructorService({ scope: db.forGym, clock }) };
}

describe('private instructors', () => {
  it('marks a staff profile, unmarks and marks it again, keeping one row and auditing each change', async () => {
    const f = await fixture();
    const marked = await f.service.set(f.context, f.profile.id, { active: true });
    expect(marked).toEqual({ id: marked.id, staffProfileId: f.profile.id, displayName: 'Jordan', active: true, revision: 1 });
    const unmarked = await f.service.set(f.context, f.profile.id, { active: false, revision: 1 });
    expect(unmarked).toEqual({ ...marked, active: false, revision: 2 });
    const again = await f.service.set(f.context, f.profile.id, { active: true, revision: 2 });
    expect(again).toMatchObject({ id: marked.id, active: true, revision: 3 });
    expect(await db.forGym(f.gymId, tx => tx.select().from(privateInstructors))).toHaveLength(1);
    expect((await f.service.list(f.gymId, {}))).toEqual({ data: [again], pagination: { limit: 50, offset: 0, total: 1 } });
    const events = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.targetId, marked.id)));
    expect(events.map(event => event.action)).toEqual([instructorCreated, instructorUpdated, instructorUpdated]);
    expect(events[0]).toMatchObject({ actorUserId: f.context.actor.userId, targetType: 'private_instructor', before: null, after: marked });
    expect(events[1]).toMatchObject({ before: marked, after: unmarked });
  });

  it('answers conflict for a stale or missing revision and for a revision before the first mark', async () => {
    const f = await fixture();
    await expect(f.service.set(f.context, f.profile.id, { active: true, revision: 1 })).rejects.toMatchObject({ name: 'RevisionConflictError' });
    await f.service.set(f.context, f.profile.id, { active: true });
    await expect(f.service.set(f.context, f.profile.id, { active: false })).rejects.toMatchObject({ name: 'RevisionConflictError' });
    await expect(f.service.set(f.context, f.profile.id, { active: false, revision: 7 })).rejects.toMatchObject({ name: 'RevisionConflictError' });
    expect((await f.service.list(f.gymId, {})).data).toMatchObject([{ active: true, revision: 1 }]);
  });

  it('two first marks at once create one row; the other answers conflict', async () => {
    const f = await fixture();
    const results = await Promise.allSettled([f.service.set(f.context, f.profile.id, { active: true }), f.service.set(f.context, f.profile.id, { active: true })]);
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { name: 'RevisionConflictError' } });
    expect(await db.forGym(f.gymId, tx => tx.select().from(privateInstructors))).toHaveLength(1);
  });

  it('never marks or lists another gym\'s staff profile', async () => {
    const f = await fixture(), other = await fixture();
    await other.service.set(other.context, other.profile.id, { active: true });
    await expect(f.service.set(f.context, other.profile.id, { active: true })).rejects.toMatchObject({ code: 'not_found' });
    expect((await f.service.list(f.gymId, {})).data).toEqual([]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(privateInstructors))).toEqual([]);
  });
});
