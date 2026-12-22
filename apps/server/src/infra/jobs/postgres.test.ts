// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import { advisoryLockNamespace, advisoryLocks, jobs, jobScheduleCursors, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- regression fixtures suspend and delete gyms around real queue claims
import { gyms } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- holds the backup advisory lock exactly as a running snapshot does
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { isInTransaction } from '@plaingym/shared/transaction';
import { TestClock } from '../../core/clock.js';
import { createGymJobPolicy } from '../../core/tenancy-jobs.js';
import { setLogSink } from '../../core/log.js';
import { jobsContract, infraContractGyms } from '../../core/registry-infra-contracts.js';
import { PostgresJobs, PostgresJobStatsQuery, retentionJob, startJobsWorker, waitForGymJobs } from './postgres.js';
import { cronOccurrences, occurrenceKey } from './cron.js';
import { FakeJobs, JobDeferred, withJobTransaction, type FailedJob, type JobTransaction, type Jobs, type JobOptions, type JobRecovery } from './index.js';

const database = useTestDatabase();
const factory = createFactories(database);
const gymA = infraContractGyms.a, gymB = infraContractGyms.b;
const options = { gymId: gymA, timezone: 'America/Vancouver' };
let clock: TestClock;
beforeAll(async () => { await factory('gyms', gymA); await factory('gyms', gymB); });
beforeEach(async () => {
  await database.forSystem(async (tx) => { await tx.delete(jobs); await tx.delete(jobScheduleCursors); });
  clock = new TestClock('2026-01-01T00:00:00Z');
});
function queue(extra: Omit<ConstructorParameters<typeof PostgresJobs>[0], 'database' | 'clock'> = {}) {
  return new PostgresJobs({ database, clock, ...extra });
}
async function rows() { return database.forSystem((tx) => tx.select().from(jobs)); }
async function row(id: string) {
  const found = await database.forSystem((tx) => tx.select().from(jobs).where(eq(jobs.id, id)));
  return found[0]!;
}
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function until(predicate: () => Promise<boolean>, tries = 300) {
  for (let n = 0; n < tries; n++) { if (await predicate()) return; await delay(10); }
  throw new Error('Condition did not become true');
}

jobsContract('Postgres Jobs contract', async () => queue());

it('keeps suspended gym jobs pending without spending attempts while active and install jobs run', async () => {
  const suspended = await factory('gyms', uuidv7());
  const q = queue({ eligibleGym: createGymJobPolicy({ system: database.forSystem }) });
  const handler = vi.fn(async () => {}), installHandler = vi.fn(async () => {});
  q.handle('suspension.work', handler);
  q.handleSystem('suspension.install', installHandler);
  const pending = await q.enqueue('suspension.work', {}, { ...options, gymId: suspended.id, maxAttempts: 1 });
  // Work already queued before suspension must be preserved too.
  await database.forGym(suspended.id, tx => tx.update(gyms).set({ status: 'suspended' }).where(eq(gyms.id, suspended.id)));
  const active = await q.enqueue('suspension.work', {}, options);
  const install = await q.enqueueSystem('suspension.install', {}, { timezone: 'UTC' });
  for (let n = 0; n < 3; n++) expect(await q.runNext()).toBe(true);
  expect(await row(pending.jobId)).toMatchObject({ status: 'pending', attempts: 0, lastError: null,
    runAt: new Date('2026-01-01T00:01:00Z'), lockedUntil: null, lockToken: null });
  expect(await row(active.jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
  expect(await row(install.jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
  expect(handler).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ gymId: gymA }));
  expect(installHandler).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ gymId: null }));
  expect(await q.runNext()).toBe(false);
  clock.advance(60_000);
  expect(await q.runNext()).toBe(true);
  expect(await row(pending.jobId)).toMatchObject({ status: 'pending', attempts: 0, runAt: new Date('2026-01-01T00:03:00Z') });
  expect(handler).toHaveBeenCalledOnce();
  await database.forGym(suspended.id, tx => tx.update(gyms).set({ status: 'active' }).where(eq(gyms.id, suspended.id)));
  clock.advance(60_000);
  expect(await q.runNext()).toBe(false);
  clock.advance(60_000);
  expect(await q.runNext()).toBe(true);
  expect(await row(pending.jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
  expect(handler).toHaveBeenLastCalledWith({}, expect.objectContaining({ gymId: suspended.id, attempt: 1 }));
});

it('retains a suspended gym job until the gym deletion cascades it', async () => {
  const gym = await factory('gyms', uuidv7(), { status: 'suspended' });
  const q = queue({ eligibleGym: createGymJobPolicy({ system: database.forSystem }) }), handler = vi.fn(async () => {});
  q.handle('suspension.delete', handler);
  const pending = await q.enqueue('suspension.delete', {}, { ...options, gymId: gym.id });
  await q.runNext();
  expect(await row(pending.jobId)).toMatchObject({ status: 'pending', attempts: 0 });
  expect(handler).not.toHaveBeenCalled();
  await database.forSystem(tx => tx.delete(gyms).where(eq(gyms.id, gym.id)));
  expect((await rows()).find(job => job.id === pending.jobId)).toBeUndefined();
});

it('defers when a more specific skip policy observes a concurrent suspension', async () => {
  const gym = await factory('gyms', uuidv7());
  const q = queue({ eligibleGym: createGymJobPolicy({ system: database.forSystem, eligibleGym: async gymId => {
    await database.forGym(gymId, tx => tx.update(gyms).set({ status: 'suspended' }).where(eq(gyms.id, gymId)));
    return 'skip';
  } }) }), handler = vi.fn(async () => {});
  q.handle('suspension.race', handler);
  const pending = await q.enqueue('suspension.race', {}, { ...options, gymId: gym.id, maxAttempts: 1 });
  await q.runNext();
  expect(await row(pending.jobId)).toMatchObject({ status: 'pending', attempts: 0 });
  expect(handler).not.toHaveBeenCalled();
});

it('defers gym work without spending attempts, then executes it once eligible; skip acknowledges it', async () => {
  let policy: boolean | 'defer' | 'skip' = 'defer';
  const q = queue({ eligibleGym: async () => policy }), handler = vi.fn(async () => {});
  q.handle('policy.work', handler);
  const { jobId } = await q.enqueue('policy.work', {}, { ...options, maxAttempts: 1 });
  expect(await q.runNext()).toBe(true);
  expect(await row(jobId)).toMatchObject({ status: 'pending', attempts: 0, runAt: new Date('2026-01-01T00:01:00Z'), lockedUntil: null, lockToken: null });
  expect(handler).not.toHaveBeenCalled();
  expect(await q.runNext()).toBe(false);
  clock.advance(60_000); policy = true;
  expect(await q.runNext()).toBe(true);
  expect(handler).toHaveBeenCalledOnce();
  expect(handler.mock.calls[0]).toEqual([{}, expect.objectContaining({ gymId: gymA, attempt: 1 })]);
  expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
  policy = 'skip';
  const skipped = await q.enqueue('policy.work', {}, options);
  await q.runNext();
  expect(await row(skipped.jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
  expect(handler).toHaveBeenCalledOnce();
});

it('defers a job whose handler throws JobDeferred, even on its last attempt, then runs it', async () => {
  let waiting = true;
  const q = queue({ retryBaseMs: 1000 });
  q.handle('handler.deferred', async () => { if (waiting) throw new JobDeferred('waiting'); });
  const { jobId } = await q.enqueue('handler.deferred', { original: true }, { ...options, maxAttempts: 1 });
  for (const minutes of [1, 2, 4]) {
    const now = clock.now().getTime();
    expect(await q.runNext()).toBe(true);
    expect(await row(jobId)).toMatchObject({ status: 'pending', attempts: 0, failureCount: 0, runAt: new Date(now + minutes * 60_000), lockedUntil: null, lockToken: null });
    clock.advance(minutes * 60_000);
  }
  waiting = false;
  expect(await q.runNext()).toBe(true);
  expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1, lastError: null });
});

it('persists growing policy backoff across workers and caps it at an hour', async () => {
  const enqueue = queue();
  const { jobId } = await enqueue.enqueue('policy.backoff', { original: true }, { ...options, maxAttempts: 1 });
  const handler = vi.fn(async () => {});
  for (let n = 0; n < 12; n++) {
    const q = queue({ retryBaseMs: 90_000, eligibleGym: async () => 'defer' });
    q.handle('policy.backoff', handler);
    const now = clock.now().getTime();
    expect(await q.runNext()).toBe(true);
    const deferred = await row(jobId);
    const backoff = Math.min(3_600_000, 90_000 * 2 ** n);
    expect(deferred).toMatchObject({ status: 'pending', attempts: 0, runAt: new Date(now + backoff),
      payload: { value: { original: true } } });
    expect(await q.runNext()).toBe(false);
    clock.advance(backoff);
  }
  expect(handler).not.toHaveBeenCalled();
});

it('runs a reactivated gym job within an hour after many deferrals', async () => {
  const gym = await factory('gyms', uuidv7());
  const q = queue({ retryBaseMs: 90_000, eligibleGym: createGymJobPolicy({ system: database.forSystem }) }), handler = vi.fn(async () => {});
  q.handle('policy.reactivated', handler);
  const { jobId } = await q.enqueue('policy.reactivated', {}, { gymId: gym.id, timezone: 'UTC', maxAttempts: 1 });
  await database.forGym(gym.id, tx => tx.update(gyms).set({ status: 'suspended' }).where(eq(gyms.id, gym.id)));
  for (let n = 0; n < 20; n++) {
    expect(await q.runNext()).toBe(true);
    const deferred = await row(jobId);
    expect(deferred).toMatchObject({ status: 'pending', attempts: 0 });
    const backoff = deferred.runAt.getTime() - clock.now().getTime();
    expect(backoff).toBeGreaterThan(0);
    expect(backoff).toBeLessThanOrEqual(3_600_000);
    clock.advance(backoff);
  }
  expect(await row(jobId)).toMatchObject({ runAt: clock.now(), payload: { value: {} } });
  await database.forGym(gym.id, tx => tx.update(gyms).set({ status: 'active' }).where(eq(gyms.id, gym.id)));
  expect(await q.runNext()).toBe(true);
  expect(handler).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ gymId: gym.id, attempt: 1 }));
  expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
});

it('defers a policy error on the final attempt and still runs that attempt when the policy recovers', async () => {
  const policy = vi.fn(async (): Promise<boolean> => { throw new Error('private database details'); });
  const q = queue({ eligibleGym: policy }), handler = vi.fn(async () => { throw new Error('handler failed'); });
  q.handle('policy.error', handler);
  const { jobId } = await q.enqueue('policy.error', {}, { ...options, maxAttempts: 2 });
  // One real handler failure has already consumed the first attempt.
  await database.forSystem(tx => tx.update(jobs).set({ attempts: 1 }).where(eq(jobs.id, jobId)));
  const lines: string[] = [], previous = setLogSink(line => lines.push(line));
  try { await q.runNext(); } finally { setLogSink(previous); }
  expect(lines.map(line => JSON.parse(line))).toMatchObject([
    { level: 'error', event: 'jobs.policy_error', jobId, gymId: gymA, error: { name: 'Error' } }]);
  for (const line of lines) expect(line).not.toMatch(/private database details/);
  expect(await row(jobId)).toMatchObject({ status: 'pending', attempts: 1, lastError: '{"name":"Error"}',
    runAt: new Date('2026-01-01T00:01:00Z'), lockedUntil: null, lockToken: null });
  expect(handler).not.toHaveBeenCalled();
  expect((await new PostgresJobStatsQuery(database).get(gymA)).failed).toBe(0);
  policy.mockResolvedValue(true);
  clock.advance(60_000);
  await q.runNext();
  expect(handler).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ attempt: 2 }));
  expect(await row(jobId)).toMatchObject({ status: 'failed', attempts: 2 });
});

describe.each(['fake', 'postgres'] as const)('%s caller-transaction enqueue contract', kind => {
  function subject() {
    const q = kind === 'fake' ? new FakeJobs(clock) : new PostgresJobs({ clock, database: {
      forGym: async () => { throw new Error('Enqueue opened another gym scope'); },
      forSystem: async () => { throw new Error('Enqueue opened a system scope'); },
    } });
    return { q, ids: async () => q instanceof FakeJobs ? q.jobs.map(job => job.id) : (await rows()).map(job => job.id) };
  }
  it('commits its job, deduplicates on the caller handle, and opens no queue scope', async () => {
    const { q, ids } = subject();
    const opts = { ...options, idempotencyKey: 'transaction' };
    let saved!: JobTransaction;
    const first = await withJobTransaction(database.forGym, gymA, async transaction => {
      saved = transaction;
      const job = await q.enqueue('atomic', { value: 1 }, opts, transaction);
      expect(await q.enqueue('atomic', { value: 2 }, opts, transaction)).toEqual(job);
      if (q instanceof FakeJobs) expect(q.jobs).toEqual([]);
      return job;
    });
    expect(await ids()).toEqual([first.jobId]);
    await withJobTransaction(database.forGym, gymA, async transaction => {
      expect(await q.enqueue('atomic', {}, opts, transaction)).toEqual(first);
    });
    await expect(q.enqueue('atomic', {}, opts, saved)).rejects.toThrow('active');
  });
  it('discards the inserted job and its key on rollback, allowing a later retry', async () => {
    const { q, ids } = subject();
    const opts = { ...options, idempotencyKey: 'rollback' };
    let rolledBackId = '';
    await expect(withJobTransaction(database.forGym, gymA, async transaction => {
      rolledBackId = (await q.enqueue('atomic', {}, opts, transaction)).jobId;
      throw new Error('failure before commit');
    })).rejects.toThrow('failure before commit');
    expect(await ids()).toEqual([]);
    const retried = await withJobTransaction(database.forGym, gymA, transaction => q.enqueue('atomic', {}, opts, transaction));
    expect(retried.jobId).not.toBe(rolledBackId);
    expect(await ids()).toEqual([retried.jobId]);
  });
  it('rejects implicit enqueue and a foreign gym without publishing a job', async () => {
    const { q, ids } = subject();
    await withJobTransaction(database.forGym, gymA, async transaction => {
      await expect(q.enqueue('atomic', {}, options)).rejects.toThrow('cannot run inside a transaction');
      await expect(q.enqueue('atomic', {}, { ...options, gymId: gymB }, transaction)).rejects.toThrow('job gym');
    });
    expect(await ids()).toEqual([]);
  });
  it.each([false, true])('deduplicates a competing caller after the first transaction settles (rollback=%s)', async rollback => {
    const { q, ids } = subject(), inserted = latch(), competing = latch();
    const opts = { ...options, idempotencyKey: 'competing' };
    let firstId = '';
    // Attach rejection handling before the other transaction releases this one.
    const first = withJobTransaction(database.forGym, gymA, async transaction => {
      const job = await q.enqueue('atomic', {}, opts, transaction);
      firstId = job.jobId;
      inserted.resolve();
      await competing.promise;
      if (rollback) throw new Error('rollback first');
      return job;
    }).catch(error => { if (!rollback) throw error; return null; });
    await inserted.promise;
    const second = withJobTransaction(database.forGym, gymA, transaction => {
      const job = q.enqueue('atomic', {}, opts, transaction);
      competing.resolve();
      return job;
    });
    const [one, two] = await Promise.all([first, second]);
    expect(await ids()).toEqual([two.jobId]);
    if (rollback) { expect(one).toBeNull(); expect(two.jobId).not.toBe(firstId); }
    else expect(two).toEqual(one);
  });
});

