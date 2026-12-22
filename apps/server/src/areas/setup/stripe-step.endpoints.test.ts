// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, gyms, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { setLogSink } from '../../core/log.js';
import { decryptSecret, encryptSecret } from '../../core/secrets.js';
import { STRIPE_API_VERSION, STRIPE_EVENTS } from '../../infra/payments/stripe.js';
import { StripeFixtures } from '../../infra/payments/stripe-fixtures.js';
import { stripeProvisioner } from '../../infra/payments/setup.js';
import { createWebhookHealthQuery } from '../billing/webhooks/inbox.js';
import { createStripeHealthProvider } from '../health/stripe.js';
import { createStripeEndpointCheck, createStripeEndpointDisabled } from './stripe-step.endpoints.js';
import { createMissedEvents } from './stripe-step.missed.js';
import type { StripeConfig, StripeProvisioner } from './stripe-step.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-10-29T12:00:00Z');
const key = Buffer.alloc(32, 7), origin = 'https://gym.invalid', url = origin + '/webhooks/stripe';
const accounts = new Map<string, StripeFixtures>();
const account = (apiKey: string) => { if (!accounts.has(apiKey)) accounts.set(apiKey, new StripeFixtures('unused')); return accounts.get(apiKey)!; };
const params = (gymId: string, extra: Record<string, unknown> = {}) => ({ url, api_version: STRIPE_API_VERSION, enabled_events: [...STRIPE_EVENTS], metadata: { gym_id: gymId }, ...extra });
const add = async (apiKey: string, value: Record<string, unknown>) =>
  (await account(apiKey).request({ method: 'POST', path: '/v1/webhook_endpoints', params: value as never })).id as string;
const ids = (apiKey: string) => [...account(apiKey).objects.values()].filter((object) => object.object === 'webhook_endpoint').map((object) => object.id);
const eventsOf = (apiKey: string, id: string) => [...account(apiKey).objects.get(id)!.enabled_events as string[]].sort();
let counter = 0;
/** A gym with Stripe saved against its own synthetic account and one endpoint made by `endpoint`. */
async function gymWith(endpoint: (gymId: string, apiKey: string) => Promise<string>) {
  const gymId = uuidv7(), apiKey = 'rk_test_CHECK' + ++counter;
  const endpointId = await endpoint(gymId, apiKey);
  const config: StripeConfig = { apiKey, mode: 'test', endpointId, webhookSecret: 'whsec_stored_' + counter };
  await factory('gyms', gymId, { stripeConfig: encryptSecret(key, { secretClass: 'stripe_config', owner: gymId }, JSON.stringify(config)) });
  return { gymId, apiKey, config };
}
const readConfig = async (gymId: string) => {
  const [gym] = await database.forGym(gymId, (tx) => tx.select().from(gyms));
  return gym!.stripeConfig ? JSON.parse(decryptSecret(key, { secretClass: 'stripe_config', owner: gymId }, gym!.stripeConfig)) as StripeConfig : null;
};
const checkFor = (list: readonly string[], overrides: Partial<Parameters<typeof createStripeEndpointCheck>[0]> = {}) => createStripeEndpointCheck({
  key, clock, scope: database.forGym, gyms: async () => list.map((gymId) => ({ gymId })), origin: async () => origin,
  provisioner: (apiKey) => stripeProvisioner(account(apiKey)), ...overrides });
function capture() {
  const lines: Record<string, unknown>[] = [];
  const previous = setLogSink((line) => { lines.push(JSON.parse(line) as Record<string, unknown>); });
  return { lines, done: () => { setLogSink(previous); } };
}
beforeEach(() => { accounts.clear(); });

