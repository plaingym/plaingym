// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { auditEvents, privateAvailabilityWindows, privateInstructorRates, privateInstructors, privateLessonTypes, staffProfiles } from '@plaingym/db';
import { TestClock } from '../../core/clock.js';
import { readPrivateLessonRules } from '../../areas/settings/private-lessons.js';
import { listOpenTimes } from '../../areas/privates/open-times.js';
import { useUnconfiguredSandbox } from './portal.fixture.test-helper.js';
import { demoInstructors, demoLessonTypes, privatesSeed, privatesSeeded } from './privates.js';

const { db } = useUnconfiguredSandbox();
const snapshot = (gymId: string) => db.forGym(gymId, async tx => ({
  types: await tx.select().from(privateLessonTypes).orderBy(asc(privateLessonTypes.durationMinutes)),
  instructors: await tx.select({ id: privateInstructors.id, active: privateInstructors.active, name: staffProfiles.displayName })
    .from(privateInstructors).innerJoin(staffProfiles, eq(staffProfiles.id, privateInstructors.staffProfileId)).orderBy(asc(staffProfiles.displayName)),
  rates: await tx.select().from(privateInstructorRates),
  windows: await tx.select().from(privateAvailabilityWindows),
  rules: await readPrivateLessonRules(tx, gymId),
  audits: await tx.select().from(auditEvents).where(eq(auditEvents.action, privatesSeeded)),
}));

describe('demo private lessons seed', () => {
  it('turns private lessons on with two lesson types, two priced instructors and weekday windows', async () => {
    const gymId = db.seeded.gymId, seeded = await snapshot(gymId);
    expect(seeded.rules.enabled).toBe(true);
    expect(seeded.types.map(type => [type.name, type.durationMinutes, type.active])).toEqual(demoLessonTypes.map(type => [type.name, type.durationMinutes, true]));
    expect(seeded.instructors.map(row => [row.name, row.active])).toEqual(demoInstructors.map(row => [row.displayName, true]));
    expect(seeded.rates).toHaveLength(4);
    for (const [index, instructor] of seeded.instructors.entries())
      for (const [typeIndex, type] of seeded.types.entries())
        expect(seeded.rates.find(rate => rate.instructorId === instructor.id && rate.lessonTypeId === type.id)?.amountCents)
          .toBe(demoInstructors[index]!.prices[typeIndex]);
    expect(seeded.windows).toHaveLength(10);
    expect(new Set(seeded.windows.map(row => row.weekday))).toEqual(new Set([1, 2, 3, 4, 5]));
    expect(seeded.audits).toHaveLength(1);
  });

  it('offers open times on the demo gym for both lesson types', async () => {
    const gymId = db.seeded.gymId, { types, rules, instructors } = await snapshot(gymId);
    // Monday noon in the sandbox's week: the notice and the booking window apply.
    const now = new Date('2026-10-26T12:00:00Z');
    for (const type of types) {
      const open = await db.forGym(gymId, tx => listOpenTimes(tx, { gymId, lessonTypeId: type.id, from: '2026-10-27', to: '2026-11-02', now, rules }));
      expect(open.length, type.name).toBeGreaterThan(0);
      expect(new Set(open.flatMap(start => start.instructors.map(row => row.instructorId)))).toEqual(new Set(instructors.map(row => row.id)));
    }
  });

  it('changes nothing when run again', async () => {
    const gymId = db.seeded.gymId, before = await snapshot(gymId);
    await privatesSeed({ scope: db.forGym, clock: new TestClock('2026-10-27T12:00:00Z') })
      .run({ gymId, timezone: before.rules.timezone, enabledModules: new Set(['privates']) });
    expect(await snapshot(gymId)).toEqual(before);
  });
});
