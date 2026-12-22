// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { jobs as jobRows, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { runInTransaction } from '@plaingym/shared/transaction';
import { FakeJobs, PostgresJobs } from './index.js';

const database = useTestDatabase(), factory = createFactories(database), gymId = uuidv7(), otherGym = uuidv7();
beforeAll(async () => { await factory('gyms', gymId); await factory('gyms', otherGym); });

describe.each(['fake', 'postgres'] as const)('%s retained recovery keys', kind => {
  it('finds only the requested name and gym, includes completed jobs, and excludes missing keys', async () => {
    const queue = kind === 'fake' ? new FakeJobs() : new PostgresJobs({ database });
    const options = { gymId, timezone: 'UTC', idempotencyKey: 'same-key' };
    const { jobId } = await queue.enqueue('recovery.fixture', {}, options);
    await queue.enqueue('recovery.other', {}, { ...options, idempotencyKey: 'other-name' });
    await queue.enqueue('recovery.fixture', {}, { ...options, gymId: otherGym, idempotencyKey: 'other-gym' });
    const keys = ['same-key', 'other-name', 'other-gym', 'missing'];
    expect(await queue.existingJobs('recovery.fixture', keys, { gymId })).toEqual(['same-key']);
    if (queue instanceof FakeJobs) queue.jobs.find(job => job.id === jobId)!.status = 'completed';
    else await database.forGym(gymId, tx => tx.update(jobRows).set({ status: 'succeeded' }).where(eq(jobRows.id, jobId)));
    expect(await queue.existingJobs('recovery.fixture', keys, { gymId })).toEqual(['same-key']);
    expect(await queue.existingJobs('recovery.fixture', [], { gymId })).toEqual([]);
    await runInTransaction(async () => {
      await expect(queue.existingJobs('recovery.fixture', keys, { gymId })).rejects.toThrow('transaction');
    });
  });

  it('finds only the requested name and gym\'s jobs that still wait or run', async () => {
    const queue = kind === 'fake' ? new FakeJobs() : new PostgresJobs({ database });
    const options = { gymId, timezone: 'UTC', maxAttempts: 1 };
    const later = new Date(Date.now() + 3_600_000);
    // The fake changes a job's status only by running it, so its handler finishes, fails or holds each job.
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    if (queue instanceof FakeJobs) {
      queue.handle('recovery.fixture', async payload => {
        const { outcome } = payload as { outcome: string };
        if (outcome === 'failed') throw new Error('fixture failure');
        if (outcome === 'running') await held;
      });
    }
    const ids: Record<string, string> = {};
    for (const outcome of ['done', 'failed', 'running']) {
      ids[outcome] = (await queue.enqueue('recovery.fixture', { outcome }, { ...options, idempotencyKey: outcome })).jobId;
    }
    await queue.enqueue('recovery.fixture', { outcome: 'waiting' }, { ...options, idempotencyKey: 'waiting', runAt: later });
    await queue.enqueue('recovery.other', {}, { ...options, idempotencyKey: 'other-name', runAt: later });
    await queue.enqueue('recovery.fixture', {}, { ...options, gymId: otherGym, idempotencyKey: 'other-gym', runAt: later });
    let running: Promise<boolean> | undefined;
    if (queue instanceof FakeJobs) {
      expect(await queue.runNext()).toBe(true);
      expect(await queue.runNext()).toBe(true);
      running = queue.runNext();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(queue.jobs.map(job => job.status)).toEqual(['completed', 'failed', 'running', 'queued', 'queued', 'queued']);
    } else {
      for (const [outcome, status] of [['done', 'succeeded'], ['failed', 'failed'], ['running', 'running']] as const) {
        await database.forGym(gymId, tx => tx.update(jobRows).set({ status }).where(eq(jobRows.id, ids[outcome]!)));
      }
    }
    const keys = ['waiting', 'running', 'done', 'failed', 'other-name', 'other-gym', 'missing'];
    expect((await queue.unfinishedJobs('recovery.fixture', keys, { gymId })).sort()).toEqual(['running', 'waiting']);
    if (queue instanceof PostgresJobs) {
      const unstarted = () => queue.unstartedJobs('recovery.fixture', keys, { gymId });
      const waiting = (values: Partial<typeof jobRows.$inferInsert>) => database.forGym(gymId, async tx => {
        const [row] = (await tx.select().from(jobRows)).filter(job => (job.payload as { value: { outcome?: string } }).value.outcome === 'waiting');
        await tx.update(jobRows).set(values).where(eq(jobRows.id, row!.id));
      });
      expect(await unstarted()).toEqual(['waiting']);
      await waiting({ attempts: 1 });
      expect(await unstarted()).toEqual([]);
      await waiting({ attempts: 0, failureCount: 1 });
      expect(await unstarted()).toEqual([]);
      await waiting({ failureCount: 0, payload: { version: 1, timezone: 'UTC', value: { outcome: 'waiting' }, deferrals: 1 } });
      expect(await unstarted()).toEqual([]);
      expect(await queue.unstartedJobs('recovery.fixture', [], { gymId })).toEqual([]);
      await runInTransaction(async () => { await expect(unstarted()).rejects.toThrow('transaction'); });
    }
    expect(await queue.unfinishedJobs('recovery.fixture', [], { gymId })).toEqual([]);
    await runInTransaction(async () => {
      await expect(queue.unfinishedJobs('recovery.fixture', keys, { gymId })).rejects.toThrow('transaction');
    });
    // The same jobs whatever their keys, each with its own ID and payload.
    const unfinished = await queue.unfinishedPayloads('recovery.fixture', { gymId });
    expect(unfinished.map(job => (job.payload as { outcome: string }).outcome).sort()).toEqual(['running', 'waiting']);
    expect(unfinished.map(job => job.jobId)).toContain(ids.running);
    await runInTransaction(async () => {
      await expect(queue.unfinishedPayloads('recovery.fixture', { gymId })).rejects.toThrow('transaction');
    });
    release();
    await running;
  });
});
