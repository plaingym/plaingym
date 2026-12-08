// SPDX-License-Identifier: AGPL-3.0-only
import { vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- Ages a test gym's catch-up marks with the database's own clock.
import { sql } from 'drizzle-orm';
import { auditCatchupMarks, type forGym } from '@plaingym/db';
import type { AuditCatchupStep } from '../../core/audit-catchup.js';
import { setLogSink } from '../../core/log.js';
import { appAuditCatchup } from './audit-catchup.steps.js';

/** Runs every step, as the 15-minute job does, whatever the age of the gym's marks. */
export async function runCatchup(scope: typeof forGym, gymId: string): Promise<void> {
  await ageMarks(scope, gymId);
  await appAuditCatchup(scope).run(gymId);
}
/** Leaves the gym as a second upgrade finds it: every step last ran an hour ago, before the audit rows written next. */
export async function oldMarks(scope: typeof forGym, gymId: string): Promise<void> {
  await runCatchup(scope, gymId);
  await ageMarks(scope, gymId);
}
async function ageMarks(scope: typeof forGym, gymId: string): Promise<void> {
  await scope(gymId, tx => tx.update(auditCatchupMarks).set({ readCreatedAt: sql`now() - interval '1 hour'` }));
}
/** Runs `work` while the step fails, without its log lines, and checks that the step was tried. */
export async function withFailingStep<T>(step: AuditCatchupStep, work: () => Promise<T>): Promise<T> {
  const failing = vi.spyOn(step, 'apply').mockRejectedValue(new Error('step failed')), previous = setLogSink(() => undefined);
  try {
    const result = await work();
    if (!failing.mock.calls.length) throw new Error('The catch-up step was never tried');
    return result;
  } finally { failing.mockRestore(); setLogSink(previous); }
}
