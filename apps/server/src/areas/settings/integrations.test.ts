// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { asc, desc, eq } from 'drizzle-orm';
import { auditEvents, gymStripeStates, gyms, households, invoiceDisputeRecords, invoicePaymentIntents, invoices, paymentAttempts, paymentMethods, payments,
  stripeCustomerCreations, uuidv7, type Transaction }
  from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { staffRoles, type StaffRole } from '@plaingym/shared';
import { createBackupKeyResponseSchema, integrationsResponseSchema, saveEmailIntegrationResponseSchema, stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { authorize } from '../staff/auth.permissions.js';
import type { RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { decryptSecret, encryptSecret } from '../../core/secrets.js';
import { setLogSink } from '../../core/log.js';
import { authConfig } from '../../infra/auth/config.js';
import { DeliveryError } from '../../infra/email/index.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { StripePayments } from '../../infra/payments/stripe.js';
import { stripeProvisioner } from '../../infra/payments/setup.js';
import { recordedByHandReference } from '../billing/paid-by-hand.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { abandonedAttempt } from '../billing/transitions/store.js';
import { createLapsedRefundJobs } from '../billing/payments.jobs.js';
import { refundSettleSkewMs } from '../billing/transitions/lapsed-refunds.js';
import { createStripeStep, type StripeConfig } from '../setup/stripe-step.js';
import { createIntegrationsService, type IntegrationsOptions } from './integrations.js';
import { createIntegrationsRoutes } from './integrations.routes.js';
import { stripeReference } from './integrations.query.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-11-02T12:00:00Z');
const key = Buffer.alloc(32, 7), origin = 'https://gym.invalid';
/** What the customers service or a link campaign writes when it links a household to a customer it created or matched. */
const markLinked = (gymId: string, householdId: string, customerId: string, linkSource: 'created' | 'matched' = 'created') =>
  factory('householdStripeCustomers', gymId, { householdId, customerId, linkSource, linkedAt: clock.now() });
/** What the people import writes beside a saved payment method it imported. */
const markImported = (gymId: string, paymentMethodId: string) => factory('paymentMethodImports', gymId, { paymentMethodId });
const env = { AUTH_SECRET: 'integration-settings-secret-with-32-characters', TENANCY: 'single', AUTH_PASSWORD_LOGIN: 'auto' };
const installEnv = { ...env, SMTP_HOST: 'smtp.install.invalid', SMTP_FROM: 'install@example.test' };
const smtpPassword = 'smtp-password-never-shown', storageSecret = 'storage-secret-never-shown', storageKeyId = 'storage-id-never-shown';
const rotatedSecret = 'rotated-secret-never-shown', rotatedKeyId = 'rotated-id-never-shown';
const sendTest = vi.fn(async () => { assertNoTransaction('integrations SMTP test'); });
const withPassword = new Set<string>();
const hasPassword = vi.fn(async (userId: string) => withPassword.has(userId));
const requestSnapshot = vi.fn(async (_change: string) => { assertNoTransaction('integrations snapshot request'); });
const checkDestination = vi.fn(async (_destination: unknown) => { assertNoTransaction('integrations destination check'); });
/** A live key's account: Stripe marks its objects `livemode`. */
class LiveFixtures extends StripeFixtures {
  override async request(input: Parameters<StripeFixtures['request']>[0]) {
    const result = await super.request(input), stored = typeof result.id === 'string' ? this.objects.get(result.id) : undefined;
    if (stored) stored.livemode = true;
    return 'livemode' in result ? { ...result, livemode: true } : result;
  }
}
/** One synthetic Stripe account per key, unless a test points a key at an existing account. */
const accounts = new Map<string, StripeFixtures>();
const account = (apiKey: string) => {
  if (!accounts.has(apiKey)) accounts.set(apiKey, new (apiKey.startsWith('rk_live_') ? LiveFixtures : StripeFixtures)('provisioning', undefined, (accounts.size + 1) * 1000));
  return accounts.get(apiKey)!;
};
const base: IntegrationsOptions = { key, env, config: authConfig(env, false), origin: async () => origin, hasPassword, clock, requestSnapshot, checkDestination,
  scope: database.forGym, sendTest, provisioner: (apiKey) => stripeProvisioner(account(apiKey), apiKey.startsWith('rk_live_') ? 'live' : 'test'),
  transport: (apiKey) => account(apiKey) };
const service = createIntegrationsService(base);
const gymA = uuidv7(), gymB = uuidv7();
let owner: string, ownerB: string;
/** Every response body and audit row the tests saw, checked for credentials at the end. */
const seen: string[] = [];
beforeAll(async () => {
  await factory('gyms', gymA, { name: 'Gym A' });
  await factory('gyms', gymB, { name: 'Gym B' });
  owner = (await factory('authUser', gymA)).id;
  ownerB = (await factory('authUser', gymB)).id;
});
beforeEach(() => { sendTest.mockClear(); });

function server(options: { role?: StaffRole; gymId?: string; principalGym?: string; userId?: string; routesService?: ReturnType<typeof createIntegrationsService> } = {}) {
  const { role = 'owner', gymId = gymA, principalGym = gymId, userId = gymId === gymB ? ownerB : owner } = options;
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => {
    c.set('context', { gym: { gymId, timezone: 'UTC', enabledModules: new Set() },
      principal: { kind: 'staff', gymId: principalGym, userId, roles: [role] }, clock, requestId: 'test' }); await next();
  });
  app.onError(errorHandler);
  createServerRegistry({ routes: createIntegrationsRoutes(options.routesService ?? service) }).mount(app, authorize, new Set());
  return app;
}
async function call(app: ReturnType<typeof server>, method: string, path: string, body?: unknown) {
  const response = await app.request('/api/settings/integrations' + path, { method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const text = await response.text();
  seen.push(text);
  return { status: response.status, json: text ? JSON.parse(text) as { data: never; error?: { details?: Record<string, string[]> } } : null };
}
const read = async (app = server()) => integrationsResponseSchema.parse((await call(app, 'GET', '')).json).data;
const row = async (gymId = gymA) => (await database.forGym(gymId, (tx) => tx.select().from(gyms)))[0]!;
const stripeOf = async (gymId = gymA) => { const gym = await row(gymId); return gym.stripeConfig ? JSON.parse(decryptSecret(key, { secretClass: 'stripe_config', owner: gymId }, gym.stripeConfig)) as StripeConfig : null; };
const email = (revision: number, overrides: Record<string, unknown> = {}) => ({ revision, host: 'smtp.gym.invalid', port: 465, secure: true,
  username: 'gym-user', password: smtpPassword, from: 'desk@gym.invalid', testTo: 'owner@gym.invalid', ...overrides });
const destination = (bucket: string) => ({ endpoint: 'https://s3.example.test', region: 'auto', bucket, accessKeyId: storageKeyId, secretAccessKey: storageSecret });

describe('integration settings permissions', () => {
  it.each(staffRoles)('lets only owners read and change integrations (%s)', async (role) => {
    const app = server({ role }), allowed = role === 'owner';
    expect((await call(app, 'GET', '')).status).toBe(allowed ? 200 : 403);
    for (const [method, path] of [['PUT', '/email'], ['DELETE', '/email'], ['PUT', '/stripe'], ['POST', '/backups'], ['POST', '/backups/confirm'], ['PUT', '/backups/credentials']] as const)
      expect((await call(app, method, path, {})).status, method + ' ' + path).toBe(allowed ? 400 : 403);
    expect(sendTest).not.toHaveBeenCalled();
  });
  it('denies an owner of another gym and leaves that gym untouched', async () => {
    const app = server({ gymId: gymB, principalGym: gymA, userId: owner }), before = await row(gymB);
    expect((await call(app, 'GET', '')).status).toBe(403);
    expect((await call(app, 'PUT', '/email', email(before.revision))).status).toBe(403);
    expect((await call(app, 'PUT', '/stripe', { revision: before.revision, restrictedKey: 'rk_test_crossgym' })).status).toBe(403);
    expect((await call(app, 'POST', '/backups', { revision: before.revision, destination: destination('cross') })).status).toBe(403);
    expect((await call(app, 'PUT', '/backups/credentials', { revision: before.revision, accessKeyId: 'cross-id', secretAccessKey: 'cross-secret' })).status).toBe(403);
    expect(sendTest).not.toHaveBeenCalled();
    expect(await row(gymB)).toEqual(before);
  });
});

describe('bank debit settings', () => {
  const path = '/api/settings/payments/bank-debits';
  const put = (app: ReturnType<typeof server>, revision: number, bankDebitsEnabled = true) =>
    app.request(path, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision, bankDebitsEnabled }) });
  it('guards both bank routes, revisions and currency, and isolates and clears refusal warnings', async () => {
    const gymId = uuidv7();
    const gym = await factory('gyms', gymId, { currency: 'USD' });
    const app = server({ gymId, userId: owner });
    for (const role of ['coach', 'front_desk'] as const) {
      const denied = server({ gymId, role, userId: owner });
      expect((await put(denied, gym.revision)).status).toBe(403);
      expect((await denied.request(path)).status).toBe(403);
    }
    const foreign = server({ gymId, principalGym: gymA, userId: owner });
    expect((await put(foreign, gym.revision)).status).toBe(404);
    expect((await foreign.request(path)).status).toBe(404);
    await database.forGym(gymId, tx => tx.insert(auditEvents).values({ gymId, actorKind: 'system', action: 'billing.bank_debits.unavailable',
      targetType: 'signed_link', targetId: uuidv7(), occurredAt: new Date(clock.now().getTime() - 1000) }));
    expect(await (await app.request(path)).json()).toMatchObject({ data: { unavailableAt: expect.any(String) } });
    expect(await (await server().request(path)).json()).toEqual({ data: { unavailableAt: null } });
    const response = await put(app, gym.revision);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ data: { bankDebitsEnabled: true, revision: gym.revision + 1 } });
    expect(await (await app.request(path)).json()).toEqual({ data: { unavailableAt: null } });
    expect((await put(app, gym.revision, false)).status).toBe(409);
    const events = await database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'settings.bank_debits.changed')));
    expect(events).toMatchObject([{ actorUserId: owner, before: { bankDebitsEnabled: false }, after: { bankDebitsEnabled: true } }]);
    const eur = uuidv7(), other = await factory('gyms', eur, { currency: 'EUR' });
    expect((await put(server({ gymId: eur, userId: owner }), other.revision)).status).toBe(409);
  });
});

