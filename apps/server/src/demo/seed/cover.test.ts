// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { auditEvents, classCoverRequests, classSessions, gyms, staffProfiles, staffRoles } from '@plaingym/db';
import { TestClock } from '../../core/clock.js';
import { createCoachingReportService } from '../../areas/reports/coaching.js';
import { createScheduleService } from '../../areas/schedule/schedule.js';
import { useUnconfiguredSandbox } from './portal.fixture.test-helper.js';
import { coverSeed, coverSeeded } from './cover.js';
import { demoCovers } from './flavours/bjj.js';

const { db } = useUnconfiguredSandbox();
// The sandbox's seed clock (`portalFixture`).
const seededAt = new TestClock('2026-10-26T12:00:00Z');
const snapshot = (gymId: string) => db.forGym(gymId, async tx => ({
  requests: await tx.select({ id: classCoverRequests.id, status: classCoverRequests.status, note: classCoverRequests.note,
    requestedBy: classCoverRequests.requestedBy, coveredBy: classCoverRequests.coveredBy, sessionId: classCoverRequests.sessionId,
    name: classSessions.name, startsAt: classSessions.startsAt, coachId: classSessions.coachId })
    .from(classCoverRequests).innerJoin(classSessions, eq(classSessions.id, classCoverRequests.sessionId)).orderBy(asc(classSessions.startsAt)),
  profiles: new Map((await tx.select({ id: staffProfiles.id, name: staffProfiles.displayName }).from(staffProfiles)).map(row => [row.id, row.name])),
  audits: await tx.select().from(auditEvents).where(eq(auditEvents.action, coverSeeded)),
  timezone: (await tx.select({ timezone: gyms.timezone }).from(gyms))[0]!.timezone,
}));

describe('demo cover seed', () => {
  it('leaves three past classes covered (taken twice, swapped once) and three upcoming requests, two still open', async () => {
    const gymId = db.seeded.gymId, { requests, profiles, audits } = await snapshot(gymId), name = (id: string | null) => id && profiles.get(id);
    expect(audits).toHaveLength(1);
    const sorted = (rows: unknown[][]) => rows.map(row => JSON.stringify(row)).sort();
    expect(sorted(requests.map(row => [row.name, name(row.requestedBy), row.status, name(row.coveredBy), name(row.coachId), row.note,
      row.startsAt < seededAt.now()]))).toEqual(sorted(demoCovers.map(cover => [cover.name, cover.coach, cover.taken || cover.swapped ? 'covered' : 'open',
      cover.taken ?? cover.swapped ?? null, cover.taken ?? cover.swapped ?? cover.coach, cover.note, cover.past])));
  });

  it('shows the open requests on the schedule and counts the past covers in the coaching report', async () => {
    const gymId = db.seeded.gymId, { requests, timezone } = await snapshot(gymId);
    const schedule = createScheduleService({ scope: db.forGym, clock: seededAt });
    const open = requests.filter(row => row.status === 'open');
    for (const row of open) expect((await schedule.getSession(gymId, row.sessionId)).coverRequest?.id).toBe(row.id);
    const [owner] = await db.forGym(gymId, tx => tx.select({ userId: staffRoles.userId }).from(staffRoles).where(eq(staffRoles.role, 'owner')));
    const report = await createCoachingReportService({ scope: db.forGym }).get({ gymId, timezone, clock: seededAt,
      staff: { userId: owner!.userId, roles: ['owner'] } }, { from: '2026-09', to: '2026-10' });
    expect(report.data.buckets.reduce((sum, bucket) => sum + bucket.totals.covered, 0)).toBe(3);
    expect(report.data.buckets.reduce((sum, bucket) => sum + bucket.totals.taught, 0)).toBeGreaterThan(20);
  });

  it('changes nothing when run again', async () => {
    const gymId = db.seeded.gymId, before = await snapshot(gymId);
    await coverSeed({ scope: db.forGym, clock: new TestClock('2026-10-27T12:00:00Z') })
      .run({ gymId, timezone: before.timezone, enabledModules: new Set(['privates']) });
    expect(await snapshot(gymId)).toEqual(before);
  });
});
