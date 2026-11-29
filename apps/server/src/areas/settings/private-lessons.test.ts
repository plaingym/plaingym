// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { gyms, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createGymSettingsAccessor } from './settings.js';
import { readPrivateLessonRules } from './private-lessons.js';

const database = useTestDatabase(), factory = createFactories(database);

it('reads the private lesson defaults, then each stored rule, from the gym row in the caller\'s transaction', async () => {
  const gymId = uuidv7(); await factory('gyms', gymId, { timezone: 'America/Chicago', billingEnabled: true });
  const read = () => database.forGym(gymId, tx => readPrivateLessonRules(tx, gymId));
  expect(await read()).toEqual({ enabled: false, audience: 'anyone', paymentMode: 'online', waiversRequired: true, lateCancelKeeps: true,
    windowDays: 30, minNoticeHours: 12, cutoffHours: 24, stepMinutes: 30, timezone: 'America/Chicago', billingEnabled: true });
  const settings = createGymSettingsAccessor({ scope: database.forGym });
  expect((await settings.get(gymId)).privateLessonsEnabled).toBe(false);
  await database.forGym(gymId, tx => tx.update(gyms).set({ privateLessonsEnabled: true, privateBookingAudience: 'members',
    privatePaymentMode: 'online_or_gym', privateWaiversRequired: false, privateLateCancelKeeps: false, privateBookingWindowDays: 60,
    privateMinNoticeHours: 0, privateCancelCutoffHours: 2, privateStartStepMinutes: 15 }).where(eq(gyms.id, gymId)));
  expect(await read()).toEqual({ enabled: true, audience: 'members', paymentMode: 'online_or_gym', waiversRequired: false, lateCancelKeeps: false,
    windowDays: 60, minNoticeHours: 0, cutoffHours: 2, stepMinutes: 15, timezone: 'America/Chicago', billingEnabled: true });
  expect((await settings.get(gymId)).privateLessonsEnabled).toBe(true);
  const other = uuidv7(); await factory('gyms', other);
  await expect(database.forGym(other, tx => readPrivateLessonRules(tx, gymId))).rejects.toMatchObject({ code: 'not_found' });
});
