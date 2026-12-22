// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- Fixtures age marks by the database's own time and read a page's connection.
import { sql } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, households, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- More connections, to lock a gym's row and watch the locks on the disposable database.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createAuditCatchup, rememberedGyms, type AuditCatchupStep } from '../../core/audit-catchup.js';
import { TestClock } from '../../core/clock.js';
import { setLogSink } from '../../core/log.js';
import { createGymDeleteService } from '../settings/gym-delete.js';

const database = useTestDatabase(), factory = createFactories(database);
const action = 'test.state.changed';
type Sql = ReturnType<typeof openConnection>['sql'];

async function audit(gymId: string) {
  await database.forGym(gymId, tx => tx.insert(auditEvents).values({ gymId, actorKind: 'system', action, targetType: 'test',
    targetId: uuidv7(), occurredAt: new Date() }));
}
async function logged<T>(run: () => Promise<T>) {
  const lines: Record<string, unknown>[] = [], previous = setLogSink(line => { lines.push(JSON.parse(line) as Record<string, unknown>); });
  try { return { result: await run(), lines }; } finally { setLogSink(previous); }
}
const problems = (lines: readonly Record<string, unknown>[]) => lines.filter(line => line.level !== 'info');
const deletion = () => createGymDeleteService({ clock: new TestClock(new Date()), scope: database.forGym, system: database.forSystem,
  removeUploads: async () => undefined });
/** Waits until another connection waits for a lock that `pid` holds. */
const blockedBy = (sqlOf: Sql, pid: number) => expect.poll(async () => (await sqlOf<{ pid: number }[]>`select distinct pid from pg_locks
  where not granted and ${pid}::int = any(pg_blocking_pids(pid))`).length, { timeout: 10_000 }).toBeGreaterThan(0);

/** A gym whose step ran an hour ago, so that its mark exists, with one audit row to read. The step writes a row that names the gym. */
async function fixture(beforeWrite: (pid: number) => Promise<void> = async () => undefined) {
  const gym = await factory('gyms', uuidv7()), step: AuditCatchupStep = { key: 'writer', actions: [action], async apply(tx, gymId) {
    // eslint-disable-next-line database/system-tables -- The page's own connection, to see who waits for it.
    const [self] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    await beforeWrite(self!.pid);
    await tx.insert(households).values({ gymId, name: 'Caught up' });
  } };
  const engine = createAuditCatchup({ steps: () => [step], scope: database.forGym });
  await engine.run(gym.id);
  await database.forGym(gym.id, tx => tx.update(auditCatchupMarks).set({ readCreatedAt: sql`now() - interval '1 hour'` }));
  await audit(gym.id);
  return { gym, engine };
}

it('lets a page that began first finish before the gym is deleted', async () => {
  const watcher = openConnection(database.appUrl, 1), reached = Promise.withResolvers<void>();
  try {
    const { gym, engine } = await fixture(async pid => { reached.resolve(); await blockedBy(watcher.sql, pid); });
    const { result, lines } = await logged(async () => {
      const caughtUp = engine.ensureCaughtUp(gym.id);
      await reached.promise;
      return Promise.all([caughtUp, deletion().remove(gym.id, gym.revision)]);
    });
    expect(result).toEqual([[], 'removed']);
    expect(problems(lines)).toEqual([]);
  } finally { await watcher.close(); }
});

it('lets a page lock the gym\'s row to itself while the deletion already waits for that row', async () => {
  const watcher = openConnection(database.appUrl, 1), reached = Promise.withResolvers<void>(), gym = await factory('gyms', uuidv7());
  const step: AuditCatchupStep = { key: 'locks_gym', actions: [action], async apply(tx) {
    // eslint-disable-next-line database/system-tables -- The page's own connection, to see who waits for it.
    const [self] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    reached.resolve();
    await blockedBy(watcher.sql, self!.pid);
    // eslint-disable-next-line database/system-tables -- The lock the Stripe state step takes on its own gym.
    await tx.execute(sql`select id from gyms where id = ${gym.id} for update`);
  } };
  const engine = createAuditCatchup({ steps: () => [step], scope: database.forGym });
  try {
    await audit(gym.id);
    const { result, lines } = await logged(async () => {
      const caughtUp = engine.ensureCaughtUp(gym.id);
      await reached.promise;
      return Promise.all([caughtUp, deletion().remove(gym.id, gym.revision)]);
    });
    expect(result).toEqual([[], 'removed']);
    expect(problems(lines)).toEqual([]);
  } finally { await watcher.close(); }
});

