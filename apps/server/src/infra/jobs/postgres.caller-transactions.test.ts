// SPDX-License-Identifier: AGPL-3.0-only
// Jobs queued in transactions the queue doesn't own: a savepoint that may fail alone, and the install's own jobs.
import { beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { auditEvents, jobs, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { scopedDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { setLogSink } from '../../core/log.js';
import { FakeJobs, withJobSavepoint, withJobTransaction, type JobTransaction } from './index.js';
import { PostgresJobs, unfinishedGymJobs } from './postgres.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-01-01T00:00:00Z');
const queue = new PostgresJobs({ database, clock }), utc = { timezone: 'UTC' };
/** The gym scope on the authentication pool, whose connections also carry system context. */
const authScope: typeof database.forGym = (gymId, fn) => scopedDatabase(database.system.db).forGym(gymId, fn);
const named = (name: string) => database.forSystem(tx => tx.select().from(jobs).where(eq(jobs.name, name)));
let gymId: string;
beforeEach(async () => { gymId = uuidv7(); await factory('gyms', gymId); });
const mark = (tx: Transaction, action: string) => writeAudit(tx, { gymId, actorKind: 'system', action, targetType: 'gym', targetId: gymId, occurredAt: clock.now() });
const marks = async () => (await database.forGym(gymId, tx => tx.select({ action: auditEvents.action }).from(auditEvents))).map(row => row.action);
const system = async (tx: Transaction) => (await tx.execute<{ system: string | null }>(sql`select current_setting('app.system', true) as system`))[0]!.system;

describe('a job queued in a savepoint of its caller', () => {
  it('commits with the caller, on the authentication pool too, whose own context is back afterwards', async () => {
    const name = 'savepoint.' + gymId;
    await withJobTransaction(authScope, gymId, async transaction => {
      const before = await system(transaction.tx);
      expect(before).toBe('on');
      await expect(queue.enqueue(name, {}, { gymId, ...utc }, transaction)).rejects.toThrow('wrong database scope');
      await withJobSavepoint(transaction, nested => queue.enqueue(name, { n: 1 }, { gymId, ...utc }, nested));
      expect(await system(transaction.tx)).toBe(before);
      await mark(transaction.tx, 'test.after');
    });
    expect(await named(name)).toMatchObject([{ gymId, status: 'pending' }]);
    expect(await marks()).toEqual(['test.after']);
  });

  it('takes only itself back when it fails, and the caller goes on in its own context', async () => {
    const name = 'savepoint.' + gymId;
    await withJobTransaction(authScope, gymId, async transaction => {
      await mark(transaction.tx, 'test.before');
      await expect(withJobSavepoint(transaction, async nested => {
        await queue.enqueue(name, {}, { gymId, ...utc }, nested);
        await nested.tx.execute(sql`select 1 / 0`);
      })).rejects.toThrow();
      expect(await system(transaction.tx)).toBe('on');
      await mark(transaction.tx, 'test.after');
    });
    expect(await named(name)).toEqual([]);
    expect((await marks()).sort()).toEqual(['test.after', 'test.before']);
  });

  it('goes when the caller rolls back, and can\'t be used once it ended', async () => {
    const name = 'savepoint.' + gymId, fake = new FakeJobs();
    let ended: JobTransaction | undefined;
    await expect(withJobTransaction(database.forGym, gymId, async transaction => {
      await withJobSavepoint(transaction, async nested => {
        ended = nested;
        await queue.enqueue(name, {}, { gymId, ...utc }, nested);
        await fake.enqueue(name, {}, { gymId, ...utc }, nested);
      });
      await expect(queue.enqueue(name, {}, { gymId, ...utc }, ended)).rejects.toThrow('must be active');
      throw new Error('rolled back');
    })).rejects.toThrow('rolled back');
    expect(await named(name)).toEqual([]);
  });
});

describe('an install job queued with its caller\'s system transaction', () => {
  it('commits or rolls back with it', async () => {
    const name = 'install.' + gymId;
    await expect(database.forSystem(async tx => {
      await queue.enqueueSystem(name, {}, utc, tx);
      throw new Error('rolled back');
    })).rejects.toThrow('rolled back');
    expect(await named(name)).toEqual([]);
    await database.forSystem(tx => queue.enqueueSystem(name, { n: 1 }, utc, tx));
    expect(await named(name)).toMatchObject([{ gymId: null, status: 'pending' }]);
  });

  it('is refused in a gym\'s transaction, and inside any transaction it isn\'t given', async () => {
    const name = 'install.' + gymId;
    await expect(database.forGym(gymId, tx => queue.enqueueSystem(name, {}, utc, tx))).rejects.toThrow('wrong database scope');
    await expect(authScope(gymId, tx => queue.enqueueSystem(name, {}, utc, tx))).rejects.toThrow('wrong database scope');
    await expect(database.forSystem(() => queue.enqueueSystem(name, {}, utc))).rejects.toThrow('cannot run inside a transaction');
    expect(await named(name)).toEqual([]);
  });
});

it('reads a gym\'s unfinished jobs of one name, whatever they wait for, and leaves out a row it can\'t read', async () => {
  const other = uuidv7(); await factory('gyms', other);
  const name = 'unfinished.' + gymId, add = (n: number, gym = gymId, job = name) => queue.enqueue(job, { n }, { gymId: gym, ...utc });
  const [pending, running, failed, done, broken] = [await add(1), await add(2), await add(3), await add(4), await add(5)];
  await add(6, other); await add(7, gymId, 'another.' + gymId);
  const set = (id: string, values: Partial<typeof jobs.$inferInsert>) => database.forSystem(tx => tx.update(jobs).set(values).where(eq(jobs.id, id)));
  await set(running.jobId, { status: 'running' }); await set(failed.jobId, { status: 'failed' });
  await set(done.jobId, { status: 'succeeded' }); await set(broken.jobId, { payload: { version: 99 } });
  const logs: string[] = [], previous = setLogSink(line => logs.push(line));
  try {
    expect(await database.forSystem(tx => unfinishedGymJobs(tx, gymId, name))).toEqual([
      { id: pending.jobId, payload: { n: 1 } }, { id: running.jobId, payload: { n: 2 } }, { id: failed.jobId, payload: { n: 3 } }]);
  } finally { setLogSink(previous); }
  expect(logs.filter(line => line.includes('jobs.payload_unreadable'))).toHaveLength(1);
});
