// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, emailOutbox, memberRanks, members, staffProfiles } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createAttendanceQueries } from '../../areas/attendance/attendance.js';
import { createPromotionCriteria } from '../../areas/ranks/criteria.js';
import { createRanksService } from '../../areas/ranks/ranks.service.js';
import { matHarness } from './mat.fixture.test-helper.js';

const db = useTestDatabase();
const { fixture, counts } = matHarness(db);

// Two sandboxes and a rerun of the seed steps: the part of the mat checks that needs a second sandbox, kept apart from
// `mat.test.ts` so neither file passes a minute under full-suite load. The first sandbox is made in `beforeAll` to give
// it the longer hook timeout.
describe('demo mat seed retries', { timeout: 60_000 }, () => {
  let first: { f: ReturnType<typeof fixture>; sandbox: { gymId: string } };
  beforeAll(async () => {
    const f = fixture();
    first = { f, sandbox: await f.service.create() };
  }, 90_000);

  it('stays inside the sandbox gym, sends no email, writes no upload, and tolerates retries', async () => {
    // A second sandbox from the same service, as the first was created.
    const f = first.f, other = first.sandbox, before = await counts(other.gymId);
    const sandbox = await f.service.create();
    expect(await counts(other.gymId)).toEqual(before);
    const seeded = await counts(sandbox.gymId);
    expect(seeded.email_outbox).toBe(0);
    const photos = await db.forGym(sandbox.gymId, async (tx) => [...await tx.select({ key: members.photoKey }).from(members), ...await tx.select({ key: staffProfiles.photoKey }).from(staffProfiles)]);
    expect(photos.every((row) => row.key === null)).toBe(true);
    // Every audit names its own gym, and none of the other sandbox's rows moved.
    expect((await db.forGym(sandbox.gymId, (tx) => tx.select().from(auditEvents))).every((row) => row.gymId === sandbox.gymId)).toBe(true);

    // Rerunning the steps (as `gym-app seed` does) adds no duplicates, an hour later too.
    f.time.advance(60 * 60 * 1000);
    await f.seed({ gymId: sandbox.gymId, timezone: 'UTC', enabledModules: new Set() });
    const again = await counts(sandbox.gymId);
    for (const table of ['members', 'households', 'member_tags', 'member_tag_links', 'staff_profiles', 'class_templates', 'member_ranks', 'attendances'])
      expect(again[table], table).toBe(seeded[table]);
    expect(await db.forGym(sandbox.gymId, (tx) => tx.select().from(emailOutbox).where(eq(emailOutbox.gymId, sandbox.gymId)))).toEqual([]);
  });

  it('finishes an interrupted promotion history, and grades nobody again who was graded in an earlier program', async () => {
    const f = first.f, { gymId } = first.sandbox;
    const actor = { gymId, actor: { kind: 'system' as const } };
    const rerun = () => f.seed({ gymId, timezone: 'UTC', enabledModules: new Set() });
    const ranks = createRanksService({ scope: db.forGym, clock: f.time, criteria: createPromotionCriteria(createAttendanceQueries({ scope: db.forGym })) });
    const history = () => db.forGym(gymId, (tx) => tx.select().from(memberRanks));
    const grades = (rows: Awaited<ReturnType<typeof history>>) => rows.map((row) => `${row.memberId}:${row.programId}:${row.rankId}:${row.subRank}`).sort();
    const memberNamed = async (firstName: string) => (await db.forGym(gymId, (tx) => tx.select().from(members).where(eq(members.firstName, firstName))))[0]!.id;

    // As if the first run had stopped after one of a member's grades.
    const seeded = await history(), marcus = await memberNamed('Marcus');
    const [, ...unwritten] = seeded.filter((row) => row.memberId === marcus).sort((a, b) => a.promotedAt.getTime() - b.promotedAt.getTime());
    expect(unwritten.length).toBeGreaterThan(0);
    await db.forGym(gymId, async (tx) => { for (const row of unwritten) await tx.delete(memberRanks).where(eq(memberRanks.id, row.id)); });
    await rerun();
    expect(grades(await history())).toEqual(grades(seeded));

    // An earlier pack's programs hold the history; the pack's programs are new and hold none.
    const current = (await ranks.listPrograms(gymId, { limit: 100, offset: 0 })).data.filter((row) => ['BJJ', 'Kids BJJ'].includes(row.name));
    expect(current).toHaveLength(2);
    for (const program of current) {
      await ranks.updateProgram(actor, program.id, { revision: program.revision, name: `${program.name} earlier` });
      await ranks.createProgram(actor, { name: program.name, rankSystemId: program.rankSystemId, active: true });
    }
    const before = grades(await history());
    await rerun();
    expect(grades(await history())).toEqual(before);

    // Some earlier packs graded children on the adult ranks.
    const child = await memberNamed('Mateo'), adult = current.find((row) => row.name === 'BJJ')!;
    await db.forGym(gymId, (tx) => tx.delete(memberRanks).where(eq(memberRanks.memberId, child)));
    const [lowest] = (await ranks.listRanks(gymId, { limit: 100, offset: 0, rankSystemId: adult.rankSystemId! })).data;
    await ranks.promote(actor, { memberId: child, programId: adult.id, rankId: lowest!.id, rankSystemId: adult.rankSystemId!,
      subRank: 0, promotedAt: f.time.now().toISOString() });
    const graded = grades(await history());
    await rerun();
    expect(grades(await history())).toEqual(graded);
  });
});