describe('Postgres enqueue and execution', () => {
  it('validates enqueued timezones with the stored timezone schema, retaining supported legacy names', async () => {
    const q = queue();
    const refusal = await q.enqueue('zone', {}, { ...options, timezone: 'Not/AZone' }).then(() => undefined, error => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal).toMatchObject({ name: 'Error', message: 'Use a supported IANA timezone' });
    expect(await rows()).toHaveLength(0);
    await q.enqueue('zone', {}, { ...options, timezone: 'America/Vancouver' });
    await q.enqueue('zone', {}, { ...options, timezone: 'CET' });
    // Rows come back in no set order.
    expect((await rows()).map(row => (row.payload as { timezone: string }).timezone).sort()).toEqual(['America/Vancouver', 'CET']);
  });
  it('refuses an unsupported timezone from the fake queue with the same plain error', async () => {
    const q = new FakeJobs(clock);
    const refusal = await q.enqueue('zone', {}, { ...options, timezone: 'Not/AZone' }).then(() => undefined, error => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal).toMatchObject({ name: 'Error', message: 'Use a supported IANA timezone' });
    expect(q.jobs).toHaveLength(0);
    await q.enqueue('zone', {}, { ...options, timezone: 'America/Vancouver' });
    await q.enqueue('zone', {}, { ...options, timezone: 'CET' });
    expect(q.jobs.map(job => job.options.timezone)).toEqual(['America/Vancouver', 'CET']);
  });
  it('retries the insert when retention deletes the conflicting row before its lookup', async () => {
    const opts = { ...options, idempotencyKey: 'retention-race' };
    const original = await queue().enqueue('work', {}, opts);
    let conflicted = false;
    const resume = latch();
    const q = new PostgresJobs({ clock, database: { ...database, forGym: (gymId, fn) => database.forGym(gymId, async tx => {
      // Intercept the real INSERT result, then delete its conflict before enqueue's SELECT.
      const insert = tx.insert.bind(tx);
      vi.spyOn(tx, 'insert').mockImplementation(((...args: Parameters<typeof insert>) => {
        const builder = insert(...args), values = builder.values.bind(builder);
        builder.values = ((...input: Parameters<typeof values>) => {
          const query = values(...input), returning = query.returning.bind(query);
          query.returning = (async (...fields: Parameters<typeof returning>) => {
            const result = await returning(...fields);
            if (!conflicted && result.length === 0) {
              conflicted = true;
              await resume.promise;
            }
            return result;
          }) as typeof query.returning;
          return query;
        }) as typeof builder.values;
        return builder;
      }) as typeof tx.insert);
      return fn(tx);
    }) } });
    const pending = q.enqueue('work', {}, opts);
    try {
      await until(async () => conflicted);
      await database.forSystem(other => other.delete(jobs).where(eq(jobs.id, original.jobId)));
    } finally { resume.resolve(); }
    const replacement = await pending;
    expect(conflicted).toBe(true);
    expect(replacement.jobId).not.toBe(original.jobId);
    expect((await rows()).map(r => r.id)).toEqual([replacement.jobId]);
  });
  it('rejects a caller wrapper around another gym or a system database scope', async () => {
    const q = queue();
    const wrongGym: typeof database.forGym = (_gymId, fn) => database.forGym(gymB, fn);
    const system: typeof database.forGym = (_gymId, fn) => database.forSystem(fn);
    for (const scope of [wrongGym, system]) await expect(withJobTransaction(scope, gymA,
      transaction => q.enqueue('atomic', {}, options, transaction))).rejects.toThrow('wrong database scope');
    expect(await rows()).toEqual([]);
  });
  it('stores only error names and codes, without private messages or query parameters', async () => {
    const q = queue();
    q.handle('private-failure', async () => { throw Object.assign(new Error('Failed query: private\nparams: payer@example.test, secret'), { code: '23505' }); });
    const { jobId } = await q.enqueue('private-failure', {}, { ...options, maxAttempts: 1 });
    await q.runNext();
    expect((await row(jobId)).lastError).toBe('{"name":"Error","code":"23505"}');
    expect(await database.forGym(gymB, tx => tx.select().from(jobs).where(eq(jobs.id, jobId)))).toEqual([]);
  });
  it('deduplicates concurrent requests, isolates names, and snapshots payload/timezone', async () => {
    const q = queue();
    const results = await Promise.all(Array.from({ length: 12 }, () => q.enqueue('email', { to: 'member' },
      { ...options, idempotencyKey: 'same' })));
    expect(new Set(results.map((r) => r.jobId)).size).toBe(1);
    await q.enqueue('charge', {}, { ...options, idempotencyKey: 'same' });
    const payload = { value: 1 };
    await q.enqueue('snapshot', payload, options);
    payload.value = 9;
    await q.enqueue('snapshot', {}, options);
    expect(await rows()).toHaveLength(4);
    const seen: unknown[] = [];
    q.handle('snapshot', async (value, context) => { seen.push(value); expect(context.timezone).toBe(options.timezone); });
    expect(await q.runNext()).toBe(true);
    expect(seen).toEqual([{ value: 1 }]);
  });
  it('validates inputs and refuses enqueue from a transaction before inserting', async () => {
    const q = queue();
    await expect(database.forGym(gymA, () => q.enqueue('x', {}, options))).rejects.toThrow();
    await expect(q.enqueue('x', {}, { ...options, gymId: 'bad' })).rejects.toThrow();
    for (const opts of [{ timezone: 'bad' }, { maxAttempts: 0 }, { runAt: new Date('bad') }])
      await expect(q.enqueue('x', {}, { ...options, ...opts })).rejects.toThrow();
    await expect(q.enqueue('', {}, options)).rejects.toThrow();
    await expect(q.enqueue('x', undefined, options)).rejects.toThrow();
    expect(await rows()).toHaveLength(0);
    expect(() => queue({ perGymConcurrency: 0 })).toThrow();
  });
  it('keeps claiming jobs while a backup holds its lock', async () => {
    const backup = openConnection(database.maintenanceUrl, 1);
    try {
      await backup.sql`select pg_advisory_lock(${advisoryLockNamespace}::int, ${advisoryLocks.backups}::int)`;
      const q = queue(); let ran = false; q.handle('unrelated', async () => { ran = true; });
      await q.enqueue('unrelated', {}, options);
      expect(await q.runNext()).toBe(true);
      expect(ran).toBe(true);
    } finally { await backup.close(); }
  });
  it('does not claim future jobs or jobs with no local handler', async () => {
    const q = queue(); q.handle('future', async () => {});
    await q.enqueue('future', {}, { ...options, runAt: new Date(clock.now().getTime() + 1000) });
    await q.enqueue('unregistered', {}, options);
    expect(await q.runNext()).toBe(false);
    clock.advance(1000);
    expect(await q.runNext()).toBe(true);
    expect(await q.runNext()).toBe(false);
  });
  it('retries with exponential backoff and stops after maxAttempts', async () => {
    const q = queue(); const attempts: number[] = [];
    q.handle('fail', async (_, context) => { attempts.push(context.attempt); throw new Error('provider unavailable'); });
    const { jobId } = await q.enqueue('fail', {}, { ...options, maxAttempts: 3 });
    await q.runNext();
    expect(await row(jobId)).toMatchObject({ status: 'pending', attempts: 1, runAt: new Date('2026-01-01T00:00:01Z') });
    expect(await q.runNext()).toBe(false);
    clock.advance(1000); await q.runNext();
    expect((await row(jobId)).runAt).toEqual(new Date('2026-01-01T00:00:03Z'));
    clock.advance(2000); await q.runNext();
    expect(await row(jobId)).toMatchObject({ status: 'failed', attempts: 3, lastError: '{"name":"Error"}', lockToken: null });
    clock.advance(100_000); expect(await q.runNext()).toBe(false);
    expect(attempts).toEqual([1, 2, 3]);
  });
  it.each([['the code of the error', Object.assign(new Error('Waiting'), { code: 'bank_debit' }), { errorCode: 'bank_debit' }], ['none', new Error('Plain'), {}]])(
    'answers a failed job with %s it failed with, as the fake does', async (_name, error, expected) => {
      for (const q of [queue(), new FakeJobs(clock)]) {
        q.handle('coded', async () => { throw error; });
        await q.enqueue('coded', {}, { ...options, idempotencyKey: 'coded', maxAttempts: 1 });
        await q.runNext();
        const [{ jobId, ...failed }] = await q.failedJobs('coded', ['coded'], options) as [FailedJob];
        expect(failed).toEqual({ idempotencyKey: 'coded', failedAt: clock.now(), ...expected });
        await q.retryFailed(jobId, { ...options, runAt: new Date(clock.now().getTime() + 3_600_000) });
        expect(await q.failedJobs('coded', ['coded'], options)).toEqual([]);
      }
    });
  it('uses a null gym and separate handlers for install jobs, excluding them from gym stats', async () => {
    const q = queue();
    let called = false;
    q.handleSystem('backup', async (value, context) => {
      called = true; expect(value).toEqual({ kind: 'manual' }); expect(context.gymId).toBeNull();
      expect(isInTransaction()).toBe(false);
    });
    const a = await q.enqueueSystem('backup', { kind: 'manual' }, { timezone: 'UTC', idempotencyKey: 'once' });
    expect(await q.enqueueSystem('backup', {}, { timezone: 'UTC', idempotencyKey: 'once' })).toEqual(a);
    expect(await q.runNext()).toBe(true); expect(called).toBe(true);
    expect(await new PostgresJobStatsQuery(database).get(gymA)).toEqual({
      pending: 0, running: 0, succeeded: 0, failed: 0, oldestPendingAt: null, oldestFailureAt: null, failedVersion: 'none',
    });
    expect(await database.forGym(gymA, (tx) => tx.select().from(jobs))).toEqual([]);
  });
  it('reads pending install payloads by exact name without including gym jobs or terminal jobs', async () => {
    const q = queue();
    const pending = await q.enqueueSystem('copy.recovery', { checkpoint: 'pending' }, { timezone: 'UTC' });
    await q.enqueue('copy.recovery', { checkpoint: 'gym-only' }, options);
    await q.enqueueSystem('copy.recovery.other', { checkpoint: 'other-name' }, { timezone: 'UTC' });
    expect(await q.pendingSystemPayloads('copy.recovery')).toEqual([{ checkpoint: 'pending' }]);
    await database.forSystem(tx => tx.update(jobs).set({ status: 'running' }).where(eq(jobs.id, pending.jobId)));
    expect(await q.pendingSystemPayloads('copy.recovery')).toEqual([{ checkpoint: 'pending' }]);
    for (const status of ['succeeded', 'failed'] as const) {
      await database.forSystem(tx => tx.update(jobs).set({ status }).where(eq(jobs.id, pending.jobId)));
      expect(await q.pendingSystemPayloads('copy.recovery')).toEqual([]);
    }
  });
});

