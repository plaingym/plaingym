// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, gyms, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { canStaff } from '@plaingym/shared';
import { goLiveChecklistResponseSchema, shellBootstrapResponseSchema } from '@plaingym/shared/contracts';
import { createServerRegistry, type RouteRegistration } from '../../core/registry.js';
import { errorHandler, respondError } from '../../core/errors.js';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { TestClock } from '../../core/clock.js';
import { localTestMode } from '../../core/local-test-mode.js';
import { decryptSecret } from '../../core/secrets.js';
import { authConfig } from '../../infra/auth/config.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { stripeProvisioner } from '../../infra/payments/setup.js';
import { authorize } from '../staff/auth.permissions.js';
import { createAuthBootstrapRoutes } from '../staff/auth.bootstrap.js';
import { createPaymentsResolver, createStripeStep, provisionerFor, type StripeConfig } from '../setup/stripe-step.js';
import { createStripeStepRoutes } from '../setup/stripe-step.routes.js';
import { createStripeEndpointCheck } from '../setup/stripe-step.endpoints.js';
import { setLogSink } from '../../core/log.js';
import { createSetupService } from '../setup/setup.js';
import { encryptSecret } from '../../core/secrets.js';
import { createGoLiveService, turnOffSwitchesForTestInstall } from './go-live.js';
import { createGoLiveRoutes } from './go-live.routes.js';
import { createIntegrationsService, type IntegrationsOptions } from './integrations.js';
import { createIntegrationsRoutes } from './integrations.routes.js';

/**
 * Local test mode (`LOCAL_TEST_MODE=true`): through the API, live Stripe keys are refused at setup and in Settings,
 * test keys are taken, and the billing, member email and member text switches refuse to turn on. With the flag off,
 * nothing changes.
 */
const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-12-10T12:00:00Z');
const key = Buffer.alloc(32, 9), origin = 'https://gym.invalid';
const liveKey = ['rk', 'live', 'TESTINSTALL'].join('_'), testKey = ['rk', 'test', 'TESTINSTALL'].join('_');
/** A synthetic account; a live key's answers say `livemode`, as Stripe's do. */
class Account extends StripeFixtures {
  constructor(readonly live: boolean, firstId: number) { super('unused', undefined, firstId); }
  override async request(input: Parameters<StripeFixtures['request']>[0]) {
    const result = await super.request(input);
    return this.live && 'livemode' in result ? { ...result, livemode: true } : result;
  }
}
const accounts = new Map<string, Account>();
const account = (apiKey: string) => {
  if (!accounts.has(apiKey)) accounts.set(apiKey, new Account(apiKey.startsWith('rk_live_'), (accounts.size + 1) * 1000));
  return accounts.get(apiKey)!;
};
/** As the real transport does, a test-only provisioner refuses a live key before any request. */
const provisioner = (apiKey: string, testOnly?: boolean) => {
  if (testOnly && apiKey.startsWith('rk_live_')) throw new Error('Only Stripe test-mode keys are supported in this context');
  return stripeProvisioner(account(apiKey), apiKey.startsWith('rk_live_') ? 'live' : 'test');
};
const endpoints = (apiKey: string) => [...account(apiKey).objects.values()].filter(object => object.object === 'webhook_endpoint').map(object => object.id);
const requests = () => [...accounts.values()].reduce((sum, each) => sum + each.requests.length, 0);
const env = { AUTH_SECRET: 'local-test-mode-settings-secret-32-characters', TENANCY: 'single', AUTH_PASSWORD_LOGIN: 'auto' };
const testEnv = { ...env, LOCAL_TEST_MODE: 'true' };