it('subscribes a stored endpoint to events added by this release, keeping its secret and leaving other endpoints alone', async () => {
  const gym = await gymWith((gymId, apiKey) => add(apiKey, params(gymId, { enabled_events: STRIPE_EVENTS.filter((event) => event !== 'payment_method.automatically_updated') })));
  const foreign = await add(gym.apiKey, params('another-gym', { enabled_events: ['charge.refunded'] }));
  await checkFor([gym.gymId]).run();
  expect(eventsOf(gym.apiKey, gym.config.endpointId)).toEqual([...STRIPE_EVENTS].sort());
  expect(eventsOf(gym.apiKey, foreign)).toEqual(['charge.refunded']);
  expect(await readConfig(gym.gymId)).toEqual(gym.config);
  // A second pass finds nothing to do.
  const before = account(gym.apiKey).requests.length;
  await checkFor([gym.gymId]).run();
  expect(account(gym.apiKey).requests.slice(before).every((request) => request.method === 'GET')).toBe(true);
});
it('replaces an endpoint at another API version, storing the new signing secret and deleting the old endpoint', async () => {
  const gym = await gymWith((gymId, apiKey) => add(apiKey, params(gymId, { api_version: '2025-01-01.old' })));
  const duplicate = await add(gym.apiKey, params(gym.gymId)), foreign = await add(gym.apiKey, params('another-gym'));
  const logs = capture();
  try { await checkFor([gym.gymId]).run(); } finally { logs.done(); }
  const saved = (await readConfig(gym.gymId))!;
  expect(saved.endpointId).not.toBe(gym.config.endpointId);
  expect(saved).toMatchObject({ apiKey: gym.apiKey, mode: 'test', webhookSecret: 'fixture-signing-secret' });
  expect(ids(gym.apiKey)).toEqual([foreign, saved.endpointId]);
  expect(duplicate).not.toBe(saved.endpointId);
  expect(account(gym.apiKey).objects.get(saved.endpointId)).toMatchObject({ api_version: STRIPE_API_VERSION, metadata: { gym_id: gym.gymId } });
  const audits = await database.forGym(gym.gymId, (tx) => tx.select().from(auditEvents));
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({ actorKind: 'system', action: 'payments.webhook_endpoint_replaced', before: { endpointId: gym.config.endpointId }, after: { endpointId: saved.endpointId } });
  expect(JSON.stringify([audits, logs.lines])).not.toMatch(/rk_test_|fixture-signing-secret|whsec_/);
  expect(logs.lines).toContainEqual(expect.objectContaining({ event: 'payments.webhook_endpoint_replaced', gymId: gym.gymId }));
});
it('deletes the old endpoint also when queueing an unfinished read fails after the new one is saved', async () => {
  const gym = await gymWith((gymId, apiKey) => add(apiKey, params(gymId, { api_version: '2025-01-01.old' })));
  const at = clock.now().toISOString(), config: StripeConfig = { ...gym.config, missed: { id: uuidv7(), since: at, from: at, at } };
  await database.forGym(gym.gymId, (tx) => tx.update(gyms).set({
    stripeConfig: encryptSecret(key, { secretClass: 'stripe_config', owner: gym.gymId }, JSON.stringify(config)) }).where(eq(gyms.id, gym.gymId)));
  const logs = capture();
  // The database goes away once the replacement is saved and audited.
  try {
    await checkFor([gym.gymId], { scope: (gymId, work) => database.forGym(gymId, async (tx) => {
      if ((await tx.select().from(auditEvents)).length) throw new Error('Connection lost');
      return work(tx);
    }) }).run();
  } finally { logs.done(); }
  expect(logs.lines).toContainEqual(expect.objectContaining({ event: 'payments.webhook_check_failed', gymId: gym.gymId }));
  const saved = (await readConfig(gym.gymId))!;
  expect(saved.endpointId).not.toBe(gym.config.endpointId);
  expect(saved.missed).toEqual(config.missed);
  expect(ids(gym.apiKey)).toEqual([saved.endpointId]);
});
const disable = (apiKey: string, id: string) =>
  account(apiKey).request({ method: 'POST', path: '/v1/webhook_endpoints/' + id, params: { disabled: true } });
