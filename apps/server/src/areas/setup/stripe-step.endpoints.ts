// SPDX-License-Identifier: AGPL-3.0-only
import { isDeepStrictEqual } from 'node:util';
import { eq } from 'drizzle-orm';
import { forGym, gyms, writeAudit } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { clock as systemClock } from '../../core/clock.js';
import { logError, logInfo } from '../../core/log.js';
import { encryptSecret } from '../../core/secrets.js';
import { provisionerFor, readStripeConfig, type StripeConfig, type StripeProvisioner } from './stripe-step.js';
import { createMissedEvents, missedDates, unfinishedRead } from './stripe-step.missed.js';

/**
 * Keeps each gym's stored webhook endpoint in line with this release: the subscribed events, and the pinned API version.
 * Stripe cannot change an endpoint's API version, so a different version replaces the endpoint and stores its new
 * signing secret. An endpoint deleted in the Stripe dashboard is recreated the same way, since the key is saved only in setup or Settings. An endpoint Stripe disabled is enabled again, with the time stored for Health's silence check, or replaced when Stripe refuses. What Stripe sent while a deleted or disabled endpoint was off is then read back (`stripe-step.missed.ts`). Stripe being unreachable is logged and retried at the next start or Stripe settings save.
 */
export function createStripeEndpointCheck(options: { key: Buffer; gyms: () => Promise<readonly { gymId: string }[]>;
  origin: (gymId: string) => Promise<string>; clock?: Clock; scope?: typeof forGym; provisioner?: (key: string) => StripeProvisioner;
  stopped?: () => boolean;
  /** A local test install (`LOCAL_TEST_MODE`): the check talks to Stripe with test-mode keys only, so a stored live key is skipped and logged. */
  testOnly?: boolean }) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock, missed = createMissedEvents({ key: options.key, scope, clock });
  const stored = (gymId: string) => scope(gymId, async (tx) => (await tx.select({ config: gyms.stripeConfig }).from(gyms).where(eq(gyms.id, gymId)))[0]?.config ?? null);

  /**
   * Saves the endpoint's changed settings and audits the change; false, saving nothing, when they changed since they were
   * read. The missed events don't count as a change: this check notes them, and a read back moves them on, meanwhile.
   */
  async function save(gymId: string, config: StripeConfig, next: Partial<StripeConfig>, action: 'replaced' | 'recreated' | 'reenabled'): Promise<boolean> {
    return scope(gymId, async (tx) => {
      const [gym] = await tx.select({ config: gyms.stripeConfig }).from(gyms).where(eq(gyms.id, gymId)).for('no key update');
      const current = readStripeConfig(options.key, gym?.config ?? null, gymId);
      if (!current || !isDeepStrictEqual({ ...current, missed: undefined }, { ...config, missed: undefined })) return false;
      const saved = { ...current, ...next };
      await tx.update(gyms).set({
        stripeConfig: encryptSecret(options.key, { secretClass: 'stripe_config', owner: gymId }, JSON.stringify(saved)), updatedAt: clock.now(),
      }).where(eq(gyms.id, gymId));
      await writeAudit(tx, { gymId, actorKind: 'system', action: 'payments.webhook_endpoint_' + action, targetType: 'gym', targetId: gymId,
        before: { endpointId: config.endpointId }, after: { endpointId: saved.endpointId }, occurredAt: clock.now() });
      return true;
    });
  }

  async function replace(gymId: string, origin: string, config: StripeConfig, provisioner: StripeProvisioner,
    next: { endpointId: string; webhookSecret: string }, action: 'replaced' | 'recreated', saved: () => Promise<void>): Promise<void> {
    if (await save(gymId, config, next, action)) {
      // Also when `saved` fails: later checks find the new endpoint current and would leave the old one on.
      try { await saved(); }
      finally {
        const retired = await provisioner.retire(gymId, origin, next.endpointId);
        for (const failure of retired.failures) logError('payments.webhook_endpoint_retire_failed', { gymId }, failure);
      }
      return;
    }
    // The settings changed while Stripe was called. Delete the new endpoint unless the concurrent writer saved this same one.
    const current = readStripeConfig(options.key, await stored(gymId), gymId);
    if (current?.endpointId !== next.endpointId) await provisioner.remove(gymId, origin, next.endpointId);
  }

  async function checkGym(gymId: string): Promise<string> {
    const config = readStripeConfig(options.key, await stored(gymId), gymId);
    if (!config) return 'none';
    const origin = await options.origin(gymId), provisioner = provisionerFor(options.provisioner, config.apiKey, config.mode, options.testOnly === true);
    // Noted before the repair, so one cut short after Stripe made it is still read back from the next start.
    let read = unfinishedRead(config) !== null;
    const result = await provisioner.check(gymId, origin, { endpointId: config.endpointId, webhookSecret: config.webhookSecret },
      async () => { await missed.note(gymId, config.endpointId); read = true; });
    const queueRead = async () => { if (read) await missed.queue(gymId); };
    if (result.status === 'replaced' || result.status === 'recreated')
      await replace(gymId, origin, config, provisioner, result.registration, result.status, queueRead);
    else if (result.status !== 'skipped') {
      // Charges made while it was off never sent their events here, so Health counts only those from now on. Settings changed
      // meanwhile keep their own save's time.
      if (result.status === 'reenabled') await save(gymId, config, { enabledAt: clock.now().toISOString() }, 'reenabled');
      await queueRead();
    }
    return result.status;
  }

  return {
    /** One pass over every gym with Stripe settings. Never throws: each gym's failure is logged and the pass continues. */
    async run(): Promise<void> {
      let list: readonly { gymId: string }[];
      try { list = await options.gyms(); } catch (error) { logError('payments.webhook_check_failed', {}, error); return; }
      for (const { gymId } of list) {
        if (options.stopped?.()) return;
        try {
          const status = await checkGym(gymId);
          if (status !== 'none' && status !== 'current') logInfo('payments.webhook_endpoint_' + status, { gymId });
        } catch (error) { logError('payments.webhook_check_failed', { gymId }, error); }
      }
    },
  };
}
/**
 * Reads from Stripe whether a gym's stored endpoint is disabled, for the Health page. False without stored Stripe settings; a failed read is raised.
 * From the stored settings alone, its `enabledAt` reads when the startup check last enabled that endpoint again, or null, and
 * its `missed` the dates whose events staff must check in Stripe, or null, with the gym's timezone.
 */