function server(gymId: string, principal: Principal, routes: readonly RouteRegistration[]) {
  const app = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, c) => { if (!result.success) return respondError(c, result.error); } });
  app.use('*', async (c, next) => {
    c.set('context', { gym: { gymId, timezone: 'UTC', enabledModules: new Set() }, principal, clock, requestId: 'test' }); await next();
  });
  app.onError(errorHandler);
  createServerRegistry({ routes }).mount(app, authorize, new Set());
  return app;
}
async function call(app: OpenAPIHono<RequestEnvironment>, method: string, path: string, body?: unknown) {
  const response = await app.request(path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  const json = await response.json() as { data?: unknown; error?: { details?: Record<string, string[]> } };
  return { status: response.status, json, details: json.error?.details };
}
const row = async (gymId: string) => (await database.forGym(gymId, tx => tx.select().from(gyms).where(eq(gyms.id, gymId))))[0]!;
const switchesOf = ({ billingEnabled, memberEmailsEnabled, memberSmsEnabled }: Awaited<ReturnType<typeof row>>) =>
  ({ billingEnabled, memberEmailsEnabled, memberSmsEnabled });
const storedConfig = async (gymId: string) => {
  const gym = await row(gymId);
  return gym.stripeConfig ? JSON.parse(decryptSecret(key, { secretClass: 'stripe_config', owner: gymId }, gym.stripeConfig)) as StripeConfig : null;
};
async function owner(values: Record<string, unknown> = {}) {
  const gymId = uuidv7();
  await factory('gyms', gymId, { billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false, ...values });
  const userId = (await factory('authUser', gymId)).id;
  return { gymId, userId, principal: { kind: 'staff', gymId, userId, roles: ['owner'] } as Principal };
}

describe('the flag', () => {
  it('is on only for exactly "true"', () => {
    expect(localTestMode({ LOCAL_TEST_MODE: 'true' })).toBe(true);
    for (const value of [undefined, '', 'false', 'TRUE', '1', 'yes', ' true']) expect(localTestMode({ LOCAL_TEST_MODE: value })).toBe(false);
  });
  it('makes the Stripe transport refuse a live key before any request, and a stored live key unusable', async () => {
    expect(() => provisionerFor(undefined, liveKey, 'live', true)).toThrow('test-mode');
    expect(() => provisionerFor(undefined, testKey, 'test', true)).not.toThrow();
    const gymId = uuidv7(), config: StripeConfig = { apiKey: liveKey, mode: 'live', endpointId: 'we_1', webhookSecret: 'whsec_unused' };
    await factory('gyms', gymId, { stripeConfig: encryptSecret(key, { secretClass: 'stripe_config', owner: gymId }, JSON.stringify(config)) });
    await expect(createPaymentsResolver({ key, scope: database.forGym, testOnly: true })(gymId)).rejects.toThrow('test-mode');
    expect(await createPaymentsResolver({ key, scope: database.forGym })(gymId)).not.toBeNull();
  });
  it('keeps the nightly webhook check from using a stored live key', async () => {
    const gymId = uuidv7(), config: StripeConfig = { apiKey: liveKey, mode: 'live', endpointId: 'we_1', webhookSecret: 'whsec_unused' };
    const encrypted = encryptSecret(key, { secretClass: 'stripe_config', owner: gymId }, JSON.stringify(config));
    await factory('gyms', gymId, { stripeConfig: encrypted });
    const lines: string[] = [], previous = setLogSink(line => { lines.push(line); });
    try {
      await createStripeEndpointCheck({ key, clock, scope: database.forGym, gyms: async () => [{ gymId }], origin: async () => origin, testOnly: true }).run();
    } finally { setLogSink(previous); }
    // Logs carry no error messages, so the refusal shows as the transport throwing before any request is built.
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0] ?? '{}') as { event?: string; gymId?: string; error?: { frames?: string[] } };
    expect(entry).toMatchObject({ event: 'payments.webhook_check_failed', gymId });
    expect(entry.error?.frames?.[0]).toMatch(/^at stripeTransport /);
    expect((await row(gymId)).stripeConfig).toBe(encrypted);
  });
});

