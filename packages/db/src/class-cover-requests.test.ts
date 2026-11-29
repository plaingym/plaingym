// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from './id.js';
import { classCoverRequests } from './schema/index.js';
import { useTestDatabase } from './testing/database.js';
import { createFactories } from './testing/factories.js';

const db = useTestDatabase(), factory = createFactories(db), gymId = uuidv7();
const rejected = (code: string, constraint: string) => ({ cause: { code, constraint_name: constraint } });
let coach: string, other: string;
beforeAll(async () => {
  await factory('gyms', gymId);
  coach = (await factory('staffProfiles', gymId)).id;
  other = (await factory('staffProfiles', gymId)).id;
});
const session = async () => (await factory('classSessions', gymId, { coachId: coach })).id;
const insert = (values: Partial<typeof classCoverRequests.$inferInsert> & { sessionId: string }) =>
  db.forGym(gymId, tx => tx.insert(classCoverRequests).values({ gymId, requestedBy: coach, ...values }).returning());

describe('class cover request storage', () => {
  it('allows one open request per session', async () => {
    const sessionId = await session();
    await insert({ sessionId });
    await expect(insert({ sessionId })).rejects.toMatchObject(rejected('23505', 'class_cover_requests_open_key'));
  });
  it('ties the resolution time to every status but open and the covering coach to covered', async () => {
    const sessionId = await session(), now = new Date('2026-03-01T12:00:00Z');
    for (const values of [{ status: 'covered', resolvedAt: now }, { status: 'open', resolvedAt: now },
      { status: 'withdrawn', coveredBy: other, resolvedAt: now }, { status: 'withdrawn' }, { status: 'open', coveredBy: other }])
      await expect(insert({ sessionId, ...values }), JSON.stringify(values)).rejects.toMatchObject(rejected('23514', 'class_cover_requests_state_check'));
    await expect(insert({ sessionId, status: 'pending', resolvedAt: now })).rejects.toMatchObject(rejected('23514', 'class_cover_requests_status_check'));
  });
  it('keeps the note to 500 characters', async () => {
    await expect(insert({ sessionId: await session(), note: 'x'.repeat(501) }))
      .rejects.toMatchObject(rejected('23514', 'class_cover_requests_note_check'));
    const [row] = await insert({ sessionId: await session(), note: 'x'.repeat(500) });
    expect(row!.note).toHaveLength(500);
  });
  it('keeps covered and withdrawn requests beside an open one', async () => {
    const sessionId = await session(), now = new Date('2026-03-01T12:00:00Z');
    await insert({ sessionId, status: 'covered', coveredBy: other, resolvedAt: now });
    await insert({ sessionId, status: 'withdrawn', resolvedAt: now });
    await insert({ sessionId });
    const rows = await db.forGym(gymId, tx => tx.select({ status: classCoverRequests.status }).from(classCoverRequests)
      .where(eq(classCoverRequests.sessionId, sessionId)));
    expect(rows.map(row => row.status).sort()).toEqual(['covered', 'open', 'withdrawn']);
  });
  it('refers only to the same gym\'s session and staff profiles', async () => {
    const foreignGym = uuidv7(); await factory('gyms', foreignGym);
    const foreignCoach = (await factory('staffProfiles', foreignGym)).id;
    await expect(insert({ sessionId: await session(), requestedBy: foreignCoach }))
      .rejects.toMatchObject(rejected('23503', 'class_cover_requests_requested_by_fk'));
    await expect(insert({ sessionId: uuidv7() })).rejects.toMatchObject(rejected('23503', 'class_cover_requests_session_fk'));
  });
});
