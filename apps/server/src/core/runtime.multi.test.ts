// SPDX-License-Identifier: AGPL-3.0-only
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { atomicJson } from '../areas/health/backups.files.js';
import { createApp } from './app.js';
import { startRuntime, type Runtime } from './runtime.js';

// Calls through to the real app; the test below reads what the runtime passed it.
vi.mock('./app.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./app.js')>();
  return { ...actual, createApp: vi.fn(actual.createApp) };
});

const database = useTestDatabase(), factory = createFactories(database);
const origin = 'https://install.multi.example.test', setupToken = 'multi-runtime-setup-token-with-32-characters';
let runtime: Runtime | undefined, directory: string | undefined;
afterAll(async () => {
  await runtime?.stop();
  vi.restoreAllMocks();
  if (directory) await rm(directory, { recursive: true, force: true });
});

it('builds no restore gate in multi mode and answers setup restore as unavailable, even with restore staging set by hand', async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'runtime-multi-'));
  const staging = join(directory, 'staging');
  await mkdir(staging);
  // A closed restore state that only a gate would act on: nothing in multi mode reopens it.
  await atomicJson(join(directory, 'restore-state.json'), { phase: 'database' });
  const gymId = uuidv7();
  await factory('gyms', gymId); await factory('gymDomains', gymId, { hostname: 'gym.multi.example.test', verifiedAt: new Date() });
  const env = { DATABASE_URL: database.appUrl, APP_ENCRYPTION_KEY: 'ef'.repeat(32), TENANCY: 'multi', NODE_ENV: 'production',
    AUTH_SECRET: 'multi-runtime-secret-with-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'off', PUBLIC_ORIGIN: origin,
    SETUP_TOKEN: setupToken, SMTP_HOST: 'smtp.example.test', SMTP_FROM: 'gym@example.test', BACKUP_STAGING_DIR: staging,
    UPLOADS_S3_BUCKET: 'multi-uploads', UPLOADS_S3_ENDPOINT: 'https://storage.example.test',
    UPLOADS_S3_ACCESS_KEY_ID: 'test', UPLOADS_S3_SECRET_ACCESS_KEY: 'test' };
  // The runtime's minute timers: the hostname refresh is the last one it starts.
  const minuteTimers: Array<() => void> = [], realSetInterval = globalThis.setInterval;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((handler: () => void, delay?: number, ...rest: unknown[]) => {
    if (delay === 60_000) minuteTimers.push(handler);
    return (realSetInterval as (...args: unknown[]) => NodeJS.Timeout)(handler, delay, ...rest);
  }) as unknown as typeof setInterval);
  runtime = await startRuntime(env);
  vi.mocked(globalThis.setInterval).mockRestore();

  // The CSP report route's hostname map is filled before serving and refreshed in place on a timer, under the same object.
  const hostnames = vi.mocked(createApp).mock.calls.at(-1)![0].cspReportHostnames as Map<string, string>;
  expect(hostnames.get('gym.multi.example.test')).toBe(gymId);
  const laterGym = uuidv7();
  await factory('gyms', laterGym); await factory('gymDomains', laterGym, { hostname: 'later.multi.example.test', verifiedAt: new Date() });
  expect(hostnames.has('later.multi.example.test')).toBe(false);
  minuteTimers.at(-1)!();
  await vi.waitFor(() => expect(hostnames.get('later.multi.example.test')).toBe(laterGym));
  expect(hostnames.get('gym.multi.example.test')).toBe(gymId);

  const gym = await runtime.app.request('https://gym.multi.example.test/api/public/config', { headers: { host: 'gym.multi.example.test' } });
  expect(gym.status).toBe(200);
  const restore = await runtime.app.request(origin + '/api/setup/restore', { method: 'POST',
    headers: { host: new URL(origin).host, origin, 'content-type': 'application/json', 'x-setup-token': setupToken },
    body: JSON.stringify({ choice: 'restore', snapshotPrefix: 'snapshots/one', privateKey: 'AGE-SECRET-KEY-1ABC',
      source: { endpoint: 'https://backups.example.test', region: 'auto', bucket: 'backups', accessKeyId: 'id', secretAccessKey: 'secret' } }),
  });
  expect(restore.status).toBe(503);
  expect(JSON.stringify(await restore.json())).toContain('Restore is not configured');
  // The CSP report route tells gyms apart by hostname only in multi mode, so the runtime hands the app the env's mode, not process.env's.
  expect(vi.mocked(createApp)).toHaveBeenCalledWith(expect.objectContaining({ tenancy: 'multi' }));
});
