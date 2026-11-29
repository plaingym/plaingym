// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Test-only: `sql` reads pg_locks and the backend PID for the lock probes.
import { eq, sql } from 'drizzle-orm';
import { expect } from 'vitest';
// eslint-disable-next-line database/system-tables -- Test-only: fixtures set a gym's private lesson rules directly.
import { gyms, privateBookings, uuidv7, type Transaction } from '@plaingym/db';
import type { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { readPrivateLessonRules } from '../settings/private-lessons.js';
import { reservePrivateTime, type ReservePrivateTimeInput } from './reserve.js';

type Database = Pick<ReturnType<typeof useTestDatabase>, 'forGym'>;
type Window = { weekday: number; startMinute: number; endMinute: number };
type GymRules = Partial<Pick<typeof gyms.$inferInsert, 'privateLessonsEnabled' | 'privateStartStepMinutes' | 'privateMinNoticeHours'
  | 'privateBookingWindowDays' | 'privatePaymentMode' | 'privateCancelCutoffHours' | 'privateLateCancelKeeps'>>;

/** Waits until another transaction waits on a lock the transaction of backend `holder` holds. */
export async function waitForWaiter(database: Pick<ReturnType<typeof useTestDatabase>, 'system'>, holder: number) {
  await expect.poll(async () => {
    // eslint-disable-next-line database/system-tables -- Test-only inspection of the holder's transaction lock.
    const rows = await database.system.db.execute<{ waiting: boolean }>(sql`select exists (
      select 1 from pg_locks waiting join pg_locks held
        on held.locktype = waiting.locktype and held.transactionid = waiting.transactionid
      where held.pid = ${holder} and held.granted and not waiting.granted
    ) as waiting`);
    return rows[0]!.waiting;
  }, { timeout: 10_000, interval: 10 }).toBe(true);
}
/** The backend of the caller's transaction, for waitForWaiter. */
export async function backendPid(tx: Transaction) {
  // eslint-disable-next-line database/system-tables -- Identify this holder for the pg_locks probe.
  return (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!.pid;
}

/** A gym with private lessons on, one 60-minute lesson type, and one member; instructors are added per test. */
export async function privatesFixture(database: Database, options: { timezone?: string; durationMinutes?: number } & GymRules = {}) {
  const factory = createFactories(database), gymId = uuidv7();
  const { timezone = 'UTC', durationMinutes = 60, ...initial } = options;
  await factory('gyms', gymId, { timezone, privateLessonsEnabled: true, ...initial });
  const type = await factory('privateLessonTypes', gymId, { name: 'One-to-one', durationMinutes });
  const home = await factory('households', gymId), member = await factory('members', gymId, { householdId: home.id });
  async function instructor(name: string, windows: readonly Window[], amountCents = 8000) {
    const profile = await factory('staffProfiles', gymId, { displayName: name });
    const row = await factory('privateInstructors', gymId, { staffProfileId: profile.id });
    await factory('privateInstructorRates', gymId, { instructorId: row.id, lessonTypeId: type.id, amountCents });
    for (const window of windows) await factory('privateAvailabilityWindows', gymId, { instructorId: row.id, ...window });
    return { ...row, profile };
  }
  const setRules = (changes: GymRules) => database.forGym(gymId, tx => tx.update(gyms).set(changes).where(eq(gyms.id, gymId)));
  const rules = () => database.forGym(gymId, tx => readPrivateLessonRules(tx, gymId));
  const bookings = () => database.forGym(gymId, tx => tx.select().from(privateBookings));
  function reserve(input: Pick<ReservePrivateTimeInput, 'instructorId' | 'startsAt' | 'now'> & Partial<ReservePrivateTimeInput>) {
    return database.forGym(gymId, tx => reservePrivateTime(tx, { gymId, requestId: uuidv7(), lessonTypeId: type.id, memberId: member.id,
      householdId: home.id, payment: 'credit', bookedByKind: 'staff', bookedBy: null, ...input }));
  }
  return { gymId, factory, type, home, member, instructor, setRules, rules, bookings, reserve };
}