it('ends quietly, without a deadlock, when the deletion locked the gym first', async () => {
  const { gym, engine } = await fixture(), deleting = openConnection(database.appUrl, 1), watcher = openConnection(database.appUrl, 1);
  try {
    const { result, lines } = await logged(async () => {
      let caughtUp: Promise<readonly string[]> | undefined;
      await deleting.sql.begin(async tx => {
        // The order of the deletion's last transaction: the gym's row, then the cascade.
        await tx`select set_config('app.system', 'on', true)`;
        const [self] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        await tx`select id from gyms where id = ${gym.id} for update`;
        caughtUp = engine.ensureCaughtUp(gym.id);
        await blockedBy(watcher.sql, self!.pid);
        await tx`delete from gyms where id = ${gym.id}`;
      });
      return caughtUp;
    });
    // The step didn't run, and nothing failed.
    expect(result).toEqual(['writer']);
    expect(problems(lines)).toEqual([]);
    // Nor does the scheduled run of a gym that is gone fail.
    expect((await logged(() => engine.run(gym.id))).lines).toEqual([]);
  } finally { await deleting.close(); await watcher.close(); }
});

it('lets a step lock the gym\'s row to itself while another run waits for its turn', async () => {
  const watcher = openConnection(database.appUrl, 1), gym = await factory('gyms', uuidv7());
  let pages = 0;
  const step: AuditCatchupStep = { key: 'locks_gym', actions: [action], async apply(tx) {
    // eslint-disable-next-line database/system-tables -- The page's own connection, to see who waits for it.
    const [self] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    if (!pages++) await blockedBy(watcher.sql, self!.pid);
    // eslint-disable-next-line database/system-tables -- The lock the Stripe state step takes on its own gym.
    await tx.execute(sql`select id from gyms where id = ${gym.id} for update`);
  } };
  const engine = createAuditCatchup({ steps: () => [step], scope: database.forGym });
  try {
    await engine.run(gym.id);
    await database.forGym(gym.id, tx => tx.update(auditCatchupMarks).set({ readCreatedAt: sql`now() - interval '1 hour'` }));
    await audit(gym.id);
    const { lines } = await logged(() => Promise.all([engine.run(gym.id), engine.run(gym.id)]));
    expect(lines).toEqual([]);
    expect(pages).toBe(2);
  } finally { await watcher.close(); }
});

it('keeps nothing in memory of the gyms that were deleted', async () => {
  const before = rememberedGyms(), fails = new Set<string>();
  const step: AuditCatchupStep = { key: 'memory', actions: [action], async apply(_tx, gymId) { if (fails.has(gymId)) throw new Error('step failed'); } };
  const engine = createAuditCatchup({ steps: () => [step], scope: database.forGym });
  const added = () => [...rememberedGyms()].filter(id => !before.has(id));
  const stays = await factory('gyms', uuidv7()), gone: string[] = [];
  await logged(async () => {
    await engine.ensureCaughtUp(stays.id);
    for (let n = 0; n < 12; n++) {
      const gym = await factory('gyms', uuidv7());
      await audit(gym.id);
      if (n % 2) fails.add(gym.id);
      expect(await engine.ensureCaughtUp(gym.id)).toEqual(n % 2 ? ['memory'] : []);
      expect(added()).toEqual([stays.id, gym.id]);
      await deletion().remove(gym.id, gym.revision);
      expect(added()).toEqual([stays.id]);
      gone.push(gym.id);
    }
    // A call that comes after the deletion leaves nothing either.
    for (const gymId of gone) expect(await engine.ensureCaughtUp(gymId)).toEqual(['memory']);
  });
  expect(added()).toEqual([stays.id]);
});