describe('worker leases, caps, and lifecycle', () => {
  it('runs two independent workers without duplicate claims and enforces the shared per-gym cap', async () => {
    const q1 = queue(), q2 = queue();
    const seen = new Set<string>(), running = new Map<string, number>(), errors: unknown[] = [];
    const handler = async (_: unknown, context: Parameters<Parameters<Jobs['handle']>[1]>[1]) => {
      expect(isInTransaction()).toBe(false);
      expect(seen.has(context.jobId)).toBe(false); seen.add(context.jobId);
      running.set(context.gymId, (running.get(context.gymId) ?? 0) + 1);
      expect(running.get(context.gymId)).toBe(1);
      await database.forGym(context.gymId, async (tx) => {
        const visible = await tx.select().from(jobs);
        expect(visible.every((r) => r.gymId === context.gymId)).toBe(true);
      });
      await delay(2); running.set(context.gymId, running.get(context.gymId)! - 1);
    };
    q1.handle('work', handler); q2.handle('work', handler);
    for (let i = 0; i < 40; i++) await q1.enqueue('work', { n: i }, { ...options, gymId: i % 2 ? gymA : gymB });
    const worker1 = startJobsWorker(q1, { pollMs: 2, onError: (e) => errors.push(e) });
    const worker2 = startJobsWorker(q2, { pollMs: 2, onError: (e) => errors.push(e) });
    try { await until(async () => (await rows()).every((r) => r.status === 'succeeded')); }
    finally { await Promise.all([worker1.stop(), worker2.stop()]); }
    expect(errors).toEqual([]); expect(seen.size).toBe(40);
    expect((await rows()).every((r) => r.attempts === 1)).toBe(true);
  });
  it('logs a worker infrastructure error through the logger by default, without its message', async () => {
    const q = queue(), lines: string[] = [], previous = setLogSink((line) => lines.push(line));
    q.handle('work', async () => {});
    await q.enqueue('work', {}, options);
    const worker = startJobsWorker(q, { pollMs: 2,
      around: async () => { throw new Error('lost /srv/SECRETPATH/socket connecting to postgres://app:DBPASSWORD@db.invalid/gym with rk_test_SECRETKEY'); } });
    try { await until(async () => lines.length > 0); } finally { await worker.stop(); setLogSink(previous); }
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'error', event: 'jobs.worker_error', error: { name: 'Error' } });
    for (const line of lines) expect(line).not.toMatch(/SECRETPATH|postgres:|DBPASSWORD|rk_test_SECRETKEY/);
  });
  it('lets gym B run while gym A holds its cap despite an older A backlog', async () => {
    const q1 = queue(), q2 = queue(); const held = latch(), started = latch();
    q1.handle('work', async () => { started.resolve(); await held.promise; });
    const seen: string[] = [];
    q2.handle('work', async (_, c) => { seen.push(c.gymId); });
    for (let n = 0; n < 20; n++) await q1.enqueue('work', {}, options);
    await q1.enqueue('work', {}, { ...options, gymId: gymB });
    const first = q1.runNext(); await started.promise;
    try { expect(await q2.runNext()).toBe(true); expect(seen).toEqual([gymB]); }
    finally { held.resolve(); await first; }
  });
  it('reclaims a crashed lease and fences an old handler while its replacement is still running', async () => {
    const q1 = queue({ leaseMs: 1000 }), q2 = queue({ leaseMs: 1000 });
    const held = latch(), started = latch(), replacementHeld = latch(), replacementStarted = latch();
    q1.handle('work', async () => { started.resolve(); await held.promise; throw new Error('stale failure'); });
    q2.handle('work', async (_, c) => { expect(c.attempt).toBe(2); replacementStarted.resolve(); await replacementHeld.promise; });
    const { jobId } = await q1.enqueue('work', {}, options);
    const old = q1.runNext(); await started.promise;
    const token = (await row(jobId)).lockToken;
    clock.advance(1001);
    const replacement = q2.runNext(); await replacementStarted.promise;
    try {
      const current = await row(jobId);
      expect(current.lockToken).not.toEqual(token);
      held.resolve(); await old;
      expect(await row(jobId)).toMatchObject({ status: 'running', attempts: 2, lockToken: current.lockToken, lastError: null });
    } finally { held.resolve(); replacementHeld.resolve(); await Promise.all([old, replacement]); }
    expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 2, lockToken: null, lastError: null });
  });
  it('skips a locked pending row instead of waiting for another transaction', async () => {
    const q = queue(); const held = latch(), locked = latch(); const seen: string[] = [];
    q.handle('work', async (_, c) => { seen.push(c.jobId); });
    const first = await q.enqueue('work', {}, options), second = await q.enqueue('work', {}, options);
    const blocking = database.forGym(gymA, async (tx) => {
      await tx.select().from(jobs).where(eq(jobs.id, first.jobId)).for('update');
      locked.resolve(); await held.promise;
    });
    await locked.promise;
    try { expect(await q.runNext()).toBe(true); expect(seen).toEqual([second.jobId]); }
    finally { held.resolve(); await blocking; }
    expect((await row(first.jobId)).status).toBe('pending');
  });
  it('renews a live lease so a second worker cannot reclaim a long handler', async () => {
    const q1 = queue({ leaseMs: 900 }), q2 = queue({ leaseMs: 900 });
    const started = latch(), held = latch();
    q1.handle('work', async () => { started.resolve(); await held.promise; });
    q2.handle('work', async () => { throw new Error('must not run'); });
    const { jobId } = await q1.enqueue('work', {}, options);
    const active = q1.runNext(); await started.promise;
    clock.advance(600);
    try {
      await until(async () => (await row(jobId)).lockedUntil!.getTime() > Date.parse('2026-01-01T00:00:00.900Z'));
      clock.advance(400);
      expect(await q2.runNext()).toBe(false);
    } finally { held.resolve(); await active; }
    expect((await row(jobId)).status).toBe('succeeded');
  });
  it('starts a claimed lease from the time read once the claim has its connection', async () => {
    // The claim waits 8 s for a pooled connection before its transaction runs.
    let armed = false;
    const forSystem: typeof database.forSystem = (fn) => {
      if (armed) { armed = false; clock.advance(8000); }
      return database.forSystem(fn);
    };
    const q = new PostgresJobs({ database: { ...database, forSystem }, clock });
    let lease: Date | null = null;
    q.handle('work', async (_, c) => { lease = (await row(c.jobId)).lockedUntil; });
    const { jobId } = await q.enqueue('work', {}, options);
    armed = true;
    expect(await q.runNext()).toBe(true);
    expect(lease).toEqual(new Date('2026-01-01T00:00:38Z'));
    expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
  });
  it('counts the first heartbeat tick from when the claim read its time, not from when it committed', async () => {
    // A 9 s lease (a tick of 3 s) whose claim's transaction runs 2 s past its first statement.
    const times = { claimed: 0, renewals: [] as number[] };
    let claiming = false, running = false;
    const forSystem: typeof database.forSystem = (fn) => {
      if (running) times.renewals.push(performance.now());
      if (!claiming) return database.forSystem(fn);
      claiming = false;
      return database.forSystem(async (tx) => {
        times.claimed = performance.now();
        const claimed = await fn(tx);
        await delay(2000);
        return claimed;
      });
    };
    const q = new PostgresJobs({ database: { ...database, forSystem }, clock, leaseMs: 9000 });
    q.handle('work', async () => { running = true; await until(async () => times.renewals.length > 0, 600); running = false; });
    const { jobId } = await q.enqueue('work', {}, options);
    claiming = true;
    expect(await q.runNext()).toBe(true);
    expect(times.renewals[0]! - times.claimed).toBeGreaterThanOrEqual(3000 - 5);
    expect(times.renewals[0]! - times.claimed).toBeLessThan(3000 + 1000);
    expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
  });
  describe('heartbeat failures', () => {
    /** A queue whose system database rejects the next `fail(n)` calls, as a dropped connection does, and counts every call. */
    function flakyQueue() {
      const state = { calls: 0, rejected: 0, failing: 0 };
      const forSystem: typeof database.forSystem = (fn) => {
        state.calls++;
        if (state.failing > 0) { state.failing--; state.rejected++; return Promise.reject(new Error('connection dropped')); }
        return database.forSystem(fn);
      };
      const q = new PostgresJobs({ database: { ...database, forSystem }, clock, leaseMs: 900 });
      return { q, state, fail(n: number) { state.failing = n; } };
    }
    function capture() {
      const lines: string[] = [], previous = setLogSink((line) => lines.push(line));
      const events = (name: string) => lines.map((line) => JSON.parse(line) as { event: string; jobId?: string })
        .filter((entry) => entry.event === name);
      return { lines, events, restore: () => setLogSink(previous) };
    }
    /**
     * How far the database's clock runs ahead of this process's `Date.now()`, in milliseconds: the database's time
     * against the middle of the call that read it, from the quickest of five calls, so a slow call under load doesn't
     * skew it.
     */
    async function databaseOffset() {
      let best = { window: Infinity, offset: 0 };
      for (let n = 0; n < 5; n++) {
        const before = Date.now();
        const [found] = await database.forSystem((tx) =>
          tx.execute<{ ms: number }>(sql`select (extract(epoch from statement_timestamp()) * 1000)::float8 as ms`));
        const after = Date.now();
        if (after - before < best.window) best = { window: after - before, offset: Number(found!.ms) - (before + after) / 2 };
      }
      return best.offset;
    }
    const firstLease = Date.parse('2026-01-01T00:00:00.900Z');
    /**
     * A queue whose system database sends every call made while a handler runs (its renewals) through `script`, with
     * the call's number from one, and records in real time when each started; `inside` runs the call's callback with a
     * given transaction, as if it had its connection. Calls made while no handler runs (claims, acknowledgements) go
     * straight to the database, their start times in `others`. The handler marks the run.
     */
    function scriptedQueue(leaseMs: number,
      script: <T>(call: number, run: () => Promise<T>, inside: (tx: unknown) => Promise<T>) => Promise<T> = (_, run) => run(),
      extra: { perGymConcurrency?: number } = {}) {
      const state = { running: false, starts: [] as number[], others: [] as number[] };
      const forSystem: typeof database.forSystem = (fn) => {
        if (!state.running) { state.others.push(performance.now()); return database.forSystem(fn); }
        const call = state.starts.push(performance.now());
        return script(call, () => database.forSystem(fn), (tx) => fn(tx as Parameters<typeof fn>[0]));
      };
      const q = new PostgresJobs({ database: { ...database, forSystem }, clock, leaseMs, ...extra });
      const started = latch(), released = latch();
      q.handle('work', async () => { state.running = true; started.resolve(); await released.promise; state.running = false; });
      return { q, state, started, released };
    }
    const never = <T>() => new Promise<T>(() => {});
    const since = (starts: readonly number[], from: number, to: number) => starts[to]! - starts[from]!;
    /** A transaction whose renewal update never returns: a call that got its connection, then hangs. */
    const hungTx = { update: () => ({ set: () => ({ where: () => ({ returning: never }) }) }) };
    type SystemTx = Parameters<Parameters<typeof database.forSystem>[0]>[0];
    /** `tx`, but its renewal update reaches the database only once `held` resolves, as if held up on its way there. */
    const heldUpdate = (tx: SystemTx, held: Promise<void>) => ({ update: (table: typeof jobs) => ({
      set: (values: { lockedUntil: SQL }) => ({ where: (where: SQL | undefined) => ({
        returning: (fields: { id: typeof jobs.id }) => held.then(() => tx.update(table).set(values).where(where).returning(fields)),
      }) }),
    }) });

    it('retries a renewal that fails slowly long before the lease ends', async () => {
      // A three-second lease: a tick of 1000 ms, a tick to get a connection, renewals limited to 500 ms once they
      // have one, retries after 100 ms. The first call fails as its connection wait runs out, and is retried at once.
      const { q, state, started, released } = scriptedQueue(3000, (call, run) =>
        call === 1 ? delay(1000).then(() => { throw new Error('connect timeout'); }) : run());
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => state.starts.length >= 2);
        expect(since(state.starts, 0, 1)).toBeLessThanOrEqual(1500);
      } finally { released.resolve(); await active; log.restore(); }
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
    });
    it('retries two quick failures within a fraction of a tick and renews', async () => {
      const { q, state, started, released } = scriptedQueue(3000, (call, run) =>
        call <= 2 ? Promise.reject(new Error('connection dropped')) : run());
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise; clock.advance(1000);
        await until(async () => (await row(jobId)).lockedUntil!.getTime() > Date.parse('2026-01-01T00:00:03Z'));
        expect(since(state.starts, 0, 2)).toBeLessThan(600);
        expect((await row(jobId)).lockedUntil).toEqual(new Date('2026-01-01T00:00:04Z'));
      } finally { released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
    });
    it('acknowledges a job at once when its handler ends while a renewal hangs', async () => {
      const { q, state, started, released } = scriptedQueue(3000, (call, run) => call === 1 ? never() : run());
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => state.starts.length >= 1);
      } finally { released.resolve(); }
      expect(await Promise.race([active.then(() => 'acknowledged'), delay(500, 'still waiting')])).toBe('acknowledged');
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1, lockedUntil: null, lockToken: null });
    });
    it('retries a renewal that hangs once connected soon after its limit, in time to renew the lease', async () => {
      const { q, state, started, released } = scriptedQueue(3000, (call, run, inside) => {
        if (call === 1) { clock.advance(1000); return inside(hungTx); }
        return run();
      });
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => state.starts.length >= 2);
        // Abandoned 250 ms after its update's and its commit's 500 ms limits once connected, then retried within a
        // tenth of a tick.
        expect(since(state.starts, 0, 1)).toBeGreaterThanOrEqual(2 * 500 + 250 - 5);
        expect(since(state.starts, 0, 1)).toBeLessThanOrEqual(2 * 500 + 250 + 250);
        await until(async () => (await row(jobId)).lockedUntil!.getTime() > Date.parse('2026-01-01T00:00:03Z'));
        expect((await row(jobId)).lockedUntil).toEqual(new Date('2026-01-01T00:00:04Z'));
      } finally { released.resolve(); await active; log.restore(); }
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
    });
    it('counts ticks from when the last renewal got its connection, not from when it returned', async () => {
      // Each renewal holds its transaction for 300 ms after its update.
      const { q, state, started, released } = scriptedQueue(3000, (_, __, inside) =>
        database.forSystem(async (tx) => { const renewed = await inside(tx); await delay(300); return renewed; }));
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => state.starts.length >= 3, 600);
        expect(since(state.starts, 0, 2)).toBeLessThan(2400);
      } finally { released.resolve(); await active; log.restore(); }
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
      expect(log.events('jobs.lease_lost')).toEqual([]);
    });
    it('extends the lease from the time read once the renewal has its connection', async () => {
      // Only the first renewal reaches the database; the second starts once it has returned.
      const { q, state, started, released } = scriptedQueue(900, (call, run) => {
        if (call > 1) return never();
        clock.advance(500);
        return run();
      });
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => state.starts.length >= 2);
        expect((await row(jobId)).lockedUntil).toEqual(new Date(Date.parse('2026-01-01T00:00:00.500Z') + 900));
      } finally { released.resolve(); await active; }
    });
    it('renews once per tick with a healthy database and logs nothing', async () => {
      // The worker's clock is in step with the database's, so no renewal sees them apart.
      clock = new TestClock(new Date(Date.now() + await databaseOffset()));
      const { q, state, started, released } = scriptedQueue(900);
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try { await started.promise; await delay(1000); } finally { released.resolve(); await active; log.restore(); }
      expect(state.starts.length).toBeGreaterThanOrEqual(3);
      expect(state.starts.length).toBeLessThanOrEqual(4);
      expect(log.lines).toEqual([]);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
    // A 900 ms lease: a tick of 300 ms, 300 ms to get a connection, 150 ms once connected, retries after 30 ms. A call
    // that never gets a connection is abandoned 450 ms after it started, but not while an earlier call abandoned that
    // way is still unsettled; one that has its connection is abandoned 550 ms after it got it (its update's and its
    // commit's limits, and 250 ms).
    it('makes at most one more renewal call while the pool stays full', async () => {
      const { q, state, started, released } = scriptedQueue(900, () => never());
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        const from = performance.now();
        // Logged once the first call's connection wait has run out; that call is replaced once, and the second call,
        // queued behind it, is waited for and never replaced.
        await until(async () => log.events('jobs.heartbeat_failed').length > 0);
        await until(async () => state.starts.length >= 2);
        expect(since(state.starts, 0, 1)).toBeGreaterThanOrEqual(300 + 150 - 5);
        await delay(Math.max(0, from + 1300 - performance.now()));
        expect(state.starts.length).toBe(2);
      } finally { released.resolve(); await active; log.restore(); }
      expect(state.starts.length).toBe(2);
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
    it('retries a renewal that never gets a connection (a dead socket) on another one, and renews the lease', async () => {
      const { q, state, started, released } = scriptedQueue(900, (call, run) => {
        if (call === 1) return never();
        if (call === 2) clock.advance(100);
        return run();
      });
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => (await row(jobId)).lockedUntil!.getTime() > firstLease);
        expect((await row(jobId)).lockedUntil).toEqual(new Date(firstLease + 100));
        // Abandoned once its connection wait and its limit have passed, then retried within a tenth of a tick.
        expect(since(state.starts, 0, 1)).toBeGreaterThanOrEqual(300 + 150 - 5);
        expect(since(state.starts, 0, 1)).toBeLessThanOrEqual(300 + 150 + 150);
        // No third call until the next tick after the renewal that worked.
        await until(async () => state.starts.length >= 3);
        expect(since(state.starts, 1, 2)).toBeGreaterThanOrEqual(300 - 5);
      } finally { released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
    it('retries a second dead socket in the same run once a renewal between them had a connection', async () => {
      const { q, state, started, released } = scriptedQueue(900, (call, run) => {
        if (call === 1 || call === 3) return never();
        clock.advance(100);
        return run();
      });
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => (await row(jobId)).lockedUntil!.getTime() > firstLease + 100);
        expect((await row(jobId)).lockedUntil).toEqual(new Date(firstLease + 200));
        // The third call, on a second dead socket, is abandoned as the first was, though the first never settles.
        expect(since(state.starts, 2, 3)).toBeGreaterThanOrEqual(300 + 150 - 5);
        expect(since(state.starts, 2, 3)).toBeLessThanOrEqual(300 + 150 + 150);
      } finally { released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
    /**
     * A 900 ms lease whose first renewal waits for a connection until `pool` frees, then moves the clock by `advance`
     * and runs, and whose second never gets one; later calls run. `freed` notes in real time when the pool freed.
     */
    function strandedQueue(advance: number) {
      const pool = latch(), times = { freed: 0 };
      const queue = scriptedQueue(900, <T,>(call: number, run: () => Promise<T>) => {
        if (call === 1) return pool.promise.then(() => { times.freed = performance.now(); clock.advance(advance); return run(); });
        return call === 2 ? never<T>() : run();
      });
      return { ...queue, pool, times };
    }
    it('counts the next tick from an abandoned renewal that the pool serves first and that renews the lease', async () => {
      const { q, state, started, released, pool, times } = strandedQueue(100);
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        // The first call is abandoned 450 ms after it started; the second, queued behind it, is kept while it waits.
        await until(async () => state.starts.length >= 2);
        await delay(Math.max(0, state.starts[1]! + 400 - performance.now()));
        expect(state.starts.length).toBe(2);
        pool.resolve();
        await until(async () => (await row(jobId)).lockedUntil!.getTime() > firstLease);
        expect((await row(jobId)).lockedUntil).toEqual(new Date(firstLease + 100));
        // The renewal it made clears the failure: the next call starts a tick after it got its connection, not a
        // retry after the second call's limits.
        await until(async () => state.starts.length >= 3);
        expect(state.starts[2]! - times.freed).toBeGreaterThanOrEqual(300 - 5);
        expect(state.starts[2]! - times.freed).toBeLessThanOrEqual(300 + 150);
      } finally { pool.resolve(); released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
    it('stops renewing at once when an abandoned renewal answers that the lease is lost, and logs it once', async () => {
      // The lease has run out by the time the pool serves the first call, so its update matches no row.
      const { q, state, started, released, pool } = strandedQueue(2000);
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => state.starts.length >= 2);
        await delay(Math.max(0, state.starts[1]! + 400 - performance.now()));
        pool.resolve();
        await until(async () => log.events('jobs.lease_lost').length > 0, 30);
        await delay(600);
        expect(state.starts.length).toBe(2);
      } finally { pool.resolve(); released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.lease_lost')).toEqual([expect.objectContaining({ jobId, gymId: gymA })]);
      expect(await row(jobId)).toMatchObject({ status: 'running', attempts: 1 });
    });
    it('counts no failure for a renewal that waits most of a tick for its connection', async () => {
      const { q, state, started, released } = scriptedQueue(900, (call, run) => {
        if (call === 1) clock.advance(100);
        return delay(240).then(run);
      });
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => (await row(jobId)).lockedUntil!.getTime() > firstLease);
        expect((await row(jobId)).lockedUntil).toEqual(new Date(firstLease + 100));
        expect(state.starts.length).toBe(1);
      } finally { released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.heartbeat_failed')).toEqual([]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
    });
    it('waits for a renewal that hangs once connected until it is abandoned', async () => {
      // A 900 ms lease: a tick of 300 ms, 150 ms per statement once connected, retries after 30 ms. The first renewal
      // connects 300 ms in, so its whole transaction's limit (850 ms) would leave its retry too little of the lease;
      // it is abandoned at 720 ms instead (the lease, less a retry's wait and its limit), then retried 30 ms later.
      const { q, state, started, released } = scriptedQueue(900, (call, run, inside) => {
        if (call === 1) return inside(hungTx);
        if (call === 2) clock.advance(100);
        return run();
      });
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => log.events('jobs.heartbeat_failed').length > 0);
        expect(state.starts.length).toBe(1);
        await until(async () => state.starts.length >= 2);
        expect(since(state.starts, 0, 1)).toBeGreaterThanOrEqual(900 - 150 - 30 - 300 - 5);
        expect(since(state.starts, 0, 1)).toBeLessThanOrEqual(900 - 150 - 30 - 300 + 30 + 90);
        await until(async () => (await row(jobId)).lockedUntil!.getTime() > firstLease);
        expect((await row(jobId)).lockedUntil).toEqual(new Date(firstLease + 100));
      } finally { released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
    it('abandons a renewal that connects late in its wait and then hangs in time for its retry to renew the lease', async () => {
      // A three-second lease: a tick of 1000 ms, a tick to get a connection, 500 ms per statement once connected,
      // retries after 100 ms. The first renewal starts 1000 ms in and gets its connection 900 ms later, then hangs.
      // Its whole transaction could run to 3150 ms, past the lease; it is abandoned at 2650 ms instead (its update's
      // limit and the margin), so the retry starts at about 2750 ms. The retry moves the test clock to the real time
      // since the claim, so it renews only if it reaches the database while the lease still holds.
      let from = Infinity;
      const { q, state, started, released } = scriptedQueue(3000, (call, run, inside) => {
        if (call === 1) return delay(900).then(() => inside(hungTx));
        if (call === 2) clock.advance(Math.ceil(performance.now() - from));
        return run();
      });
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      from = performance.now();
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => state.starts.length >= 2, 3000);
        expect(since(state.starts, 0, 1)).toBeGreaterThanOrEqual(2650 - 1000 - 5);
        expect(since(state.starts, 0, 1)).toBeLessThan(3000 - 1000);
        await until(async () => (await row(jobId)).lockedUntil!.getTime() > Date.parse('2026-01-01T00:00:03Z'));
      } finally { released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
    it('keeps the retry on time when an abandoned renewal fails while the retry waits', async () => {
      // A nine-second lease: a tick of 3000 ms, 1500 ms per statement once connected, retries after 300 ms. The first
      // renewal connects 3000 ms in and hangs; it is abandoned at 6250 ms (its whole transaction's limit) and retried
      // at about 6550 ms. That retry fails at once, so the next is due 300 ms later, at about 6850 ms. The abandoned
      // call fails at about 6800 ms, while that wait runs: it changes nothing, so the next retry keeps its time.
      const failingTx = { update: () => ({ set: () => ({ where: () => ({
        returning: () => delay(3800).then(() => { throw new Error('connection reset'); }) }) }) }) };
      const { q, state, started, released } = scriptedQueue(9000, (call, run, inside) => {
        if (call === 1) return inside(failingTx);
        if (call === 2) return Promise.reject(new Error('connection refused'));
        if (call === 3) clock.advance(100);
        return run();
      });
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => state.starts.length >= 3, 8000);
        expect(since(state.starts, 0, 1)).toBeGreaterThanOrEqual(3250 + 300 - 5);
        expect(since(state.starts, 1, 2)).toBeGreaterThanOrEqual(300 - 5);
        expect(since(state.starts, 1, 2)).toBeLessThanOrEqual(300 + 150);
        await until(async () => (await row(jobId)).lockedUntil!.getTime() > Date.parse('2026-01-01T00:00:09Z'));
        expect((await row(jobId)).lockedUntil).toEqual(new Date(Date.parse('2026-01-01T00:00:09.100Z')));
      } finally { released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
    it('keeps the newer lease when an abandoned renewal updates the row after a newer renewal commits', async () => {
      // A three-second lease. The first renewal gets its connection 1000 ms in and reads the time (the test clock at
      // 1 s, so a lease to 4 s), then its update is held up until the retry that replaced it has renewed the lease
      // from 2 s, to 5 s. The held update still matches (the lease is live and this worker's) and leaves 5 s.
      const held = latch();
      let first: Promise<unknown> | undefined;
      const { q, started, released } = scriptedQueue(3000, (call, run, inside) => {
        if (call === 1) {
          const renewal = database.forSystem(async (tx) => { clock.advance(1000); return inside(heldUpdate(tx, held.promise)); });
          first = renewal;
          return renewal;
        }
        if (call === 2) clock.advance(1000);
        return run();
      });
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => (await row(jobId)).lockedUntil!.getTime() === Date.parse('2026-01-01T00:00:05Z'), 400);
        held.resolve();
        expect(await first).toBe(true);
        expect((await row(jobId)).lockedUntil).toEqual(new Date('2026-01-01T00:00:05Z'));
      } finally { held.resolve(); released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
    it('keeps the newer lease when a renewal held up for more than a lease after its read updates the row', async () => {
      // A three-second lease. The first renewal reads the time at 1 s (a lease to 4 s, two leases to 7 s), then its
      // update is held up while the retry that replaced it renews from 2 s, to 5 s, and the next renewal from 4.5 s, to
      // 7.5 s: more than a lease past the held call's lease. The database's clock runs far past the worker's (the test
      // clock is decades behind it), as it would once the held update arrives more than a lease after its read, so the
      // held update still leaves 7.5 s instead of bringing the lease down to two leases from its read.
      clock = new TestClock('2000-01-01T00:00:00Z');
      const at = (ms: number) => Date.parse('2000-01-01T00:00:00Z') + ms;
      const held = latch();
      let first: Promise<unknown> | undefined;
      const { q, started, released } = scriptedQueue(3000, (call, run, inside) => {
        if (call === 1) {
          const renewal = database.forSystem(async (tx) => { clock.advance(1000); return inside(heldUpdate(tx, held.promise)); });
          first = renewal;
          return renewal;
        }
        if (call === 2) clock.advance(1000);
        if (call === 3) clock.advance(2500);
        return run();
      });
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => (await row(jobId)).lockedUntil!.getTime() === at(7500), 400);
        held.resolve();
        expect(await first).toBe(true);
        expect((await row(jobId)).lockedUntil).toEqual(new Date(at(7500)));
      } finally { held.resolve(); released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.lease_lost')).toEqual([]);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
    it('brings a lease written far ahead back to two leases with the next renewal, and never below one', async () => {
      // A three-second lease whose end was written at 31 s, as by a renewal made while the worker's clock ran ahead:
      // ten leases past the next renewal's time (the test clock moved on to 1 s), which brings it to two leases from
      // then, 7 s. The second (the clock at 4.5 s) moves it on to a full lease from its time, 7.5 s, as usual. The test
      // clock runs far ahead of the database's, so a lease from when the database received each update is the earlier
      // bound and two leases from the worker's read cap the renewal.
      clock = new TestClock('2100-01-01T00:00:00Z');
      const at = (ms: number) => Date.parse('2100-01-01T00:00:00Z') + ms;
      const { q, state, started, released } = scriptedQueue(3000);
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await database.forSystem((tx) => tx.update(jobs).set({ lockedUntil: new Date(at(31_000)) })
          .where(eq(jobs.id, jobId)));
        clock.advance(1000);
        await until(async () => state.starts.length >= 1
          && (await row(jobId)).lockedUntil!.getTime() === at(7000), 400);
        clock.advance(3500);
        await until(async () => (await row(jobId)).lockedUntil!.getTime() === at(7500), 400);
      } finally { released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.heartbeat_failed')).toEqual([]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
    it('waits for a connected renewal whose commit runs past its limit, and starts no second one meanwhile', async () => {
      // A 4500 ms lease: a tick of 1500 ms, 750 ms per statement once connected, retries after 150 ms. The first
      // renewal's update returns at once, and its commit then takes 1125 ms: past the update's limit, inside the
      // whole transaction's (it is abandoned only 2 * 750 + 250 ms after it got its connection).
      let inFlight = 0, most = 0;
      const { q, state, started, released } = scriptedQueue(4500, (call, run, inside) => {
        inFlight++; most = Math.max(most, inFlight);
        const renewal = call > 1 ? run() : database.forSystem(async (tx) => {
          clock.advance(100);
          const renewed = await inside(tx);
          await delay(1125);
          return renewed;
        });
        return renewal.finally(() => { inFlight--; });
      });
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await until(async () => state.starts.length >= 2, 600);
        // The next renewal is due a tick after the slow one got its connection, not a retry after its limit.
        expect(since(state.starts, 0, 1)).toBeGreaterThanOrEqual(1500 - 5);
        expect(since(state.starts, 0, 1)).toBeLessThanOrEqual(1500 + 250);
        expect(most).toBe(1);
      } finally { released.resolve(); await active; log.restore(); }
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
    });
    it('keeps one renewal in flight per job while the pool is saturated and renews each once when it frees', async () => {
      // A 1500 ms lease: a tick of 500 ms, so each job's first renewal starts 500 ms in, runs out of its connection
      // wait at 1000 ms and is abandoned at 1250 ms. The pool frees at 1100 ms.
      const pool = latch();
      let saturated = true, inFlight = 0, most = 0;
      const script = <T,>(_: number, run: () => Promise<T>) => {
        if (!saturated) return run();
        inFlight++; most = Math.max(most, inFlight);
        return pool.promise.then(run).finally(() => { inFlight--; });
      };
      const queues = Array.from({ length: 5 }, () => scriptedQueue(1500, script, { perGymConcurrency: 5 }));
      const log = capture();
      const ids: string[] = [];
      for (let n = 0; n < 5; n++) ids.push((await queues[0]!.q.enqueue('work', {}, options)).jobId);
      const active: Promise<boolean>[] = [];
      try {
        let from = 0;
        for (const { q, started } of queues) {
          active.push(q.runNext()); await started.promise;
          from ||= performance.now();
        }
        await delay(Math.max(0, from + 1100 - performance.now()));
        expect(queues.map(({ state }) => state.starts.length)).toEqual([1, 1, 1, 1, 1]);
        expect(most).toBe(5);
        clock.advance(100); saturated = false; pool.resolve();
        await until(async () => (await rows()).every((job) => job.lockedUntil!.getTime() === Date.parse('2026-01-01T00:00:01.600Z')));
        expect(queues.map(({ state }) => state.starts.length)).toEqual([1, 1, 1, 1, 1]);
      } finally {
        pool.resolve(); for (const { released } of queues) released.resolve();
        await Promise.all(active); log.restore();
      }
      const failures = log.events('jobs.heartbeat_failed').map(({ jobId }) => jobId);
      expect(new Set(failures).size).toBe(failures.length);
      expect((await rows()).map(({ status }) => status)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded', 'succeeded']);
      expect(log.events('jobs.lease_lost')).toEqual([]);
    });
    it('serves at most two queued renewals per job and no burst when a full pool frees at 1600 ms', async () => {
      // The same 1500 ms lease: each job's first renewal starts 500 ms in, runs out of its connection wait at 1000 ms
      // and is abandoned at 1250 ms; the second, queued behind it, is kept until the first settles. The pool frees at
      // 1600 ms, once every job has queued its second call.
      const pool = latch();
      let saturated = true, inFlight = 0, most = 0, served = 0;
      const script = <T,>(_: number, run: () => Promise<T>) => {
        if (!saturated) return run();
        inFlight++; most = Math.max(most, inFlight);
        return pool.promise.then(() => { served++; return run(); }).finally(() => { inFlight--; });
      };
      const queues = Array.from({ length: 3 }, () => scriptedQueue(1500, script, { perGymConcurrency: 3 }));
      const log = capture();
      for (let n = 0; n < 3; n++) await queues[0]!.q.enqueue('work', {}, options);
      const active: Promise<boolean>[] = [];
      try {
        let from = 0;
        for (const { q, started } of queues) {
          active.push(q.runNext()); await started.promise;
          from ||= performance.now();
        }
        await until(async () => queues.every(({ state }) => state.starts.length >= 2));
        await delay(Math.max(0, from + 1600 - performance.now()));
        expect(queues.map(({ state }) => state.starts.length)).toEqual([2, 2, 2]);
        expect(most).toBe(6);
        clock.advance(100); saturated = false; pool.resolve();
        await until(async () => (await rows()).every((job) => job.lockedUntil!.getTime() === Date.parse('2026-01-01T00:00:01.600Z')));
        await until(async () => served === 6);
        expect(queues.map(({ state }) => state.starts.length)).toEqual([2, 2, 2]);
      } finally {
        pool.resolve(); for (const { released } of queues) released.resolve();
        await Promise.all(active); log.restore();
      }
      const failures = log.events('jobs.heartbeat_failed').map(({ jobId }) => jobId);
      expect(new Set(failures).size).toBe(failures.length);
      expect((await rows()).map(({ status }) => status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
      expect(log.events('jobs.lease_lost')).toEqual([]);
    });
    /**
     * A 1500 ms lease (renewals limited to 250 ms once connected) whose renewals fail until less than 250 ms of it is
     * left; the next one is held until `release` and then renewed, or held for good.
     */
    function nearlyOverQueue(release: 'later' | 'never') {
      const holding = latch(), hold = latch(), times = { from: Infinity, renewed: 0 };
      const queue = scriptedQueue(1500, <T,>(_: number, run: () => Promise<T>) => {
        if (performance.now() - times.from < 1260) return Promise.reject(new Error('connection dropped'));
        holding.resolve();
        if (release === 'never') return never<T>();
        return hold.promise.then(run).then((renewed) => { times.renewed = performance.now(); return renewed; });
      });
      return { ...queue, holding, hold, times };
    }
    it('waits briefly for a renewal in flight when the handler ends with the lease nearly over', async () => {
      const { q, state, started, released, holding, hold, times } = nearlyOverQueue('later');
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise; times.from = performance.now();
        await holding.promise;
        released.resolve();
        setTimeout(() => hold.resolve(), 100);
        await active;
      } finally { released.resolve(); hold.resolve(); await active; log.restore(); }
      expect(times.renewed).toBeGreaterThan(0);
      expect(state.others.at(-1)!).toBeGreaterThanOrEqual(times.renewed);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1, lockToken: null });
    });
    it('acknowledges before a renewal in flight settles when the lease has time left', async () => {
      const holding = latch(), hold = latch();
      let settled = 0;
      const { q, state, started, released } = scriptedQueue(1500, (_, run) => {
        holding.resolve();
        return hold.promise.then(run).finally(() => { settled = performance.now(); });
      });
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        await holding.promise;
        released.resolve();
        await active;
        expect(settled).toBe(0);
        expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1, lockToken: null });
      } finally { released.resolve(); hold.resolve(); await active; }
      await until(async () => settled > 0);
      expect(state.others.at(-1)!).toBeLessThan(settled);
    });
    it('ends the heartbeat within half a tick of the handler when a renewal in flight never settles', async () => {
      const { q, state, started, released, holding, times } = nearlyOverQueue('never');
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      let ended: number;
      try {
        await started.promise; times.from = performance.now();
        await holding.promise;
        ended = performance.now(); released.resolve();
        await active;
      } finally { released.resolve(); await active; }
      const acknowledged = state.others.at(-1)! - ended;
      expect(acknowledged).toBeGreaterThanOrEqual(250 - 5);
      expect(acknowledged).toBeLessThan(250 + 200);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1, lockToken: null });
    });
    it('skips the wait for a renewal in flight when the handler ends after the lease has run out', async () => {
      // A 1500 ms lease whose renewals fail until 1400 ms in; the next one gets its connection and hangs, well within
      // its limit when the handler ends at 1550 ms. The lease is over in real time (the test clock stands still, so the
      // acknowledgement still matches), so the acknowledgement neither waits for that call nor makes another.
      const holding = latch(), times = { from: Infinity };
      const { q, state, started, released } = scriptedQueue(1500, <T,>(_: number, __: () => Promise<T>, inside: (tx: unknown) => Promise<T>) => {
        if (performance.now() - times.from < 1400) return Promise.reject(new Error('connection dropped'));
        holding.resolve();
        return inside(hungTx);
      });
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      let ended: number, calls: number;
      try {
        await started.promise; times.from = performance.now();
        await holding.promise;
        await delay(Math.max(0, times.from + 1550 - performance.now()));
        calls = state.starts.length; ended = performance.now(); released.resolve();
        await active;
      } finally { released.resolve(); await active; }
      expect(state.others.at(-1)! - ended).toBeLessThan(150);
      expect(state.starts.length).toBe(calls);
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1, lockToken: null });
    });
    it('logs a lost lease once when the renewal the acknowledgement waits for answers that it no longer holds it', async () => {
      const { q, started, released, holding, hold, times } = nearlyOverQueue('later');
      const log = capture();
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise; times.from = performance.now();
        await holding.promise;
        released.resolve();
        // The lease runs out before the held renewal reaches the database, so its update matches no row.
        setTimeout(() => { clock.advance(2000); hold.resolve(); }, 100);
        await active;
      } finally { released.resolve(); hold.resolve(); await active; log.restore(); }
      expect(times.renewed).toBeGreaterThan(0);
      expect(log.events('jobs.lease_lost')).toEqual([expect.objectContaining({ jobId, gymId: gymA })]);
      // Neither the lost lease's acknowledgement nor anything else touched the row: it waits for its next worker.
      expect(await row(jobId)).toMatchObject({ status: 'running', attempts: 1 });
    });

    it('keeps renewing after a failed renewal so a second worker cannot reclaim the job', async () => {
      const { q, state, fail } = flakyQueue(), q2 = queue({ leaseMs: 900 }), log = capture();
      const started = latch(), held = latch();
      q.handle('work', async () => { started.resolve(); await held.promise; });
      q2.handle('work', async () => { throw new Error('must not run'); });
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise; fail(1);
        await until(async () => state.rejected === 1);
        clock.advance(600);
        await until(async () => (await row(jobId)).lockedUntil!.getTime() > firstLease);
        clock.advance(400);
        expect(await q2.runNext()).toBe(false);
      } finally { held.resolve(); await active; log.restore(); }
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId, gymId: gymA })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
    });
    it('logs one failure for renewals that fail in a row and renews on the next try that reaches the database', async () => {
      const { q, state, fail } = flakyQueue(), log = capture();
      const started = latch(), held = latch();
      q.handle('work', async () => { started.resolve(); await held.promise; });
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      try {
        await started.promise;
        const before = state.calls; fail(2);
        await until(async () => state.rejected === 2);
        clock.advance(600);
        await until(async () => (await row(jobId)).lockedUntil!.getTime() > firstLease);
        // The two rejected tries, each retried a tenth of a tick later, then the third renewed.
        expect(state.calls - before).toBeGreaterThanOrEqual(3);
      } finally { held.resolve(); await active; log.restore(); }
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
      expect(log.events('jobs.heartbeat_failed')).toEqual([expect.objectContaining({ jobId })]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
    });
    it('keeps a final attempt running past its first lease after a failed renewal', async () => {
      const { q, state, fail } = flakyQueue(), other = queue({ leaseMs: 900 }), log = capture();
      const started = latch(), held = latch();
      q.handle('work', async () => { started.resolve(); await held.promise; });
      other.handle('work', async () => { throw new Error('must not run'); });
      const { jobId } = await q.enqueue('work', {}, { ...options, maxAttempts: 1 });
      const active = q.runNext();
      try {
        await started.promise; fail(1);
        await until(async () => state.rejected === 1);
        clock.advance(600);
        await until(async () => (await row(jobId)).lockedUntil!.getTime() > firstLease);
        clock.advance(400);
        expect(await other.runNext()).toBe(false);
        expect(await row(jobId)).toMatchObject({ status: 'running', attempts: 1, lastError: null });
      } finally { held.resolve(); await active; log.restore(); }
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1, lastError: null });
    });
    it('stops renewing once the lease is lost and leaves the job to its next worker', async () => {
      const { q, state } = flakyQueue(), q2 = queue({ leaseMs: 900 }), log = capture();
      const started = latch(), held = latch(), replacementStarted = latch(), replacementHeld = latch();
      let replacementAttempt: number | undefined;
      q.handle('work', async () => { started.resolve(); await held.promise; });
      q2.handle('work', async (_, c) => { replacementAttempt = c.attempt; replacementStarted.resolve(); await replacementHeld.promise; });
      const { jobId } = await q.enqueue('work', {}, options);
      const active = q.runNext();
      let replacement: Promise<boolean> | undefined;
      try {
        await started.promise;
        clock.advance(1001);
        await until(async () => log.events('jobs.lease_lost').length > 0);
        const calls = state.calls;
        await delay(700);
        expect(state.calls).toBe(calls);
        expect(log.events('jobs.lease_lost')).toEqual([expect.objectContaining({ jobId, gymId: gymA })]);
        expect(log.events('jobs.heartbeat_failed')).toEqual([]);
        replacement = q2.runNext(); await replacementStarted.promise;
        expect(replacementAttempt).toBe(2);
        const current = await row(jobId);
        held.resolve(); await active;
        expect(await row(jobId)).toMatchObject({ status: 'running', attempts: 2, lockToken: current.lockToken });
      } finally {
        held.resolve(); replacementHeld.resolve(); await Promise.all([active, replacement]); log.restore();
      }
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 2 });
    });
    it('logs neither event for a handler that finishes within one tick', async () => {
      const { q } = flakyQueue(), log = capture();
      q.handle('work', async () => {});
      const { jobId } = await q.enqueue('work', {}, options);
      try { expect(await q.runNext()).toBe(true); await delay(400); } finally { log.restore(); }
      expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
      expect(log.events('jobs.heartbeat_failed')).toEqual([]);
      expect(log.events('jobs.lease_lost')).toEqual([]);
    });
    describe('clock skew', () => {
      /** A worker clock that keeps time with the database's clock, `offsetMs` from it; `shift` moves it on. */
      async function workerClock(offsetMs: number) {
        const base = await databaseOffset() + offsetMs;
        let shifted = 0;
        return { now: () => new Date(Date.now() + base + shifted), shift(ms: number) { shifted += ms; } };
      }
      /** A queue with a 900 ms lease (a renewal each 300 ms) whose `run(count)` runs one job for `count` renewals. */
      function skewQueue(workerClock: { now(): Date }) {
        const state = { running: false, renewals: 0 };
        const forSystem: typeof database.forSystem = (fn) => state.running
          ? database.forSystem(fn).finally(() => { state.renewals++; }) : database.forSystem(fn);
        const q = new PostgresJobs({ database: { ...database, forSystem }, clock: workerClock, leaseMs: 900 });
        let held = latch();
        q.handle('work', async () => { state.running = true; await held.promise; state.running = false; });
        return {
          async run(count: number) {
            held = latch();
            const from = state.renewals, { jobId } = await q.enqueue('work', {}, options);
            const active = q.runNext();
            try { await until(async () => state.renewals >= from + count); } finally { held.resolve(); await active; }
            expect(await row(jobId)).toMatchObject({ status: 'succeeded', attempts: 1 });
          },
        };
      }
      const skews = (log: ReturnType<typeof capture>) => log.lines.map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => entry.event === 'jobs.clock_skew');
      it('warns once with the skew when the worker clock runs a minute behind the database', async () => {
        const { run } = skewQueue(await workerClock(-60_000)), log = capture();
        try { await run(1); } finally { log.restore(); }
        expect(skews(log)).toEqual([{ time: expect.any(String), level: 'warn', event: 'jobs.clock_skew', skewMs: 60_000 }]);
        expect(log.lines.filter((line) => !line.includes('jobs.clock_skew'))).toEqual([]);
      });
      it('warns with a negative skew when the worker clock runs a minute ahead of the database', async () => {
        const { run } = skewQueue(await workerClock(60_000)), log = capture();
        try { await run(1); } finally { log.restore(); }
        expect(skews(log)).toEqual([expect.objectContaining({ level: 'warn', skewMs: -60_000 })]);
      });
      it('warns at most once per ten minutes of the worker clock', async () => {
        const worker = await workerClock(-60_000), { run } = skewQueue(worker), log = capture();
        try {
          await run(3);
          expect(skews(log)).toHaveLength(1);
          // Ten minutes on, the worker clock runs nine minutes ahead of the database's.
          worker.shift(600_000);
          await run(1);
        } finally { log.restore(); }
        expect(skews(log)).toEqual([expect.objectContaining({ skewMs: 60_000 }), expect.objectContaining({ skewMs: -540_000 })]);
      });
      it('logs nothing for a worker clock a few seconds off', async () => {
        const ahead = skewQueue(await workerClock(3000)), behind = skewQueue(await workerClock(-3000)), log = capture();
        try { await ahead.run(2); await behind.run(2); } finally { log.restore(); }
        expect(log.lines).toEqual([]);
      });
    });
  });
  it('marks an expired final attempt failed instead of leaving it running forever', async () => {
    const q = queue({ leaseMs: 1000 }); const started = latch(), held = latch();
    q.handle('work', async () => { started.resolve(); await held.promise; });
    const { jobId } = await q.enqueue('work', {}, { ...options, maxAttempts: 1 });
    const dueAt = clock.now();
    const active = q.runNext(); await started.promise;
    const expiredAt = (await row(jobId)).lockedUntil!;
    clock.advance(6 * 3_600_000);
    try { expect(await queue().runNext()).toBe(false); }
    finally { held.resolve(); await active; }
    // The lease end is when it finished; the row keeps the time it was due.
    expect(await row(jobId)).toMatchObject({ status: 'failed', attempts: 1, runAt: dueAt, finishedAt: expiredAt,
      lastError: 'Lease expired after final attempt' });
    expect((await new PostgresJobStatsQuery(database).get(gymA)).oldestFailureAt).toBe(expiredAt.toISOString());
  });
  it('waits only for the target gym live leases, allowing crashed leases to expire', async () => {
    const q = queue(), started = latch(), held = latch(), checked = latch();
    q.handle('drain', async () => { started.resolve(); await held.promise; });
    await q.enqueue('drain', {}, options);
    const active = q.runNext(); await started.promise;
    try {
      await waitForGymJobs(gymB, { clock, scope: database.forGym });
      let drained = false;
      const scope: typeof database.forGym = async (gymId, fn) => {
        const result = await database.forGym(gymId, fn); checked.resolve(); return result;
      };
      const waiting = waitForGymJobs(gymA, { clock, scope }).then(() => { drained = true; });
      await checked.promise;
      expect(drained).toBe(false);
      clock.advance(30_001);
      await waiting;
      expect(drained).toBe(true);
    } finally { held.resolve(); await active; }
  });
  it('sleeps until the earliest lease instead of polling every 100 ms while a job holds it', async () => {
    const q = queue(), started = latch(), held = latch();
    q.handle('drain', async () => { started.resolve(); await held.promise; });
    await q.enqueue('drain', {}, options);
    const active = q.runNext(); await started.promise;
    let reads = 0;
    const scope: typeof database.forGym = async (gymId, fn) => { reads++; return database.forGym(gymId, fn); };
    const sleeps: number[] = [];
    try {
      await waitForGymJobs(gymA, { clock, scope, sleep: async ms => { sleeps.push(ms); clock.advance(ms); } });
    } finally { held.resolve(); await active; }
    expect(sleeps.length).toBeLessThanOrEqual(31);
    expect(sleeps.every(ms => ms > 0 && ms <= 1000)).toBe(true);
    expect(reads).toBe(sleeps.length + 1);
    expect(reads).toBeLessThanOrEqual(32);
  });
  it('bounds the drain wait while a gym still holds a live lease', async () => {
    const q = queue(), started = latch(), held = latch();
    q.handle('drain', async () => { started.resolve(); await held.promise; });
    await q.enqueue('drain', {}, options);
    const active = q.runNext(); await started.promise;
    try {
      await expect(waitForGymJobs(gymA, { clock, scope: database.forGym, timeoutMs: 10 }))
        .rejects.toMatchObject({ code: 'unavailable' });
    } finally { held.resolve(); await active; }
  });
  it('stops claiming and waits for active handlers on graceful shutdown', async () => {
    const q = queue(); const held = latch(), started = latch();
    q.handle('work', async () => { started.resolve(); await held.promise; });
    await q.enqueue('work', {}, options); await q.enqueue('work', {}, options);
    const worker = q.start({ concurrency: 1, pollMs: 5 });
    expect(() => q.start()).toThrow('already started');
    await started.promise;
    let stopped = false;
    const stopping = worker.stop().then(() => { stopped = true; });
    await delay(20); expect(stopped).toBe(false);
    held.resolve(); await stopping;
    expect((await rows()).map((r) => r.status).sort()).toEqual(['pending', 'succeeded']);
    const again = q.start(); await again.stop();
  });
  it('claims nothing while paused and wraps each execution (restore gate)', async () => {
    const q = queue(); let paused = true; const wrapped: string[] = [];
    q.handle('work', async () => { wrapped.push('run'); });
    const { jobId: id } = await q.enqueue('work', {}, options);
    const worker = q.start({ pollMs: 5, paused: async () => paused,
      around: async (execute) => { wrapped.push('enter'); try { await execute(); } finally { wrapped.push('leave'); } } });
    await delay(40);
    expect((await row(id)).status).toBe('pending');
    paused = false;
    await until(async () => (await row(id)).status === 'succeeded');
    await worker.stop();
    expect(wrapped).toEqual(['enter', 'run', 'leave']);
  });
});