describe('Settings → Email', () => {
  it('saves only after the test message is accepted, and shows the change of sign-in method', async () => {
    const before = await read();
    expect(before.email).toMatchObject({ source: 'none', host: null, signIn: { password: true, magicLink: false },
      signInAfterSave: { password: false, magicLink: true }, signInAfterRemove: null, removeBlocked: false });
    sendTest.mockRejectedValueOnce(new DeliveryError('not_accepted', 'SMTP failed', {
      cause: { code: 'EENVELOPE', command: 'MAIL FROM', responseCode: 550, response: '550 rejected ' + smtpPassword },
    }));
    const failed = await call(server(), 'PUT', '/email', email(before.revision));
    expect(failed.status).toBe(200);
    expect(saveEmailIntegrationResponseSchema.parse(failed.json).data)
      .toMatchObject({ test: 'failed', failure: 'sender_refused', integrations: { revision: before.revision, email: { source: 'none' } } });
    expect(JSON.stringify(failed.json)).not.toContain('550 rejected');
    expect(JSON.stringify(failed.json)).not.toContain(smtpPassword);
    expect(await row()).toMatchObject({ smtpConfig: null, revision: before.revision });
    expect(await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'integrations.email_tested'))))
      .toEqual([expect.objectContaining({ actorUserId: owner, after: { test: 'failed', failure: 'sender_refused' } })]);

    const saved = saveEmailIntegrationResponseSchema.parse((await call(server(), 'PUT', '/email', email(before.revision))).json).data;
    expect(saved).not.toHaveProperty('failure');
    expect(sendTest).toHaveBeenLastCalledWith(expect.objectContaining({ host: 'smtp.gym.invalid', port: 465, security: 'tls' }),
      expect.objectContaining({ to: 'owner@gym.invalid' }));
    expect(saved).toMatchObject({ test: 'sent', integrations: { revision: before.revision + 1, email: { source: 'gym', host: 'smtp.gym.invalid',
      port: 465, security: 'tls', from: 'desk@gym.invalid', signIn: { password: false, magicLink: true }, signInAfterRemove: { password: true, magicLink: false } } } });
    expect(JSON.parse(decryptSecret(key, { secretClass: 'smtp_config', owner: gymA }, (await row()).smtpConfig!))).toMatchObject({ username: 'gym-user', password: smtpPassword });
    const [audit] = await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'integrations.email_saved')));
    expect(audit).toMatchObject({ actorUserId: owner, before: { source: 'none' }, after: { source: 'gym', host: 'smtp.gym.invalid', revision: before.revision + 1 } });
    const tests = await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'integrations.email_tested')));
    expect(tests.map((test) => test.after)).toEqual(expect.arrayContaining([{ test: 'sent' }, { test: 'failed', failure: 'sender_refused' }]));
  });
  it('refuses a stale revision before sending anything', async () => {
    const { revision } = await read();
    expect((await call(server(), 'PUT', '/email', email(revision - 1))).status).toBe(409);
    expect(sendTest).not.toHaveBeenCalled();
  });
  it('refuses to remove email while it is the owner’s only way to sign in, then removes it once they have a password', async () => {
    const current = await read();
    expect(current.email).toMatchObject({ source: 'gym', removeBlocked: true });
    const refused = await call(server(), 'DELETE', '/email', { revision: current.revision });
    expect(refused.status).toBe(409);
    expect(refused.json?.error?.details).toEqual({ email: ['only_sign_in'] });
    expect((await row()).smtpConfig).not.toBeNull();
    withPassword.add(owner);
    expect((await read()).email.removeBlocked).toBe(false);
    const removed = integrationsResponseSchema.parse((await call(server(), 'DELETE', '/email', { revision: current.revision })).json).data;
    expect(removed).toMatchObject({ revision: current.revision + 1, email: { source: 'none', host: null, signIn: { password: true, magicLink: false } } });
    expect((await row()).smtpConfig).toBeNull();
    expect((await call(server(), 'DELETE', '/email', { revision: removed.revision })).json?.error?.details).toEqual({ email: ['not_configured'] });
    withPassword.delete(owner);
  });
  it('falls back to the install’s SMTP, so removal never locks anyone out there', async () => {
    const install = createIntegrationsService({ ...base, env: installEnv, config: authConfig(installEnv) });
    const app = server({ routesService: install }), { revision } = await read(app);
    await call(app, 'PUT', '/email', email(revision));
    hasPassword.mockClear();
    const saved = await read(app);
    expect(saved.email).toMatchObject({ source: 'gym', signInAfterRemove: { password: false, magicLink: true }, removeBlocked: false });
    expect(hasPassword).not.toHaveBeenCalled();
    const removed = integrationsResponseSchema.parse((await call(app, 'DELETE', '/email', { revision: saved.revision })).json).data;
    expect(removed.email).toMatchObject({ source: 'install', host: null, signIn: { password: false, magicLink: true } });
  });
});

describe('Settings → Payments', () => {
  const save = async (restrictedKey: string) => call(server(), 'PUT', '/stripe', { revision: (await read()).revision, restrictedKey });
  it('connects a key through the setup probe and webhook lifecycle, and accepts another account while nothing belongs to the first', async () => {
    const first = await save('rk_test_first');
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(integrationsResponseSchema.parse(first.json).data.payments).toEqual({ configured: true, mode: 'test', webhookRegistered: true, accountLocked: false,
      testData: null, importedCustomersOnly: false });
    const firstConfig = (await stripeOf())!;
    expect(firstConfig).toMatchObject({ apiKey: 'rk_test_first', mode: 'test' });
    expect(account('rk_test_first').objects.get(firstConfig.endpointId)).toMatchObject({ url: origin + '/webhooks/stripe', metadata: { gym_id: gymA } });
    // Saving the same key again repairs an endpoint Stripe disabled, and keeps its signing secret.
    await account('rk_test_first').request({ method: 'POST', path: '/v1/webhook_endpoints/' + firstConfig.endpointId, params: { disabled: true } });
    expect((await save('rk_test_first')).status).toBe(200);
    // What it missed while it was off is noted beside the key.
    expect(await stripeOf()).toEqual({ ...firstConfig, missed: expect.objectContaining({ id: expect.any(String), at: clock.now().toISOString() }) });
    expect(account('rk_test_first').objects.get(firstConfig.endpointId)).toMatchObject({ status: 'enabled' });
    const other = await save('rk_test_other');
    expect(other.status).toBe(200);
    // Another account's key can't read those events, so they are dropped.
    expect(await stripeOf()).toEqual({ apiKey: 'rk_test_other', mode: 'test', endpointId: expect.any(String), webhookSecret: expect.any(String) });
    // The old account's endpoint is removed once the new settings are saved.
    expect(account('rk_test_first').objects.has(firstConfig.endpointId)).toBe(false);
    const [audit] = await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'integrations.stripe_saved')));
    expect(audit).toMatchObject({ actorUserId: owner, before: { mode: null }, after: { mode: 'test', endpointReused: false } });
  });
  it('names a missing permission and refuses a malformed key without saving anything', async () => {
    const before = await row();
    const limited = account('rk_test_limited');
    const request = limited.request.bind(limited);
    accounts.set('rk_test_limited', Object.assign(Object.create(limited) as StripeFixtures, {
      request: async (input: Parameters<StripeFixtures['request']>[0]) => {
        if (input.path === '/v1/disputes') throw Object.assign(new Error('Forbidden'), { type: 'StripePermissionError', statusCode: 403 });
        return request(input);
      } }));
    const refused = await save('rk_test_limited');
    expect(refused.status).toBe(400);
    expect(refused.json?.error?.details).toEqual({ restrictedKey: ['missing_permission'] });
    expect((await save('sk_test_secret')).status).toBe(400);
    expect(await row()).toEqual(before);
  });
  it('refuses a key for another account, or the other mode, once a household has a Stripe customer', async () => {
    const current = account('rk_test_other');
    const customer = await current.request({ method: 'POST', path: '/v1/customers', params: { email: 'payer@example.test' } });
    await factory('households', gymA, { stripeCustomerId: String(customer.id) });
    expect((await read()).payments.accountLocked).toBe(true);
    // Row-level security: gym A's customer never locks gym B, and gym B sees none of gym A's settings.
    expect((await read(server({ gymId: gymB }))).payments).toEqual({ configured: false, mode: null, webhookRegistered: false, accountLocked: false,
      testData: null, importedCustomersOnly: false });
    // Written straight to the household, as an import does: kept by a switch, since it may be a live customer.
    expect((await read()).payments.testData).toEqual({ customers: 0, cards: 0, checkouts: 0, payments: 0, importedCustomers: 1, importedCards: 0, disputes: 0 });
    const before = await row();
    const foreign = await save('rk_test_foreign');
    expect(foreign.status).toBe(409);
    expect(foreign.json?.error?.details).toEqual({ restrictedKey: ['account_locked'] });
    const live = await save('rk_live_switch');
    expect(live.status).toBe(409);
    expect(live.json?.error?.details).toEqual({ restrictedKey: ['mode_locked'] });
    // The permission probe runs first, so a key missing one is told which, even while the account is locked.
    const limited = account('rk_test_limited2'), request = limited.request.bind(limited);
    accounts.set('rk_test_limited2', Object.assign(Object.create(limited) as StripeFixtures, {
      request: async (input: Parameters<StripeFixtures['request']>[0]) => {
        if (input.path === '/v1/disputes') throw Object.assign(new Error('Forbidden'), { type: 'StripePermissionError', statusCode: 403 });
        return request(input);
      } }));
    expect((await save('rk_test_limited2')).json?.error?.details).toEqual({ restrictedKey: ['missing_permission'] });
    expect(await row()).toEqual(before);
    // A second restricted key for the same account is accepted, and keeps the webhook endpoint (and its signing secret),
    // even when the newest household holds a customer ID the account doesn't have (an import typo, say).
    await factory('households', gymA, { stripeCustomerId: 'cus_ImportTypo' });
    accounts.set('rk_test_rotated', current);
    const kept = (await stripeOf())!;
    expect((await save('rk_test_rotated')).status).toBe(200);
    expect(await stripeOf()).toEqual({ ...kept, apiKey: 'rk_test_rotated' });
  });
});

