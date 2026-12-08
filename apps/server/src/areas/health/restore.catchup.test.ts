// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, gymRestores, uuidv7, writeAudit } from '@plaingym/db';
import { createAuditCatchup } from '../../core/audit-catchup.js';
import { configureChargeRunner, createRunnerJobs } from '../billing/runner/runner.jobs.js';
import { useRunnerFixture, type Fixture } from '../billing/runner/runner.fixture.test-helper.js';
import { createGoLiveService } from '../settings/go-live.js';
import { restoresCatchup } from './restore.catchup.js';

const { db, fixture } = useRunnerFixture();
const catchup = createAuditCatchup({ steps: () => [restoresCatchup], scope: db.forGym });
const caughtUp = (gymId: string) => catchup.run(gymId);

/** A `restore.completed` audit row, with the record the running release writes beside it unless `record` is false. */
async function restored(gymId: string, occurredAt: Date, record: boolean) {
  const id = uuidv7();
  await db.forGym(gymId, async tx => {
    await tx.insert(auditEvents).values({ id, gymId, actorKind: 'system', action: 'restore.completed', targetType: 'gym', targetId: gymId,
      occurredAt, createdAt: new Date(Date.now() - 3600_000) });
    if (record) await tx.insert(gymRestores).values({ id, gymId, restoreAuditId: id, completedAt: occurredAt });
  });
  return id;
}
const records = (gymId: string) => db.forGym(gymId, tx => tx.select().from(gymRestores).orderBy(gymRestores.id));
const age = (gymId: string) => db.forGym(gymId, tx => tx.update(auditCatchupMarks)
  .set({ readCreatedAt: sql`now() - make_interval(mins => 2)` }).where(eq(auditCatchupMarks.step, restoresCatchup.key)));

describe('restores an older release recorded only as audit rows', () => {
  it('gets each one a record with the audit row\'s ID and time, and leaves the others as they were', async () => {
    const f = await fixture({ enabled: false }), other = await fixture({ enabled: false });
    const old = new Date('2028-02-01T12:00:00Z'), recent = new Date('2028-02-20T12:00:00Z');
    const bare = await restored(f.gymId, old, false), kept = await restored(f.gymId, recent, true), foreign = await restored(other.gymId, old, false);
    const before = (await records(f.gymId)).find(row => row.id === kept)!;
    await caughtUp(f.gymId);
    const rows = await records(f.gymId);
    expect(rows.map(row => row.id).sort()).toEqual([bare, kept].sort());
    expect(rows.find(row => row.id === bare)).toMatchObject({ restoreAuditId: bare, completedAt: old, createdAt: old });
    expect(rows.find(row => row.id === kept)).toEqual(before);
    expect(await records(other.gymId)).toEqual([]);
    expect(foreign).toBeTruthy();

    // A second run adds nothing, and a restore the running release records meanwhile keeps its one record.
    await age(f.gymId);
    const later = await restored(f.gymId, new Date('2028-02-25T12:00:00Z'), true);
    await caughtUp(f.gymId);
    expect((await records(f.gymId)).map(row => row.id).sort()).toEqual([bare, kept, later].sort());
  });

  describe('the billing restore check', () => {
    async function olderRestore(): Promise<{ f: Fixture; restoreId: string; snapshotAt: Date }> {
      const f = await fixture({ enabled: false });
      const snapshotAt = new Date(f.clock.now().getTime() - 60_000), restoreId = await restored(f.gymId, f.clock.now(), false);
      return { f, restoreId, snapshotAt };
    }
    it('runs for the restore job instead of answering superseded', async () => {
      const { f, restoreId, snapshotAt } = await olderRestore();
      const job = createRunnerJobs(() => f.runner, f.settings, async (_gymId, run) => run(), async gymId => caughtUp(gymId))
        .find(item => item.id === 'billing.runner.restore')!;
      expect(await f.runner.postRestore(f.gymId, snapshotAt, restoreId)).toMatchObject({ superseded: true, inspected: 0 });
      await job.handler({ snapshotAt: snapshotAt.toISOString(), restoreId }, { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
      const checked = await f.read();
      expect(checked.audits.filter(row => row.action === 'billing.runner.restore_check_started')).toMatchObject([{ targetId: restoreId }]);
      expect((await records(f.gymId)).map(row => row.restoreAuditId)).toEqual([restoreId]);
    });
    it('runs for the go-live rerun, too, which answers unavailable and records nothing until the step is done', async () => {
      const { f, restoreId, snapshotAt } = await olderRestore();
      await db.forGym(f.gymId, tx => writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: 'billing.runner.restore_requested',
        targetType: 'restore', targetId: restoreId, after: { snapshotAt: snapshotAt.toISOString() }, occurredAt: f.clock.now() }));
      configureChargeRunner(f.runner);
      // Cut short: the first call stops waiting before the step is done.
      const behind = vi.fn(async (gymId: string): Promise<readonly string[]> => { await caughtUp(gymId); return ['refunds']; })
        .mockResolvedValueOnce(['restores', 'refunds']);
      const goLive = createGoLiveService({ scope: db.forGym, clock: f.clock, smtpConfigured: async () => true,
        restoreCheckLease: async (_gymId, run) => run(), caughtUp: behind });
      const { revision } = await goLive.checklist(f.gymId), before = (await f.read()).audits;
      const rerun = () => goLive.rerunReconciliation({ gymId: f.gymId, actor: { kind: 'system' } }, { revision, restoreId });
      await expect(rerun()).rejects.toMatchObject({ code: 'unavailable', details: { restoreId: ['catchup_failed'] } });
      expect((await f.read()).audits).toEqual(before);
      expect((await rerun()).restoreReconciliation).toMatchObject({ restoreId, unresolved: 0 });
      expect((await f.read()).audits.filter(row => row.action === 'billing.runner.restore_check_started')).toMatchObject([{ targetId: restoreId }]);
    });
  });
});
