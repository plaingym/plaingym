// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from 'drizzle-orm';
import { forGym, gyms, revisionGuard, assertRevised, writeAudit } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { restrictedKeyPattern, type SetupStripeRequest } from '@plaingym/shared/contracts';
import type { MutationContext } from '../../core/interfaces/common.js';
import { clock as systemClock } from '../../core/clock.js';
import { encryptSecret, decryptSecret } from '../../core/secrets.js';
import { logError, logInfo } from '../../core/log.js';
import { withJobTransaction } from '../../infra/jobs/index.js';
import { StripePayments, stripeTransport } from '../../infra/payments/stripe.js';
import { StripePermissionError, stripeProvisioner } from '../../infra/payments/setup.js';
import type { PaymentTransport } from '../../infra/payments/transport.js';
import { recordStripeSave } from '../billing/stripe-writes.js';
import type { PaymentsResolver } from '../billing/webhooks/inbox.js';
import { configuredWebhookInbox } from '../billing/webhooks/inbox.jobs.js';
import { pauseRestoredBillingForStripe } from '../settings/go-live.restore.js';
import { importedOnly, readsStripeReference, savedStripeMode, stripeReference } from '../settings/integrations.query.js';
import { setupError } from './setup.language.js';
import { createMissedEvents, keptMissed, missedSinceDisconnect, queueMissed, returningDisconnect, type StripeMissedEvents, type StripeMissedEventStore } from './stripe-step.missed.js';

export interface StripeConfig { apiKey: string; endpointId: string; webhookSecret: string; mode: 'test' | 'live';
  /** When the startup check last enabled this endpoint again after Stripe had disabled it (ISO). A key save drops it. */
  enabledAt?: string;
  /** What Stripe sent while the endpoint was off or the account disconnected, to be read back. A key save for the same account and mode keeps it. */
  missed?: StripeMissedEvents }
export type StripeProvisioner = ReturnType<typeof stripeProvisioner>;
/** A test's fake provisioner for a key; it's told `testOnly`, so it can refuse a live key as the real transport does. */
export type StripeProvisionerFactory = (key: string, testOnly: boolean) => StripeProvisioner;
/**
 * The provisioner for one Stripe key: tests supply fakes, production talks to Stripe (test-mode keys only with `testOnly`;
 * `retireStale` leaves it off to remove a previous live key's endpoint).
 */
export function provisionerFor(factory: StripeProvisionerFactory | undefined, apiKey: string, mode: 'test' | 'live', testOnly = false): StripeProvisioner {
  return factory?.(apiKey, testOnly) ?? stripeProvisioner(stripeTransport(apiKey, { testOnly }), mode);
}
/** What refuses a live key: a sandbox, and a local test install (`LOCAL_TEST_MODE`). */
export interface LiveKeyRefusal { demoMode?: boolean | undefined; testInstall?: boolean | undefined }
/** A gym's stored Stripe settings, or null when none are saved or they cannot be read. */
export function readStripeConfig(key: Buffer, encrypted: string | null, gymId: string): StripeConfig | null {
  if (!encrypted) return null;
  try {
    const config = JSON.parse(decryptSecret(key, { secretClass: 'stripe_config', owner: gymId }, encrypted)) as StripeConfig;
    if (!['test', 'live'].includes(config.mode) || typeof config.apiKey !== 'string' || typeof config.endpointId !== 'string' || typeof config.webhookSecret !== 'string') throw new Error('Invalid Stripe configuration');
    return config;
  } catch (error) { logError('payments.stored_config_unreadable', { gymId }, error); return null; }
}
/**
 * The mode a restricted key belongs to, or a 400 for anything but a restricted key. A sandbox and a local test install
 * accept test mode only; the test install's refusal says `test_install`, so no real payment can be taken from it.
 */
export function restrictedKeyMode(restrictedKey: string, refuse: LiveKeyRefusal = {}): 'test' | 'live' {
  if (!restrictedKeyPattern.test(restrictedKey)) throw new AppError('invalid_request', setupError('setup/errors:stripeKeyRequired'));
  const mode = restrictedKey.startsWith('rk_test_') ? 'test' : 'live';
  if (mode === 'live' && refuse.demoMode) throw new AppError('invalid_request', setupError('setup/errors:stripeDemoTestKey'));
  if (mode === 'live' && refuse.testInstall)
    throw new AppError('invalid_request', setupError('setup/errors:stripeTestInstall'), { restrictedKey: ['test_install'] });
  return mode;
}
/**
 * The Stripe key lifecycle shared by setup step 6 and Settings → Payments: `connect` probes a new restricted key's
 * permissions and registers (or reuses) the gym's webhook endpoint, all outside any transaction; the caller saves the
 * result, then calls `retireStale`.
 */