describe('Settings → Payments', () => {
  const base: IntegrationsOptions = { key, env, config: authConfig(env, false), origin: async () => origin, hasPassword: async () => true, clock,
    scope: database.forGym, provisioner, transport: account };
  const routes = (testInstall: boolean) => createIntegrationsRoutes(createIntegrationsService({ ...base, env: testInstall ? testEnv : env }));
  const save = async (testInstall: boolean, restrictedKey: string) => {
    const f = await owner();
    const response = await call(server(f.gymId, f.principal, routes(testInstall)), 'PUT', '/api/settings/integrations/stripe',
      { revision: (await row(f.gymId)).revision, restrictedKey });
    return { ...response, gymId: f.gymId };
  };
  it('refuses a live key as test_install before calling Stripe, and stores nothing', async () => {
    const before = requests(), result = await save(true, liveKey);
    expect(result).toMatchObject({ status: 400, details: { restrictedKey: ['test_install'] } });
    expect(JSON.stringify(result.json)).toContain('test-mode keys only');
    expect(requests()).toBe(before);
    expect(await storedConfig(result.gymId)).toBeNull();
  });
  it('takes a test key', async () => {
    const result = await save(true, testKey);
    expect(result.status).toBe(200);
    expect(await storedConfig(result.gymId)).toMatchObject({ apiKey: testKey, mode: 'test' });
  });
  it('takes a live key with the flag off', async () => {
    const result = await save(false, liveKey);
    expect(result.status).toBe(200);
    expect(await storedConfig(result.gymId)).toMatchObject({ apiKey: liveKey, mode: 'live' });
  });
  it('removes a stored live key’s webhook endpoint when a test key replaces it', async () => {
    const f = await owner();
    await call(server(f.gymId, f.principal, routes(false)), 'PUT', '/api/settings/integrations/stripe', { revision: (await row(f.gymId)).revision, restrictedKey: liveKey });
    const live = (await storedConfig(f.gymId))!;
    expect(live.mode).toBe('live');
    expect(endpoints(liveKey)).toContain(live.endpointId);
    const lines: string[] = [], previous = setLogSink(line => { lines.push(line); });
    let saved: Awaited<ReturnType<typeof call>>;
    try {
      saved = await call(server(f.gymId, f.principal, routes(true)), 'PUT', '/api/settings/integrations/stripe', { revision: (await row(f.gymId)).revision, restrictedKey: testKey });
    } finally { setLogSink(previous); }
    expect(saved.status).toBe(200);
    expect(await storedConfig(f.gymId)).toMatchObject({ apiKey: testKey, mode: 'test' });
    expect(endpoints(liveKey)).not.toContain(live.endpointId);
    expect(lines.join('\n')).not.toContain('payments.webhook_endpoint_remove_failed');
  });
});