describe('timezone scheduling and health statistics', () => {
  it('fans out per gym, deduplicates concurrent schedulers, and catches up after restart', async () => {
    const gyms: Pick<JobOptions, 'gymId' | 'timezone'>[] = [
      { gymId: gymA, timezone: 'UTC' }, { gymId: gymB, timezone: 'America/Vancouver' },
    ];
    const make = () => { const q = queue({ listGyms: async () => gyms, maxScheduledPerTick: 2 }); q.schedule('daily', '* * * * *', async () => {}); return q; };
    const q = make();
    await Promise.all([q.scheduleDue(), make().scheduleDue()]);
    expect(await rows()).toHaveLength(2);
    clock.advance(180_000);
    await make().scheduleDue(); expect(await rows()).toHaveLength(6);
    await make().scheduleDue(); expect(await rows()).toHaveLength(8);
    await q.scheduleDue(); expect(await rows()).toHaveLength(8);
    expect((await rows()).filter((r) => r.gymId === gymB).every((r) =>
      (r.payload as { timezone: string }).timezone === 'America/Vancouver')).toBe(true);
  });
  it('shifts a spring-forward daily job and fires fall-back local time only once', async () => {
    const make = (expression: string) => {
      const q = queue({ listGyms: async () => [{ ...options, timezone: 'America/New_York' }] }); q.schedule('daily', expression, async () => {}); return q;
    };
    clock.set('2026-03-07T07:30:00Z'); await make('30 2 * * *').scheduleDue();
    clock.set('2026-03-08T07:31:00Z'); await make('30 2 * * *').scheduleDue();
    expect((await rows()).map((r) => r.runAt.toISOString()).sort()).toEqual([
      '2026-03-07T07:30:00.000Z', '2026-03-08T07:30:00.000Z',
    ]);
    await database.forSystem((tx) => tx.delete(jobs));
    clock.set('2026-10-31T05:30:00Z'); await make('30 1 * * *').scheduleDue();
    clock.set('2026-11-01T05:31:00Z'); await make('30 1 * * *').scheduleDue();
    clock.set('2026-11-01T06:31:00Z'); await make('30 1 * * *').scheduleDue();
    expect(await rows()).toHaveLength(2);
    clock.set('2026-11-02T06:31:00Z'); await make('30 1 * * *').scheduleDue();
    expect(await rows()).toHaveLength(3);
    expect(occurrenceKey(new Date('2026-11-01T05:30Z'), 'America/New_York'))
      .toBe(occurrenceKey(new Date('2026-11-01T06:30Z'), 'America/New_York'));
  });
  it('validates five-field schedules and requires a tenancy enumeration provider', async () => {
    for (const expr of ['bad', '0 0 0 * * *', '99 * * * *', 'H * * * *'])
      expect(() => queue().schedule('job', expr, async () => {})).toThrow();
    const q = queue(); q.schedule('job', '* * * * *', async () => {});
    await expect(q.scheduleDue()).rejects.toThrow('listGyms');
    expect(() => q.start()).toThrow('listGyms');
    expect([...cronOccurrences('0 0 * * *', 'UTC', new Date('2026-01-01Z'), new Date('2026-01-03Z'))])
      .toEqual([new Date('2026-01-02Z'), new Date('2026-01-03Z')]);
  });
  it('returns only scoped counts and oldest pending and failure times without payloads or errors', async () => {
    const q = queue();
    await q.enqueue('a', { private: 'payload' }, options);
    clock.advance(1000); await q.enqueue('b', {}, options);
    const c = await q.enqueue('c', {}, options), d = await q.enqueue('d', {}, options);
    await database.forSystem(async (tx) => {
      await tx.update(jobs).set({ status: 'succeeded' }).where(eq(jobs.id, c.jobId));
      await tx.update(jobs).set({ status: 'failed', lastError: 'private error' }).where(eq(jobs.id, d.jobId));
    });
    await q.enqueue('other', {}, { ...options, gymId: gymB });
    await q.enqueueSystem('install', {}, { timezone: 'UTC' });
    const stats = new PostgresJobStatsQuery(database);
    expect(await stats.get(gymA)).toEqual({ pending: 2, running: 0, succeeded: 1, failed: 1,
      oldestPendingAt: '2026-01-01T00:00:00.000Z', oldestFailureAt: '2026-01-01T00:00:01.000Z',
      // The version digests `id:run_at:failure_count`, the time in microseconds since the epoch. This row was failed
      // by hand, so its failure count is still 0.
      failedVersion: createHash('md5').update(`${d.jobId}:${Date.parse('2026-01-01T00:00:01.000Z') * 1000}:0`).digest('hex') });
    expect(await stats.get(gymB)).toMatchObject({ pending: 1, succeeded: 0, failed: 0, failedVersion: 'none' });
    expect(await stats.get(uuidv7())).toEqual({ pending: 0, running: 0, succeeded: 0, failed: 0, oldestPendingAt: null,
      oldestFailureAt: null, failedVersion: 'none' });
    expect((await database.forGym(gymA, (tx) => tx.select().from(jobs))).every((r) => r.gymId === gymA)).toBe(true);
  });
  it('finds the earliest retained final failure for the gym and clears it when none remain', async () => {
    const q = queue();
    q.handle('failure', async () => { clock.advance(1000); throw new Error('private failure'); });
    const stats = new PostgresJobStatsQuery(database);
    const failed: string[] = [];
    for (let n = 0; n < 3; n++) {
      failed.push((await q.enqueue('failure', {}, { ...options, maxAttempts: 1, idempotencyKey: String(n) })).jobId);
      await q.runNext();
    }
    await q.enqueue('pending', {}, { ...options, runAt: new Date('2025-01-01Z') });
    await database.forSystem(async (tx) => {
      await tx.insert(jobs).values([
        { gymId: gymB, name: 'foreign', status: 'failed', runAt: new Date('2024-01-01Z'), idempotencyKey: 'foreign' },
        { gymId: null, name: 'install', status: 'failed', runAt: new Date('2023-01-01Z'), idempotencyKey: 'install' },
      ]);
    });
    expect(await stats.get(gymA)).toMatchObject({ failed: 3, oldestFailureAt: '2026-01-01T00:00:01.000Z' });
    await database.forSystem(tx => tx.delete(jobs).where(eq(jobs.id, failed[0]!)));
    expect(await stats.get(gymA)).toMatchObject({ failed: 2, oldestFailureAt: '2026-01-01T00:00:02.000Z' });
    await database.forSystem(tx => tx.delete(jobs).where(inArray(jobs.id, failed)));
    expect(await stats.get(gymA)).toMatchObject({ failed: 0, oldestFailureAt: null });
  });
});

