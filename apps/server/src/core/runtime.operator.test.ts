// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { closeDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { operatorApiPrefix, operatorContracts, operatorDocumentContract } from '@plaingym/shared/contracts';
import { jsonInit } from '../../test/request.js';
import { SmtpEmail } from '../infra/email/index.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { startRuntime, type Runtime } from './runtime.js';

const database = useTestDatabase(), factory = createFactories(database);
const install = 'https://install.operator.example.test', existing = 'gym.operator.example.test';
const token = 'operator-runtime-token-with-32-characters';
const send = vi.spyOn(SmtpEmail.prototype, 'sendEmail').mockResolvedValue({ status: 'sent', messageId: 'operator' });
let runtime: Runtime | undefined, directory: string;

beforeAll(async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'runtime-operator-'));
  const gymId = uuidv7();
  await factory('gyms', gymId); await factory('gymDomains', gymId, { hostname: existing });
});
afterAll(async () => {
  await runtime?.stop();
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

const env = (overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ DATABASE_URL: database.appUrl, APP_ENCRYPTION_KEY: 'ef'.repeat(32),
  TENANCY: 'multi', NODE_ENV: 'production', AUTH_SECRET: 'operator-runtime-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'off',
  PUBLIC_ORIGIN: install, SETUP_TOKEN: 'operator-runtime-setup-token-with-32-characters', SMTP_HOST: 'smtp.example.test',
  SMTP_FROM: 'gym@example.test', UPLOADS_S3_BUCKET: 'operator-uploads', UPLOADS_S3_ENDPOINT: 'https://storage.example.test',
  UPLOADS_S3_ACCESS_KEY_ID: 'test', UPLOADS_S3_SECRET_ACCESS_KEY: 'test', ...overrides });
const request = (origin: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
  runtime!.app.request(origin + path, { ...init, headers: { host: new URL(origin).host, ...init.headers } });
const bearer = { authorization: `Bearer ${token}` };
async function restart(overrides: NodeJS.ProcessEnv) {
  await runtime?.stop();
  runtime = undefined;
  runtime = await startRuntime(env(overrides));
}

it('has no operator path in a single-gym install, or without a token', async () => {
  for (const overrides of [{ TENANCY: 'single', OPERATOR_API_TOKEN: token, UPLOADS_DIR: join(directory, 'uploads') }, {}]) {
    await restart(overrides);
    for (const origin of [install, `https://${existing}`])
      expect((await request(origin, operatorDocumentContract.path, { headers: bearer })).status).toBe(404);
  }
});

it('serves the operator API in a multi-gym install with a token, and creates a gym whose owner can sign in', async () => {
  await restart({ OPERATOR_API_TOKEN: token });
  expect((await request(install, operatorDocumentContract.path)).status).toBe(401);
  const document = await request(install, operatorDocumentContract.path, { headers: bearer });
  expect(document.status).toBe(200);
  expect(Object.keys((await document.json() as { paths: object }).paths)).toContain(operatorContracts.createGym.path);
  const gymDocument = await request(`https://${existing}`, '/api/openapi.json');
  expect(gymDocument.status).toBe(200);
  expect(Object.keys((await gymDocument.json() as { paths: object }).paths).filter((path) => path.startsWith(operatorApiPrefix))).toEqual([]);

  const hostname = 'created.operator.example.test', ownerEmail = 'owner@created.example.test';
  const init = jsonInit({ slug: 'created', hostname, ownerEmail, name: 'Created Gym', timezone: 'America/Vancouver', currency: 'CAD' });
  const created = await request(install, operatorContracts.createGym.path,
    { method: 'POST', body: init.body, headers: { ...init.headers, ...bearer } });
  expect(created.status, await created.clone().text()).toBe(201);
  expect(operatorContracts.createGym.response.parse(await created.json()).data.delivery).toBe('email');

  // The owner's link goes through the install's SMTP and signs them in at the new gym's hostname.
  const sent = send.mock.calls.filter(([message]) => message.to === ownerEmail);
  expect(sent).toHaveLength(1);
  const link = new URL(/https:\/\/\S+/.exec(sent[0]![0].text!)![0]);
  expect(link.origin).toBe(`https://${hostname}`);
  const signedIn = await request(link.origin, link.pathname + link.search);
  expect(signedIn.status).toBe(302);
  expect(signedIn.headers.getSetCookie().join('\n')).toContain('session_token=');
});

it('does not start a multi-gym install whose token is too short', async () => {
  await runtime?.stop();
  runtime = undefined;
  const refused = await startRuntime(env({ OPERATOR_API_TOKEN: 'too-short' })).then(() => null, (error: unknown) => error as Error);
  // The refusal comes after the database opened; a stopped server exits, so close it here.
  await closeDatabase();
  expect(refused?.message).toContain('OPERATOR_API_TOKEN must be at least 32 characters');
  expect(refused?.message).not.toContain('too-short');
});