it('enables an endpoint Stripe disabled, keeping its secret, and reports it', async () => {
  const gym = await gymWith((gymId, apiKey) => add(apiKey, params(gymId)));
  const foreign = await add(gym.apiKey, params('another-gym'));
  for (const id of [gym.config.endpointId, foreign]) await disable(gym.apiKey, id);
  const logs = capture();
  try { await checkFor([gym.gymId]).run(); } finally { logs.done(); }
  expect(account(gym.apiKey).objects.get(gym.config.endpointId)).toMatchObject({ status: 'enabled' });
  expect(account(gym.apiKey).objects.get(foreign)).toMatchObject({ status: 'disabled' });
  // What it missed is noted too; with no event ever received, that is all Stripe still has.
  expect(await readConfig(gym.gymId)).toEqual({ ...gym.config, enabledAt: clock.now().toISOString(),
    missed: { id: expect.any(String), since: '2026-09-29T12:00:00.000Z', from: null, at: clock.now().toISOString() } });
  expect(logs.lines).toEqual([expect.objectContaining({ event: 'payments.webhook_endpoint_reenabled', gymId: gym.gymId })]);
  const audits = await database.forGym(gym.gymId, (tx) => tx.select().from(auditEvents));
  expect(audits).toMatchObject([{ actorKind: 'system', action: 'payments.webhook_endpoint_reenabled',
    before: { endpointId: gym.config.endpointId }, after: { endpointId: gym.config.endpointId } }]);
  // The next start finds it enabled and keeps the time.
  await checkFor([gym.gymId], { clock: new TestClock('2026-11-05T12:00:00Z') }).run();
  expect((await readConfig(gym.gymId))!.enabledAt).toBe(clock.now().toISOString());
});
it('keeps settings saved while a disabled endpoint was being enabled, storing no time over them', async () => {
  const gym = await gymWith((gymId, apiKey) => add(apiKey, params(gymId)));
  await disable(gym.apiKey, gym.config.endpointId);
  const changed = { ...gym.config, webhookSecret: 'whsec_saved_meanwhile' };
  await checkFor([gym.gymId], { provisioner: (apiKey) => {
    const real = stripeProvisioner(account(apiKey));
    return { ...real, async check(...args) {
      const result = await real.check(...args);
      await database.forGym(gym.gymId, (tx) => tx.update(gyms).set({ stripeConfig: encryptSecret(key,
        { secretClass: 'stripe_config', owner: gym.gymId }, JSON.stringify(changed)) }).where(eq(gyms.id, gym.gymId)));
      return result;
    } };
  } }).run();
  expect(await readConfig(gym.gymId)).toEqual(changed);
  expect(await database.forGym(gym.gymId, (tx) => tx.select().from(auditEvents))).toEqual([]);
});
describe('Health\'s silence warning after the startup check enables an endpoint again', () => {
  const hours = (count: number) => new Date(clock.now().getTime() + count * 3_600_000);
  /** A gym charged at these hours around the repair, whose last event (if any) came ten days before it. */
  async function repaired(charges: readonly number[], event = true) {
    const gym = await gymWith((gymId, apiKey) => add(apiKey, params(gymId)));
    if (event) await factory('stripeEvents', gym.gymId, { receivedAt: hours(-240), processedAt: hours(-240) });
    for (const [index, at] of charges.entries())
      await factory('paymentAttempts', gym.gymId, { paymentIntentId: `pi_${gym.gymId}_${index}`, createdAt: hours(at) });
    await disable(gym.apiKey, gym.config.endpointId);
    /** The tile `at` hours after the repair; `down` makes every Stripe read fail. */
    const tile = async (at: number, down = false) => {
      const now = new TestClock(hours(at).toISOString());
      const transport = down ? { request: () => Promise.reject(new Error('down')) } : account(gym.apiKey);
      return createStripeHealthProvider({ webhooks: createWebhookHealthQuery(database.forGym, now), configured: async () => true, scope: database.forGym,
        endpointDisabled: createStripeEndpointDisabled({ key, scope: database.forGym, origin: async () => origin, provisioner: () => stripeProvisioner(transport) }),
      }).read({ gymId: gym.gymId, roles: ['owner'], clock: now });
    };
    expect(await tile(0)).toMatchObject({ status: 'error', message: expect.stringContaining('disabled in Stripe') });
    await checkFor([gym.gymId]).run();
    // The queued job reads back what was missed; left unread, those dates would be the warning a day later.
    const missed = createMissedEvents({ key, scope: database.forGym, clock }), read = (await missed.read(gym.gymId))!;
    await database.forGym(gym.gymId, (tx) => missed.advance(tx, gym.gymId, read.id, { cursor: null, stored: 0 }));
    return tile;
  }
  it.each([['with', true], ['without', false]] as const)('stays off for a charge made before the repair, in a gym %s earlier events', async (_name, event) => {
    const tile = await repaired([-48, -30], event);
    for (const at of [0, 200]) expect(await tile(at)).toMatchObject({ status: 'healthy' });
  });
  it.each([['with', true], ['without', false]] as const)('comes back a day after a charge made since the repair, in a gym %s earlier events', async (_name, event) => {
    const tile = await repaired([-48, 5], event);
    expect(await tile(28)).toMatchObject({ status: 'healthy' });
    expect(await tile(30)).toMatchObject({ status: 'warning', message: expect.stringContaining(event ? 'has arrived since' : 'no Stripe webhook has arrived') });
  });
  it('reads the repair\'s time from the database, so Stripe being down brings no warning back', async () => {
    const tile = await repaired([-48]), logs = capture();
    try { expect(await tile(1, true)).toMatchObject({ status: 'healthy' }); } finally { logs.done(); }
    expect(logs.lines).toMatchObject([{ event: 'health.stripe_endpoint_unread' }]);
  });
});
it('replaces a disabled endpoint Stripe refuses to enable, storing the new signing secret and deleting the old endpoint', async () => {
  const gym = await gymWith((gymId, apiKey) => add(apiKey, params(gymId)));
  await disable(gym.apiKey, gym.config.endpointId);
  const refusing = (apiKey: string): StripeProvisioner => stripeProvisioner({ request: (input) =>
    input.method === 'POST' && input.path.endsWith('/' + gym.config.endpointId)
      ? Promise.reject(Object.assign(new Error('Refused'), { type: 'StripeInvalidRequestError', statusCode: 400 })) : account(apiKey).request(input) });
  const logs = capture();
  try { await checkFor([gym.gymId], { provisioner: refusing }).run(); } finally { logs.done(); }
  const saved = (await readConfig(gym.gymId))!;
  expect(saved).toMatchObject({ apiKey: gym.apiKey, webhookSecret: 'fixture-signing-secret' });
  expect(saved.endpointId).not.toBe(gym.config.endpointId);
  expect(ids(gym.apiKey)).toEqual([saved.endpointId]);
  expect(logs.lines).toContainEqual(expect.objectContaining({ event: 'payments.webhook_endpoint_replaced', gymId: gym.gymId }));
});
it('reads whether each gym\'s own stored endpoint is disabled, and raises a failed read', async () => {
  const off = await gymWith((gymId, apiKey) => add(apiKey, params(gymId))), on = await gymWith((gymId, apiKey) => add(apiKey, params(gymId)));
  const none = uuidv7(); await factory('gyms', none);
  await disable(off.apiKey, off.config.endpointId);
  const options = { key, scope: database.forGym, origin: async () => origin };
  const disabled = createStripeEndpointDisabled({ ...options, provisioner: (apiKey) => stripeProvisioner(account(apiKey)) });
  expect([await disabled(off.gymId), await disabled(on.gymId), await disabled(none)]).toEqual([true, false, false]);
  await checkFor([off.gymId, on.gymId, none]).run();
  expect([await disabled.enabledAt(off.gymId), await disabled.enabledAt(on.gymId), await disabled.enabledAt(none)]).toEqual([clock.now(), null, null]);
  const failing = createStripeEndpointDisabled({ ...options, provisioner: () => stripeProvisioner({ request: () => Promise.reject(new Error('down')) }) });
  await expect(failing(off.gymId)).rejects.toThrow('down');
});
it('never blocks on Stripe being down: it logs, keeps the stored settings and checks the other gyms', async () => {
  const down = await gymWith((gymId, apiKey) => add(apiKey, params(gymId, { enabled_events: ['charge.refunded'] })));
  const up = await gymWith((gymId, apiKey) => add(apiKey, params(gymId, { enabled_events: ['charge.refunded'] })));
  const outage = (): StripeProvisioner => stripeProvisioner({ request: () => Promise.reject(Object.assign(new Error('Network unavailable ' + down.apiKey), { code: 'ECONNRESET' })) });
  const logs = capture();
  try { await checkFor([down.gymId, up.gymId], { provisioner: (apiKey) => apiKey === down.apiKey ? outage() : stripeProvisioner(account(apiKey)) }).run(); }
  finally { logs.done(); }
  expect(eventsOf(down.apiKey, down.config.endpointId)).toEqual(['charge.refunded']);
  expect(eventsOf(up.apiKey, up.config.endpointId)).toEqual([...STRIPE_EVENTS].sort());
  expect(await readConfig(down.gymId)).toEqual(down.config);
  expect(logs.lines).toContainEqual(expect.objectContaining({ level: 'error', event: 'payments.webhook_check_failed', gymId: down.gymId }));
  expect(JSON.stringify(logs.lines)).not.toContain(down.apiKey);
  // The next pass, with Stripe back, finishes the job.
  await checkFor([down.gymId]).run();
  expect(eventsOf(down.apiKey, down.config.endpointId)).toEqual([...STRIPE_EVENTS].sort());
});
const deleted = (gymId: string, apiKey: string) => async () => {
  const id = await add(apiKey, params(gymId));
  await account(apiKey).request({ method: 'DELETE', path: '/v1/webhook_endpoints/' + id });
  return id;
};
it("recreates an endpoint deleted in the Stripe dashboard, storing the new secret and retiring the gym's stale endpoints", async () => {
  const gym = await gymWith((gymId, apiKey) => deleted(gymId, apiKey)());
  const stale = await add(gym.apiKey, params(gym.gymId)), foreign = await add(gym.apiKey, params('another-gym'));
  const other = await add(gym.apiKey, params(gym.gymId, { url: 'https://other-host.invalid/webhooks/stripe' }));
  const logs = capture();
  try { await checkFor([gym.gymId]).run(); } finally { logs.done(); }
  const saved = (await readConfig(gym.gymId))!;
  expect(saved).toMatchObject({ apiKey: gym.apiKey, mode: 'test', webhookSecret: 'fixture-signing-secret' });
  expect(saved.endpointId).not.toBe(gym.config.endpointId);
  expect(ids(gym.apiKey)).toEqual([foreign, other, saved.endpointId]);
  expect(stale).not.toBe(saved.endpointId);
  expect(account(gym.apiKey).objects.get(saved.endpointId)).toMatchObject({ api_version: STRIPE_API_VERSION, url, metadata: { gym_id: gym.gymId } });
  const audits = await database.forGym(gym.gymId, (tx) => tx.select().from(auditEvents));
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({ actorKind: 'system', action: 'payments.webhook_endpoint_recreated',
    before: { endpointId: gym.config.endpointId }, after: { endpointId: saved.endpointId } });
  expect(JSON.stringify([audits, logs.lines])).not.toMatch(/rk_test_|fixture-signing-secret|whsec_/);
  expect(logs.lines).toContainEqual(expect.objectContaining({ event: 'payments.webhook_endpoint_recreated', gymId: gym.gymId }));
  // The next start finds the new endpoint current and changes nothing.
  const requests = account(gym.apiKey).requests.length;
  await checkFor([gym.gymId]).run();
  expect(account(gym.apiKey).requests.slice(requests).every((request) => request.method === 'GET')).toBe(true);
  expect(await readConfig(gym.gymId)).toEqual(saved);
});
it('creates at most one endpoint when the recreation runs twice at once', async () => {
  const gym = await gymWith((gymId, apiKey) => deleted(gymId, apiKey)());
  await Promise.all([checkFor([gym.gymId]).run(), checkFor([gym.gymId]).run()]);
  const saved = (await readConfig(gym.gymId))!;
  expect(saved.endpointId).not.toBe(gym.config.endpointId);
  expect(ids(gym.apiKey)).toEqual([saved.endpointId]);
  expect(await database.forGym(gym.gymId, (tx) => tx.select().from(auditEvents))).toHaveLength(1);
});
it('deletes the recreated endpoint if the settings changed meanwhile, and keeps it if the concurrent save stored it', async () => {
  const lost = await gymWith((gymId, apiKey) => deleted(gymId, apiKey)());
  const changed = encryptSecret(key, { secretClass: 'stripe_config', owner: lost.gymId }, JSON.stringify({ ...lost.config, webhookSecret: 'whsec_saved_meanwhile' }));
  const racing = (apiKey: string): StripeProvisioner => {
    const real = stripeProvisioner(account(apiKey));
    return { ...real, async check(...args) {
      const result = await real.check(...args);
      await database.forGym(lost.gymId, (tx) => tx.update(gyms).set({ stripeConfig: changed }).where(eq(gyms.id, lost.gymId)));
      return result;
    } };
  };
  await checkFor([lost.gymId], { provisioner: racing }).run();
  expect((await readConfig(lost.gymId))!).toMatchObject({ endpointId: lost.config.endpointId, webhookSecret: 'whsec_saved_meanwhile' });
  expect(ids(lost.apiKey)).toEqual([]);
  expect(await database.forGym(lost.gymId, (tx) => tx.select().from(auditEvents))).toEqual([]);
  // The concurrent writer saved the very endpoint this run created: it stays.
  const won = await gymWith((gymId, apiKey) => deleted(gymId, apiKey)());
  const winning = (apiKey: string): StripeProvisioner => {
    const real = stripeProvisioner(account(apiKey));
    return { ...real, async check(...args) {
      const result = await real.check(...args);
      if (result.status !== 'recreated') throw new Error('Expected a recreated endpoint');
      const stored = encryptSecret(key, { secretClass: 'stripe_config', owner: won.gymId }, JSON.stringify({ ...won.config, ...result.registration }));
      await database.forGym(won.gymId, (tx) => tx.update(gyms).set({ stripeConfig: stored }).where(eq(gyms.id, won.gymId)));
      return result;
    } };
  };
  await checkFor([won.gymId], { provisioner: winning }).run();
  expect(ids(won.apiKey)).toEqual([(await readConfig(won.gymId))!.endpointId]);
});
it('never treats a failed read as a missing endpoint', async () => {
  const gym = await gymWith((gymId, apiKey) => add(apiKey, params(gymId)));
  const failures = [
    Object.assign(new Error('Permission denied'), { type: 'StripePermissionError', statusCode: 403 }),
    Object.assign(new Error('Invalid key'), { type: 'StripeAuthenticationError', statusCode: 401 }),
    Object.assign(new Error('Network unavailable'), { code: 'ECONNRESET' }),
    Object.assign(new Error('Not found'), { statusCode: 404 }),
    Object.assign(new Error('Resource missing'), { code: 'resource_missing', statusCode: 400 }),
  ];
  const logs = capture();
  try {
    for (const failure of failures) {
      const inner = account(gym.apiKey), requests: string[] = [];
      await checkFor([gym.gymId], { provisioner: () => stripeProvisioner({ request: (input) => {
        requests.push(input.method);
        return input.method === 'GET' ? Promise.reject(failure) : inner.request(input);
      } }) }).run();
      expect(requests).toEqual(['GET']);
    }
  } finally { logs.done(); }
  expect(logs.lines.filter((line) => line.event === 'payments.webhook_check_failed')).toHaveLength(failures.length);
  expect(ids(gym.apiKey)).toEqual([gym.config.endpointId]);
  expect(await readConfig(gym.gymId)).toEqual(gym.config);
});
it("reports an endpoint that is not this install's without changing anything", async () => {
  const moved = await gymWith((gymId, apiKey) => add(apiKey, params(gymId, { url: 'https://old-host.invalid/webhooks/stripe', enabled_events: ['charge.refunded'], api_version: '2025-01-01.old' })));
  const untagged = await gymWith((gymId, apiKey) => add(apiKey, params(gymId, { metadata: {} })));
  const logs = capture();
  try { await checkFor([moved.gymId, untagged.gymId]).run(); } finally { logs.done(); }
  expect(logs.lines.map((line) => line.event)).toEqual(['payments.webhook_endpoint_skipped', 'payments.webhook_endpoint_skipped']);
  expect(ids(moved.apiKey)).toEqual([moved.config.endpointId]);
  expect(eventsOf(moved.apiKey, moved.config.endpointId)).toEqual(['charge.refunded']);
  for (const gym of [moved, untagged]) expect(await readConfig(gym.gymId)).toEqual(gym.config);
});
it('skips gyms without Stripe settings and unreadable settings, and survives a failing origin or gym list', async () => {
  const none = uuidv7(), broken = uuidv7(), noOrigin = await gymWith((gymId, apiKey) => add(apiKey, params(gymId, { enabled_events: ['charge.refunded'] })));
  await factory('gyms', none);
  await factory('gyms', broken, { stripeConfig: 'not-encrypted' });
  const logs = capture();
  try {
    await checkFor([none, broken, noOrigin.gymId], { origin: async () => { throw new Error('The gym has no default hostname'); } }).run();
    await checkFor([], { gyms: async () => { throw new Error('database unavailable'); } }).run();
  } finally { logs.done(); }
  expect(logs.lines.map((line) => line.event)).toEqual(['payments.stored_config_unreadable', 'payments.webhook_check_failed', 'payments.webhook_check_failed']);
  expect(eventsOf(noOrigin.apiKey, noOrigin.config.endpointId)).toEqual(['charge.refunded']);
  for (const gymId of [none, broken]) expect(await database.forGym(gymId, (tx) => tx.select().from(auditEvents))).toEqual([]);
});
it('stops between gyms once the server is stopping', async () => {
  const first = await gymWith((gymId, apiKey) => add(apiKey, params(gymId, { enabled_events: ['charge.refunded'] })));
  const second = await gymWith((gymId, apiKey) => add(apiKey, params(gymId, { enabled_events: ['charge.refunded'] })));
  await checkFor([first.gymId, second.gymId], { stopped: () => true }).run();
  expect(eventsOf(first.apiKey, first.config.endpointId)).toEqual(['charge.refunded']);
  expect(eventsOf(second.apiKey, second.config.endpointId)).toEqual(['charge.refunded']);
});
it('deletes the replacement it just created if the settings changed meanwhile, unless that was the saved endpoint', async () => {
  const gym = await gymWith((gymId, apiKey) => add(apiKey, params(gymId, { api_version: '2025-01-01.old' })));
  const changed = encryptSecret(key, { secretClass: 'stripe_config', owner: gym.gymId }, JSON.stringify({ ...gym.config, webhookSecret: 'whsec_saved_meanwhile' }));
  const racing = (apiKey: string): StripeProvisioner => {
    const real = stripeProvisioner(account(apiKey));
    return { ...real, async check(...args) {
      const result = await real.check(...args);
      await database.forGym(gym.gymId, (tx) => tx.update(gyms).set({ stripeConfig: changed }).where(eq(gyms.id, gym.gymId)));
      return result;
    } };
  };
  await checkFor([gym.gymId], { provisioner: racing }).run();
  // The concurrent save wins; the replacement made for the old settings is deleted, and the old endpoint stays.
  expect((await readConfig(gym.gymId))!.webhookSecret).toBe('whsec_saved_meanwhile');
  expect(ids(gym.apiKey)).toEqual([gym.config.endpointId]);
  expect(await database.forGym(gym.gymId, (tx) => tx.select().from(auditEvents))).toEqual([]);
});
it('does not run twice concurrently against the same replacement key', async () => {
  const gym = await gymWith((gymId, apiKey) => add(apiKey, params(gymId, { api_version: '2025-01-01.old' })));
  await Promise.all([checkFor([gym.gymId]).run(), checkFor([gym.gymId]).run()]);
  const saved = (await readConfig(gym.gymId))!;
  // Both passes get the same endpoint from Stripe's idempotency; the one that lost the save must not delete it.
  expect(ids(gym.apiKey)).toEqual([saved.endpointId]);
});