export function createStripeConnection(options: { provisioner?: StripeProvisionerFactory | undefined; missed: Pick<StripeMissedEventStore, 'note'> } & LiveKeyRefusal) {
  // A local test install connects test-mode keys only: its transport refuses any other, whatever the caller checked. The one
  // exception is `retireStale` removing a previous live key's endpoint (a read and a delete, never a charge).
  const testOnly = options.testInstall === true;
  return {
    /**
     * `checked` runs after the permission probe and before any endpoint is registered (Settings checks the account there);
     * it answers whether the key read an object of the app's own, which proves the account. In the result, `sameAccount` says
     * whether the key is for the previous key's account. Only then does a repaired endpoint have events to read back: they
     * are noted in the stored settings before the repair, and the save takes them over (`keptMissed`).
     */
    async connect(gymId: string, origin: string, revision: number, restrictedKey: string, previous: StripeConfig | null,
      checked?: () => Promise<boolean>): Promise<{ config: StripeConfig; reused: boolean; sameAccount: boolean }> {
      const mode = restrictedKeyMode(restrictedKey, options);
      const provisioner = provisionerFor(options.provisioner, restrictedKey, mode, testOnly);
      await provisioner.validate();
      let sameAccount = await checked?.() === true || previous?.apiKey === restrictedKey;
      // The signing secret exists only at creation, so a stored endpoint the new key can still see is kept (and its events
      // brought up to date); otherwise a new one is created. Nothing is deleted until the new settings are saved.
      const endpoint = await provisioner.register(gymId, origin, revision,
        previous ? { endpointId: previous.endpointId, webhookSecret: previous.webhookSecret } : undefined, async (found) => {
          // A key that shows the stored endpoint is for the account it's in.
          sameAccount ||= found;
          if (sameAccount && previous?.mode === mode) await options.missed.note(gymId, previous.endpointId);
        });
      return { config: { apiKey: restrictedKey, mode, endpointId: endpoint.endpointId, webhookSecret: endpoint.webhookSecret }, reused: endpoint.reused, sameAccount };
    },
    /** After the new settings are saved: delete this gym's other endpoints, then the old one if the key moved to another account. Failures are logged, never raised. */
    async retireStale(gymId: string, origin: string, previous: StripeConfig | null, config: StripeConfig | null, kept: boolean): Promise<void> {
      if (config) {
        try {
          const retired = await provisionerFor(options.provisioner, config.apiKey, config.mode, testOnly).retire(gymId, origin, config.endpointId);
          if (retired.deleted.length) logInfo('payments.webhook_endpoints_retired', { gymId, count: retired.deleted.length });
          for (const failure of retired.failures) logError('payments.webhook_endpoint_retire_failed', { gymId }, failure);
        } catch (error) { logError('payments.webhook_endpoint_retire_failed', { gymId }, error); }
      }
      if (previous && !kept) {
        try {
          // The previous key may belong to another account, or no longer be accepted. A test install still removes a
          // previous live key's endpoint (only a read and a delete, never a charge), so it doesn't stay registered at Stripe.
          if (await provisionerFor(options.provisioner, previous.apiKey, previous.mode).remove(gymId, origin, previous.endpointId))
            logInfo('payments.webhook_endpoints_retired', { gymId, count: 1 });
        } catch (error) { logError('payments.webhook_endpoint_remove_failed', { gymId }, error); }
      }
    },
  };
}
/**
 * Stripe's answer to a key change as a safe error, for setup and Settings → Payments: an `AppError` is kept, a missing
 * permission names its resource, and anything else is `unavailable`, logged as `event` without Stripe's message.
 */
