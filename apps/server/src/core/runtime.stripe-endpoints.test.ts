// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- Clearing the previous test's gym needs the maintenance role on the disposable database.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createAccountService } from '../infra/auth/accounts.js';
import { authConfig } from '../infra/auth/config.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import * as stripeAdapter from '../infra/payments/stripe.js';
import { STRIPE_API_VERSION, STRIPE_EVENTS } from '../infra/payments/stripe.js';
import { StripeFixtures } from '../infra/payments/stripe-fixtures.js';
import type { ProviderRequest } from '../infra/payments/transport.js';
import { clock } from './clock.js';
import { encryptSecret, parseEncryptionKey } from './secrets.js';
import { startRuntime, type Runtime } from './runtime.js';

const db = useTestDatabase(), factory = createFactories(db);
let runtime: Runtime | undefined, directory: string | undefined;
const origin = 'https://gym.example.test';
const env = () => ({ DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'ab'.repeat(32), AUTH_SECRET: 'runtime-endpoints-secret-at-least-32-characters',
  AUTH_PASSWORD_LOGIN: 'on', TENANCY: 'single', PUBLIC_ORIGIN: origin, NODE_ENV: 'production', UPLOADS_DIR: join(directory!, 'uploads') });
async function gymWithEndpoint(transport: StripeFixtures, events: string[]) {
  const gymId = uuidv7(), apiKey = 'rk_test_RUNTIME';
  const endpoint = await transport.request({ method: 'POST', path: '/v1/webhook_endpoints', params: { url: origin + '/webhooks/stripe',
    api_version: STRIPE_API_VERSION, enabled_events: events, metadata: { gym_id: gymId } } });
  const config = { apiKey, mode: 'test', endpointId: endpoint.id, webhookSecret: 'whsec_runtime' };
  await factory('gyms', gymId, { stripeConfig: encryptSecret(parseEncryptionKey(env().APP_ENCRYPTION_KEY), { secretClass: 'stripe_config', owner: gymId }, JSON.stringify(config)) });
  return { gymId, endpointId: endpoint.id as string };
}
async function until(done: () => boolean) {
  for (let attempt = 0; attempt < 200 && !done(); attempt++) await new Promise((resolve) => setTimeout(resolve, 25));
  expect(done()).toBe(true);
}
// A single-gym install serves exactly one gym, so each test starts without the previous test's.
beforeEach(async () => {
  const maintenance = openConnection(db.maintenanceUrl, 1);
  try { await maintenance.sql`delete from gyms`; } finally { await maintenance.close(); }
});
afterEach(async () => { await runtime?.stop(); runtime = undefined; vi.restoreAllMocks(); });
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

it('subscribes the stored endpoint to this release\'s events after starting', async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-endpoints-runtime-'));
  const transport = new StripeFixtures('runtime');
  const { endpointId } = await gymWithEndpoint(transport, ['charge.refunded']);
  vi.spyOn(stripeAdapter, 'stripeTransport').mockReturnValue(transport);
  runtime = await startRuntime(env());
  const events = () => [...transport.objects.get(endpointId)!.enabled_events as string[]].sort();
  await until(() => events().length === STRIPE_EVENTS.length);
  expect(events()).toEqual([...STRIPE_EVENTS].sort());
});
it('reports a disabled endpoint on Health through the runtime', async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-endpoints-runtime-'));
  const inner = new StripeFixtures('runtime');
  const { gymId, endpointId } = await gymWithEndpoint(inner, [...STRIPE_EVENTS]);
  await inner.request({ method: 'POST', path: '/v1/webhook_endpoints/' + endpointId, params: { disabled: true } });
  // Reads reach the fixture; the startup repair's writes fail, so the endpoint stays disabled for the Health read.
  vi.spyOn(stripeAdapter, 'stripeTransport').mockReturnValue({ async request(input) {
    if (input.method !== 'GET') throw Object.assign(new Error('Network unavailable'), { code: 'ECONNRESET' });
    return inner.request(input);
  } });
  const accounts = createAccountService(authConfig(env()), () => db.system.db);
  const owner = await accounts.createPasswordUser(gymId, 'owner@example.test', 'Owner', 'original-owner-password', clock);
  await factory('staffRoles', gymId, { userId: owner.userId, role: 'owner' });
  runtime = await startRuntime(env());
  const headers = { host: 'gym.example.test', origin, 'content-type': 'application/json' };
  const login = await runtime.app.request(origin + '/api/auth/sign-in/email', { method: 'POST', headers,
    body: JSON.stringify({ email: 'owner@example.test', password: 'original-owner-password' }) });
  expect(login.status).toBe(200);
  const cookie = login.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  const health = await runtime.app.request(origin + '/api/health', { headers: { ...headers, cookie } });
  expect(health.status).toBe(200);
  expect((await health.json()).data.tiles).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'stripe_webhooks', status: 'error', message: expect.stringContaining('disabled') }),
  ]));
}, 60_000);
it('starts without waiting for Stripe, and a Stripe outage only logs', async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  const inner = new StripeFixtures('runtime');
  await gymWithEndpoint(inner, ['charge.refunded']);
  let release!: () => void;
  const outage = new Promise<void>((resolve) => { release = resolve; });
  const requests: ProviderRequest[] = [];
  vi.spyOn(stripeAdapter, 'stripeTransport').mockReturnValue({ async request(input) {
    requests.push(input); await outage; throw Object.assign(new Error('Network unavailable'), { code: 'ECONNRESET' });
  } });
  runtime = await startRuntime(env());
  await until(() => requests.length > 0);
  expect(requests[0]).toMatchObject({ method: 'GET' });
  expect(await runtime.app.request(origin + '/healthz', { headers: { host: 'gym.example.test' } })).toBeDefined();
  release();
});