describe('schedule cursors', () => {
  const gyms: Pick<JobOptions, 'gymId' | 'timezone'>[] = [{ gymId: gymA, timezone: 'UTC' }];
  const make = (expression = '*/5 * * * *') => {
    const q = queue({ listGyms: async () => gyms }); q.schedule('tick', expression, async () => {}); return q;
  };
  const cursors = () => database.forSystem((tx) => tx.select().from(jobScheduleCursors));
  const occurrences = async () => (await rows()).map((r) => (r.payload as { schedule: { at: string } }).schedule.at.slice(11, 16)).sort();
  it('catches up from the cursor, so pruned history is never enqueued again', async () => {
    clock.set('2026-01-01T00:02:00Z');
    await make().scheduleDue();
    expect(await cursors()).toMatchObject([{ gymId: gymA, name: 'tick', expression: '*/5 * * * *', timezone: 'UTC',
      lastOccurrence: new Date('2026-01-01T00:01:59.999Z') }]);
    expect(await rows()).toEqual([]);
    clock.set('2026-01-01T00:21:00Z');
    await make().scheduleDue();
    expect(await occurrences()).toEqual(['00:05', '00:10', '00:15', '00:20']);
    expect((await cursors())[0]!.lastOccurrence).toEqual(new Date('2026-01-01T00:20:00Z'));
    await database.forSystem((tx) => tx.delete(jobs));
    clock.set('2026-01-01T00:26:00Z');
    await make().scheduleDue();
    expect(await occurrences()).toEqual(['00:25']);
    expect(await cursors()).toHaveLength(1);
  });
  it('seeds a missing cursor once from the newest occurrence row on upgrade, without skipping or repeating', async () => {
    await make().scheduleDue();
    clock.set('2026-01-01T00:10:00Z'); await make().scheduleDue();
    // The previous release kept no cursor: its newest occurrence row was the watermark.
    await database.forSystem((tx) => tx.delete(jobScheduleCursors));
    expect(await occurrences()).toEqual(['00:00', '00:05', '00:10']);
    clock.set('2026-01-01T00:31:00Z');
    await Promise.all([make().scheduleDue(), make().scheduleDue()]);
    expect(await occurrences()).toEqual(['00:00', '00:05', '00:10', '00:15', '00:20', '00:25', '00:30']);
    expect(await cursors()).toMatchObject([{ lastOccurrence: new Date('2026-01-01T00:30:00Z') }]);
  });
  it('starts a new generation when the expression or timezone changes', async () => {
    clock.set('2026-01-01T00:00:30Z'); await make().scheduleDue();
    clock.set('2026-01-01T00:07:30Z'); await make('*/2 * * * *').scheduleDue();
    // A new generation starts at the current minute; it does not replay another generation's history.
    expect(await cursors()).toMatchObject([{ expression: '*/2 * * * *', lastOccurrence: new Date('2026-01-01T00:06:59.999Z') }]);
    expect(await occurrences()).toEqual(['00:00']);
    clock.set('2026-01-01T00:12:30Z'); await make().scheduleDue();
    // A returning expression starts now too, despite its retained occurrence history.
    expect(await occurrences()).toEqual(['00:00']);
    gyms[0] = { gymId: gymA, timezone: 'America/Vancouver' };
    try {
      clock.set('2026-01-01T00:15:30Z'); await make().scheduleDue();
      expect(await cursors()).toMatchObject([{ timezone: 'America/Vancouver', lastOccurrence: new Date('2026-01-01T00:15:00Z') }]);
      expect(await occurrences()).toEqual(['00:00', '00:15']);
      gyms[0] = { gymId: gymA, timezone: 'UTC' };
      clock.set('2026-01-01T00:30:30Z'); await make().scheduleDue();
      expect(await occurrences()).toEqual(['00:00', '00:15', '00:30']);
    } finally { gyms[0] = { gymId: gymA, timezone: 'UTC' }; }
  });
  it('decides history seeding per schedule when one gym has a replaced and a cursorless schedule in the same tick', async () => {
    const make = (expression: string) => {
      const q = queue({ listGyms: async () => gyms });
      q.schedule('replaced', expression, async () => {}); q.schedule('upgrade', '*/5 * * * *', async () => {});
      return q;
    };
    const times = async (name: string) => (await rows()).filter((r) => r.name === name)
      .map((r) => (r.payload as { schedule: { at: string } }).schedule.at.slice(11, 16)).sort();
    clock.set('2026-01-01T00:00:00Z'); await make('*/5 * * * *').scheduleDue();
    clock.set('2026-01-01T00:10:00Z'); await make('*/10 * * * *').scheduleDue();
    await database.forSystem((tx) => tx.delete(jobScheduleCursors).where(eq(jobScheduleCursors.name, 'upgrade')));
    clock.set('2026-01-01T00:31:00Z'); await make('*/5 * * * *').scheduleDue();
    // 'replaced' returns to an expression with history and starts now; 'upgrade' has no cursor and inherits its history.
    expect(await times('replaced')).toEqual(['00:00', '00:10']);
    expect(await times('upgrade')).toEqual(['00:00', '00:05', '00:10', '00:15', '00:20', '00:25', '00:30']);
  });
  it.each(['invalid timezone', 'deleted gym'])('reports a gym with %s and schedules the next gym in the same tick', async (failure) => {
    const broken = failure === 'deleted gym' ? uuidv7() : gymA;
    const q = queue({ listGyms: async () => [
      { gymId: broken, timezone: failure === 'invalid timezone' ? 'Invalid/Timezone' : 'UTC' },
      { gymId: gymB, timezone: 'UTC' },
    ] });
    q.schedule('tick', '* * * * *', async () => {});
    const lines: string[] = [], previous = setLogSink(line => lines.push(line));
    try { await q.scheduleDue(); } finally { setLogSink(previous); }
    expect(lines.map(line => JSON.parse(line))).toMatchObject([
      { level: 'error', event: 'jobs.schedule_error', gymId: broken, error: { name: expect.any(String) } },
    ]);
    expect(await rows()).toMatchObject([{ gymId: gymB, name: 'tick' }]);
  });
  it.each(['ECONNREFUSED', 'CONNECTION_CLOSED', 'CONNECT_TIMEOUT', '08006', '57P01', '53300', '28P01', '57P04', '25006'].flatMap(code => [
    { code, stage: 'seed' }, { code, stage: 'enqueue' },
  ]))('ends a tick on wrapped $code during $stage without visiting later gyms', async ({ code, stage }) => {
    const visited: string[] = [];
    const outage = new Error('query failed', { cause: Object.assign(new Error('connection lost'), { code }) });
    const q = new PostgresJobs({ clock, listGyms: async () => [
      { gymId: gymA, timezone: 'UTC' }, { gymId: gymB, timezone: 'UTC' },
    ], database: { ...database, forGym: (gymId, fn) => {
      visited.push(gymId);
      if (stage === 'seed' || visited.length > 1) throw outage;
      return database.forGym(gymId, fn);
    } } });
    q.schedule('tick', '* * * * *', async () => {});
    await expect(q.scheduleDue()).rejects.toBe(outage);
    expect(visited).toEqual(stage === 'seed' ? [gymA] : [gymA, gymA]);
    expect(await rows()).toEqual([]);
  });
  it('does not persist a cursor for an invalid timezone and inherits history after it is corrected', async () => {
    let timezone = 'UTC';
    const q = queue({ listGyms: async () => [{ gymId: gymA, timezone }] });
    q.schedule('tick', '* * * * *', async () => {});
    await q.scheduleDue();
    await database.forSystem(tx => tx.delete(jobScheduleCursors));
    clock.advance(180_000); timezone = 'Invalid/Timezone';
    const previous = setLogSink(() => {});
    try { await q.scheduleDue(); } finally { setLogSink(previous); }
    expect(await database.forSystem(tx => tx.select().from(jobScheduleCursors))).toEqual([]);
    timezone = 'UTC'; await q.scheduleDue();
    expect(await rows()).toHaveLength(4);
  });
  it.each(['seed', 'enqueue'])('logs a failing schedule during %s and continues its gym\'s other schedules', async failure => {
    let calls = 0;
    const q = new PostgresJobs({ clock, listGyms: async () => [{ gymId: gymA, timezone: 'UTC' }],
      database: { ...database, forGym: (gymId, fn) => {
        calls++;
        // Bulk seed fails, then the bad schedule's individual seed fails; or seed succeeds and enqueue fails.
        if (calls === 2 || (failure === 'seed' && calls === 1)) throw new Error('bad schedule');
        return database.forGym(gymId, fn);
      } } });
    q.schedule('bad', '* * * * *', async () => {});
    q.schedule('good', '* * * * *', async () => {});
    const lines: string[] = [], previous = setLogSink(line => lines.push(line));
    try { await q.scheduleDue(); } finally { setLogSink(previous); }
    const logged = lines.map(line => JSON.parse(line) as Record<string, unknown>);
    // A failed seed of all missing schedules is logged once, without a schedule name, before the per-schedule seeds.
    expect(logged).toMatchObject([
      ...(failure === 'seed' ? [{ event: 'jobs.schedule_error', gymId: gymA, stage: 'seed_all' }] : []),
      { event: 'jobs.schedule_error', gymId: gymA, schedule: 'bad' },
    ]);
    expect(logged[0]).not.toHaveProperty(failure === 'seed' ? 'schedule' : 'stage');
    expect((await rows()).map(r => r.name)).toEqual(['good']);
  });
  it('seeds a single missing schedule once per tick, not in a shared attempt as well', async () => {
    const first = queue({ listGyms: async () => [{ gymId: gymA, timezone: 'UTC' }] });
    first.schedule('good', '* * * * *', async () => {});
    await first.scheduleDue();
    // Malformed history makes the upgrade seed of 'bad' fail on every tick.
    await database.forSystem(tx => tx.insert(jobs).values({ gymId: gymA, name: 'bad', status: 'succeeded', runAt: clock.now(),
      idempotencyKey: uuidv7(), payload: { version: 1, timezone: 'UTC', value: {}, schedule: { expression: '* * * * *', at: 'not a time' } } }));
    let failures = 0;
    const q = new PostgresJobs({ clock, listGyms: async () => [{ gymId: gymA, timezone: 'UTC' }],
      database: { ...database, forGym: async (gymId, fn) => {
        try { return await database.forGym(gymId, fn); } catch (error) { failures++; throw error; }
      } } });
    q.schedule('good', '* * * * *', async () => {}); q.schedule('bad', '* * * * *', async () => {});
    clock.advance(60_000);
    const lines: string[] = [], previous = setLogSink(line => lines.push(line));
    try { await q.scheduleDue(); await q.scheduleDue(); } finally { setLogSink(previous); }
    expect(failures).toBe(2);
    expect(lines.map(line => JSON.parse(line))).toMatchObject([
      { event: 'jobs.schedule_error', gymId: gymA, schedule: 'bad' }, { event: 'jobs.schedule_error', gymId: gymA, schedule: 'bad' },
    ]);
    expect((await rows()).filter(r => r.name === 'good')).toHaveLength(2);
  });
  it('schedules from the worker once per clock minute, not on every poll', async () => {
    const q = make(); const tick = vi.spyOn(q, 'scheduleDue');
    const worker = q.start({ pollMs: 2 });
    try {
      await until(async () => tick.mock.calls.length === 1); await delay(30);
      expect(tick).toHaveBeenCalledTimes(1);
      clock.advance(60_000);
      await until(async () => tick.mock.calls.length === 2); await delay(30);
      expect(tick).toHaveBeenCalledTimes(2);
    } finally { await worker.stop(); }
  });
});