describe('setup → Stripe', () => {
  async function setupGym() {
    const f = await owner({ settings: {} });
    await database.forGym(f.gymId, tx => tx.update(gyms).set({ settings: { setup: { ownerId: f.userId, completed: false, completedSteps: [0, 1, 2, 3, 4, 5] } } }).where(eq(gyms.id, f.gymId)));
    return f;
  }
  function stepApp(gymId: string, principal: Principal, testInstall: boolean) {
    const app = new OpenAPIHono<RequestEnvironment>({ defaultHook: (result, c) => { if (!result.success) return respondError(c, result.error); } });
    app.onError(errorHandler);
    app.use('*', async (c, next) => { c.set('context', { requestId: 'test', principal, gym: { gymId, timezone: 'UTC', enabledModules: new Set() }, clock }); await next(); });
    const step = createStripeStep({ key, origin, clock, scope: database.forGym, provisioner, transport: account, testInstall });
    for (const entry of createStripeStepRoutes(step)) entry.mount(app, (permission) => async (c, next) => {
      if (permission.kind !== 'staff' || principal.kind !== 'staff' || !canStaff(principal.roles, permission.capability)) return c.json({}, 403);
      await next();
    });
    return app;
  }
  const configure = async (testInstall: boolean, restrictedKey: string) => {
    const f = await setupGym();
    const result = await call(stepApp(f.gymId, f.principal, testInstall), 'PUT', '/api/setup/stripe',
      { choice: 'configure', revision: (await row(f.gymId)).revision, restrictedKey });
    return { ...result, gymId: f.gymId };
  };
  it('refuses a live key as test_install before calling Stripe, and leaves the step open', async () => {
    const before = requests(), result = await configure(true, liveKey);
    expect(result).toMatchObject({ status: 400, details: { restrictedKey: ['test_install'] } });
    expect(requests()).toBe(before);
    expect(await storedConfig(result.gymId)).toBeNull();
    expect((await row(result.gymId)).settings).toMatchObject({ setup: { completedSteps: [0, 1, 2, 3, 4, 5] } });
  });
  it('takes a test key', async () => {
    const result = await configure(true, testKey);
    expect(result).toMatchObject({ status: 200, json: { data: { configured: true, mode: 'test' } } });
    expect(await storedConfig(result.gymId)).toMatchObject({ apiKey: testKey, mode: 'test' });
  });
  it('takes a live key with the flag off', async () => {
    const result = await configure(false, liveKey);
    expect(result).toMatchObject({ status: 200, json: { data: { configured: true, mode: 'live' } } });
  });
  it('reads the flag from the runtime environment the wizard is given', async () => {
    const f = await setupGym(), context = { gymId: f.gymId, actor: { kind: 'user', userId: f.userId } } as const;
    const service = createSetupService({ key, origin, clock, env: testEnv, scope: database.forGym, stripeProvisioner: provisioner });
    await expect(service.stripe(context, { choice: 'configure', revision: (await row(f.gymId)).revision, restrictedKey: liveKey }))
      .rejects.toMatchObject({ code: 'invalid_request', details: { restrictedKey: ['test_install'] } });
    expect(await service.stripe(context, { choice: 'configure', revision: (await row(f.gymId)).revision, restrictedKey: testKey }))
      .toMatchObject({ configured: true, mode: 'test' });
  });
});

describe('go-live switches', () => {
  const app = (gymId: string, principal: Principal, testInstall: boolean) => server(gymId, principal,
    createGoLiveRoutes(createGoLiveService({ scope: database.forGym, clock, smtpConfigured: async () => true, smsConfigured: async () => true,
      paymentsConfigured: async () => true, testInstall })));
  const patch = async (testInstall: boolean, changes: Record<string, boolean>, values: Record<string, unknown> = {}) => {
    const f = await owner(values);
    const result = await call(app(f.gymId, f.principal, testInstall), 'PATCH', '/api/settings/go-live', { revision: (await row(f.gymId)).revision, ...changes });
    return { ...result, gymId: f.gymId };
  };
  it.each(['billingEnabled', 'memberEmailsEnabled', 'memberSmsEnabled'] as const)('refuses to turn %s on as test_install and leaves it off', async (name) => {
    const result = await patch(true, Object.fromEntries([[name, true]]));
    expect(result).toMatchObject({ status: 409, details: Object.fromEntries([[name, ['test_install']]]) });
    expect(JSON.stringify(result.json)).toContain('test install');
    expect((await row(result.gymId))[name]).toBe(false);
  });
  it('names every switch a request turns on', async () => {
    const result = await patch(true, { billingEnabled: true, memberEmailsEnabled: true, memberSmsEnabled: true });
    expect(result.details).toEqual({ billingEnabled: ['test_install'], memberEmailsEnabled: ['test_install'], memberSmsEnabled: ['test_install'] });
  });
  it('still turns a switch off', async () => {
    const result = await patch(true, { memberEmailsEnabled: false }, { memberEmailsEnabled: true });
    expect(result.status).toBe(200);
    expect((await row(result.gymId)).memberEmailsEnabled).toBe(false);
  });
  it('leads the checklist with why, only on a test install', async () => {
    const on = await owner(), off = await owner();
    const read = async (f: typeof on, testInstall: boolean) => goLiveChecklistResponseSchema.parse(
      (await call(app(f.gymId, f.principal, testInstall), 'GET', '/api/settings/go-live')).json).data.items;
    expect((await read(on, true))[0]).toMatchObject({ id: 'test_install', status: 'needs_attention', message: expect.stringContaining('Cloudflare Tunnel or router ports') });
    expect((await read(off, false)).map(item => item.id)).not.toContain('test_install');
  });
  it.each(['billingEnabled', 'memberEmailsEnabled', 'memberSmsEnabled'] as const)('turns %s on with the flag off', async (name) => {
    const result = await patch(false, Object.fromEntries([[name, true]]));
    expect(result.status).toBe(200);
    expect((await row(result.gymId))[name]).toBe(true);
  });
});

