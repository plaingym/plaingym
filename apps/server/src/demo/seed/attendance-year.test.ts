// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { and, eq, gt } from 'drizzle-orm';
import { attendances, gyms, members } from '@plaingym/db';
import { createAttendanceService } from '../../areas/attendance/attendance.js';
import { createMembersService } from '../../areas/members/members.js';
import { TestClock } from '../../core/clock.js';
import { attendanceYearSeed } from './attendance-year.js';
import { matProfiles } from './mat.js';
import { demoHouseholds, findDemoMembers, memberKey } from './members.js';
import { studentRows, useUnconfiguredSandbox } from './portal.fixture.test-helper.js';

// One sandbox with every step, that each test starts from in its own copy.
const { db } = useUnconfiguredSandbox();
// The sandbox's seed clock (`portalFixture`).
const clock = new TestClock('2026-10-26T12:00:00Z');
const timezoneOf = (gymId: string) => db.forGym(gymId, async tx => (await tx.select({ timezone: gyms.timezone }).from(gyms))[0]!.timezone);
async function activityOf(gymId: string, memberId: string) {
  return createAttendanceService({ scope: db.forGym, clock }).activity(gymId, { memberId }, await timezoneOf(gymId));
}
const older = (gymId: string) => db.forGym(gymId, tx => tx.select().from(attendances).where(eq(attendances.source, 'import')).orderBy(attendances.id));
const months = (days: readonly { date: string }[]) => new Set(days.map(day => day.date.slice(0, 7)));

describe('demo attendance year seed', () => {
  it('fills the last twelve months of the one-click student and the members who joined before them', async () => {
    const { gymId } = db.seeded, student = (await studentRows(db, gymId)).member;
    const own = await activityOf(gymId, student.id);
    expect(own).toMatchObject({ from: '2025-10-27', to: '2026-10-26' });
    // October to October: thirteen calendar months, every one with visits.
    expect(months(own.days).size).toBeGreaterThanOrEqual(12);
    expect(own.total).toBeGreaterThan(90);
    expect(own.streakWeeks).toBeGreaterThan(1);
    const found = await findDemoMembers(createMembersService({ scope: db.forGym, clock }), gymId);
    const longStanding = demoHouseholds.flatMap(home => home.members).filter(member => member.joinedDaysAgo > 365 && matProfiles[memberKey(member)]?.perWeek);
    expect(longStanding.length).toBeGreaterThan(3);
    for (const member of longStanding)
      expect(months((await activityOf(gymId, found.get(memberKey(member))!.id)).days).size, memberKey(member)).toBeGreaterThanOrEqual(11);
  });

  it("records them as an earlier system's visits: in no class or program, and none before the member joined or after now", async () => {
    const { gymId } = db.seeded, rows = await older(gymId), student = (await studentRows(db, gymId)).member;
    expect(rows.length).toBeGreaterThan(500);
    for (const row of rows) expect(row).toMatchObject({ sessionId: null, programId: null });
    const joined = new Map((await db.forGym(gymId, tx => tx.select().from(members))).map(row => [row.id, row.createdAt]));
    // The student's account is as new as the sandbox.
    expect(rows.filter(row => row.memberId !== student.id && row.occurredAt < joined.get(row.memberId)!)).toEqual([]);
    expect(rows.filter(row => row.occurredAt >= clock.now())).toEqual([]);
  });

  it('adds nothing when run again, and only what is missing after an interrupted run', async () => {
    const { gymId } = db.seeded, before = await older(gymId), student = (await studentRows(db, gymId)).member;
    const seed = async () => attendanceYearSeed({ scope: db.forGym, clock }).run({ gymId, timezone: await timezoneOf(gymId), enabledModules: new Set() });
    await seed();
    expect(await older(gymId)).toEqual(before);
    await db.forGym(gymId, tx => tx.delete(attendances).where(and(eq(attendances.memberId, student.id), eq(attendances.source, 'import'),
      gt(attendances.occurredAt, new Date('2026-06-01T00:00:00Z')))));
    expect((await older(gymId)).length).toBeLessThan(before.length);
    await seed();
    const times = (rows: typeof before) => rows.map(row => `${row.memberId} ${row.occurredAt.toISOString()}`).sort();
    expect(times(await older(gymId))).toEqual(times(before));
  });
});