describe('Settings → Payments: test to live', () => {
  const gymC = uuidv7(), gymD = uuidv7();
  let ownerC: string, ownerD: string;
  beforeAll(async () => {
    await factory('gyms', gymC, { name: 'Gym C' }); await factory('gyms', gymD, { name: 'Gym D' });
    ownerC = (await factory('authUser', gymC)).id; ownerD = (await factory('authUser', gymD)).id;
  });
  const appC = () => server({ gymId: gymC, userId: ownerC }), appD = () => server({ gymId: gymD, userId: ownerD });
  const saveTo = async (app: ReturnType<typeof server>, restrictedKey: string, extra: Record<string, unknown> = {}) =>
    call(app, 'PUT', '/stripe', { revision: (await read(app)).revision, restrictedKey, ...extra });
  /** Oldest first; the time-ordered ID settles saves made at the same instant. */
  const audits = (gymId: string, action: string) => database.forGym(gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, action))
    .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id)));
  /** The gym's Stripe objects as the app sees them, in ID order so two reads compare: what the switch may change. */
  const snapshot = (gymId: string) => database.forGym(gymId, async (tx) => ({
    households: await tx.select().from(households).orderBy(asc(households.id)),
    cards: await tx.select().from(paymentMethods).orderBy(asc(paymentMethods.id)),
    invoices: await tx.select().from(invoices).orderBy(asc(invoices.id)),
    attempts: await tx.select().from(paymentAttempts).orderBy(asc(paymentAttempts.id)),
    payments: await tx.select().from(payments).orderBy(asc(payments.id)) }));
  const heldAction = 'test.row_lock_held';
  /**
   * Holds a row lock in another transaction, as a payment write does, until released; the holder then writes an audit for
   * its gym, which waits for the gym row like a payment write's first insert, and commits.
   */
  async function holding(gymId: string, lock: (tx: Transaction) => Promise<unknown>) {
    let release!: () => void, locked!: () => void;
    const released = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { locked = resolve; });
    const done = database.forGym(gymId, async tx => {
      await lock(tx);
      locked();
      await released;
      await tx.insert(auditEvents).values({ id: uuidv7(), gymId, actorKind: 'system', action: heldAction, targetType: 'gym', targetId: gymId,
        occurredAt: clock.now() });
    });
    await Promise.race([ready, done]);
    return { release, done };
  }
  /** A save refused while another transaction holds a row answers at once; waiting for that row would hang here. */
  async function within<T>(promise: Promise<T>, ms = 5000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Save waited for a held row')), ms); })]);
    } finally { clearTimeout(timer); }
  }

  it('reads a snapshot in ID order, whatever order the rows were written in', async () => {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    const first = uuidv7(), second = uuidv7();
    // The later ID is written first, so a select with no order returns the rows that way round.
    for (const id of [second, first]) {
      const home = await factory('households', gymId, { id });
      await factory('paymentMethods', gymId, { id, householdId: home.id });
      await factory('invoices', gymId, { id, householdId: home.id });
      await factory('paymentAttempts', gymId, { id, invoiceId: id });
      await factory('payments', gymId, { id, invoiceId: id });
    }
    for (const [name, rows] of Object.entries(await snapshot(gymId))) expect(rows.map(row => row.id), name).toEqual([first, second]);
  });

  // One holder at a time: the test database's app pool has two connections, one for the holder and one for the save.
  it.each(['void', 'other'] as const)('lets a payment write holding a row the switch never changes go on without refusing it: %s', async (held) => {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    const user = await factory('authUser', gymId), app = server({ gymId, userId: user.id });
    expect((await saveTo(app, `rk_test_held${held}`)).status).toBe(200);
    const home = await factory('households', gymId, { stripeCustomerId: 'cus_ImportedHeld' });
    await factory('paymentMethods', gymId, { householdId: home.id });
    // A void invoice without a dispute, or another gym's open invoice: the switch never locks either.
    const holderGym = held === 'void' ? gymId : uuidv7();
    if (held === 'other') await factory('gyms', holderGym);
    const invoice = await factory('invoices', holderGym, { householdId: held === 'void' ? home.id : (await factory('households', holderGym)).id,
      status: held === 'void' ? 'void' : 'open', number: 1 });
    const holder = await holding(holderGym, tx => tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, invoice.id)).for('update'));
    try {
      const switched = await within(saveTo(app, `rk_live_held${held}`, { clearTestData: true }));
      expect(switched.status, JSON.stringify(switched.json)).toBe(200);
    } finally { holder.release(); }
    await holder.done;
    expect(await audits(gymId, 'integrations.stripe_test_cleared')).toMatchObject([{ after: { cards: 1 } }]);
    expect(await stripeOf(gymId)).toMatchObject({ apiKey: `rk_live_held${held}`, mode: 'live' });
  });

  it.each([
    { count: 0, expired: false, allExpired: false }, { count: 1, expired: false, allExpired: false },
    { count: 3, expired: false, allExpired: false }, { count: 3, expired: true, allExpired: false },
    { count: 3, expired: true, allExpired: true },
  ])('replaces a revoked test default using the shared order: %j', async ({ count, expired, allExpired }) => {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    const user = await factory('authUser', gymId), app = server({ gymId, userId: user.id });
    expect((await saveTo(app, 'rk_test_default')).status).toBe(200);
    const live = new StripePayments(gymId, { transport: account('rk_live_default'), webhookSecret: 'whsec_fixture', mode: 'live' });
    const customer = await live.createCustomer({ email: 'imported@example.test', name: 'Imported', householdId: uuidv7(), idempotencyKey: gymId });
    const home = await factory('households', gymId, { stripeCustomerId: customer.id });
    const removed = await factory('paymentMethods', gymId, { householdId: home.id, isDefault: true });
    // This newer test card must be revoked before choosing a replacement.
    const testCard = await factory('paymentMethods', gymId, { householdId: home.id, createdAt: clock.now() });
    const kept = [];
    for (let index = 0; index < count; index++) {
      const card = await factory('paymentMethods', gymId, { householdId: home.id,
        expiryMonth: 12, expiryYear: allExpired || expired && index === count - 1 ? 2020 : 2035,
        createdAt: new Date(index === 0 ? '2026-10-20T12:00:00Z' : '2026-10-21T12:00:00Z') });
      kept.push(card);
      await markImported(gymId, card.id);
    }
    const revoked = await factory('paymentMethods', gymId, { householdId: home.id, revokedAt: clock.now(), createdAt: clock.now() });
    const sibling = await factory('households', gymId, { stripeCustomerId: 'cus_ImportedSibling' });
    const siblingCard = await factory('paymentMethods', gymId, { householdId: sibling.id, isDefault: true, createdAt: clock.now() });
    await markImported(gymId, siblingCard.id);
    const otherBefore = await snapshot(gymB);

    expect((await saveTo(app, 'rk_live_default', { clearTestData: true })).status).toBe(200);
    const state = await snapshot(gymId);
    kept.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id));
    const newest = kept.find(card => card.expiryYear === 2035) ?? kept[0];
    expect(state.households.find(row => row.id === home.id)?.stripeCustomerId).toBe(home.stripeCustomerId);
    expect(state.cards.filter(row => row.householdId === home.id && row.isDefault).map(row => row.id)).toEqual(newest ? [newest.id] : []);
    for (const card of [removed, testCard])
      expect(state.cards.find(row => row.id === card.id)).toEqual({ ...card, isDefault: false, revokedAt: clock.now() });
    for (const card of kept)
      expect(state.cards.find(row => row.id === card.id)).toEqual({ ...card, isDefault: card.id === newest?.id });
    expect(state.cards.find(row => row.id === revoked.id)).toEqual(revoked);
    expect(state.cards.find(row => row.id === siblingCard.id)).toEqual(siblingCard);
    const changed = await audits(gymId, 'billing.card.default_changed');
    expect(changed).toHaveLength(newest ? 1 : 0);
    if (newest) expect(changed[0]).toMatchObject({ targetType: 'payment_method', targetId: newest.id,
      actorKind: 'user', actorUserId: user.id, occurredAt: clock.now(), after: { householdId: home.id } });
    expect(await snapshot(gymB)).toEqual(otherBefore);
    // Rotating the live key cannot repeat the promotion or its audit.
    accounts.set('rk_live_defaultrotated', account('rk_live_default'));
    expect((await saveTo(app, 'rk_live_defaultrotated', { clearTestData: true })).status).toBe(200);
    expect(await snapshot(gymId)).toEqual(state);
    expect(await audits(gymId, 'billing.card.default_changed')).toEqual(changed);
  });
  it('ends a completed test Checkout that waited for staff, so its invoice can be collected with the live key', async () => {
    const gymId = uuidv7(), reviews = () => database.forGym(gymId, tx => tx.select().from(invoicePaymentIntents));
    await factory('gyms', gymId);
    const user = await factory('authUser', gymId), app = server({ gymId, userId: user.id });
    expect((await saveTo(app, 'rk_test_refusedcheckout')).status).toBe(200);
    const bill = await factory('invoices', gymId, { status: 'open', number: 1, checkoutSessionId: 'cs_test_done', checkoutExpiresAt: clock.now() });
    const review = { invoiceId: bill.id, kind: 'review', sequence: null, reviewReason: 'checkout_refused', checkoutSessionId: 'cs_test_done',
      mismatch: 'amount', reportedAmountCents: 9000, reportedCurrency: 'USD' } as const;
    const waiting = await factory('invoicePaymentIntents', gymId, review);
    const settled = await factory('invoicePaymentIntents', gymId, { ...review, checkoutSessionId: 'cs_test_old', resolvedAt: clock.now(), resolvedCode: 'released' });
    expect((await saveTo(app, 'rk_live_refusedcheckout', { clearTestData: true })).status).toBe(200);
    const rows = await reviews();
    expect(rows.find(row => row.id === waiting.id)).toMatchObject({ resolvedCode: 'test_cleared', resolvedAt: expect.any(Date) });
    expect(rows.find(row => row.id === settled.id)).toEqual(settled);
    expect(await audits(gymId, 'billing.checkout.refused_ended')).toMatchObject([{ targetId: bill.id }]);
    expect(await database.forGym(gymId, tx => tx.select({ sessionId: invoices.checkoutSessionId }).from(invoices))).toEqual([{ sessionId: null }]);
  });

  it('marks a test payment left to staff as test too, and closes its dispute', async () => {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    const user = await factory('authUser', gymId), app = server({ gymId, userId: user.id });
    expect((await saveTo(app, 'rk_test_lefttostaff')).status).toBe(200);
    const bill = await factory('invoices', gymId, { status: 'open', number: 1 });
    const transitions = createInvoiceTransitions({ scope: database.forGym, clock }), context = { gymId, actor: { kind: 'system' as const } };
    const paid = { invoiceId: bill.id, amountCents: bill.amountCents, currency: bill.currency, paidAt: clock.now().toISOString() };
    await transitions.manualPayment(context, { ...paid, paymentId: uuidv7(), method: 'other' });
    await transitions.cardSucceeded(context, { ...paid, paymentId: uuidv7(), method: 'card', paymentIntentId: 'pi_lefttostaff', chargeId: 'ch_lefttostaff' });
    await database.forGym(gymId, tx => tx.update(invoices).set({ disputeId: 'dp_lefttostaff', disputeStatus: 'needs_response' }).where(eq(invoices.id, bill.id)));
    const books = async () => (await snapshot(gymId)).payments.map(({ method, reference }) => [method, reference]).sort();
    expect(await books()).toEqual([['card', recordedByHandReference], ['other', null]]);
    expect((await read(app)).payments).toMatchObject({ testData: { payments: 1, disputes: 1 } });
    expect((await saveTo(app, 'rk_live_lefttostaff', { clearTestData: true })).status).toBe(200);
    expect(await books()).toEqual([['card', stripeTestPaymentReference], ['other', null]]);
    expect((await snapshot(gymId)).invoices).toMatchObject([{ status: 'paid', disputeStatus: 'closed' }]);
  });
  it('keeps an imported default when the switch revokes only a non-default card', async () => {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    const user = await factory('authUser', gymId), app = server({ gymId, userId: user.id });
    expect((await saveTo(app, 'rk_test_keptdefault')).status).toBe(200);
    const home = await factory('households', gymId, { stripeCustomerId: 'cus_ImportedKept' });
    const kept = await factory('paymentMethods', gymId, { householdId: home.id, isDefault: true });
    await markImported(gymId, kept.id);
    await factory('paymentMethods', gymId, { householdId: home.id });
    expect((await saveTo(app, 'rk_live_keptdefault', { clearTestData: true })).status).toBe(200);
    expect((await snapshot(gymId)).cards.find(row => row.id === kept.id)).toEqual(kept);
    expect(await audits(gymId, 'billing.card.default_changed')).toHaveLength(0);
  });
  it('rolls back switch revocations, default promotion and their audits together', async () => {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    const user = await factory('authUser', gymId), app = server({ gymId, userId: user.id });
    expect((await saveTo(app, 'rk_test_rollbackdefault')).status).toBe(200);
    const home = await factory('households', gymId, { stripeCustomerId: 'cus_ImportedRollback' });
    await factory('paymentMethods', gymId, { householdId: home.id, isDefault: true });
    const kept = await factory('paymentMethods', gymId, { householdId: home.id });
    await markImported(gymId, kept.id);
    const before = await snapshot(gymId), gym = await row(gymId), beforeAudits = await audits(gymId, 'billing.card.default_changed');
    let interrupted = false;
    const scope: typeof database.forGym = (id, fn) => database.forGym(id, async tx => {
      const result = await fn(tx);
      if ((await tx.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.action, 'integrations.stripe_test_cleared'))).length) {
        interrupted = true;
        throw new Error('Commit interrupted');
      }
      return result;
    });
    const failing = createIntegrationsService({ ...base, scope });
    const broken = server({ gymId, userId: user.id, routesService: failing });
    expect((await saveTo(broken, 'rk_live_rollbackdefault', { clearTestData: true })).status).toBe(500);
    expect(interrupted).toBe(true);
    expect(await snapshot(gymId)).toEqual(before);
    expect(await row(gymId)).toEqual(gym);
    expect(await audits(gymId, 'billing.card.default_changed')).toEqual(beforeAudits);
    expect(await audits(gymId, 'integrations.stripe_test_cleared')).toHaveLength(0);
  });
  it('refuses while another write holds the kept card that would become the default, then promotes it', async () => {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    const user = await factory('authUser', gymId), app = server({ gymId, userId: user.id });
    expect((await saveTo(app, 'rk_test_heldkept')).status).toBe(200);
    const home = await factory('households', gymId, { stripeCustomerId: 'cus_ImportedHeldKept' });
    await factory('paymentMethods', gymId, { householdId: home.id, isDefault: true });
    const kept = await factory('paymentMethods', gymId, { householdId: home.id });
    await markImported(gymId, kept.id);
    const before = await snapshot(gymId), gym = await row(gymId);
    // A card expiry alert locks its card without the household lock, then writes an audit that waits for the gym.
    const holder = await holding(gymId, tx => tx.select({ id: paymentMethods.id }).from(paymentMethods).where(eq(paymentMethods.id, kept.id)).for('update'));
    try {
      const refusedHeld = await within(saveTo(app, 'rk_live_heldkept', { clearTestData: true }));
      expect(refusedHeld.status).toBe(409);
      expect(refusedHeld.json?.error?.details).toEqual({ restrictedKey: ['busy'] });
    } finally { holder.release(); }
    await holder.done;
    expect(await snapshot(gymId)).toEqual(before);
    expect(await row(gymId)).toEqual(gym);
    expect(await audits(gymId, 'integrations.stripe_test_cleared')).toHaveLength(0);
    expect((await saveTo(app, 'rk_live_heldkept', { clearTestData: true })).status).toBe(200);
    expect((await snapshot(gymId)).cards.find(row => row.id === kept.id)).toEqual({ ...kept, isDefault: true });
  });
  it('clears exactly the test-mode references after the live key connects, in one audited change, and keeps the books', async () => {
    expect((await saveTo(appC(), 'rk_test_gymc')).status).toBe(200);
    const test = account('rk_test_gymc'), testConfig = (await stripeOf(gymC))!;
    const provider = new StripePayments(gymC, { transport: test, webhookSecret: 'whsec_fixture', mode: 'test' });
    // A household with a test customer the app created, a saved card, an open pay link and an open card setup link.
    const customer = await provider.createCustomer({ email: 'payer@example.test', name: 'Payer', householdId: uuidv7(), idempotencyKey: 'c1' });
    const payer = await factory('households', gymC, { stripeCustomerId: customer.id, email: 'payer@example.test' });
    await markLinked(gymC, payer.id, customer.id);
    const card = await factory('paymentMethods', gymC, { householdId: payer.id, processorId: 'pm_4242', isDefault: true });
    // A test customer matched by email for a link campaign.
    const matched = await factory('households', gymC, { stripeCustomerId: 'cus_TestMatched' });
    await markLinked(gymC, matched.id, 'cus_TestMatched', 'matched');
    // Imported references are written without asking Stripe, so they may be the gym's live ones: an imported customer and
    // its imported card stay. An imported card on the payer's household goes with the payer's test customer.
    const imported = await factory('households', gymC, { stripeCustomerId: 'cus_ImportedLive' });
    const importedCard = await factory('paymentMethods', gymC, { householdId: imported.id, processorId: 'pm_ImportedLive', isDefault: true });
    const payerImport = await factory('paymentMethods', gymC, { householdId: payer.id, processorId: 'pm_ImportedPayer' });
    for (const method of [importedCard, payerImport]) await markImported(gymC, method.id);
    const checkout = (invoiceId: string) => provider.createCheckout({ mode: 'payment', customerId: customer.id, invoiceId, amount: 5000, currency: 'usd',
      successUrl: origin + '/l/return', cancelUrl: origin + '/l/return', saveForOffSession: false, idempotencyKey: 'checkout:' + invoiceId });
    const open = await factory('invoices', gymC, { householdId: payer.id, status: 'open', number: 1 });
    const payLink = await checkout(open.id);
    await database.forGym(gymC, (tx) => tx.update(invoices).set({ checkoutSessionId: payLink.id, checkoutExpiresAt: new Date('2026-11-03T00:00:00Z') }).where(eq(invoices.id, open.id)));
    const link = await factory('signedLinks', gymC, { householdId: payer.id, purpose: 'update_card', expiresAt: new Date('2026-12-01T00:00:00Z') });
    const setup = await provider.createCheckout({ mode: 'setup', customerId: customer.id, linkId: link.id, successUrl: origin + '/l/return',
      cancelUrl: origin + '/l/return', saveForOffSession: true, idempotencyKey: 'setup:' + link.id });
    await factory('signedLinkSessions', gymC, { linkId: link.id, sessionId: setup.id, kind: 'card_setup', startedAt: new Date(clock.now().getTime() - 3600_000) });
    // The same link's earlier setup ended before this one started, so only the latest counts and is expired. Its row is
    // written second, so its ID doesn't put it in start order.
    await factory('signedLinkSessions', gymC, { linkId: link.id, sessionId: 'cs_test_earlier_setup', kind: 'card_setup',
      startedAt: new Date(clock.now().getTime() - 2 * 3600_000) });
    // A card setup started more than 24 hours ago from a link that can still be used: Stripe expired its session already.
    const stale = await factory('signedLinks', gymC, { householdId: payer.id, purpose: 'update_card', expiresAt: new Date('2026-12-01T00:00:00Z') });
    await factory('signedLinkSessions', gymC, { linkId: stale.id, sessionId: 'cs_test_expired_by_stripe', kind: 'card_setup',
      startedAt: new Date(clock.now().getTime() - 25 * 3600_000) });
    // A paid invoice with its test card payment, a cash payment, and an action-needed attempt on a past-due invoice.
    // A paid invoice keeps its completed session's ID as history. Its open dispute is in the test account.
    const paid = await factory('invoices', gymC, { householdId: payer.id, status: 'paid', number: 2, checkoutSessionId: 'cs_completed',
      disputeId: 'dp_test', disputeStatus: 'needs_response' });
    const paidIntent = await test.request({ method: 'POST', path: '/v1/payment_intents', params: { amount: paid.amountCents,
      currency: paid.currency.toLowerCase(), customer: customer.id, payment_method: 'pm_4242', metadata: { gym_id: gymC, invoice_id: paid.id } } });
    const paidOutcome = await provider.confirmCharge(String(paidIntent.id), { idempotencyKey: 'paid-test:confirm' });
    if (paidOutcome.status !== 'succeeded') throw new Error('Test payment did not succeed');
    const cardPayment = await factory('payments', gymC, { invoiceId: paid.id, method: 'card', paymentIntentId: String(paidIntent.id), chargeId: paidOutcome.latestChargeId });
    const cash = await factory('payments', gymC, { invoiceId: paid.id, method: 'cash', reference: 'Receipt 12', amountCents: 100 });
    // A dispute on an invoice no test card payment paid stays open.
    const cashOnly = await factory('invoices', gymC, { householdId: payer.id, status: 'paid', number: 9, disputeId: 'dp_cash', disputeStatus: 'needs_response' });
    await factory('payments', gymC, { invoiceId: cashOnly.id, method: 'cash', reference: 'Receipt 13', amountCents: 100 });
    const pastDue = await factory('invoices', gymC, { householdId: payer.id, kind: 'one_off', status: 'past_due', number: 3 });
    const intent = await test.request({ method: 'POST', path: '/v1/payment_intents', params: { amount: 10000, currency: 'usd', customer: customer.id, metadata: { gym_id: gymC } } });
    const actionNeeded = await factory('paymentAttempts', gymC, { invoiceId: pastDue.id, status: 'requires_action', paymentIntentId: String(intent.id),
      stripeCustomerId: customer.id, savedPaymentMethod: 'pm_4242', declineCode: 'authentication_required',
      error: 'Authentication required in test mode', resolvedAt: new Date(clock.now().getTime() - 60_000) });
    // Another gym's Stripe references are never read or touched.
    const other = await factory('households', gymB, { stripeCustomerId: 'cus_GymB' });
    // A household whose customer creation may still be in flight with the test key.
    const creating = await factory('households', gymC);
    const reservation = await factory('auditEvents', gymC, { action: 'billing.customer.creation_reserved', targetType: 'household',
      targetId: creating.id, after: { requestHash: 'x' } });
    await factory('stripeCustomerCreations', gymC, { householdId: creating.id, reservationId: reservation.id, requestHash: 'x',
      reservedAt: reservation.occurredAt, attemptId: reservation.id, attemptAt: reservation.occurredAt, lastReservedAt: reservation.occurredAt });

    expect((await read(appC())).payments).toEqual({ configured: true, mode: 'test', webhookRegistered: true, accountLocked: true,
      testData: { customers: 2, cards: 2, checkouts: 2, payments: 1, importedCustomers: 1, importedCards: 1, disputes: 1 }, importedCustomersOnly: false });
    const before = await snapshot(gymC), gym = await row(gymC);

    // Without the confirmation, a live key stays refused, and nothing changes.
    const refused = await saveTo(appC(), 'rk_live_gymc');
    expect(refused.status).toBe(409);
    expect(refused.json?.error?.details).toEqual({ restrictedKey: ['mode_locked'] });
    // A charge in flight refuses the switch before any endpoint is registered for the live key.
    const pending = await factory('paymentAttempts', gymC, { invoiceId: open.id, attemptNumber: 1, status: 'pending', stripeCustomerId: customer.id });
    const busy = await saveTo(appC(), 'rk_live_gymc', { clearTestData: true });
    expect(busy.status).toBe(409);
    expect(busy.json?.error?.details).toEqual({ restrictedKey: ['payments_in_progress'] });
    expect([...account('rk_live_gymc').objects.values()].some((object) => object.object === 'webhook_endpoint')).toBe(false);
    expect(await snapshot(gymC)).toEqual({ ...before, attempts: [...before.attempts, pending] });
    expect(await row(gymC)).toEqual(gym);
    await database.forGym(gymC, tx => tx.update(paymentAttempts).set({ status: 'processing', processingAt: clock.now() }).where(eq(paymentAttempts.id, pending.id)));
    expect((await saveTo(appC(), 'rk_live_gymc', { clearTestData: true })).json?.error?.details).toEqual({ restrictedKey: ['payments_in_progress'] });
    await database.forGym(gymC, tx => tx.update(paymentAttempts).set({ status: 'failed', resolvedAt: clock.now() }).where(eq(paymentAttempts.id, pending.id)));
    await database.forGym(gymC, tx => tx.update(invoices).set({ status: 'processing' }).where(eq(invoices.id, open.id)));
    expect((await saveTo(appC(), 'rk_live_gymc', { clearTestData: true })).json?.error?.details).toEqual({ restrictedKey: ['payments_in_progress'] });
    await database.forGym(gymC, tx => tx.update(invoices).set({ status: 'open' }).where(eq(invoices.id, open.id)));
    // So does a refund reservation, until it's released.
    const transitions = createInvoiceTransitions({ scope: database.forGym, clock }), system = { gymId: gymC, actor: { kind: 'system' as const } };
    const stuck = { invoiceId: paid.id, paymentId: cardPayment.id, refundId: uuidv7(), amountCents: 100, currency: cardPayment.currency };
    await transitions.refund(system, { ...stuck, status: 'pending', tagged: true });
    expect((await saveTo(appC(), 'rk_live_gymc', { clearTestData: true })).json?.error?.details).toEqual({ restrictedKey: ['payments_in_progress'] });
    const settlementClock = new TestClock(new Date(clock.now().getTime() + 23 * 3600_000 + refundSettleSkewMs));
    const [settlement] = createLapsedRefundJobs({ scope: database.forGym, clock: settlementClock, transitions, payments: async () => provider });
    const refund = vi.spyOn(provider, 'refund');
    await settlement!.handler({}, { jobId: uuidv7(), gymId: gymC, timezone: 'UTC', attempt: 1, clock: settlementClock });
    expect(refund).not.toHaveBeenCalled();
    // A payment write that holds a row the switch changes waits for the gym the save holds at its next write: the switch
    // is refused at once instead of waiting for the row, nothing changes, and the write then commits.
    const held = await snapshot(gymC), heldGym = await row(gymC);
    const locks: [string, (tx: Transaction) => Promise<unknown>][] = [
      ['open invoice', tx => tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, open.id)).for('update')],
      ['test card household', tx => tx.select({ id: households.id }).from(households).where(eq(households.id, payer.id)).for('update')],
      ['test card', tx => tx.select({ id: paymentMethods.id }).from(paymentMethods).where(eq(paymentMethods.id, card.id)).for('update')],
      ['linked household', tx => tx.select({ id: households.id }).from(households).where(eq(households.id, matched.id)).for('update')],
      ['reserved household', tx => tx.select({ id: households.id }).from(households).where(eq(households.id, creating.id)).for('update')],
      ['action-needed attempt', tx => tx.select({ id: paymentAttempts.id }).from(paymentAttempts).where(eq(paymentAttempts.id, actionNeeded.id)).for('update')],
      ['disputed invoice', tx => tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, paid.id)).for('update')],
      ['card payment', tx => tx.select({ id: payments.id }).from(payments).where(eq(payments.id, cardPayment.id)).for('update')],
    ];
    for (const [name, lock] of locks) {
      const holder = await holding(gymC, lock);
      try {
        const refusedHeld = await within(saveTo(appC(), 'rk_live_gymc', { clearTestData: true }));
        expect(refusedHeld.status, name).toBe(409);
        expect(refusedHeld.json?.error?.details, name).toEqual({ restrictedKey: ['busy'] });
      } finally { holder.release(); }
      await holder.done;
      expect(await snapshot(gymC), name).toEqual(held);
      expect(await row(gymC), name).toEqual(heldGym);
    }
    expect(await audits(gymC, 'integrations.stripe_test_cleared')).toHaveLength(0);
    expect(await audits(gymC, heldAction)).toHaveLength(locks.length);

    const switched = await saveTo(appC(), 'rk_live_gymc', { clearTestData: true });
    expect(switched.status, JSON.stringify(switched.json)).toBe(200);
    // The kept imported customer still ties the gym to its account.
    expect(integrationsResponseSchema.parse(switched.json).data.payments).toEqual({ configured: true, mode: 'live', webhookRegistered: true,
      accountLocked: true, testData: null, importedCustomersOnly: false });
    expect(await stripeOf(gymC)).toMatchObject({ apiKey: 'rk_live_gymc', mode: 'live' });
    const after = await snapshot(gymC);
    expect(Object.fromEntries(after.households.map((household) => [household.id, household.stripeCustomerId])))
      .toEqual({ [payer.id]: null, [matched.id]: null, [imported.id]: 'cus_ImportedLive', [creating.id]: null });
    expect(after.cards.sort((a, b) => a.id.localeCompare(b.id))).toEqual([{ ...card, isDefault: false, revokedAt: clock.now() },
      importedCard, { ...payerImport, isDefault: false, revokedAt: clock.now() }].sort((a, b) => a.id.localeCompare(b.id)));
    expect(after.invoices.find((invoice) => invoice.id === open.id)).toMatchObject({ status: 'open', checkoutSessionId: null, checkoutExpiresAt: null });
    // The test dispute closes, so nothing reads it with the live key; the other stays open.
    expect(after.invoices.find((invoice) => invoice.id === paid.id)).toEqual({ ...before.invoices.find((invoice) => invoice.id === paid.id), disputeStatus: 'closed' });
    expect(after.invoices.find((invoice) => invoice.id === cashOnly.id)).toEqual(before.invoices.find((invoice) => invoice.id === cashOnly.id));
    expect((await audits(gymC, 'billing.invoice.disputed')).map((audit) => ({ actorUserId: audit.actorUserId, targetId: audit.targetId,
      before: audit.before, after: audit.after })))
      .toEqual([{ actorUserId: ownerC, targetId: paid.id, before: { disputeId: 'dp_test', disputeStatus: 'needs_response' },
        after: { disputeId: 'dp_test', disputeStatus: 'closed', reason: 'stripe_test_cleared' } }]);
    const clearedAttempt = after.attempts.find((attempt) => attempt.id === actionNeeded.id)!;
    expect(clearedAttempt).toEqual({ ...actionNeeded, status: 'failed', declineCode: 'test_cleared', error: null, resolvedAt: clock.now() });
    expect(abandonedAttempt(clearedAttempt)).toBe(true);
    expect(await audits(gymC, 'billing.attempt.resolved')).toMatchObject([{ actorKind: 'user', actorUserId: ownerC,
      targetType: 'payment_attempt', targetId: actionNeeded.id, occurredAt: clock.now(),
      before: { status: 'requires_action', declineCode: 'authentication_required' }, after: { status: 'failed', declineCode: 'test_cleared' } }]);
    // The test card payment stays in the books, marked as test; the cash payment is untouched.
    expect(after.payments.find((payment) => payment.id === cardPayment.id)).toEqual({ ...cardPayment, reference: stripeTestPaymentReference });
    expect(after.payments.find((payment) => payment.id === cash.id)).toEqual(cash);
    expect((await database.forGym(gymB, (tx) => tx.select().from(households).where(eq(households.id, other.id))))[0]).toEqual(other);
    // One clearing audit with what it did, and an unlink audit per household, so reservations for the old customers no longer count.
    const [cleared] = await audits(gymC, 'integrations.stripe_test_cleared');
    expect(cleared).toMatchObject({ actorUserId: ownerC, targetId: gymC,
      after: { customers: 2, cards: 2, checkouts: 2, actionNeeded: 1, payments: 1, keptImportedCustomers: 1, keptImportedCards: 1,
        reservations: 1, abandonedCreations: 1, paymentIds: [cardPayment.id], disputes: 1, disputedInvoiceIds: [paid.id] } });
    expect((await audits(gymC, 'billing.customer.unlinked')).map((audit) => [audit.targetId, audit.before]).sort())
      .toEqual([[payer.id, { customerId: customer.id }], [matched.id, { customerId: 'cus_TestMatched' }], [creating.id, { customerId: null }]].sort());
    // Each unlink starts the household's next creation generation; the abandoned reservation no longer counts.
    const generations = await database.forGym(gymC, (tx) => tx.select().from(stripeCustomerCreations));
    expect(generations.map((creation) => [creation.householdId, creation.generationId, creation.reservationId, creation.lastReservedAt]).sort())
      .toEqual((await audits(gymC, 'billing.customer.unlinked')).map((audit) => [audit.targetId, audit.id, null,
        audit.targetId === creating.id ? reservation.occurredAt : null]).sort());
    expect((await audits(gymC, 'integrations.stripe_saved')).at(-1)).toMatchObject({ before: { mode: 'test' }, after: { mode: 'live', testDataCleared: true } });
    // Beside its audits, under the gym row lock: the switch, then the save's snapshot (why: test data cleared), and the
    // closed dispute's record, so it stays a test-mode one.
    const [state] = await database.forGym(gymC, (tx) => tx.select().from(gymStripeStates));
    expect(state).toMatchObject({ savedMode: 'live', lastSavedMode: 'live', testSwitchId: cleared!.id, testSwitchedAt: cleared!.occurredAt,
      switchSnapshotId: (await audits(gymC, 'integrations.stripe_saved')).at(-1)!.id, switchSnapshotReason: 'stripe_test_cleared' });
    expect(await database.forGym(gymC, (tx) => tx.select().from(invoiceDisputeRecords))).toMatchObject([
      { invoiceId: paid.id, disputeId: 'dp_test', paymentId: null, testClosedAt: clock.now() }]);
    // The test Checkout sessions can't complete, the action-needed intent is cancelled, and the old test endpoint is gone.
    expect(test.objects.get(payLink.id)).toMatchObject({ status: 'expired' });
    expect(test.objects.get(setup.id)).toMatchObject({ status: 'expired' });
    expect(() => test.completeCheckout(payLink.id)).toThrow('Checkout is not open');
    expect(test.objects.get(String(intent.id))).toMatchObject({ status: 'canceled' });
    expect(test.objects.has(testConfig.endpointId)).toBe(false);
  });
  it('keeps live to test refused, and never touches a live-mode reference', async () => {
    const live = new StripePayments(gymC, { transport: account('rk_live_gymc'), webhookSecret: 'whsec_fixture', mode: 'live' });
    const customer = await live.createCustomer({ email: 'live@example.test', name: 'Live', householdId: uuidv7(), idempotencyKey: 'live1' });
    const household = await factory('households', gymC, { stripeCustomerId: customer.id });
    const card = await factory('paymentMethods', gymC, { householdId: household.id, processorId: 'pm_0341', isDefault: true });
    const invoice = await factory('invoices', gymC, { householdId: household.id, status: 'paid', number: 4 });
    const payment = await factory('payments', gymC, { invoiceId: invoice.id, method: 'card', paymentIntentId: 'pi_live', chargeId: 'ch_live' });
    expect((await read(appC())).payments).toMatchObject({ mode: 'live', accountLocked: true, testData: null });
    for (const extra of [{}, { clearTestData: true }]) {
      const back = await saveTo(appC(), 'rk_test_back', extra);
      expect(back.status).toBe(409);
      expect(back.json?.error?.details).toEqual({ restrictedKey: ['mode_locked'] });
    }
    // The confirmation means nothing from live: a rotated live key keeps every reference.
    const before = await snapshot(gymC);
    accounts.set('rk_live_rotated', account('rk_live_gymc'));
    expect((await saveTo(appC(), 'rk_live_rotated', { clearTestData: true })).status).toBe(200);
    expect(await snapshot(gymC)).toEqual(before);
    expect(before.households.find((row) => row.id === household.id)?.stripeCustomerId).toBe(customer.id);
    expect(before.cards.find((row) => row.id === card.id)?.revokedAt).toBeNull();
    expect(before.payments.find((row) => row.id === payment.id)?.reference).toBeNull();
    expect(await audits(gymC, 'integrations.stripe_test_cleared')).toHaveLength(1);
  });
  it('accepts any account while only imported customer IDs exist, and checks again once there are cards', async () => {
    await factory('households', gymD, { stripeCustomerId: 'cus_FromAnotherProcessor' });
    expect((await read(appD())).payments).toEqual({ configured: false, mode: null, webhookRegistered: false, accountLocked: false,
      testData: null, importedCustomersOnly: true });
    // With a card, the gym is tied to its account even before any Stripe settings are saved.
    const card = await factory('paymentMethods', gymD, { householdId: (await factory('households', gymD)).id, processorId: 'pm_FromAnotherProcessor' });
    expect((await read(appD())).payments).toMatchObject({ accountLocked: true, importedCustomersOnly: false });
    expect((await saveTo(appD(), 'rk_test_gymd')).json?.error?.details).toEqual({ restrictedKey: ['account_locked'] });
    await database.forGym(gymD, (tx) => tx.delete(paymentMethods).where(eq(paymentMethods.id, card.id)));
    const fresh = account('rk_test_gymd');
    fresh.requests.length = 0;
    const saved = await saveTo(appD(), 'rk_test_gymd');
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    // No account check: the new key was never asked for the imported customer.
    expect(fresh.requests.some((request) => request.path.includes('cus_FromAnotherProcessor'))).toBe(false);
    expect(integrationsResponseSchema.parse(saved.json).data.payments).toMatchObject({ configured: true, mode: 'test', importedCustomersOnly: false });
  });
  it('checks a new key against the customers the app linked, not newer imported IDs the account can’t read', async () => {
    const gymE = uuidv7();
    await factory('gyms', gymE, { name: 'Gym E' });
    const ownerE = (await factory('authUser', gymE)).id, appE = () => server({ gymId: gymE, userId: ownerE });
    expect((await saveTo(appE(), 'rk_test_gyme')).status).toBe(200);
    const provider = new StripePayments(gymE, { transport: account('rk_test_gyme'), webhookSecret: 'whsec_fixture', mode: 'test' });
    const customer = await provider.createCustomer({ email: 'linked@example.test', name: 'Linked', householdId: uuidv7(), idempotencyKey: 'e1' });
    const linked = await factory('households', gymE, { stripeCustomerId: customer.id });
    await markLinked(gymE, linked.id, customer.id);
    // Three newer households with imported IDs that no account has.
    for (const id of ['cus_ImportedOne', 'cus_ImportedTwo', 'cus_ImportedThree']) await factory('households', gymE, { stripeCustomerId: id });
    const foreign = account('rk_test_foreigne');
    const refused = await saveTo(appE(), 'rk_test_foreigne');
    expect(refused.json?.error?.details).toEqual({ restrictedKey: ['account_locked'] });
    // The app's own customer exists, so the imported IDs are never asked for.
    expect(foreign.requests.some((request) => request.path.includes('cus_Imported'))).toBe(false);
    accounts.set('rk_test_gymerotated', account('rk_test_gyme'));
    const rotated = await saveTo(appE(), 'rk_test_gymerotated');
    expect(rotated.status, JSON.stringify(rotated.json)).toBe(200);
  });
  it('a second switch marks payments and closes action-needed attempts whose IDs sort before the first switch audit', async () => {
    const gym = uuidv7();
    await factory('gyms', gym);
    const userId = (await factory('authUser', gym)).id, app = () => server({ gymId: gym, userId });
    // Reserve the IDs before either switch, as if another process's clock ran behind this one.
    const paymentId = uuidv7(), attemptId = uuidv7();
    expect((await saveTo(app(), 'rk_test_second')).status).toBe(200);
    expect((await saveTo(app(), 'rk_live_second', { clearTestData: true })).status).toBe(200);
    const [first] = await audits(gym, 'integrations.stripe_test_cleared');
    expect(paymentId < first!.id && attemptId < first!.id).toBe(true);
    expect((await saveTo(app(), 'rk_test_second')).status).toBe(200);
    const bill = await factory('invoices', gym, { status: 'paid', number: 1, disputeId: 'dp_second', disputeStatus: 'needs_response' });
    await factory('payments', gym, { id: paymentId, invoiceId: bill.id, method: 'card', paymentIntentId: 'pi_second', chargeId: 'ch_second' });
    await factory('paymentAttempts', gym, { id: attemptId, invoiceId: bill.id, status: 'requires_action', paymentIntentId: 'pi_action_second' });
    // Two more test disputes of the same payment: one still open, which the switch closes too, and one already lost.
    for (const [disputeId, change] of [['dp_beside', { status: 'needs_response' }],
      ['dp_over', { status: 'lost', reversedAmountCents: 400, reversedAt: new Date('2026-10-20T12:00:00Z') }]] as const)
      await factory('invoiceDisputeRecords', gym, { invoiceId: bill.id, disputeId, paymentId, ...change });
    expect((await read(app())).payments.testData).toMatchObject({ payments: 1, disputes: 1 });
    expect((await saveTo(app(), 'rk_live_second', { clearTestData: true })).status).toBe(200);
    const closed = await database.forGym(gym, (tx) => tx.select().from(invoiceDisputeRecords));
    expect(Object.fromEntries(closed.map((row) => [row.disputeId, [row.status, row.testClosedAt !== null, row.reversedAmountCents]])))
      .toEqual({ dp_second: ['closed', true, null], dp_beside: ['closed', true, null], dp_over: ['lost', false, 400] });
    expect((await audits(gym, 'billing.invoice.disputed')).map((row) => (row.before as { disputeId: string }).disputeId).sort()).toEqual(['dp_beside', 'dp_second']);
    const state = await snapshot(gym);
    expect(state.payments).toMatchObject([{ id: paymentId, reference: stripeTestPaymentReference }]);
    expect(state.attempts).toMatchObject([{ id: attemptId, status: 'failed', declineCode: 'test_cleared' }]);
    expect(state.invoices).toMatchObject([{ id: bill.id, disputeStatus: 'closed' }]);
    // The marked test intent must not bind a subsequent live key to its old account.
    expect((await saveTo(app(), 'rk_live_secondforeign')).status).toBe(200);
  });
  it('after a switch, counts a live card payment and a kept imported card whatever their IDs sort as', async () => {
    const gymF = uuidv7();
    await factory('gyms', gymF, { name: 'Gym F' });
    const ownerF = (await factory('authUser', gymF)).id, appF = () => server({ gymId: gymF, userId: ownerF });
    expect((await saveTo(appF(), 'rk_test_gymf')).status).toBe(200);
    const provider = new StripePayments(gymF, { transport: account('rk_test_gymf'), webhookSecret: 'whsec_fixture', mode: 'test' });
    const customer = await provider.createCustomer({ email: 'payer@example.test', name: 'Payer', householdId: uuidv7(), idempotencyKey: 'f1' });
    const payer = await factory('households', gymF, { stripeCustomerId: customer.id });
    await markLinked(gymF, payer.id, customer.id);
    // An imported customer no account has, with an imported card: both stay through the switch.
    const imported = await factory('households', gymF, { stripeCustomerId: 'cus_ImportedGone' });
    const importedCard = await factory('paymentMethods', gymF, { householdId: imported.id, processorId: 'pm_ImportedKept' });
    await markImported(gymF, importedCard.id);
    // An ID made before the switch, as a process whose clock runs behind would make one just after it.
    const early = uuidv7();
    expect((await saveTo(appF(), 'rk_live_gymf', { clearTestData: true })).status).toBe(200);
    const foreign = account('rk_live_foreignf');
    expect((await saveTo(appF(), 'rk_live_foreignf')).json?.error?.details).toEqual({ restrictedKey: ['account_locked'] });
    // With nothing of the app's own since the switch, the kept imported card counts.
    expect(foreign.requests.some((request) => request.path === '/v1/payment_methods/pm_ImportedKept')).toBe(true);
    // A live card payment recorded after the switch, with an ID that sorts before its audit.
    const live = account('rk_live_gymf');
    const liveCustomer = await live.request({ method: 'POST', path: '/v1/customers', params: { email: 'live@example.test' } });
    const intent = await live.request({ method: 'POST', path: '/v1/payment_intents', params: { amount: 1000, currency: 'usd',
      customer: String(liveCustomer.id), metadata: { gym_id: gymF } } });
    const invoice = await factory('invoices', gymF, { householdId: payer.id, status: 'paid', number: 1 });
    await factory('payments', gymF, { id: early, invoiceId: invoice.id, method: 'card', paymentIntentId: String(intent.id) });
    // It is the app's own reference: a rotated key for the same account reads it, though the imported customer is unreadable.
    accounts.set('rk_live_gymfrotated', live);
    const rotated = await saveTo(appF(), 'rk_live_gymfrotated');
    expect(rotated.status, JSON.stringify(rotated.json)).toBe(200);
  });
  it('counts, references and clears exactly the customers and cards the test key made', async () => {
    const gymG = uuidv7();
    await factory('gyms', gymG, { name: 'Gym G' });
    const ownerG = (await factory('authUser', gymG)).id, appG = () => server({ gymId: gymG, userId: ownerG });
    expect((await saveTo(appG(), 'rk_test_gymg')).status).toBe(200);
    // Each writer records its audit (history) and its row (what the switch reads), in one transaction.
    const linked = async (householdId: string, customerId: string, source: 'created' | 'matched') => {
      await factory('auditEvents', gymG, { action: source === 'created' ? 'billing.customer.linked' : 'link_campaign.customer_matched',
        targetType: 'household', targetId: householdId, after: { customerId } });
      await markLinked(gymG, householdId, customerId, source);
    };
    const card = async (householdId: string, processorId: string, imported: boolean) => {
      const method = await factory('paymentMethods', gymG, { householdId, processorId });
      if (imported) {
        await factory('auditEvents', gymG, { action: 'payment_method.created', targetType: 'payment_method', targetId: method.id });
        await markImported(gymG, method.id);
      }
      return method;
    };
    const created = await factory('households', gymG, { stripeCustomerId: 'cus_GymGCreated' });
    await linked(created.id, 'cus_GymGCreated', 'created');
    const matched = await factory('households', gymG, { stripeCustomerId: 'cus_GymGMatched' });
    await linked(matched.id, 'cus_GymGMatched', 'matched');
    const imported = await factory('households', gymG, { stripeCustomerId: 'cus_GymGImported' });
    // Linked by the app, unlinked, then written back by an import: still the app's own customer.
    const writtenBack = await factory('households', gymG, { stripeCustomerId: 'cus_GymGBack' });
    await linked(writtenBack.id, 'cus_GymGBack', 'created');
    await factory('auditEvents', gymG, { action: 'billing.customer.unlinked', targetType: 'household', targetId: writtenBack.id,
      after: { customerId: null, reason: 'stripe_test_cleared' } });
    // An imported customer the app adopted (tagged with the gym) is still an imported one.
    const adopted = await factory('households', gymG, { stripeCustomerId: 'cus_GymGAdopted' });
    await factory('auditEvents', gymG, { action: 'billing.customer.adopted', targetType: 'household', targetId: adopted.id,
      after: { customerId: 'cus_GymGAdopted', source: 'checkout' } });
    await factory('householdStripeCustomers', gymG, { householdId: adopted.id, customerId: 'cus_GymGAdopted', adoptedAt: clock.now() });
    const saved = await card(imported.id, 'pm_GymGSaved', false);
    const clearedImport = await card(created.id, 'pm_GymGClearedImport', true);
    const keptImport = await card(imported.id, 'pm_GymGKeptImport', true);

    expect((await read(appG())).payments.testData).toEqual({ customers: 3, cards: 2, checkouts: 0, payments: 0,
      importedCustomers: 2, importedCards: 1, disputes: 0 });
    expect(await database.forGym(gymG, (tx) => stripeReference(tx, gymG))).toEqual({ paths: ['/v1/customers/cus_GymGBack',
      '/v1/customers/cus_GymGMatched', '/v1/customers/cus_GymGCreated', '/v1/payment_methods/pm_GymGSaved'], customersOnly: false, own: true });

    expect((await saveTo(appG(), 'rk_live_gymg', { clearTestData: true })).status).toBe(200);
    const after = await snapshot(gymG);
    expect(Object.fromEntries(after.households.map((row) => [row.id, row.stripeCustomerId]))).toEqual({ [created.id]: null,
      [matched.id]: null, [imported.id]: 'cus_GymGImported', [writtenBack.id]: null, [adopted.id]: 'cus_GymGAdopted' });
    expect(Object.fromEntries(after.cards.map((row) => [row.id, row.revokedAt !== null]))).toEqual({ [saved.id]: true,
      [clearedImport.id]: true, [keptImport.id]: false });
    expect(await database.forGym(gymG, (tx) => stripeReference(tx, gymG))).toEqual({ paths: ['/v1/customers/cus_GymGAdopted',
      '/v1/customers/cus_GymGImported', '/v1/payment_methods/pm_GymGKeptImport'], customersOnly: false, own: false });
  });
});

