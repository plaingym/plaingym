// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { timerListLimit } from '../areas/timers/routes.js';
import { timerStateLimit } from '../areas/timers/screen.routes.js';
import { createAccountService } from '../infra/auth/accounts.js';
import { authConfig } from '../infra/auth/config.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { clock } from './clock.js';
import { startRuntime, type Runtime } from './runtime.js';

const db = useTestDatabase(), factory = createFactories(db);
const origin = 'https://gym.example.test', gymId = uuidv7(), floodBudget = 3;
/** Ten screens, each reading once a second for a minute. */
const tenScreens = 600;
let runtime: Runtime | undefined, directory: string | undefined, key = '', cookie = '';
// The app's clock stands still within a test, so its reads fall in one minute however slow the machine is.
let now = 0;
const headers = (session = '') => ({ host: 'gym.example.test', origin, 'content-type': 'application/json', cookie: session });
const send = async (path: string, session = '', body?: unknown) => runtime!.app.request(origin + path,
  { headers: headers(session), ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) });
const status = async (path: string, session = '') => (await send(path, session)).status;
/** The distinct statuses of one read made over and over. */
async function repeated(count: number, path: string, session = '') {
  const seen = new Set<number>();
  for (let read = 0; read < count; read++) seen.add(await status(path, session));
  return [...seen];
}

beforeAll(async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-timers-runtime-'));
  await factory('gyms', gymId);
  key = (await factory('roundTimers', gymId)).publicKey as string;
  const env = { DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'ef'.repeat(32),
    AUTH_SECRET: 'runtime-timers-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on', TENANCY: 'single',
    PUBLIC_ORIGIN: origin, NODE_ENV: 'production', UPLOADS_DIR: join(directory, 'uploads'),
    RATE_LIMIT_PER_MINUTE: String(floodBudget) };
  const owner = await createAccountService(authConfig(env), () => db.system.db)
    .createPasswordUser(gymId, 'owner@example.test', 'Owner', 'owner-user-password', clock);
  await factory('staffRoles', gymId, { userId: owner.userId, role: 'owner' });
  runtime = await startRuntime(env);
  const signedIn = await send('/api/auth/sign-in/email', '', { email: 'owner@example.test', password: 'owner-user-password' });
  expect(signedIn.status).toBe(200);
  cookie = signedIn.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  now = Date.now();
  vi.spyOn(clock, 'now').mockImplementation(() => new Date(now));
});
// Each test starts a minute later, with every budget whole again.
beforeEach(() => { now += 60_000; });
afterAll(async () => {
  await runtime?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it("answers ten timer screens' state reads from one address, outside the flood limit and up to their own", async () => {
  const page = '/timer/' + key, state = page + '/state';
  expect(await repeated(tenScreens, state)).toEqual([200]);
  // The reads spent none of the flood budget: the page still has all of it, and no more.
  for (let visit = 0; visit < floodBudget; visit++) expect(await status(page)).toBe(200);
  expect(await status(page)).toBe(429);
  // A spent flood budget doesn't refuse the reads, which stop at their own limit.
  expect(await repeated(timerStateLimit - tenScreens, state)).toEqual([200]);
  const refused = await send(state);
  expect(refused.status).toBe(429);
  expect(refused.headers.get('retry-after')).toBe('60');
}, 120_000);

it("answers ten open timer admin screens' list reads from one address, outside the flood limit and up to their own", async () => {
  const list = '/api/timers';
  const create = async () => (await send(list, cookie,
    { name: 'Rounds', rounds: 3, roundSeconds: 180, restSeconds: 60, prepSeconds: 10, warningSeconds: 30 })).status;
  expect(await repeated(tenScreens, list, cookie)).toEqual([200]);
  // The reads spent none of the flood budget, and timer writes still count toward it.
  for (let write = 0; write < floodBudget; write++) expect(await create()).toBe(201);
  expect(await create()).toBe(429);
  expect(await status('/api/timer-presets', cookie)).toBe(429);
  // A spent flood budget doesn't refuse the list, which stops at its own limit, signed in or not.
  expect(await repeated(timerListLimit - tenScreens, list, cookie)).toEqual([200]);
  const refused = await send(list, cookie);
  expect(refused.status).toBe(429);
  expect(refused.headers.get('retry-after')).toBe('60');
  expect(await status(list)).toBe(429);
}, 120_000);

it('counts anonymous list reads against the list budget', async () => {
  expect(await repeated(timerListLimit, '/api/timers')).toEqual([401]);
  expect(await status('/api/timers')).toBe(429);
  expect(await status('/api/timers', cookie)).toBe(429);
}, 120_000);
