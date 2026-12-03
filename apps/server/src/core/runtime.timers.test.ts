// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { timerStateLimit } from '../areas/timers/screen.routes.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { startRuntime, type Runtime } from './runtime.js';

const db = useTestDatabase(), factory = createFactories(db);
const origin = 'https://gym.example.test', gymId = uuidv7(), floodBudget = 3;
let runtime: Runtime | undefined, directory: string | undefined, key = '';
beforeAll(async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-timers-runtime-'));
  await factory('gyms', gymId);
  key = (await factory('roundTimers', gymId)).publicKey as string;
  runtime = await startRuntime({ DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'ef'.repeat(32),
    AUTH_SECRET: 'runtime-timers-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on', TENANCY: 'single',
    PUBLIC_ORIGIN: origin, NODE_ENV: 'production', UPLOADS_DIR: join(directory, 'uploads'),
    RATE_LIMIT_PER_MINUTE: String(floodBudget) });
});
afterAll(async () => {
  await runtime?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it("keeps a timer screen's state reads out of the flood limit and under their own limit", async () => {
  const status = async (path: string) => (await runtime!.app.request(origin + path, { headers: { host: 'gym.example.test' } })).status;
  const page = '/timer/' + key, state = page + '/state';
  const readsFirst = floodBudget + 1;
  for (let read = 0; read < readsFirst; read++) expect(await status(state)).toBe(200);
  // The reads spent none of the flood budget: the page still has all of it, and no more.
  for (let visit = 0; visit < floodBudget; visit++) expect(await status(page)).toBe(200);
  expect(await status(page)).toBe(429);
  // A spent flood budget doesn't refuse the reads, which stop at their own limit.
  for (let read = readsFirst; read < timerStateLimit; read++) expect(await status(state)).toBe(200);
  expect(await status(state)).toBe(429);
}, 40_000);