describe('Settings → Payments after the setup step skipped a saved key', () => {
  it('locks the latest saved mode and the account of the customers the app linked', async () => {
    const gymId = uuidv7(), userId = (await factory('authUser', gymId)).id;
    await factory('gyms', gymId, { settings: { setup: { ownerId: userId, completed: false, completedSteps: [0, 1, 2, 3, 4, 5] } } });
    const setup = createStripeStep({ key, origin, clock, scope: database.forGym, provisioner: base.provisioner! });
    const context = { gymId, actor: { kind: 'user', userId } } as const;
    await setup.configure(context, { choice: 'configure', revision: 1, restrictedKey: 'rk_test_skipfirst' });
    await setup.configure(context, { choice: 'skip', revision: 2 });
    const household = await factory('households', gymId, { stripeCustomerId: 'cus_linkedskipped' });
    await markLinked(gymId, household.id, 'cus_linkedskipped');
    const app = () => server({ gymId, userId });
    const put = async (restrictedKey: string, extra: Record<string, unknown> = {}) =>
      call(app(), 'PUT', '/stripe', { revision: (await read(app())).revision, restrictedKey, ...extra });
    const before = await row(gymId);
    expect(before.stripeConfig).toBeNull();
    const liveAccount = account('rk_live_skippedlive');
    for (const extra of [{}, { clearTestData: true }]) {
      const refused = await put('rk_live_skippedlive', extra);
      expect(refused.status).toBe(409);
      expect(refused.json?.error?.details).toEqual({ restrictedKey: ['mode_locked'] });
    }
    expect(liveAccount.requests).toEqual([]);
    // A test key for another account gets a 404 for the linked customer.
    const foreign = await put('rk_test_skippedforeign');
    expect(foreign.status).toBe(409);
    expect(foreign.json?.error?.details).toEqual({ restrictedKey: ['account_locked'] });
    expect(account('rk_test_skippedforeign').requests.some((request) => request.path === '/v1/customers/cus_linkedskipped')).toBe(true);
    expect(await row(gymId)).toMatchObject({ stripeConfig: null, revision: before.revision });
    expect((await read(app())).payments).toMatchObject({ configured: false, accountLocked: true, importedCustomersOnly: false });
  });
});

