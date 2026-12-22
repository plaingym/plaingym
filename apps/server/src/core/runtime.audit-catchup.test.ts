// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- The test reads who waits for a lock on its disposable database.
import { eq, sql } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The test locks its own gym's row, to hold a catch-up page there.
import { gyms, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { atomicJson } from '../areas/health/backups.files.js';
import { auditCatchupSteps } from '../areas/health/audit-catchup.steps.js';
import { RestoreGate } from '../areas/health/restore.gate.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { ensureCaughtUp } from './ensure-caught-up.js';
import { setLogSink } from './log.js';
import { startRuntime, type Runtime } from './runtime.js';

const db = useTestDatabase(), factory = createFactories(db);
let runtime: Runtime | undefined, directory: string | undefined;
afterAll(async () => {
  await runtime?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('runs the catch-up inside the restore gate and ends its runs before the database closes', async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-catchup-runtime-'));
  runtime = await startRuntime({ DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'cd'.repeat(32),
    AUTH_SECRET: 'runtime-catchup-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'auto', TENANCY: 'single',
    PUBLIC_ORIGIN: 'https://gym.example.test', NODE_ENV: 'production', UPLOADS_DIR: join(directory, 'uploads'),
    BACKUP_STAGING_DIR: join(directory, 'staging') });
  const keys = auditCatchupSteps().map(step => step.key), lines: Record<string, unknown>[] = [];
  const previous = setLogSink(line => { lines.push(JSON.parse(line) as Record<string, unknown>); });
  try {
    // While a restore has the database, no page starts.
    const restoring = await factory('gyms', uuidv7()), state = new RestoreGate(directory).statePath;
    await atomicJson(state, { phase: 'verified' });
    expect(await ensureCaughtUp(restoring.id)).toEqual(keys);
    expect(lines).toContainEqual(expect.objectContaining({ event: 'audit_catchup.cut_short', gymId: restoring.id }));
    await atomicJson(state, { phase: 'complete' });

    // A stop waits for the running page, here held at the gym's row, and starts no other.
    const gym = await factory('gyms', uuidv7()), locked = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
    const holding = db.forGym(gym.id, async tx => {
      await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, gym.id)).for('update');
      locked.resolve();
      await held.promise;
    });
    await locked.promise;
    const run = ensureCaughtUp(gym.id);
    const waiting = sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
    // eslint-disable-next-line database/system-tables -- Waits until the page is held at the lock, in this database only.
    await expect.poll(async () => (await db.forGym(gym.id, tx => tx.execute(waiting))).length, { timeout: 10_000 }).toBe(1);
    let stopped = false;
    const stopping = runtime.stop().then(() => { stopped = true; });
    runtime = undefined;
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(stopped).toBe(false);
    held.resolve();
    await Promise.all([holding, stopping]);
    expect((await run).length).toBeGreaterThan(0);
    expect(lines).toContainEqual(expect.objectContaining({ event: 'audit_catchup.cut_short', gymId: gym.id }));
    expect(lines.filter(line => line.event === 'audit_catchup.step_failed')).toEqual([]);
  } finally { setLogSink(previous); }
});