describe('at start', () => {
  const names = ['billingEnabled', 'memberEmailsEnabled', 'memberSmsEnabled'] as const;
  const start = (...gymIds: string[]) => turnOffSwitchesForTestInstall({ scope: database.forGym, clock, gyms: async () => gymIds.map(gymId => ({ gymId })) });
  const service = (testInstall: boolean) => createGoLiveService({ scope: database.forGym, clock, smtpConfigured: async () => true,
    smsConfigured: async () => true, paymentsConfigured: async () => true, testInstall });
  const audits = (gymId: string) => database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'settings.go_live.updated')));
  const note = async (f: Awaited<ReturnType<typeof owner>>) => goLiveChecklistResponseSchema.parse((await call(server(f.gymId, f.principal,
    createGoLiveRoutes(service(true))), 'GET', '/api/settings/go-live')).json).data.items[0]!;
  const labels = { billingEnabled: 'billing', memberEmailsEnabled: 'member emails', memberSmsEnabled: 'member texts' };

  it.each(names)('turns %s off, audited as a system change, and the checklist names it', async (name) => {
    const f = await owner(Object.fromEntries([[name, true]])), revision = (await row(f.gymId)).revision;
    expect(await start(f.gymId)).toEqual([{ gymId: f.gymId, switches: [name] }]);
    const after = await row(f.gymId);
    expect(switchesOf(after)).toEqual({ billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false });
    expect(after.revision).toBe(revision + 1);
    expect(await audits(f.gymId)).toEqual([expect.objectContaining({ actorKind: 'system', actorUserId: null, targetType: 'gym', targetId: f.gymId,
      before: { billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false, [name]: true },
      after: { billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false } })]);
    expect(await note(f)).toMatchObject({ id: 'test_install', message: expect.stringContaining(`it turned off what was on: ${labels[name]}.`) });
  });
  it('names every switch it turned off', async () => {
    const f = await owner({ billingEnabled: true, memberEmailsEnabled: true, memberSmsEnabled: true });
    await start(f.gymId);
    expect((await note(f)).message).toContain('it turned off what was on: billing, member emails, and member texts.');
  });
  it('leaves a fresh test install alone: no write, no audit, no note', async () => {
    const f = await owner(), before = await row(f.gymId);
    expect(await start(f.gymId)).toEqual([]);
    expect((await row(f.gymId)).revision).toBe(before.revision);
    expect(await audits(f.gymId)).toEqual([]);
    expect((await note(f)).message).not.toContain('what was on');
  });
  it('turns nothing back on with the flag off later, and staff can turn the switches on again', async () => {
    const f = await owner({ memberEmailsEnabled: true });
    await start(f.gymId);
    const live = server(f.gymId, f.principal, createGoLiveRoutes(service(false)));
    const read = goLiveChecklistResponseSchema.parse((await call(live, 'GET', '/api/settings/go-live')).json).data;
    expect(read).toMatchObject({ memberEmailsEnabled: false });
    expect(read.items.map(item => item.id)).not.toContain('test_install');
    expect((await call(live, 'PATCH', '/api/settings/go-live', { revision: read.revision, memberEmailsEnabled: true })).status).toBe(200);
    expect((await row(f.gymId)).memberEmailsEnabled).toBe(true);
    // Turning a switch on ends the note, so a later test-install start that changes nothing names nothing.
    expect((await row(f.gymId)).settings).not.toHaveProperty('testInstallSwitchedOff');
    const later = await call(live, 'PATCH', '/api/settings/go-live', { revision: (await row(f.gymId)).revision, memberEmailsEnabled: false });
    expect(later.status).toBe(200);
    expect(await start(f.gymId)).toEqual([]);
    expect((await note(f)).message).not.toContain('what was on');
  });
  it('turns off each gym of a multi-gym install in its own scope, with its own audit and note', async () => {
    const a = await owner({ billingEnabled: true }), b = await owner({ memberSmsEnabled: true }), c = await owner();
    expect(await start(a.gymId, b.gymId, c.gymId)).toEqual([{ gymId: a.gymId, switches: ['billingEnabled'] }, { gymId: b.gymId, switches: ['memberSmsEnabled'] }]);
    for (const f of [a, b]) {
      expect(switchesOf(await row(f.gymId))).toEqual({ billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false });
      expect((await audits(f.gymId)).map(audit => audit.targetId)).toEqual([f.gymId]);
    }
    expect(await audits(c.gymId)).toEqual([]);
    expect((await note(a)).message).toContain('what was on: billing.');
    expect((await note(b)).message).toContain('what was on: member texts.');
    // Gym A's owner never reads gym B's checklist or its note: the route refuses a principal of another gym.
    const crossed = await call(server(b.gymId, a.principal, createGoLiveRoutes(service(true))), 'GET', '/api/settings/go-live');
    expect(crossed.status).toBe(403);
    expect(JSON.stringify(crossed.json)).not.toContain('what was on');
  });
  it('covers every gym of the install, a suspended one too, and leaves one being deleted alone', async () => {
    const on = { billingEnabled: true, memberEmailsEnabled: true, memberSmsEnabled: true };
    const active = await owner({ memberEmailsEnabled: true }), suspended = await owner({ ...on, status: 'suspended' });
    const deleting = await owner({ ...on, status: 'deleting' }), before = await row(deleting.gymId);
    const changed = await turnOffSwitchesForTestInstall({ scope: database.forGym, system: database.forSystem, clock });
    expect(changed).toEqual(expect.arrayContaining([{ gymId: active.gymId, switches: ['memberEmailsEnabled'] },
      { gymId: suspended.gymId, switches: ['billingEnabled', 'memberEmailsEnabled', 'memberSmsEnabled'] }]));
    expect(changed.map(gym => gym.gymId)).not.toContain(deleting.gymId);
    const after = await row(suspended.gymId);
    expect(after.status).toBe('suspended');
    expect(switchesOf(after)).toEqual({ billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false });
    expect((await audits(suspended.gymId)).map(audit => [audit.actorKind, audit.targetId])).toEqual([['system', suspended.gymId]]);
    expect(await row(deleting.gymId)).toEqual(before);
    expect(await audits(deleting.gymId)).toEqual([]);
  });
});

describe('bootstrap', () => {
  const read = async (testInstall: boolean | undefined) => {
    const gymId = uuidv7();
    const routes = createAuthBootstrapRoutes({ scope: database.forGym, login: () => ({ password: true, magicLink: false }),
      settings: { get: async () => ({ name: 'Gym', currency: 'USD', address: {} }) as never }, ...(testInstall === undefined ? {} : { testInstall }) });
    const response = await server(gymId, { kind: 'anonymous' }, routes).request('/api/auth/bootstrap');
    expect(response.status).toBe(200);
    return shellBootstrapResponseSchema.parse(await response.json()).data;
  };
  it('tells every visitor, signed in or not, that this is a test install', async () => {
    expect((await read(true)).testInstall).toBe(true);
  });
  it('says nothing with the flag off', async () => {
    expect(await read(false)).not.toHaveProperty('testInstall');
    expect(await read(undefined)).not.toHaveProperty('testInstall');
  });
});