describe('Settings → Backups', () => {
  it('activates a new destination and key only after the owner proves they saved the private key', async () => {
    const before = await read();
    expect(before.backups).toEqual({ configured: false, destination: null, publicKey: null, pending: null, retentionBudgetBytes: 8_000_000_000 });
    // A destination that refuses its credentials gets no key, and nothing is stored.
    checkDestination.mockRejectedValueOnce(new Error('InvalidAccessKeyId ' + storageSecret));
    const unreachable = await call(server(), 'POST', '/backups', { revision: before.revision, destination: destination('typo') });
    expect(unreachable.status).toBe(400);
    expect(unreachable.json?.error?.details).toEqual({ destination: ['unreachable'] });
    expect(checkDestination).toHaveBeenLastCalledWith(expect.objectContaining({ bucket: 'typo', secretAccessKey: storageSecret }), gymA);
    expect((await row()).revision).toBe(before.revision);
    const created = createBackupKeyResponseSchema.parse((await call(server(), 'POST', '/backups', { revision: before.revision, destination: destination('first') })).json).data;
    expect(created.integrations.backups).toMatchObject({ configured: false, publicKey: null,
      pending: { destination: { endpoint: 'https://s3.example.test', region: 'auto', bucket: 'first' }, publicKey: created.publicKey } });
    expect(await row()).toMatchObject({ backupPublicKey: null, backupDestination: null, s3Config: null, backupBlobKey: null });
    const other = await call(server(), 'POST', '/backups', { revision: created.integrations.revision, destination: destination('first') });
    const second = createBackupKeyResponseSchema.parse(other.json).data;
    const wrong = await call(server(), 'POST', '/backups/confirm', { revision: second.integrations.revision, privateKey: created.privateKey });
    expect(wrong.status).toBe(400);
    expect(wrong.json?.error?.details).toEqual({ privateKey: ['mismatch'] });
    const confirmed = integrationsResponseSchema.parse((await call(server(), 'POST', '/backups/confirm',
      { revision: second.integrations.revision, privateKey: second.privateKey })).json).data;
    expect(confirmed.backups).toEqual({ configured: true, destination: { endpoint: 'https://s3.example.test', region: 'auto', bucket: 'first' },
      publicKey: second.publicKey, pending: null, retentionBudgetBytes: 8_000_000_000 });
    const gym = await row();
    expect(JSON.parse(decryptSecret(key, { secretClass: 's3_config', owner: gymA }, gym.s3Config!))).toEqual({ accessKeyId: storageKeyId, secretAccessKey: storageSecret });
    expect(gym.backupBlobKey).not.toBeNull();
    const audits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.targetId, gymA)));
    expect(audits.filter((audit) => audit.action.startsWith('integrations.backup_')).map((audit) => audit.action).sort())
      .toEqual(['integrations.backup_key_confirmed', 'integrations.backup_key_created', 'integrations.backup_key_created']);
  });
  it('keeps the current destination, key and blob key working while a change waits for confirmation', async () => {
    const before = await row(), current = await read();
    const created = createBackupKeyResponseSchema.parse((await call(server(), 'POST', '/backups', { revision: current.revision, destination: destination('second') })).json).data;
    const pending = await row();
    expect(pending).toMatchObject({ backupPublicKey: before.backupPublicKey, backupDestination: before.backupDestination, s3Config: before.s3Config, backupBlobKey: before.backupBlobKey });
    expect(created.integrations.backups).toMatchObject({ configured: true, destination: { bucket: 'first' }, pending: { destination: { bucket: 'second' } } });
    expect((await call(server(), 'POST', '/backups/confirm', { revision: created.integrations.revision - 1, privateKey: created.privateKey })).status).toBe(409);
    requestSnapshot.mockClear();
    // A snapshot that can't be queued leaves the confirmed change in place.
    requestSnapshot.mockRejectedValueOnce(new Error('queue unavailable'));
    const confirmed = integrationsResponseSchema.parse((await call(server(), 'POST', '/backups/confirm', { revision: created.integrations.revision, privateKey: created.privateKey })).json).data;
    expect(confirmed.backups).toMatchObject({ destination: { bucket: 'second' }, publicKey: created.publicKey, pending: null });
    // The new destination and key get a snapshot right away, queued once for this change.
    expect(requestSnapshot).toHaveBeenCalledExactlyOnceWith('settings:' + gymA + ':' + confirmed.revision);
    // Snapshot reference lists are authenticated with the blob key: a destination keeps it across key changes.
    expect((await row()).backupBlobKey).toBe(before.backupBlobKey);
    expect((await call(server(), 'POST', '/backups/confirm', { revision: confirmed.revision, privateKey: created.privateKey })).json?.error?.details)
      .toEqual({ privateKey: ['no_pending_key'] });
  });
  it('reads a backup destination and a pending change a newer release added keys to', async () => {
    const before = await row(), current = await read();
    const created = createBackupKeyResponseSchema.parse((await call(server(), 'POST', '/backups', { revision: current.revision, destination: destination('third') })).json).data;
    const pending = await row(), settings = pending.settings as { integrations: { backup: { destination: object } } };
    const newer = { integrations: { backup: { ...settings.integrations.backup, newerKey: true, destination: { ...settings.integrations.backup.destination, newerKey: true } } } };
    await database.forGym(gymA, (tx) => tx.update(gyms).set({ settings: newer, backupDestination: { ...before.backupDestination as object, newerKey: true } }).where(eq(gyms.id, gymA)));
    const status = await read();
    expect(status.backups).toMatchObject({ destination: { bucket: 'second' }, pending: { destination: { bucket: 'third' }, publicKey: created.publicKey } });
    expect(JSON.stringify(status)).not.toContain('newerKey');
    await database.forGym(gymA, (tx) => tx.update(gyms).set({ settings: before.settings, backupDestination: before.backupDestination }).where(eq(gyms.id, gymA)));
  });
  it('replaces only the storage credentials once the destination accepts them, keeping the key, snapshots and a pending change', async () => {
    const current = await read();
    const created = createBackupKeyResponseSchema.parse((await call(server(), 'POST', '/backups', { revision: current.revision, destination: destination('fourth') })).json).data;
    const before = await row();
    checkDestination.mockClear(); requestSnapshot.mockClear();
    const replaced = await call(server(), 'PUT', '/backups/credentials', { revision: before.revision, accessKeyId: rotatedKeyId, secretAccessKey: rotatedSecret });
    expect(replaced.status).toBe(200);
    expect(checkDestination).toHaveBeenCalledExactlyOnceWith({ endpoint: 'https://s3.example.test', region: 'auto', bucket: 'second',
      accessKeyId: rotatedKeyId, secretAccessKey: rotatedSecret }, gymA);
    expect(integrationsResponseSchema.parse(replaced.json).data.backups).toMatchObject({ configured: true, destination: { bucket: 'second' },
      publicKey: before.backupPublicKey, pending: { destination: { bucket: 'fourth' }, publicKey: created.publicKey } });
    // Snapshots read these columns each run: only the credentials changed, so the next one uses them with the same key and series.
    const after = await row();
    expect(JSON.parse(decryptSecret(key, { secretClass: 's3_config', owner: gymA }, after.s3Config!))).toEqual({ accessKeyId: rotatedKeyId, secretAccessKey: rotatedSecret });
    expect(after).toMatchObject({ backupDestination: before.backupDestination, backupPublicKey: before.backupPublicKey, backupBlobKey: before.backupBlobKey,
      backupRetentionBytes: before.backupRetentionBytes, settings: before.settings, revision: before.revision + 1 });
    expect(requestSnapshot).not.toHaveBeenCalled();
    const audits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'integrations.backup_credentials_replaced')));
    expect(audits).toHaveLength(1);
    expect(audits[0]!.after).toMatchObject({ destination: { bucket: 'second' }, pendingUpdated: false, revision: after.revision });
    for (const secret of [rotatedKeyId, rotatedSecret, storageKeyId, storageSecret]) expect(JSON.stringify(audits)).not.toContain(secret);
  });
  it('also updates a waiting change for the same destination when replacing credentials, and leaves no-pending saves unchanged', async () => {
    const sameBucketKeyId = 'same-bucket-rotated-id', sameBucketSecret = 'same-bucket-rotated-secret';
    const noPendingKeyId = 'no-pending-rotated-id', noPendingSecret = 'no-pending-rotated-secret';
    const current = await read();
    // Create a pending key for the same endpoint, region and bucket (`second`) with the old keys.
    const created = createBackupKeyResponseSchema.parse((await call(server(), 'POST', '/backups',
      { revision: current.revision, destination: destination('second') })).json).data;
    // Keys a newer release stored in the waiting change survive the credentials save.
    const waiting = (await row()).settings as { integrations: { backup: { destination: object } } };
    const newer = { ...waiting, integrations: { ...waiting.integrations, backup: { ...waiting.integrations.backup, newerKey: true,
      destination: { ...waiting.integrations.backup.destination, newerKey: true } } } };
    await database.forGym(gymA, (tx) => tx.update(gyms).set({ settings: newer }).where(eq(gyms.id, gymA)));
    const before = await row();
    checkDestination.mockClear(); requestSnapshot.mockClear();
    const replaced = await call(server(), 'PUT', '/backups/credentials',
      { revision: before.revision, accessKeyId: sameBucketKeyId, secretAccessKey: sameBucketSecret });
    expect(replaced.status).toBe(200);
    const afterReplace = await row();
    expect((afterReplace.settings as { integrations: { backup: unknown } }).integrations.backup)
      .toMatchObject({ newerKey: true, destination: { bucket: 'second', newerKey: true } });
    expect(JSON.parse(decryptSecret(key, { secretClass: 's3_config', owner: gymA }, afterReplace.s3Config!)))
      .toEqual({ accessKeyId: sameBucketKeyId, secretAccessKey: sameBucketSecret });
    const replaceAudits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents)
      .where(eq(auditEvents.action, 'integrations.backup_credentials_replaced')).orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id)));
    expect(replaceAudits[0]!.after).toMatchObject({ destination: { bucket: 'second' }, pendingUpdated: true, revision: afterReplace.revision });
    for (const secret of [sameBucketKeyId, sameBucketSecret]) expect(JSON.stringify(replaceAudits)).not.toContain(secret);
    // Confirming the pending key activates the rotated keys rather than the old pending copy.
    const confirmed = integrationsResponseSchema.parse((await call(server(), 'POST', '/backups/confirm',
      { revision: afterReplace.revision, privateKey: created.privateKey })).json).data;
    expect(confirmed.backups).toMatchObject({ destination: { bucket: 'second' }, publicKey: created.publicKey, pending: null });
    const afterConfirm = await row();
    expect(JSON.parse(decryptSecret(key, { secretClass: 's3_config', owner: gymA }, afterConfirm.s3Config!)))
      .toEqual({ accessKeyId: sameBucketKeyId, secretAccessKey: sameBucketSecret });
    // With no pending change, replacing credentials behaves as before and records pendingUpdated: false.
    const replacedAlone = await call(server(), 'PUT', '/backups/credentials',
      { revision: afterConfirm.revision, accessKeyId: noPendingKeyId, secretAccessKey: noPendingSecret });
    expect(replacedAlone.status).toBe(200);
    const afterAlone = await row();
    expect(JSON.parse(decryptSecret(key, { secretClass: 's3_config', owner: gymA }, afterAlone.s3Config!)))
      .toEqual({ accessKeyId: noPendingKeyId, secretAccessKey: noPendingSecret });
    expect(afterAlone.settings).toEqual(afterConfirm.settings);
    const aloneAudits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents)
      .where(eq(auditEvents.action, 'integrations.backup_credentials_replaced')).orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id)));
    expect(aloneAudits[0]!.after).toMatchObject({ destination: { bucket: 'second' }, pendingUpdated: false, revision: afterAlone.revision });
    for (const secret of [noPendingKeyId, noPendingSecret]) expect(JSON.stringify(aloneAudits)).not.toContain(secret);
  });
  it('saves nothing when the destination refuses the new credentials or the revision is stale', async () => {
    const before = await row(), audits = async () => (await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.targetId, gymA)))).length;
    const count = await audits();
    checkDestination.mockRejectedValueOnce(new Error('SignatureDoesNotMatch ' + rotatedSecret));
    const refused = await call(server(), 'PUT', '/backups/credentials', { revision: before.revision, accessKeyId: 'other-id', secretAccessKey: 'other-secret' });
    expect(refused.status).toBe(400);
    expect(refused.json?.error?.details).toEqual({ destination: ['unreachable'] });
    checkDestination.mockClear();
    const stale = await call(server(), 'PUT', '/backups/credentials', { revision: before.revision - 1, accessKeyId: 'other-id', secretAccessKey: 'other-secret' });
    expect(stale.status).toBe(409);
    expect(checkDestination).not.toHaveBeenCalled();
    const after = await row();
    expect({ s3Config: after.s3Config, revision: after.revision }).toEqual({ s3Config: before.s3Config, revision: before.revision });
    expect(await audits()).toBe(count);
  });
  it('refuses to replace credentials before backups are set up', async () => {
    const before = await row(gymB);
    checkDestination.mockClear();
    const refused = await call(server({ gymId: gymB }), 'PUT', '/backups/credentials', { revision: before.revision, accessKeyId: 'other-id', secretAccessKey: 'other-secret' });
    expect(refused.status).toBe(409);
    expect(refused.json?.error?.details).toEqual({ accessKeyId: ['not_configured'] });
    expect(checkDestination).not.toHaveBeenCalled();
    expect(await row(gymB)).toEqual(before);
  });
  it('has no backups section in multi-gym mode', async () => {
    const multiEnv = { ...installEnv, TENANCY: 'multi', AUTH_PASSWORD_LOGIN: 'off', GYM_INTEGRATIONS: 'gym' };
    const multi = server({ gymId: gymB, routesService: createIntegrationsService({ ...base, env: multiEnv, config: authConfig(multiEnv) }) });
    const status = await read(multi);
    expect(status.backups).toBeNull();
    expect((await call(multi, 'POST', '/backups', { revision: status.revision, destination: destination('multi') })).status).toBe(404);
    expect((await call(multi, 'PUT', '/backups/credentials', { revision: status.revision, accessKeyId: 'other-id', secretAccessKey: 'other-secret' })).status).toBe(404);
    // A tenant's test connection goes only to SMTP ports, so it can't probe the install's other services.
    const probe = await call(multi, 'PUT', '/email', email(status.revision, { port: 5432 }));
    expect(probe.status).toBe(400);
    expect(probe.json?.error?.details).toEqual({ port: ['port_not_allowed'] });
    expect(sendTest).not.toHaveBeenCalled();
    expect((await row(gymB)).settings).toEqual({});
  });
});

