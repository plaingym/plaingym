// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { withLocale } from '../../core/language.js';
import { FakeWebhookHealthQuery } from '../../core/interfaces/webhook-health.js';
import { createWebhookHealthQuery } from '../billing/webhooks/inbox.js';
import { createHealthService } from './status.js';
import { createStripeHealthProvider } from './stripe.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-10-26T12:00:00Z');
describe('Stripe health', () => {
  it('reads safe inbox aggregates per gym, including failed and pending events', async () => {
    const a = uuidv7(), b = uuidv7(); await factory('gyms', a); await factory('gyms', b);
    await factory('stripeEvents', a, { receivedAt: clock.now(), processedAt: clock.now() });
    await factory('stripeEvents', b, { error: 'private event failure', payload: { private: 'secret' } });
    const provider = createStripeHealthProvider({ webhooks: createWebhookHealthQuery(db.forGym), configured: async () => true });
    const read = (gymId: string) => provider.read({ gymId, roles: ['owner'], clock });
    expect(await read(a)).toMatchObject({ status: 'healthy', details: { pending: 0, failed: 0 } });
    expect(await read(b)).toMatchObject({ status: 'error', details: { pending: 0, failed: 1 } });
    expect(JSON.stringify(await read(b))).not.toMatch(/private|secret/);
    await factory('stripeEvents', a);
    expect(await read(a)).toMatchObject({ status: 'warning', details: { pending: 1 } });
    await expect(provider.read({ gymId: a, roles: ['front_desk'], clock })).rejects.toMatchObject({ code: 'not_found' });
  });
  it('shows a failure from the last 7 days as an error, an older unresolved one as a warning with the replay hint, and a replayed one as healthy', async () => {
    const [fresh, old, replayed, other] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    for (const gymId of [fresh, old, replayed, other]) await factory('gyms', gymId);
    const daysAgo = (days: number) => new Date(clock.now().getTime() - days * 86_400_000);
    await factory('stripeEvents', fresh, { receivedAt: daysAgo(1), error: 'handler_failed' });
    await factory('stripeEvents', old, { receivedAt: daysAgo(8), error: 'handler_failed' });
    await factory('stripeEvents', old, { receivedAt: daysAgo(9), processedAt: daysAgo(9) });
    // A replay that succeeds clears the failure, whatever the event's age.
    await factory('stripeEvents', replayed, { receivedAt: daysAgo(8), processedAt: daysAgo(2), error: null });
    // Another gym's fresh failure changes nothing here.
    await factory('stripeEvents', other, { receivedAt: daysAgo(1), error: 'handler_failed' });
    const provider = createStripeHealthProvider({ webhooks: createWebhookHealthQuery(db.forGym, clock), configured: async () => true });
    const read = (gymId: string) => provider.read({ gymId, roles: ['owner'], clock });
    expect(await read(fresh)).toMatchObject({ status: 'error', details: { failed: 1 }, message: expect.stringContaining('1 Stripe webhook event failed to process in the last 7 days') });
    const warning = await read(old);
    expect(warning).toMatchObject({ status: 'warning', details: { failed: 1 } });
    expect(warning.message).toContain('1 Stripe webhook event last failed to process more than 7 days ago');
    expect(warning.message).toContain('replay');
    expect(await read(replayed)).toMatchObject({ status: 'healthy', details: { failed: 0, pending: 0 } });
    // The same failure turns into the older kind once 7 days have passed since it was received.
    const later = new TestClock('2026-11-03T12:00:00Z');
    const aged = createStripeHealthProvider({ webhooks: createWebhookHealthQuery(db.forGym, later), configured: async () => true });
    expect(await aged.read({ gymId: fresh, roles: ['owner'], clock: later })).toMatchObject({ status: 'warning' });
  });
  it('counts an old event by when it last failed, so a recent failure on replay is an error', async () => {
    const [refailed, stale] = [uuidv7(), uuidv7()];
    for (const gymId of [refailed, stale]) await factory('gyms', gymId);
    const daysAgo = (days: number) => new Date(clock.now().getTime() - days * 86_400_000);
    await factory('stripeEvents', refailed, { receivedAt: daysAgo(30), error: 'handler_failed', failedAt: daysAgo(1) });
    await factory('stripeEvents', stale, { receivedAt: daysAgo(30), error: 'handler_failed', failedAt: daysAgo(9) });
    const provider = createStripeHealthProvider({ webhooks: createWebhookHealthQuery(db.forGym, clock), configured: async () => true });
    const read = (gymId: string) => provider.read({ gymId, roles: ['owner'], clock });
    expect(await read(refailed)).toMatchObject({ status: 'error', details: { failed: 1 }, message: expect.stringContaining('1 Stripe webhook event failed to process in the last 7 days') });
    const warning = await read(stale);
    expect(warning).toMatchObject({ status: 'warning', details: { failed: 1 } });
    expect(warning.message).toContain('1 Stripe webhook event last failed to process more than 7 days ago');
  });
  it('distinguishes unconfigured Stripe, no traffic, and provider failure', async () => {
    const gymId = uuidv7(); await factory('gyms', gymId);
    for (const configured of [false, true]) {
      const provider = createStripeHealthProvider({ webhooks: createWebhookHealthQuery(db.forGym), configured: async () => configured });
      const tile = await provider.read({ gymId, roles: ['admin'], clock });
      expect(tile).toHaveProperty('status', configured ? 'healthy' : 'not_configured');
      if (configured) {
        expect(tile).toMatchObject({ details: { lastReceivedAt: null, pending: 0, failed: 0 } });
        expect(tile.message).toContain('No webhook has arrived yet');
      }
    }
    const provider = createStripeHealthProvider({ webhooks: createWebhookHealthQuery(db.forGym), configured: async () => { throw new Error('private key'); } });
    const response = await createHealthService([provider]).get({ gymId, roles: ['owner'], clock });
    expect(response.data.tiles.find(tile => tile.id === 'stripe_webhooks')).toMatchObject({ status: 'unavailable', details: null });
    expect(JSON.stringify(response)).not.toContain('private key');
  });
  it('warns when no webhook has arrived a day after the first charge attempt, until an event arrives', async () => {
    const gymId = uuidv7();
    const hoursAgo = (hours: number) => new Date(clock.now().getTime() - hours * 3_600_000).toISOString();
    const read = (events: ConstructorParameters<typeof FakeWebhookHealthQuery>[0], firstChargeAttemptAt?: string | null) =>
      createStripeHealthProvider({
        webhooks: new FakeWebhookHealthQuery(events, clock, firstChargeAttemptAt === undefined ? {} : { firstChargeAttemptAt }),
        configured: async () => true,
      }).read({ gymId, roles: ['owner'], clock });

    const noAttempt = await read([]);
    expect(noAttempt).toMatchObject({ status: 'healthy' });
    expect(noAttempt.message).toContain('No webhook has arrived yet');

    const recentAttempt = await read([], hoursAgo(23));
    expect(recentAttempt).toMatchObject({ status: 'healthy' });
    expect(recentAttempt.message).toContain('No webhook has arrived yet');

    const silent = await read([], hoursAgo(25));
    expect(silent).toMatchObject({
      status: 'warning',
      message: 'Stripe charges have been attempted for more than a day, but no Stripe webhook has arrived. Check in Stripe that this install\'s webhook endpoint (/webhooks/stripe) is enabled and points here.',
    });

    const received = await read([{ gymId, receivedAt: hoursAgo(1), processedAt: hoursAgo(1), failed: false }], hoursAgo(25));
    expect(received).toMatchObject({ status: 'healthy', message: 'Stripe webhooks are processing normally.' });
  });
  it('asks silenceCheck, with the gym of the read, before warning that no webhook has arrived', async () => {
    const gymId = uuidv7();
    const hoursAgo = (hours: number) => new Date(clock.now().getTime() - hours * 3_600_000).toISOString();
    const read = (silenceCheck?: (gymId: string) => Promise<boolean>) => createStripeHealthProvider({
      webhooks: new FakeWebhookHealthQuery([], clock, { firstChargeAttemptAt: hoursAgo(25) }),
      configured: async () => true, silenceCheck,
    }).read({ gymId, roles: ['owner'], clock });

    const off = vi.fn(async () => false);
    const quiet = await read(off);
    expect(quiet).toMatchObject({ status: 'healthy' });
    expect(quiet.message).toContain('No webhook has arrived yet');
    expect(off.mock.calls).toEqual([[gymId]]);

    const on = vi.fn(async () => true);
    for (const tile of [await read(on), await read()]) {
      expect(tile).toMatchObject({ status: 'warning', message: expect.stringContaining('no Stripe webhook has arrived') });
    }
    expect(on.mock.calls).toEqual([[gymId]]);
  });
  it('still reports a failed event when silenceCheck turns the silence warning off', async () => {
    const gymId = uuidv7();
    const hoursAgo = (hours: number) => new Date(clock.now().getTime() - hours * 3_600_000).toISOString();
    const tile = await createStripeHealthProvider({
      webhooks: new FakeWebhookHealthQuery([{ gymId, receivedAt: hoursAgo(1), processedAt: null, failed: true }], clock,
        { firstChargeAttemptAt: hoursAgo(25) }),
      configured: async () => true, silenceCheck: async () => false,
    }).read({ gymId, roles: ['owner'], clock });
    expect(tile).toMatchObject({ status: 'error', details: { failed: 1 },
      message: expect.stringContaining('1 Stripe webhook event failed to process') });
  });
  it('counts failures in the reader\'s language, with a form for one and for many, and shares no read between languages', async () => {
    const [one, many] = [uuidv7(), uuidv7()];
    const failures = (gymId: string, total: number) => Array.from({ length: total },
      () => ({ gymId, receivedAt: clock.now().toISOString(), processedAt: null, failed: true }));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const provider = createStripeHealthProvider({
      webhooks: new FakeWebhookHealthQuery([...failures(one, 1), ...failures(many, 1200)], clock),
      configured: async () => { await held; return true; },
    });
    const service = createHealthService([provider]);
    const read = async (gymId: string, language: string, formattingLocale: string) => withLocale({ language, formattingLocale }, async () =>
      (await service.get({ gymId, roles: ['owner'], clock })).data.tiles.find((tile) => tile.id === 'stripe_webhooks')!.message);
    // The two reads of one gym are in flight together.
    const reads = Promise.all([read(one, 'en', 'en'), read(one, 'pt-BR', 'pt-BR'), read(many, 'pt-BR', 'pt-BR')]);
    release();
    const [english, portuguese, grouped] = await reads;
    expect(english).toContain('1 Stripe webhook event failed to process in the last 7 days');
    expect(portuguese).toContain('1 evento de webhook do Stripe não foi processado');
    expect(grouped).toContain('1.200 eventos de webhook do Stripe não foram processados');
  });
  it.each([['en', 'If the Stripe key was the cause, saving it again in Settings → Integrations → Payments also retries'],
    ['pt-BR', 'Se a causa foi a chave do Stripe, salvá-la de novo em Configurações → Integrações → Pagamentos também reprocessa']])(
  'says that saving the Stripe key again also retries failed events (%s)', async (language, text) => {
    for (const failure of ['recentFailedCount', 'failedCount'] as const) for (const total of [1, 2]) {
      const webhooks = { get: async () => ({ lastReceivedAt: null, lastProcessedAt: null, pendingCount: 0, failedCount: total,
        recentFailedCount: failure === 'recentFailedCount' ? total : 0, firstChargeAttemptAt: null }) };
      const tile = await withLocale({ language, formattingLocale: language }, () =>
        createStripeHealthProvider({ webhooks, configured: async () => true }).read({ gymId: uuidv7(), roles: ['owner'], clock }));
      expect(tile.message).toContain(text);
      expect(tile.message).toContain(language === 'en' ? 'replay command' : 'comando de reprocessamento');
    }
  });
  it('does not ask silenceCheck when there is no silence to warn about', async () => {
    const gymId = uuidv7();
    const hoursAgo = (hours: number) => new Date(clock.now().getTime() - hours * 3_600_000).toISOString();
    const silenceCheck = vi.fn(async () => true);
    for (const [events, firstChargeAttemptAt] of [
      [[], null],
      [[], hoursAgo(23)],
      [[{ gymId, receivedAt: hoursAgo(1), processedAt: hoursAgo(1), failed: false }], hoursAgo(25)],
    ] as const) {
      const tile = await createStripeHealthProvider({
        webhooks: new FakeWebhookHealthQuery(events, clock, { firstChargeAttemptAt }),
        configured: async () => true, silenceCheck,
      }).read({ gymId, roles: ['owner'], clock });
      expect(tile).toMatchObject({ status: 'healthy' });
    }
    expect(silenceCheck).not.toHaveBeenCalled();
  });
  describe('a gym whose events stopped', () => {
    const hoursAgo = (hours: number) => new Date(clock.now().getTime() - hours * 3_600_000);
    /** A gym with one processed event and its charge attempts, each given as hours ago. */
    async function gym(event: number, attempts: readonly number[], savedHoursAgo?: number) {
      const gymId = uuidv7(); await factory('gyms', gymId);
      await factory('stripeEvents', gymId, { receivedAt: hoursAgo(event), processedAt: hoursAgo(event) });
      for (const [index, at] of attempts.entries())
        await factory('paymentAttempts', gymId, { paymentIntentId: `pi_${gymId}_${index}`, createdAt: hoursAgo(at) });
      if (savedHoursAgo !== undefined) await factory('auditEvents', gymId, { action: 'integrations.stripe_saved', targetType: 'gym', targetId: gymId, occurredAt: hoursAgo(savedHoursAgo) });
      return gymId;
    }
    const read = (gymId: string, silenceCheck?: () => Promise<boolean>) => createStripeHealthProvider({
      webhooks: createWebhookHealthQuery(db.forGym, clock), configured: async () => true, scope: db.forGym, silenceCheck,
    }).read({ gymId, roles: ['owner'], clock });

    it('warns when older events exist but none since a charge more than a day ago', async () => {
      const tile = await read(await gym(24 * 10, [24 * 10 + 1, 25]));
      expect(tile).toMatchObject({ status: 'warning', message: expect.stringContaining('no Stripe webhook has arrived since') });
      expect(tile.message).toContain('Saving the Stripe key again');
    });
    it('still warns when the gym keeps charging every day', async () => {
      expect(await read(await gym(24 * 3, [24 * 3 + 1, 49, 25, 1]))).toMatchObject({ status: 'warning' });
    });
    it('stays healthy while an idle gym has charged nothing since its last event, or only within the last day', async () => {
      for (const attempts of [[24 * 10 + 1], [24 * 10 + 1, 23], []]) expect(await read(await gym(24 * 10, attempts))).toMatchObject({ status: 'healthy' });
    });
    it('counts only charges made since the latest key save', async () => {
      expect(await read(await gym(24 * 10, [48], 30))).toMatchObject({ status: 'healthy' });
      expect(await read(await gym(24 * 10, [48, 26], 30))).toMatchObject({ status: 'warning' });
    });
    it('never counts another gym\'s charges, and lets silenceCheck turn the warning off', async () => {
      const quiet = await gym(24 * 10, []), silent = await gym(24 * 10, [25]);
      expect(await read(quiet)).toMatchObject({ status: 'healthy' });
      expect(await read(silent, async () => false)).toMatchObject({ status: 'healthy', message: 'Stripe webhooks are processing normally.' });
    });
  });
  describe('the endpoint\'s state in Stripe', () => {
    const gymId = uuidv7(), received = { gymId, receivedAt: clock.now().toISOString(), processedAt: clock.now().toISOString(), failed: false };
    const read = (endpointDisabled: (gymId: string) => Promise<boolean>, events = [received]) => createStripeHealthProvider({
      webhooks: new FakeWebhookHealthQuery(events, clock), configured: async () => true, endpointDisabled, endpointReadMs: 50,
    }).read({ gymId, roles: ['owner'], clock });

    it.each([['en', 'disabled in Stripe', 'save the Stripe key again in Settings → Integrations → Payments'],
      ['pt-BR', 'desativado no Stripe', 'salve a chave do Stripe de novo em Configurações → Integrações → Pagamentos']])(
      'says the endpoint is disabled and how to repair it, before any failed event (%s)', async (language, problem, repair) => {
        const asked = vi.fn(async () => true);
        for (const events of [[received], [{ ...received, processedAt: null as never, failed: true }]]) {
          const tile = await withLocale({ language, formattingLocale: language }, () => read(asked, events));
          expect(tile).toMatchObject({ status: 'error', message: expect.stringContaining(problem) });
          expect(tile.message).toContain(repair);
        }
        expect(asked.mock.calls).toEqual([[gymId], [gymId]]);
      });
    it('reads as before when the endpoint is enabled, or when Stripe fails or is slow to answer', async () => {
      for (const answer of [async () => false, async () => { throw new Error('rk_test_private'); }, () => new Promise<boolean>(() => {})]) {
        const tile = await read(answer);
        expect(tile).toMatchObject({ status: 'healthy', message: 'Stripe webhooks are processing normally.' });
      }
    });
    it('does not ask Stripe for a gym without a key', async () => {
      const endpointDisabled = vi.fn(async () => true);
      expect(await createStripeHealthProvider({ webhooks: new FakeWebhookHealthQuery([], clock), configured: async () => false, endpointDisabled })
        .read({ gymId, roles: ['owner'], clock })).toMatchObject({ status: 'not_configured' });
      expect(endpointDisabled).not.toHaveBeenCalled();
    });
  });
  it('counts only unprocessed failures when computing status and failed counts', async () => {
    const gymId = uuidv7();
    const twoDaysAgo = new Date(clock.now().getTime() - 2 * 86_400_000).toISOString();
    const read = (processedAt: string | null) => createStripeHealthProvider({
      webhooks: new FakeWebhookHealthQuery([
        { gymId, receivedAt: twoDaysAgo, processedAt, failed: true, failedAt: twoDaysAgo },
      ], clock),
      configured: async () => true,
    }).read({ gymId, roles: ['owner'], clock });

    expect(await read(twoDaysAgo)).toMatchObject({ status: 'healthy', details: { failed: 0 } });
    expect(await read(null)).toMatchObject({ status: 'error', details: { failed: 1 } });
  });
});