describe('claim fairness', () => {
  const lease = (gymId: string | null, name = 'work') => ({ gymId, name, payload: { version: 1, timezone: 'UTC', value: {} },
    runAt: new Date('2025-12-31T00:00:00Z'), attempts: 1, maxAttempts: 3, status: 'running', lockToken: uuidv7(),
    lockedUntil: new Date('2026-01-01T00:01:00Z'), idempotencyKey: uuidv7() });
  it('skips every gym at its cap, install jobs included, and takes the earliest due job of the rest', async () => {
    const q = queue({ perGymConcurrency: 2 }); const seen: (string | null)[] = [];
    q.handle('work', async (_, c) => { seen.push(c.gymId); }); q.handleSystem('install', async () => { seen.push(null); });
    for (let n = 0; n < 200; n++) await q.enqueue('work', {}, { ...options, runAt: new Date(clock.now().getTime() - 60_000) });
    await q.enqueueSystem('install', {}, { timezone: 'UTC', runAt: new Date(clock.now().getTime() - 30_000) });
    await q.enqueue('work', {}, { ...options, gymId: gymB });
    // Gym A and the install bucket hold two live leases each; gym B holds one, below the cap.
    await database.forSystem((tx) => tx.insert(jobs).values([lease(gymA), lease(gymA), lease(null, 'install'), lease(null, 'install'), lease(gymB)]));
    expect(await q.runNext()).toBe(true);
    expect(await q.runNext()).toBe(false);
    expect(seen).toEqual([gymB]);
    // An expired lease frees its slot: gym A's oldest job runs next.
    await database.forSystem((tx) => tx.update(jobs).set({ lockedUntil: clock.now() }).where(eq(jobs.gymId, gymA)));
    expect(await q.runNext()).toBe(true);
    expect(seen).toEqual([gymB, gymA]);
  });
  it('counts live leases once per gym and lane, each lane against its own cap', async () => {
    const q = queue({ batch: { perGymConcurrency: 2 } }); const seen: string[] = [];
    q.handle('batch', async () => { seen.push('batch'); }, { lane: 'batch' }); q.handle('work', async () => { seen.push('work'); });
    await q.enqueue('work', {}, { ...options, runAt: new Date(clock.now().getTime() - 60_000) });
    await q.enqueue('batch', {}, options); await q.enqueue('batch', {}, options);
    // Gym A holds one live default lease (its cap) and one live batch lease (below the batch cap of two).
    await database.forSystem((tx) => tx.insert(jobs).values([lease(gymA), lease(gymA, 'batch')]));
    expect(await q.runNext()).toBe(true);
    expect(seen).toEqual(['batch']);
    // A second live batch lease fills the batch lane as well; the default lane stays full.
    await database.forSystem((tx) => tx.insert(jobs).values(lease(gymA, 'batch')));
    expect(await q.runNext()).toBe(false);
    expect(() => queue({ batch: { perGymConcurrency: 0 } })).toThrow();
  });
});

describe('batch lane', () => {
  it("runs a gym's other jobs while its batch lane is busy, one batch job per gym, and other gyms' alongside", async () => {
    const q = queue(), held = latch(), seen: string[] = [];
    const name = (gymId: string) => gymId === gymA ? 'A' : 'B';
    q.handle('batch', async (_, c) => { seen.push('batch ' + name(c.gymId)); await held.promise; }, { lane: 'batch' });
    q.handle('dispatch', async (_, c) => { seen.push('dispatch ' + name(c.gymId)); });
    await q.enqueue('batch', {}, options); await q.enqueue('batch', {}, options);
    await q.enqueue('dispatch', {}, options); await q.enqueue('batch', {}, { ...options, gymId: gymB });
    const first = q.runNext(); await until(async () => seen.length === 1);
    let other: Promise<boolean> | undefined;
    try {
      // Gym A's second batch job waits for its lane, gym A's dispatch doesn't, and gym B's batch lane is its own.
      expect(await q.runNext()).toBe(true);
      other = q.runNext(); await until(async () => seen.length === 3);
      expect(seen).toEqual(['batch A', 'dispatch A', 'batch B']);
      expect(await q.runNext()).toBe(false);
    } finally { held.resolve(); await Promise.all([first, other]); }
    expect(await q.runNext()).toBe(true);
    expect(seen.at(-1)).toBe('batch A');
  });
  it('puts a job registered with the batch lane in it, scheduled or not, and leaves one registered without in the default lane', async () => {
    const q = queue(), held = latch(), seen: string[] = [];
    q.handle('batch', async () => { seen.push('batch'); await held.promise; }, { lane: 'batch' });
    q.schedule('scan', '7 * * * *', async () => { seen.push('scan'); }, { lane: 'batch' });
    q.handle('work', async () => { seen.push('work'); }); q.handle('other', async () => { seen.push('other'); });
    for (const name of ['batch', 'scan', 'work', 'other']) await q.enqueue(name, {}, options);
    const first = q.runNext(); await until(async () => seen.length === 1);
    try {
      // The held batch job fills the gym's batch lane, so the scan waits and the default lane's first job runs; that job
      // has finished by then, so the second default-lane job runs as well.
      expect(await q.runNext()).toBe(true);
      expect(await q.runNext()).toBe(true);
      expect(await q.runNext()).toBe(false);
      expect(seen).toEqual(['batch', 'work', 'other']);
    } finally { held.resolve(); await first; }
    expect(await q.runNext()).toBe(true);
    expect(seen.at(-1)).toBe('scan');
  });
  it('records the batch lane registrations of the fake queue', () => {
    const fake = new FakeJobs(clock);
    fake.handle('batch', async () => {}, { lane: 'batch' }); fake.schedule('scan', '7 * * * *', async () => {}, { lane: 'batch' });
    fake.handle('work', async () => {});
    expect([...fake.batchJobs].sort()).toEqual(['batch', 'scan']);
  });
  it('keeps a worker slot for other jobs while batch jobs could fill them all', async () => {
    const q = queue(), held = latch(); const batches: string[] = [], dispatched: string[] = [];
    q.handle('batch', async (_, c) => { batches.push(c.gymId); await held.promise; }, { lane: 'batch' });
    q.handle('dispatch', async (_, c) => { dispatched.push(c.gymId); });
    await q.enqueue('batch', {}, options); await q.enqueue('batch', {}, { ...options, gymId: gymB });
    for (const invalid of [{ batchConcurrency: 0 }, { concurrency: 2, batchConcurrency: 3 }]) expect(() => startJobsWorker(q, invalid)).toThrow();
    // Two slots: one for batch work, so gym B's batch job waits although its own lane is free.
    const worker = startJobsWorker(q, { concurrency: 2, pollMs: 2 });
    try {
      await until(async () => batches.length === 1);
      await q.enqueue('dispatch', {}, { ...options, gymId: gymB });
      await until(async () => dispatched.length === 1);
      expect(batches).toEqual([gymA]);
    } finally { held.resolve(); await worker.stop(); }
  });
});

