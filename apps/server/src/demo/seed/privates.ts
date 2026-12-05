// SPDX-License-Identifier: AGPL-3.0-only
import { eq, inArray } from 'drizzle-orm';
import {
  auditEvents, forGym, gyms, privateAvailabilityWindows, privateInstructorRates, privateInstructors, privateLessonTypes, staffProfiles,
  uuidv7, writeAudit,
} from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../core/clock.js';
import { flavourOf } from './flavours/index.js';
import type { SeedStep } from './index.js';

export const privatesSeeded = 'demo.privates_seeded';
/** Two sample coaches teach privates on weekdays (weekday 1 is Monday; minutes from local midnight). */
export const demoInstructors = [
  { displayName: 'Ana Ribeiro', prices: [5000, 9000], window: { startMinute: 10 * 60, endMinute: 14 * 60 } },
  { displayName: 'Sam Okafor', prices: [4000, 7000], window: { startMinute: 13 * 60, endMinute: 17 * 60 } },
] as const;
/** The flavour describes each (its `privateLessons`, in this order). */
export const demoLessonTypes = [
  { name: 'Private lesson, 30 minutes', durationMinutes: 30 }, { name: 'Private lesson, 1 hour', durationMinutes: 60 },
] as const;

/**
 * Turns private lessons on for the sample gym and adds two lesson types, with the flavour's descriptions, and two
 * instructors with their prices and weekday availability, written directly in one transaction. A retry after it
 * committed changes nothing.
 */
export function privatesSeed(options: { scope?: typeof forGym; clock?: Clock } = {}): SeedStep {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return { id: 'privates', kind: 'flavour', async run(context) {
    const descriptions = flavourOf(context).privateLessons;
    await scope(context.gymId, async tx => {
      const [gym] = await tx.select({ currency: gyms.currency, revision: gyms.revision }).from(gyms).where(eq(gyms.id, context.gymId)).for('update');
      if (!gym) throw new Error('Demo gym not found');
      const [seeded] = await tx.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.action, privatesSeeded)).limit(1);
      if (seeded) return;
      const names = demoInstructors.map(row => row.displayName);
      const profiles = new Map((await tx.select({ id: staffProfiles.id, displayName: staffProfiles.displayName }).from(staffProfiles)
        .where(inArray(staffProfiles.displayName, names))).map(row => [row.displayName, row.id]));
      if (profiles.size !== names.length) throw new Error('Demo privates need the sample coaches');
      const now = clock.now();
      const types = demoLessonTypes.map((type, index) => ({ ...type, description: descriptions[index]!, id: uuidv7(now.getTime()), gymId: context.gymId,
        currency: gym.currency, createdAt: now }));
      await tx.insert(privateLessonTypes).values(types);
      for (const instructor of demoInstructors) {
        const id = uuidv7(now.getTime());
        await tx.insert(privateInstructors).values({ id, gymId: context.gymId, staffProfileId: profiles.get(instructor.displayName)!, createdAt: now });
        await tx.insert(privateInstructorRates).values(types.map((type, index) => ({ id: uuidv7(now.getTime()), gymId: context.gymId,
          lessonTypeId: type.id, instructorId: id, amountCents: instructor.prices[index]!, createdAt: now })));
        await tx.insert(privateAvailabilityWindows).values([1, 2, 3, 4, 5].map(weekday => ({ id: uuidv7(now.getTime()), gymId: context.gymId,
          instructorId: id, weekday, ...instructor.window, createdAt: now })));
      }
      await tx.update(gyms).set({ privateLessonsEnabled: true, revision: gym.revision + 1, updatedAt: now }).where(eq(gyms.id, context.gymId));
      await writeAudit(tx, { gymId: context.gymId, actorKind: 'system', action: privatesSeeded, targetType: 'gym', targetId: context.gymId,
        after: { privateLessonsEnabled: true, lessonTypes: types.length, instructors: demoInstructors.length }, occurredAt: now });
    });
  } };
}