describe('integration settings in a sandbox and in logs', () => {
  it('does not record a successful SMTP test when another save wins during delivery', async () => {
    const gymId = uuidv7(); await factory('gyms', gymId);
    const userId = (await factory('authUser', gymId)).id;
    const racing = createIntegrationsService({ ...base, sendTest: async () => {
      await database.forGym(gymId, tx => tx.update(gyms).set({ revision: 2 }).where(eq(gyms.id, gymId)));
    } });
    await expect(racing.saveEmail({ gymId, actor: { kind: 'user', userId } }, { revision: 1,
      host: 'smtp.gym.invalid', port: 465, secure: true, username: 'user', password: 'password', from: 'desk@gym.invalid', testTo: 'owner@gym.invalid',
    })).rejects.toThrow();
    expect((await row(gymId)).smtpConfig).toBeNull();
    expect(await database.forGym(gymId, tx => tx.select().from(auditEvents))).toHaveLength(0);
  });
  it('logs an unreadable SMTP value once across settings reads, and retries changed values and keys', async () => {
    const original = (await row(gymB)).smtpConfig;
    const lines: string[] = [], previous = setLogSink((line) => lines.push(line));
    const otherKey = Buffer.alloc(32, 1);
    const corrupt = () => encryptSecret(otherKey, { secretClass: 'smtp_config', owner: gymB }, JSON.stringify({
      host: 'smtp.example.test', port: 587, security: 'starttls', from: 'desk@example.test', username: 'user', password: smtpPassword,
    }));
    try {
      const value = corrupt();
      await database.forGym(gymB, (tx) => tx.update(gyms).set({ smtpConfig: value }).where(eq(gyms.id, gymB)));
      for (let i = 0; i < 3; i++) expect((await read(server({ gymId: gymB }))).email)
        .toMatchObject({ source: 'none', unreadable: true, host: null, removeBlocked: false });
      expect((await read(server({ gymId: gymB, routesService: createIntegrationsService({ ...base, env: installEnv }) }))).email)
        .toMatchObject({ source: 'install', unreadable: true, host: null });
      expect(lines.filter((line) => line.includes('settings.smtp_config_unreadable'))).toHaveLength(1);
      const decrypting = createIntegrationsService({ ...base, key: otherKey });
      expect((await read(server({ gymId: gymB, routesService: decrypting }))).email.host).toBe('smtp.example.test');
      await database.forGym(gymB, (tx) => tx.update(gyms).set({ smtpConfig: corrupt() }).where(eq(gyms.id, gymB)));
      await read(server({ gymId: gymB }));
      expect(lines.filter((line) => line.includes('settings.smtp_config_unreadable'))).toHaveLength(2);
      expect(lines.join('')).not.toContain(smtpPassword);
      expect(lines.join('')).not.toContain(value);
      // Removing an unreadable value takes no sign-in method away, and its audit still names the stored gym value.
      const { revision } = await read(server({ gymId: gymB }));
      expect((await call(server({ gymId: gymB }), 'DELETE', '/email', { revision })).status).toBe(200);
      const [removal] = await database.forGym(gymB, (tx) => tx.select().from(auditEvents)
        .where(eq(auditEvents.action, 'integrations.email_removed')).orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id)).limit(1));
      expect(removal).toMatchObject({ before: { source: 'gym', host: null }, after: { source: 'none' } });
    } finally {
      setLogSink(previous);
      await database.forGym(gymB, (tx) => tx.update(gyms).set({ smtpConfig: original }).where(eq(gyms.id, gymB)));
    }
  });
  it('shows a sandbox’s integrations read-only', async () => {
    const sandbox = server({ gymId: gymB, routesService: createIntegrationsService({ ...base, sandbox: true }) });
    const status = await read(sandbox);
    expect(status).toMatchObject({ sandbox: true, backups: null, email: { signIn: { magicLink: true } } });
    expect((await call(sandbox, 'PUT', '/email', email(status.revision))).status).toBe(403);
    expect((await call(sandbox, 'PUT', '/stripe', { revision: status.revision, restrictedKey: 'rk_test_sandbox' })).status).toBe(403);
    expect(sendTest).not.toHaveBeenCalled();
  });
  it('logs a Stripe failure without its message', async () => {
    const lines: string[] = [], previous = setLogSink((line) => lines.push(line));
    try {
      // The permission probe passes; reading the gym's customer then fails with an error that quotes the key.
      const reachable = account('rk_test_rotated'), request = reachable.request.bind(reachable);
      accounts.set('rk_test_broken', Object.assign(Object.create(reachable) as StripeFixtures, {
        request: async (input: Parameters<StripeFixtures['request']>[0]) => {
          if (input.method === 'GET' && input.path.startsWith('/v1/customers/cus_')) throw new Error('connection reset for rk_test_broken');
          return request(input);
        } }));
      const response = await call(server(), 'PUT', '/stripe', { revision: (await read()).revision, restrictedKey: 'rk_test_broken' });
      expect(response.status).toBe(503);
    } finally { setLogSink(previous); }
    expect(lines.join('\n')).not.toContain('rk_test_broken');
  });
  it('never returns or audits a credential, private key or webhook secret', async () => {
    const config = (await stripeOf())!;
    const audits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents));
    const text = seen.filter((body) => !body.includes('"privateKey"')).join('\n') + JSON.stringify(audits);
    for (const secret of [smtpPassword, storageSecret, storageKeyId, rotatedSecret, rotatedKeyId, config.apiKey, config.webhookSecret, 'AGE-SECRET-KEY-', 'gym-user', 'rk_test_', 'whsec_'])
      expect(text, secret).not.toContain(secret);
    // Only the key creation response carries the new private key.
    expect(seen.filter((body) => body.includes('AGE-SECRET-KEY-')).every((body) => body.includes('"privateKey"'))).toBe(true);
  });
});

describe('the SMTP test email', () => {
  it('is written in the owner’s own language, else the gym’s', async () => {
    const gymId = uuidv7();
    await factory('gyms', gymId, { name: 'Academia', language: 'pt-BR', region: 'BR' });
    const userId = (await factory('authUser', gymId)).id;
    const app = server({ gymId, userId });
    const save = async () => expect((await call(app, 'PUT', '/email', email((await row(gymId)).revision))).status).toBe(200);
    await save();
    expect(sendTest).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      subject: 'Teste de e-mail da sua academia', text: 'Sua academia consegue enviar e-mails pelo serviço de envio configurado.',
      html: expect.stringContaining('<html lang="pt-BR">') }));
    await factory('staffProfiles', gymId, { userId, language: 'en' });
    await save();
    expect(sendTest).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      text: 'Your gym can send email through its configured sending service.', html: expect.stringContaining('<html lang="en">') }));
  });
});