describe('notices lane', () => {
  const name = (gymId: string) => gymId === gymA ? 'A' : 'B';
  /** A queue with a held notice, a held batch job and a default-lane job, each recording `<job> <gym>` when it starts. */
  function lanes(extra: Parameters<typeof queue>[0] = {}) {
    const q = queue(extra), held = latch(), seen: string[] = [];
    q.handle('notice', async (_, c) => { seen.push('notice ' + name(c.gymId)); await held.promise; }, { lane: 'notices' });
    q.handle('batch', async (_, c) => { seen.push('batch ' + name(c.gymId)); await held.promise; }, { lane: 'batch' });
    q.handle('work', async (_, c) => { seen.push('work ' + name(c.gymId)); });
    q.handle('charge', async (_, c) => { seen.push('charge ' + name(c.gymId)); }, { lane: 'batch' });
    q.handle('notice2', async (_, c) => { seen.push('notice2 ' + name(c.gymId)); }, { lane: 'notices' });
    return { q, held, seen };
  }
  const status = async (jobName: string) => (await rows()).filter((r) => r.name === jobName).map((r) => r.status);
  it("runs the gym's default-lane and batch jobs while a notice is held", async () => {
    const { q, held, seen } = lanes();
    await q.enqueue('notice', {}, options);
    const worker = startJobsWorker(q, { concurrency: 4, pollMs: 2 });
    try {
      await until(async () => seen.length === 1);
      await q.enqueue('work', {}, options); await q.enqueue('charge', {}, options);
      await until(async () => (await status('work'))[0] === 'succeeded' && (await status('charge'))[0] === 'succeeded');
      expect(await status('notice')).toEqual(['running']);
    } finally { held.resolve(); await worker.stop(); }
  });
  it("runs a notice while the gym's batch job is held", async () => {
    const { q, held, seen } = lanes();
    await q.enqueue('batch', {}, options);
    const worker = startJobsWorker(q, { concurrency: 4, pollMs: 2 });
    try {
      await until(async () => seen.length === 1);
      await q.enqueue('notice2', {}, options);
      await until(async () => (await status('notice2'))[0] === 'succeeded');
      expect(await status('batch')).toEqual(['running']);
    } finally { held.resolve(); await worker.stop(); }
  });
  it('runs one notice per gym at a time by default, and as many as its notices cap allows', async () => {
    const one = lanes();
    await one.q.enqueue('notice', {}, options); await one.q.enqueue('notice2', {}, options);
    const first = one.q.runNext(); await until(async () => one.seen.length === 1);
    try {
      // The held notice fills the gym's notices lane, so the second one isn't claimed.
      expect(await one.q.runNext()).toBe(false);
      expect(await status('notice2')).toEqual(['pending']);
    } finally { one.held.resolve(); await first; }
    expect(await one.q.runNext()).toBe(true);
    expect(one.seen).toEqual(['notice A', 'notice2 A']);

    await database.forSystem((tx) => tx.delete(jobs));
    const two = lanes({ notices: { perGymConcurrency: 2 } });
    await two.q.enqueue('notice', {}, options); await two.q.enqueue('notice', {}, options);
    // Claimed one after the other (a claim that finds the claim lock taken skips its turn); both then run at once.
    const both = [two.q.runNext()]; await until(async () => two.seen.length === 1);
    try { both.push(two.q.runNext()); await until(async () => two.seen.length === 2); }
    finally { two.held.resolve(); await Promise.all(both); }
    expect(two.seen).toEqual(['notice A', 'notice A']);
    expect(() => queue({ notices: { perGymConcurrency: 0 } })).toThrow('notices.perGymConcurrency must be a positive integer');
  });
  it("keeps a slot for the default lane while one gym's batch job and another's notice are held", async () => {
    const { q, held, seen } = lanes();
    await q.enqueue('batch', {}, options); await q.enqueue('notice', {}, { ...options, gymId: gymB });
    // Three slots: batch and notice jobs together take two, and one stays for the default lane.
    const worker = startJobsWorker(q, { concurrency: 3, pollMs: 2 });
    try {
      await until(async () => seen.length === 2);
      await q.enqueue('notice2', {}, options); await q.enqueue('work', {}, options);
      await until(async () => (await status('work'))[0] === 'succeeded');
      // Gym A's notices lane is free, but the worker has no slot left for a notice.
      await delay(50);
      expect(await status('notice2')).toEqual(['pending']);
      expect(seen.sort()).toEqual(['batch A', 'notice B', 'work A']);
    } finally { held.resolve(); await worker.stop(); }
  });
  it("keeps the second of two slots for the default lane while a gym's batch job is held", async () => {
    const { q, held, seen } = lanes();
    await q.enqueue('batch', {}, options);
    const worker = startJobsWorker(q, { concurrency: 2, pollMs: 2 });
    try {
      await until(async () => seen.length === 1);
      // Gym B's notices lane and gym A's are free, yet both notices wait: the batch job holds the one shared slot.
      await q.enqueue('notice', {}, { ...options, gymId: gymB }); await q.enqueue('notice2', {}, options);
      await q.enqueue('work', {}, options);
      await until(async () => (await status('work'))[0] === 'succeeded');
      await delay(50);
      expect(await status('notice')).toEqual(['pending']);
      expect(await status('notice2')).toEqual(['pending']);
    } finally { held.resolve(); await worker.stop(); }
  });
  it('shares a single slot between every lane, one job after another', async () => {
    const q = queue(); let active = 0, most = 0; const seen: string[] = [];
    const job = (label: string) => async () => {
      active++; most = Math.max(most, active); seen.push(label);
      await delay(20); active--;
    };
    q.handle('notice', job('notice'), { lane: 'notices' }); q.handle('batch', job('batch'), { lane: 'batch' });
    q.handle('work', job('work'));
    for (const jobName of ['notice', 'batch', 'work']) await q.enqueue(jobName, {}, options);
    // Gym B's jobs would otherwise run alongside gym A's in their own lanes.
    for (const jobName of ['notice', 'batch', 'work']) await q.enqueue(jobName, {}, { ...options, gymId: gymB });
    const worker = startJobsWorker(q, { concurrency: 1, pollMs: 2 });
    try { await until(async () => (await rows()).every((r) => r.status === 'succeeded')); } finally { await worker.stop(); }
    expect(seen.sort()).toEqual(['batch', 'batch', 'notice', 'notice', 'work', 'work']);
    expect(most).toBe(1);
  });
  it('refuses more notice slots than the worker has', () => {
    const q = queue();
    expect(() => startJobsWorker(q, { concurrency: 2, noticeConcurrency: 3 })).toThrow('noticeConcurrency must not exceed');
    expect(() => startJobsWorker(q, { noticeConcurrency: 0 })).toThrow('noticeConcurrency must be a positive integer');
  });
});

describe('batch and notices slots across gyms', () => {
  let gymC = '', gymD = '';
  beforeAll(async () => { gymC = (await factory('gyms', uuidv7())).id; gymD = (await factory('gyms', uuidv7())).id; });
  /** Held batch and notice jobs, a quick batch job and a default-lane job, counting how many run at once. */
  function slots() {
    const q = queue(), held = latch(); let active = 0, most = 0;
    const track = (wait: boolean) => async () => {
      active++; most = Math.max(most, active);
      try { if (wait) await held.promise; } finally { active--; }
    };
    q.handle('batch', track(true), { lane: 'batch' }); q.handle('charge', track(false), { lane: 'batch' });
    q.handle('bookings.cancel_notice', track(true), { lane: 'notices' });
    q.handle('work', track(false));
    return { q, held, most: () => most };
  }
  const at = (gymId: string) => ({ ...options, gymId });
  const count = async (jobName: string, status: string) =>
    (await rows()).filter((r) => r.name === jobName && r.status === status).length;
  it("runs a fourth gym's notice while two of three gyms' batch jobs run", async () => {
    const { q, held, most } = slots();
    for (const gymId of [gymA, gymB, gymC]) await q.enqueue('batch', {}, at(gymId));
    const worker = startJobsWorker(q, { concurrency: 4, pollMs: 2 });
    try {
      await until(async () => await count('batch', 'running') === 2);
      await q.enqueue('bookings.cancel_notice', {}, at(gymD));
      await until(async () => await count('bookings.cancel_notice', 'running') === 1);
      // The notices lane keeps its slot: the third gym's batch job still waits.
      await delay(50);
      expect(await count('batch', 'running')).toBe(2);
      expect(await count('batch', 'pending')).toBe(1);
    } finally { held.resolve(); await worker.stop(); }
    expect(most()).toBeLessThanOrEqual(4);
  });
  it("runs a batch job while two of three gyms' notices run", async () => {
    const { q, held, most } = slots();
    for (const gymId of [gymA, gymB, gymC]) await q.enqueue('bookings.cancel_notice', {}, at(gymId));
    const worker = startJobsWorker(q, { concurrency: 4, pollMs: 2 });
    try {
      await until(async () => await count('bookings.cancel_notice', 'running') === 2);
      await q.enqueue('charge', {}, at(gymD));
      await until(async () => await count('charge', 'succeeded') === 1);
      expect(await count('bookings.cancel_notice', 'pending')).toBe(1);
    } finally { held.resolve(); await worker.stop(); }
    expect(most()).toBeLessThanOrEqual(4);
  });
  it('keeps the default lane its slot while the batch and notices lanes are as full as each may go', async () => {
    const { q, held, most } = slots();
    await q.enqueue('batch', {}, at(gymA)); await q.enqueue('batch', {}, at(gymB));
    const worker = startJobsWorker(q, { concurrency: 4, pollMs: 2 });
    try {
      await until(async () => await count('batch', 'running') === 2);
      await q.enqueue('bookings.cancel_notice', {}, at(gymC)); await q.enqueue('bookings.cancel_notice', {}, at(gymD));
      await q.enqueue('batch', {}, at(gymC));
      await until(async () => await count('bookings.cancel_notice', 'running') === 1);
      await q.enqueue('work', {}, at(gymD));
      await until(async () => await count('work', 'succeeded') === 1);
      await delay(50);
      // Two batch jobs and one notice fill the three slots the two lanes share; the rest wait.
      expect(await count('batch', 'running')).toBe(2);
      expect(await count('bookings.cancel_notice', 'pending')).toBe(1);
      expect(await count('batch', 'pending')).toBe(1);
    } finally { held.resolve(); await worker.stop(); }
    expect(most()).toBeLessThanOrEqual(4);
  });
  it('bounds each lane by its own cap within the slots it may take', async () => {
    const { q, held } = slots();
    for (const gymId of [gymA, gymB, gymC]) await q.enqueue('bookings.cancel_notice', {}, at(gymId));
    // Six slots would let notices take four; their own cap of one holds them to one.
    const worker = startJobsWorker(q, { concurrency: 6, noticeConcurrency: 1, pollMs: 2 });
    try {
      await until(async () => await count('bookings.cancel_notice', 'running') === 1);
      await q.enqueue('charge', {}, at(gymD));
      await until(async () => await count('charge', 'succeeded') === 1);
      await delay(50);
      expect(await count('bookings.cancel_notice', 'running')).toBe(1);
    } finally { held.resolve(); await worker.stop(); }
  });
  it('refuses a batch or notices cap the other lanes would leave no room for', async () => {
    const q = queue();
    expect(() => startJobsWorker(q, { concurrency: 4, batchConcurrency: 4 })).toThrow('batchConcurrency must not exceed');
    expect(() => startJobsWorker(q, { concurrency: 4, noticeConcurrency: 4 })).toThrow('noticeConcurrency must not exceed');
    expect(() => startJobsWorker(q, { concurrency: 2, batchConcurrency: 2 })).toThrow('batchConcurrency must not exceed');
    // One less than the worker's slots is allowed, and a single slot is shared by every lane.
    await startJobsWorker(q, { concurrency: 4, batchConcurrency: 3, noticeConcurrency: 3, pollMs: 2 }).stop();
    await startJobsWorker(q, { concurrency: 1, batchConcurrency: 1, noticeConcurrency: 1, pollMs: 2 }).stop();
  });
});