export function createStripeEndpointDisabled(options: { key: Buffer; origin: (gymId: string) => Promise<string>; scope?: typeof forGym;
  provisioner?: (key: string) => StripeProvisioner; testOnly?: boolean }) {
  const scope = options.scope ?? forGym;
  const row = async (gymId: string) =>
    (await scope(gymId, tx => tx.select({ config: gyms.stripeConfig, timezone: gyms.timezone }).from(gyms).where(eq(gyms.id, gymId))))[0];
  const read = async (gymId: string) => readStripeConfig(options.key, (await row(gymId))?.config ?? null, gymId);
  async function disabled(gymId: string): Promise<boolean> {
    const config = await read(gymId);
    if (!config) return false;
    return provisionerFor(options.provisioner, config.apiKey, config.mode, options.testOnly === true)
      .disabled(gymId, await options.origin(gymId), config.endpointId);
  }
  return Object.assign(disabled, {
    async enabledAt(gymId: string): Promise<Date | null> {
      const at = new Date((await read(gymId))?.enabledAt ?? Number.NaN);
      return Number.isNaN(at.getTime()) ? null : at;
    },
    async missed(gymId: string, now: Date) {
      const gym = await row(gymId), dates = missedDates(readStripeConfig(options.key, gym?.config ?? null, gymId), now);
      return dates && { ...dates, timezone: gym!.timezone };
    },
  });
}
