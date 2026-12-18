// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { gyms, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { startRuntime, type Runtime } from '../../core/runtime.js';
import { PostgresJobs } from '../../infra/jobs/postgres.js';

const db = useTestDatabase(), factory = createFactories(db);
let runtime: Runtime | undefined, directory: string | undefined;
const env = () => ({ DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'ab'.repeat(32), AUTH_SECRET: 'runtime-test-install-secret-at-least-32-characters',
  AUTH_PASSWORD_LOGIN: 'auto', TENANCY: 'single', PUBLIC_ORIGIN: 'https://gym.example.test', NODE_ENV: 'production',
  UPLOADS_DIR: join(directory!, 'uploads') });
const on = { billingEnabled: true, memberEmailsEnabled: true, memberSmsEnabled: true };
const switches = async (gymId: string) => (await db.forGym(gymId, tx => tx.select({ billingEnabled: gyms.billingEnabled,
  memberEmailsEnabled: gyms.memberEmailsEnabled, memberSmsEnabled: gyms.memberSmsEnabled }).from(gyms).where(eq(gyms.id, gymId))))[0];
afterEach(async () => { await runtime?.stop(); runtime = undefined; vi.restoreAllMocks(); });
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

it('turns a test install\'s go-live switches off before any job runs, and leaves them without the flag', async () => {
  directory = await mkdtemp(join(tmpdir(), 'plaingym-test-install-runtime-'));
  const gymId = uuidv7();
  await factory('gyms', gymId, on);
  let atWorkerStart: Promise<unknown> | undefined;
  vi.spyOn(PostgresJobs.prototype, 'start').mockImplementation(() => {
    atWorkerStart = switches(gymId);
    return { async stop() {} };
  });

  runtime = await startRuntime(env());
  expect(await atWorkerStart).toEqual(on);
  await runtime.stop();
  runtime = undefined;

  runtime = await startRuntime({ ...env(), LOCAL_TEST_MODE: 'true' });
  const off = { billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false };
  expect(await atWorkerStart).toEqual(off);
  expect(await switches(gymId)).toEqual(off);

  // A suspended gym can be resumed while the process runs, so its switches go off at start too.
  await runtime.stop();
  runtime = undefined;
  await db.forSystem(tx => tx.update(gyms).set({ ...on, status: 'suspended' }).where(eq(gyms.id, gymId)));
  runtime = await startRuntime({ ...env(), LOCAL_TEST_MODE: 'true' });
  expect(await switches(gymId)).toEqual(off);
});
