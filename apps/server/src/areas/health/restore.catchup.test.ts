// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, gymRestores, gyms, uuidv7, writeAudit } from '@plaingym/db';
import { createAuditCatchup, type AuditCatchupStep } from '../../core/audit-catchup.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { createChargeRunner } from '../billing/runner/index.js';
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
    async function olderRestore(record = false): Promise<{ f: Fixture; restoreId: string; snapshotAt: Date }> {
      const f = await fixture({ enabled: false });
      const snapshotAt = new Date(f.clock.now().getTime() - 60_000), restoreId = await restored(f.gymId, f.clock.now(), record);
      return { f, restoreId, snapshotAt };
    }
    const restoreJob = (f: Fixture, engine: typeof catchup, runner = f.runner) => createRunnerJobs(() => runner, f.settings,
      async (_gymId, run) => run(), gymId => engine.ensureCaughtUp(gymId)).find(item => item.id === 'billing.runner.restore')!;
    const startedChecks = async (f: Fixture) => (await f.read()).audits.filter(row => row.action === 'billing.runner.restore_check_started');
    /** A catch-up whose `restores` step always fails. */
    const stuck = () => createAuditCatchup({ scope: db.forGym,
      steps: () => [{ ...restoresCatchup, async apply() { throw new Error('restores step failed'); } }] });

    /** The restore job queued for one restore, with what each of its attempts did. */
    async function queued(f: Fixture, job: ReturnType<typeof restoreJob>, restoreId: string, snapshotAt: Date) {
      const queue = new FakeJobs(f.clock), runs: string[] = [];
      queue.handle(job.id, async (payload, context) => {
        try { await job.handler(payload, context); runs.push(`${context.attempt} done`); }
        catch (error) { runs.push(`${context.attempt} ${(error as Error).message}`); throw error; }
      });
      await queue.enqueue(job.id, { snapshotAt: snapshotAt.toISOString(), restoreId }, { gymId: f.gymId, timezone: 'UTC' });
      /** Runs the job `seconds` later, when the queue has it due. */
      const after = async (seconds: number) => { f.clock.advance(seconds * 1000); expect(await queue.runNext()).toBe(true); };
      return { queue, runs, after };
    }
    const unfinished = 'The restores catch-up is unfinished; the retry runs the check';

    /** The restore job in a queue, over a `restores` step that fails once. The engine's failure wait follows the clock. */
    async function failingOnce() {
      const { f, restoreId, snapshotAt } = await olderRestore();
      let failed = false;
      const step: AuditCatchupStep = { ...restoresCatchup, async apply(tx, gymId, rows) {
        if (!failed) { failed = true; throw new Error('restores step failed'); }
        await restoresCatchup.apply(tx, gymId, rows);
      } };
      const engine = createAuditCatchup({ steps: () => [step], scope: db.forGym, now: () => f.clock.now().getTime() });
      return { f, restoreId, snapshotAt, engine, ...await queued(f, restoreJob(f, engine), restoreId, snapshotAt) };
    }

    it('fails the restore job\'s first attempt while the restores step is unfinished, and the retry runs the check', async () => {
      const { f, restoreId, queue, runs, after } = await failingOnce();
      await after(0);
      expect(runs).toEqual([`1 ${unfinished}`]);
      expect(await startedChecks(f)).toEqual([]);
      // The queue's retry comes while the catch-up still leaves the failed step alone, so the check can't depend on it.
      await after(1);
      expect(await records(f.gymId)).toEqual([]);
      expect(runs).toEqual([`1 ${unfinished}`, '2 done']);
      expect(await startedChecks(f)).toMatchObject([{ targetId: restoreId }]);
      expect(queue.jobs).toMatchObject([{ status: 'completed' }]);
    });

    it('leaves a check cleared between the two attempts', async () => {
      const { f, restoreId, snapshotAt, engine, runs, after } = await failingOnce();
      await after(0);
      await engine.run(f.gymId);
      expect(await f.runner.postRestore(f.gymId, snapshotAt, restoreId)).toMatchObject({ readyForOwnerReview: true });
      await after(1);
      expect(runs).toEqual([`1 ${unfinished}`, '2 done']);
      expect(await startedChecks(f)).toHaveLength(1);
    });

    it('runs on the first attempt when the restore has its record, and keeps three tries', async () => {
      const { f, restoreId, snapshotAt } = await olderRestore(true);
      const list = vi.spyOn(f.provider, 'listChangesSince').mockRejectedValueOnce(new Error('Stripe is unreachable'))
        .mockRejectedValueOnce(new Error('Stripe is unreachable'));
      const { queue, runs, after } = await queued(f, restoreJob(f, stuck()), restoreId, snapshotAt);
      await after(0);
      expect(runs).toEqual(['1 Stripe is unreachable']);
      expect(await startedChecks(f)).toMatchObject([{ targetId: restoreId }]);
      await after(1);
      await after(2);
      expect(runs).toEqual(['1 Stripe is unreachable', '2 Stripe is unreachable', '3 done']);
      expect(list).toHaveBeenCalledTimes(3);
      expect(await startedChecks(f)).toHaveLength(3);
      expect(queue.jobs).toMatchObject([{ status: 'completed' }]);
    });

    it('leaves a restore unchecked when a newer one still has no record', async () => {
      const { f, restoreId, snapshotAt } = await olderRestore(true);
      await restored(f.gymId, f.clock.now(), false);
      await restoreJob(f, stuck()).handler({ snapshotAt: snapshotAt.toISOString(), restoreId },
        { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
      expect(await startedChecks(f)).toEqual([]);
    });

    it.each([['with', true], ['without', false]])(
      'leaves an unresolved result and billing paused when the Stripe settings can\'t be read, for a restore %s its record',
      async (_label, record) => {
        const { f, restoreId, snapshotAt } = await olderRestore(record);
        await db.forGym(f.gymId, async tx => {
          await tx.update(gyms).set({ stripeConfig: 'opaque-encrypted-configuration' }).where(eq(gyms.id, f.gymId));
          await writeAudit(tx, { gymId: f.gymId, actorKind: 'system', action: 'billing.runner.restore_requested',
            targetType: 'restore', targetId: restoreId, after: { snapshotAt: snapshotAt.toISOString() }, occurredAt: f.clock.now() });
        });
        const runner = createChargeRunner({ ...f.serviceOptions, transitions: f.transitions,
          async payments(): Promise<never> { throw new Error('Stripe settings are unreadable'); } });
        const { queue, runs, after } = await queued(f, restoreJob(f, stuck(), runner), restoreId, snapshotAt);
        await after(0);
        await after(1);
        await after(2);
        const unreadable = (attempt: number) => `${attempt} Stripe settings are unreadable`;
        expect(runs).toEqual([record ? unreadable(1) : `1 ${unfinished}`, unreadable(2), unreadable(3)]);
        expect(queue.jobs).toMatchObject([{ status: 'failed' }]);
        const goLive = createGoLiveService({ scope: db.forGym, clock: f.clock, smtpConfigured: async () => true,
          paymentsConfigured: async () => true });
        const checklist = await goLive.checklist(f.gymId);
        expect(checklist.restoreReconciliation).toMatchObject({ restoreId, inspected: 0, unresolved: 1 });
        expect(checklist.billingEnabled).toBe(false);
        await expect(goLive.update({ gymId: f.gymId, actor: { kind: 'system' } }, { revision: checklist.revision, billingEnabled: true }))
          .rejects.toMatchObject({ details: { billingEnabled: ['reconciliation_needed'] } });
      });

    it('runs a busy check\'s follow-up at once while the restores step is unfinished', async () => {
      const { f, restoreId, snapshotAt } = await olderRestore();
      await restoreJob(f, stuck()).handler({ snapshotAt: snapshotAt.toISOString(), restoreId, after: uuidv7() },
        { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
      expect(await records(f.gymId)).toEqual([]);
      expect(await startedChecks(f)).toMatchObject([{ targetId: restoreId }]);
    });

    it('runs at once when another step fails', async () => {
      const { f, restoreId, snapshotAt } = await olderRestore();
      const other: AuditCatchupStep = { key: 'refunds', actions: ['restore.completed'], async apply() { throw new Error('refunds step failed'); } };
      const engine = createAuditCatchup({ steps: () => [restoresCatchup, other], scope: db.forGym });
      await restoreJob(f, engine).handler({ snapshotAt: snapshotAt.toISOString(), restoreId },
        { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
      expect(await startedChecks(f)).toMatchObject([{ targetId: restoreId }]);
    });

    it('runs for the restore job instead of answering superseded', async () => {
      const { f, restoreId, snapshotAt } = await olderRestore();
      const job = restoreJob(f, catchup);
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