describe('retention', () => {
  const finished = (status: 'succeeded' | 'failed' | 'pending' | 'running', days: number, extra: Partial<typeof jobs.$inferInsert> = {}) => ({
    gymId: gymA, name: 'work', payload: { version: 1, timezone: 'UTC', value: {} }, status, attempts: 1, maxAttempts: 1,
    runAt: new Date(clock.now().getTime() - days * 86_400_000), idempotencyKey: uuidv7(), ...extra });
  const occurrence = (gymId: string, days: number) => finished('succeeded', days, { gymId, name: 'tick',
    payload: { version: 1, timezone: 'UTC', value: {}, schedule: { expression: '* * * * *', at: '2025-01-01T00:00:00.000Z' } } });
  it('retains acknowledged failures by their failure time', async () => {
    const acknowledgedAt = clock.now();
    const [, recent] = await database.forSystem(tx => tx.insert(jobs).values([
      finished('failed', 91, { acknowledgedAt }), finished('failed', 89, { acknowledgedAt }),
    ]).returning({ id: jobs.id }));
    expect(await queue({ retention: { keep: [] } }).prune()).toBe(1);
    expect(await rows()).toMatchObject([{ id: recent!.id, status: 'failed', acknowledgedAt }]);
  });
  it('deletes old finished jobs in batches, keeping active rows, protected names and unseeded cron history', async () => {
    clock.set('2026-06-01T00:00:00Z');
    const q = queue({ retention: { keep: ['billing.alerts.send'], batchSize: 2 } });
    await database.forSystem((tx) => tx.insert(jobScheduleCursors).values({ gymId: gymA, name: 'tick', expression: '* * * * *',
      timezone: 'UTC', lastOccurrence: clock.now() }));
    const deleted = await database.forSystem((tx) => tx.insert(jobs).values([
      finished('succeeded', 15), finished('succeeded', 15), finished('succeeded', 400), finished('failed', 91),
      finished('succeeded', 15, { gymId: null, name: 'install' }), occurrence(gymA, 15),
    ]).returning({ id: jobs.id }));
    const kept = await database.forSystem((tx) => tx.insert(jobs).values([
      finished('succeeded', 13), finished('failed', 89), finished('pending', 400), finished('running', 400),
      finished('succeeded', 400, { name: 'billing.alerts.send' }), finished('failed', 400, { name: 'billing.alerts.send' }),
      // Gym B has no cursors yet: its newest occurrence rows are still its scheduler's watermark.
      occurrence(gymB, 15),
    ]).returning({ id: jobs.id }));
    expect(await q.prune()).toBe(deleted.length);
    expect((await rows()).map((r) => r.id).sort()).toEqual(kept.map((r) => r.id).sort());
  });
  it('keeps a schedule\'s history until that schedule has a cursor, whatever else its gym has seeded', async () => {
    const cursor = (name: string) => database.forSystem(tx => tx.insert(jobScheduleCursors).values({ gymId: gymA, name,
      expression: '* * * * *', timezone: 'UTC', lastOccurrence: clock.now() }));
    const q = queue({ retention: { keep: [] } });
    await cursor('other');
    await database.forSystem(tx => tx.insert(jobs).values(occurrence(gymA, 15)));
    expect(await q.prune()).toBe(0);
    await cursor('tick');
    expect(await q.prune()).toBe(1);
  });
  it('does not row-lock protected names or unseeded history while deleting a batch', async () => {
    const kept = await database.forSystem(tx => tx.insert(jobs).values([
      finished('succeeded', 400, { name: 'keep' }), occurrence(gymB, 400),
    ]).returning({ id: jobs.id }));
    await database.forSystem(tx => tx.insert(jobs).values(finished('succeeded', 30)));
    let checked = false;
    const resume = latch();
    const q = new PostgresJobs({ clock, retention: { keep: ['keep'] }, database: { ...database,
      forSystem: fn => database.forSystem(async tx => {
        const result = await fn(tx);
        if (!checked) {
          checked = true;
          await resume.promise;
        }
        return result;
      }),
    } });
    const pruning = q.prune();
    try {
      await until(async () => checked);
      // The prune transaction is still open: NOWAIT would fail if either retained row was locked.
      await database.forSystem(other => other.select().from(jobs).where(inArray(jobs.id, kept.map(r => r.id)))
        .for('update', { noWait: true }));
    } finally { resume.resolve(); }
    expect(await pruning).toBe(1);
    expect(checked).toBe(true);
  });
  it('ages a succeeded job from when it finished, not when it was first due', async () => {
    const q = queue({ retention: { keep: [] } }); q.handle('work', async () => {});
    const { jobId } = await q.enqueue('work', {}, { ...options, runAt: new Date('2025-12-01T00:00:00Z') });
    expect(await q.runNext()).toBe(true);
    expect(await row(jobId)).toMatchObject({ status: 'succeeded', runAt: new Date('2025-12-01T00:00:00Z'), finishedAt: clock.now() });
    clock.advance(13 * 86_400_000);
    expect(await q.prune()).toBe(0);
    clock.advance(2 * 86_400_000);
    expect(await q.prune()).toBe(1);
  });
  it('keeps a protected key unique after pruning, while an unprotected key can be reused', async () => {
    const q = queue({ retention: { keep: ['billing.alerts.send'] } });
    q.handle('billing.alerts.send', async () => {}); q.handle('work', async () => {});
    const alert = await q.enqueue('billing.alerts.send', {}, { ...options, idempotencyKey: 'card:2026-02-01' });
    const work = await q.enqueue('work', {}, { ...options, idempotencyKey: 'once' });
    await q.runNext(); await q.runNext();
    clock.advance(15 * 86_400_000);
    expect(await q.prune()).toBe(1);
    expect(await q.enqueue('billing.alerts.send', {}, { ...options, idempotencyKey: 'card:2026-02-01' })).toEqual(alert);
    expect(await q.enqueue('work', {}, { ...options, idempotencyKey: 'once' })).not.toEqual(work);
  });
  it('enqueues one install retention job per UTC day and runs it through the queue', async () => {
    const make = () => queue({ retention: { keep: [] } });
    const q = make();
    await database.forSystem((tx) => tx.insert(jobs).values(finished('succeeded', 30)));
    await q.scheduleDue(); await q.scheduleDue(); await make().scheduleDue();
    expect((await rows()).filter((r) => r.name === retentionJob)).toMatchObject([{ gymId: null, status: 'pending',
      runAt: new Date('2026-01-01T03:30:00Z') }]);
    expect(await q.runNext()).toBe(false);
    clock.set('2026-01-01T03:30:00Z');
    expect(await q.runNext()).toBe(true);
    expect((await rows()).map((r) => [r.name, r.status])).toEqual([[retentionJob, 'succeeded']]);
    clock.set('2026-01-02T05:00:00Z'); await q.scheduleDue();
    expect((await rows()).filter((r) => r.name === retentionJob)).toHaveLength(2);
    await expect(queue().prune()).rejects.toThrow('not configured');
    expect(() => queue({ retention: { keep: [], failedDays: 0 } })).toThrow('failedDays');
  });
});

/** Shared by the fake and the real queue so the fake's recovery cannot drift. */
function recoveryContract(name: string, create: (clock: TestClock) => Jobs & JobRecovery & { runNext(): Promise<boolean> }) {
  it(`${name}: finds and retries only the gym's failed jobs, keeping their ID and key`, async () => {
    const q = create(clock); let fail = true; const attempts: number[] = [];
    q.handle('send', async (_, c) => { attempts.push(c.attempt); if (fail) throw new Error('down'); });
    const failed = await q.enqueue('send', {}, { ...options, idempotencyKey: 'k1', maxAttempts: 1 });
    await q.runNext();
    const active = await q.enqueue('send', {}, { ...options, idempotencyKey: 'k2', runAt: new Date('2026-01-02Z') });
    expect(await q.failedJobs('send', ['k1', 'k2', 'missing'], options)).toEqual([
      { jobId: failed.jobId, idempotencyKey: 'k1', failedAt: clock.now() }]);
    expect(await q.failedJobs('other', ['k1'], options)).toEqual([]);
    expect(await q.failedJobs('send', ['k1'], { gymId: gymB })).toEqual([]);
    const later = new Date('2026-01-01T01:00:00Z');
    expect(await q.retryFailed(active.jobId, { gymId: gymA, runAt: later })).toBe(false);
    expect(await q.retryFailed(failed.jobId, { gymId: gymB, runAt: later })).toBe(false);
    expect(await q.retryFailed(failed.jobId, { gymId: gymA, runAt: later })).toBe(true);
    expect(await q.retryFailed(failed.jobId, { gymId: gymA, runAt: later })).toBe(false);
    expect(await q.enqueue('send', {}, { ...options, idempotencyKey: 'k1' })).toEqual(failed);
    expect(await q.failedJobs('send', ['k1'], options)).toEqual([]);
    expect(await q.runNext()).toBe(false);
    fail = false; clock.set(later);
    expect(await q.runNext()).toBe(true);
    expect(attempts).toEqual([1, 1]);
  });
}
describe('failed job recovery', () => {
  recoveryContract('FakeJobs', (c) => new FakeJobs(c));
  recoveryContract('PostgresJobs', () => queue());
  it('acknowledges a retained failure and counts it again if a retry fails', async () => {
    const q = queue(), stats = new PostgresJobStatsQuery(database);
    q.handle('send', async () => { throw new Error('Delivery failed'); });
    const { jobId } = await q.enqueue('send', { message: 'hello' }, { ...options, idempotencyKey: 'send', maxAttempts: 1 });
    await q.runNext();
    const before = await row(jobId);
    expect(await stats.get(gymA)).toMatchObject({ failed: 1, oldestFailureAt: before.runAt.toISOString() });
    clock.advance(1000);
    const at = clock.now();
    expect(await q.acknowledgeFailed(jobId, { gymId: gymB, at })).toBe(false);
    expect(await row(jobId)).toEqual(before);
    expect(await q.acknowledgeFailed(jobId, { gymId: gymA, at })).toBe(true);
    expect(await q.acknowledgeFailed(jobId, { gymId: gymA, at: new Date(at.getTime() + 1000) })).toBe(false);
    expect(await row(jobId)).toEqual({ ...before, status: 'failed', acknowledgedAt: at });
    expect(await q.failedJobs('send', ['send'], options)).toEqual([{ jobId, idempotencyKey: 'send', failedAt: before.runAt }]);
    expect(await stats.get(gymA)).toMatchObject({ failed: 0, oldestFailureAt: null });

    expect(await q.retryFailed(jobId, { gymId: gymA, runAt: at })).toBe(true);
    expect(await row(jobId)).toMatchObject({ status: 'pending', acknowledgedAt: null });
    await q.runNext();
    expect(await stats.get(gymA)).toMatchObject({ failed: 1, oldestFailureAt: at.toISOString() });
  });
  it.each(['postgres', 'fake'] as const)('leaves pending, running and succeeded jobs untouched: %s', async provider => {
    const q = provider === 'postgres' ? queue() : new FakeJobs(clock);
    const snapshot = (jobId: string) => q instanceof FakeJobs ? q.jobs.find(job => job.id === jobId) : row(jobId);
    const verify = async (jobId: string) => {
      const before = await snapshot(jobId);
      expect(before).toBeDefined();
      expect(await q.acknowledgeFailed(jobId, { gymId: gymA, at: clock.now() })).toBe(false);
      expect(await snapshot(jobId)).toEqual(before);
    };
    const started = latch(), held = latch();
    q.handle('send', async () => { started.resolve(); await held.promise; });
    const { jobId } = await q.enqueue('send', {}, options);
    await verify(jobId);
    const running = q.runNext();
    try {
      await Promise.race([started.promise, running]);
      expect(await snapshot(jobId)).toMatchObject({ status: 'running' });
      await verify(jobId);
    } finally { held.resolve(); await running; }
    expect(await snapshot(jobId)).toMatchObject({ status: provider === 'postgres' ? 'succeeded' : 'completed' });
    await verify(jobId);
  });
  it('leaves a running final attempt alone until a claim marks its expired lease failed, and fences its old handler', async () => {
    const q = queue({ leaseMs: 1000 }); const started = latch(), held = latch();
    q.handle('work', async () => { started.resolve(); await held.promise; });
    const { jobId } = await q.enqueue('work', {}, { ...options, idempotencyKey: 'slow', maxAttempts: 1 });
    const active = q.runNext(); await started.promise;
    try {
      clock.advance(1001);
      // Expired but not yet marked: its handler may still be running, so it is not offered for a retry.
      expect(await q.failedJobs('work', ['slow'], options)).toEqual([]);
      expect(await q.retryFailed(jobId, { gymId: gymA, runAt: clock.now() })).toBe(false);
      clock.advance(1000);
      expect(await q.runNext()).toBe(false);
      expect(await q.failedJobs('work', ['slow'], options)).toEqual([
        { jobId, idempotencyKey: 'slow', failedAt: new Date('2026-01-01T00:00:01.000Z') }]);
      expect(await q.retryFailed(jobId, { gymId: gymA, runAt: clock.now() })).toBe(true);
    } finally { held.resolve(); await active; }
    expect(await row(jobId)).toMatchObject({ status: 'pending', attempts: 0, lockToken: null, lastError: null });
  });
});

describe('finish times', () => {
  const minute = 60_000, day = 86_400_000;
  const stats = () => new PostgresJobStatsQuery(database).get(gymA);
  /** The stored key of a caller key, as the queue hashes it. */
  const storedKey = (name: string, key: string) => createHash('sha256').update(JSON.stringify([name, key])).digest('hex');
  it('keeps the due time of a job that succeeds or finally fails, and clears the finish time on a retry', async () => {
    const due = clock.now(), q = queue();
    q.handle('ok', async () => {}); q.handle('fail', async () => { throw new Error('down'); });
    const ok = await q.enqueue('ok', {}, { ...options, runAt: due });
    clock.set(new Date(due.getTime() + 5 * minute));
    expect(await q.runNext()).toBe(true);
    expect(await row(ok.jobId)).toMatchObject({ status: 'succeeded', runAt: due, finishedAt: clock.now() });

    const failed = await q.enqueue('fail', {}, { ...options, runAt: due, idempotencyKey: 'f', maxAttempts: 1 });
    const failedAt = new Date(due.getTime() + 7 * minute);
    clock.set(failedAt);
    expect(await q.runNext()).toBe(true);
    expect(await row(failed.jobId)).toMatchObject({ status: 'failed', runAt: due, finishedAt: failedAt });
    expect(await q.failedJobs('fail', ['f'], options)).toEqual([{ jobId: failed.jobId, idempotencyKey: 'f', failedAt }]);
    expect(await stats()).toMatchObject({ failed: 1, oldestFailureAt: failedAt.toISOString() });

    const reset = new Date(failedAt.getTime() + 10 * minute);
    expect(await q.retryFailed(failed.jobId, { gymId: gymA, runAt: reset })).toBe(true);
    expect(await row(failed.jobId)).toMatchObject({ status: 'pending', runAt: reset, finishedAt: null });
  });
  it('clears a finish time left on a pending row when an attempt is retried or deferred', async () => {
    let eligible: boolean | 'defer' = true;
    const q = queue({ eligibleGym: async () => eligible }), earlier = new Date(clock.now().getTime() - day);
    q.handle('fail', async () => { throw new Error('down'); });
    // An older release retried a finished row: pending again, with the earlier finish time still set.
    const stale = async () => {
      const { jobId } = await q.enqueue('fail', {}, { ...options, maxAttempts: 3, idempotencyKey: uuidv7() });
      await database.forSystem(tx => tx.update(jobs).set({ finishedAt: earlier }).where(eq(jobs.id, jobId)));
      return jobId;
    };
    const retried = await stale();
    expect(await q.runNext()).toBe(true);
    expect(await row(retried)).toMatchObject({ status: 'pending', attempts: 1, finishedAt: null });
    await database.forSystem(tx => tx.delete(jobs));
    eligible = 'defer';
    const deferred = await stale();
    expect(await q.runNext()).toBe(true);
    expect(await row(deferred)).toMatchObject({ status: 'pending', attempts: 0, finishedAt: null });
  });
  it('reads a failed row written before the finish time column by its run time, exactly as before', async () => {
    const failedAt = clock.now(), q = queue({ retention: { keep: [] } });
    const [old] = await database.forSystem(tx => tx.insert(jobs).values({ gymId: gymA, name: 'send',
      payload: { version: 1, timezone: 'UTC', value: {} }, status: 'failed', attempts: 1, maxAttempts: 1, failureCount: 1,
      runAt: failedAt, idempotencyKey: storedKey('send', 'old') }).returning());
    expect(old).toMatchObject({ finishedAt: null });
    expect(await q.failedJobs('send', ['old'], options)).toEqual([{ jobId: old!.id, idempotencyKey: 'old', failedAt }]);
    expect(await stats()).toMatchObject({ failed: 1, oldestFailureAt: failedAt.toISOString() });
    clock.set(new Date(failedAt.getTime() + 89 * day));
    expect(await q.prune()).toBe(0);
    clock.set(new Date(failedAt.getTime() + 91 * day));
    expect(await q.prune()).toBe(1);
    expect(await rows()).toEqual([]);
  });
  it('reads the later run time of a row an older release retried and failed again', async () => {
    // An older release leaves the finish time alone, so a retry and a second failure leave the first finish time set
    // and record the second in run_at.
    const first = new Date(clock.now().getTime() - day), again = clock.now();
    await database.forSystem(tx => tx.insert(jobs).values({ gymId: gymA, name: 'send',
      payload: { version: 1, timezone: 'UTC', value: {} }, status: 'failed', attempts: 1, maxAttempts: 1, failureCount: 2,
      runAt: again, finishedAt: first, idempotencyKey: storedKey('send', 'again') }));
    expect(await queue().failedJobs('send', ['again'], options)).toMatchObject([{ failedAt: again }]);
    expect(await stats()).toMatchObject({ oldestFailureAt: again.toISOString() });
  });
  it('prunes a succeeded row by its finish time, keeping one due long ago that finished recently', async () => {
    const q = queue({ retention: { keep: [] } }), at = (days: number) => new Date(clock.now().getTime() - days * day);
    const succeeded = (runAt: Date, finishedAt: Date) => ({ gymId: gymA, name: 'work', status: 'succeeded',
      payload: { version: 1, timezone: 'UTC', value: {} }, attempts: 1, maxAttempts: 1, runAt, finishedAt, idempotencyKey: uuidv7() });
    const [recent] = await database.forSystem(tx => tx.insert(jobs).values([succeeded(at(30), at(1)), succeeded(at(30), at(29))])
      .returning({ id: jobs.id }));
    expect(await q.prune()).toBe(1);
    expect((await rows()).map(r => r.id)).toEqual([recent!.id]);
  });
  it('changes the failed version when a failed job is retried and fails again', async () => {
    const q = queue();
    q.handle('fail', async () => { throw new Error('down'); });
    const { jobId } = await q.enqueue('fail', {}, { ...options, maxAttempts: 1 });
    expect(await q.runNext()).toBe(true);
    const first = (await stats()).failedVersion;
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    clock.advance(minute);
    expect(await q.retryFailed(jobId, { gymId: gymA, runAt: clock.now() })).toBe(true);
    clock.advance(minute);
    expect(await q.runNext()).toBe(true);
    const second = await stats();
    expect(second).toMatchObject({ failed: 1, oldestFailureAt: clock.now().toISOString() });
    expect(second.failedVersion).not.toBe(first);
  });
});