export function stripeFailure(gymId: string, error: unknown, event: string): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof StripePermissionError)
    return new AppError('invalid_request', setupError('setup/errors:stripePermission', { resource: error.resource }), { restrictedKey: ['missing_permission'] });
  logError(event, { gymId }, error);
  return new AppError('unavailable', setupError('setup/errors:stripeUnavailable'));
}
export function createStripeStep(options: { key: Buffer; origin: string; clock?: Clock; scope?: typeof forGym;
  /** A sandbox, and a local test install (refused as `test_install`), accept test-mode keys only. */
  demoMode?: boolean; testInstall?: boolean; provisioner?: StripeProvisionerFactory;
  /** The transport that reads the gym's Stripe references with a new key: tests supply fakes, production talks to Stripe. */
  transport?: (key: string) => PaymentTransport }) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  const refuse = { demoMode: options.demoMode, testInstall: options.testInstall };
  const transportFor = options.transport ?? ((apiKey: string) => stripeTransport(apiKey, { testOnly: options.testInstall === true }));
  const connection = createStripeConnection({ provisioner: options.provisioner, missed: createMissedEvents({ key: options.key, scope, clock }), ...refuse });
  async function current(context: MutationContext, revision: number, references: boolean) {
    return scope(context.gymId, async (tx) => {
      const [gym] = await tx.select().from(gyms).where(eq(gyms.id, context.gymId));
      const state = gym?.settings as { setup?: { completed?: boolean; ownerId?: string; completedSteps?: number[] } } | undefined;
      if (!gym || !state?.setup || state.setup.completed || context.actor.kind !== 'user' || state.setup.ownerId !== context.actor.userId)
        throw new AppError('not_found', setupError('setup/errors:setupNotFound'));
      assertRevised(gym.revision === revision ? [gym] : []);
      if (!state.setup.completedSteps?.includes(5)) throw new AppError('conflict', setupError('setup/errors:precedingStep'));
      return { gym, reference: references ? await stripeReference(tx, context.gymId) : null,
        saved: references ? await savedStripeMode(tx, context.gymId) : null };
    });
  }
  return {
    /**
     * Saves or skips the gym's Stripe key. While the gym holds Stripe customers, cards or card payments (a restore can
     * bring them into an unfinished wizard), a key is held to the same rules as Settings → Payments: one in the other mode
     * is refused, and a same-mode key must read one of them. With no key stored (after a skip, or settings that can't
     * be read), the latest saved key's mode is the one compared while the app's own references exist (customers it
     * linked, attempts, card payments or cards saved through Stripe), not for imported IDs and cards alone. Setup offers
     * no switch from test to live; the owner makes it later in Settings → Payments.
     */
    async configure(context: MutationContext, input: SetupStripeRequest) {
      const { gym: before, reference, saved: savedMode } = await current(context, input.revision, input.choice === 'configure');
      const previous = readStripeConfig(options.key, before.stripeConfig, context.gymId);
      let config: StripeConfig | null = null, reused = false, sameAccount = false, checked: typeof reference = null, returning: string | null = null;
      if (input.choice === 'configure') {
        const mode = restrictedKeyMode(input.restrictedKey, refuse);
        const locked = previous?.mode ?? (reference?.own ? savedMode : null);
        if (reference && locked && locked !== mode)
          throw new AppError('invalid_request', setupError('setup/errors:stripeModeLocked_' + locked), { restrictedKey: ['mode_locked'] });
        checked = reference && !importedOnly(previous, reference) ? reference : null;
        try {
          // After the permission probe, so a key missing a permission is told which one; before any endpoint is registered.
          ({ config, reused, sameAccount } = await connection.connect(context.gymId, options.origin, input.revision, input.restrictedKey, previous, async () => {
            if (checked && !await readsStripeReference(transportFor(input.restrictedKey), checked))
              throw new AppError('invalid_request', setupError('setup/errors:stripeAccountLocked'), { restrictedKey: ['account_locked'] });
            if (before.stripeConfig === null) returning = await returningDisconnect(scope, context.gymId, mode,
              path => readsStripeReference(transportFor(input.restrictedKey), { paths: [path] }));
            return checked?.own === true;
          }));
        } catch (error) { throw stripeFailure(context.gymId, error, 'setup.stripe_key_failed'); }
      }
      // Registration is idempotent. A failed CAS leaves an unreferenced endpoint, never active credentials; the next
      // successful save deletes it with the gym's other stale endpoints.
      const saved = await withJobTransaction(scope, context.gymId, async (transaction) => {
        const { tx } = transaction;
        const [gym] = await tx.select().from(gyms).where(eq(gyms.id, context.gymId)).for('update');
        const state = gym?.settings as { setup?: { completed?: boolean; ownerId?: string; completedSteps?: number[] } } | undefined;
        if (!gym || state?.setup?.completed || context.actor.kind !== 'user' || state?.setup?.ownerId !== context.actor.userId)
          throw new AppError('not_found', setupError('setup/errors:setupNotFound'));
        const guard = revisionGuard(gyms.revision, input.revision);
        assertRevised(gym.revision === input.revision ? [gym] : []);
        // The mode stored when this save locked the gym row: the billing write guard counts a change or removal of it.
        const was = readStripeConfig(options.key, gym.stripeConfig, context.gymId);
        if (config && !checked) {
          // A card or payment recorded while Stripe was called would need the account check, which ran without one.
          const now = await stripeReference(tx, context.gymId);
          if (now !== null && !importedOnly(was, now)) throw new AppError('conflict', setupError('setup/errors:stripeCustomersRecorded'));
        }
        if (config) config = { ...config, ...keptMissed(was, config, sameAccount),
          ...(gym.stripeConfig === null ? await missedSinceDisconnect(tx, context.gymId, returning, clock.now()) : {}) };
        const paused = config && await pauseRestoredBillingForStripe(tx, context, gym.billingEnabled, clock.now(), config.mode);
        const updated = assertRevised(await tx.update(gyms).set({
          ...(paused ? { billingEnabled: false } : {}),
          stripeConfig: config ? encryptSecret(options.key, { secretClass: 'stripe_config', owner: context.gymId }, JSON.stringify(config)) : null,
          settings: { ...gym.settings as object, setup: { ...state.setup,
            completedSteps: [...new Set([...(state.setup.completedSteps ?? []), 6])].sort((a, b) => a - b) } },
          revision: guard.next, updatedAt: clock.now(),
        }).where(and(eq(gyms.id, context.gymId), guard.matches)).returning());
        const audit = await writeAudit(tx, { gymId: context.gymId, actorKind: 'user', actorUserId: context.actor.userId,
          action: 'setup.stripe_configured', targetType: 'gym', targetId: context.gymId, before: { mode: was?.mode ?? null },
          after: { configured: !!config, mode: config?.mode ?? null, endpointId: config?.endpointId ?? null, endpointReused: reused }, occurredAt: clock.now() });
        await recordStripeSave(tx, context.gymId, { auditId: audit.id, before: was?.mode ?? null, after: config?.mode ?? null });
        // As the Payments save does: only the app's own references prove the events' account.
        if (config) await configuredWebhookInbox()?.keySaved(transaction, { id: audit.id, timezone: gym.timezone, sameAccount: checked?.own === true });
        await queueMissed(transaction, config, gym.timezone);
        return { configured: !!config, mode: config?.mode ?? null, webhookRegistered: !!config, revision: updated.revision };
      });
      await connection.retireStale(context.gymId, options.origin, previous, config, reused);
      return saved;
    },
  };
}
/**
 * Each gym's payments from its stored Stripe settings. A local test install (`testOnly`) never uses a stored live key.
 * Its `missedEvents` are what the webhook inbox still has to read back for the stored key.
 */
export function createPaymentsResolver(options: { key: Buffer; scope?: typeof forGym; clock?: Clock; testOnly?: boolean }):
  ((gymId: string) => Promise<StripePayments | null>) & Pick<PaymentsResolver, 'missedEvents'> {
  const scope = options.scope ?? forGym, { read, advance } = createMissedEvents(options);
  const resolve = async (gymId: string) => {
    const encrypted = await scope(gymId, async (tx) => (await tx.select({ config: gyms.stripeConfig }).from(gyms).where(eq(gyms.id, gymId)))[0]?.config);
    if (!encrypted) return null;
    const config = JSON.parse(decryptSecret(options.key, { secretClass: 'stripe_config', owner: gymId }, encrypted)) as StripeConfig;
    if (!['test', 'live'].includes(config.mode) || !new RegExp('^rk_' + config.mode + '_[A-Za-z0-9]+$').test(config.apiKey)) throw new Error('Invalid Stripe configuration');
    return new StripePayments(gymId, { transport: stripeTransport(config.apiKey, { testOnly: options.testOnly === true }), webhookSecret: config.webhookSecret, mode: config.mode,
      ...(options.clock ? { clock: options.clock } : {}) });
  };
  return Object.assign(resolve, { missedEvents: { read, advance } });
}
