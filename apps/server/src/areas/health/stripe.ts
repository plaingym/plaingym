// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, gt, gte, isNotNull, min } from 'drizzle-orm';
import { forGym, paymentAttempts } from '@plaingym/db';
import { formatCount } from '@plaingym/shared';
import type { WebhookHealth, WebhookHealthQuery } from '../../core/interfaces/webhook-health.js';
import messages from '../../../../../locales/en/health/stripe.json' with { type: 'json' };
import { createContextTranslator, currentFormattingLocale } from '../../core/language.js';
import { logError } from '../../core/log.js';
import { healthProvider } from './status.js';

const t = createContextTranslator({ 'health/stripe': messages });
const silenceWarningMs = 24 * 60 * 60 * 1000;
/** Shorter than a tile's own time limit, so a slow Stripe never hides what the database says. */
const endpointReadMs = 3000;

export function createStripeHealthProvider(options: {
  webhooks: WebhookHealthQuery;
  configured: (gymId: string) => Promise<boolean>;
  /** Asked only when the gym would be warned that no webhook has arrived; `false` turns that warning off. */
  silenceCheck?: ((gymId: string) => Promise<boolean>) | undefined;
  /** Asks Stripe whether the gym's webhook endpoint is disabled. A failed or slow answer is logged and ignored. */
  endpointDisabled?: ((gymId: string) => Promise<boolean>) | undefined;
  endpointReadMs?: number;
  scope?: typeof forGym;
}) {
  const scope = options.scope ?? forGym;

  async function disabled(gymId: string): Promise<boolean> {
    if (!options.endpointDisabled) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(new Error('Stripe took too long to answer')); }, options.endpointReadMs ?? endpointReadMs);
    });
    try { return await Promise.race([options.endpointDisabled(gymId), limit]); }
    catch (error) { logError('health.stripe_endpoint_unread', { gymId }, error); return false; }
    finally { clearTimeout(timer); }
  }
  /**
   * The first charge attempt since the latest Stripe save that no event has followed, or null. Creating a charge sends
   * an event at once, so an attempt with nothing after it for a day means webhooks have stopped.
   */
  async function unansweredSince(gymId: string, health: WebhookHealth, now: number): Promise<number | null> {
    if (health.firstChargeAttemptAt == null) return null;
    const first = new Date(health.firstChargeAttemptAt);
    if (!health.lastReceivedAt) return first.getTime();
    const received = new Date(health.lastReceivedAt);
    if (first > received) return first.getTime();
    // Anything after a recent event is too new to warn about.
    if (now - received.getTime() < silenceWarningMs) return null;
    const [next] = await scope(gymId, (tx) => tx.select({ at: min(paymentAttempts.createdAt) }).from(paymentAttempts)
      .where(and(eq(paymentAttempts.gymId, gymId), isNotNull(paymentAttempts.paymentIntentId),
        gt(paymentAttempts.createdAt, received), gte(paymentAttempts.createdAt, first))));
    return next?.at?.getTime() ?? null;
  }

  return healthProvider('stripe_webhooks', async context => {
    const checkedAt = context.clock.now().toISOString();
    if (!await options.configured(context.gymId)) return { id: 'stripe_webhooks', status: 'not_configured',
      checkedAt, details: null, message: t('health/stripe:missing') };
    const [health, off] = await Promise.all([options.webhooks.get(context.gymId), disabled(context.gymId)]);
    const now = context.clock.now().getTime(), unanswered = await unansweredSince(context.gymId, health, now);
    let silent = unanswered !== null && now - unanswered >= silenceWarningMs;
    if (silent && options.silenceCheck) silent = await options.silenceCheck(context.gymId);
    // A disabled endpoint comes first: until it is repaired, no payment, refund or dispute reaches the gym.
    // A failure from the last 7 days needs attention now; an older one that nobody replayed is a reminder, not an alarm.
    const message = off ? 'disabled' : health.recentFailedCount ? 'failed' : health.failedCount ? 'failedOlder'
      : health.pendingCount ? 'pending' : silent ? health.lastReceivedAt ? 'stopped' : 'neverArrived'
        : health.lastReceivedAt ? 'healthy' : 'waiting';
    const status = off || health.recentFailedCount ? 'error' : health.failedCount || health.pendingCount || silent ? 'warning' : 'healthy';
    const failed = health.recentFailedCount || health.failedCount;
    return { id: 'stripe_webhooks', status, checkedAt, message: t('health/stripe:' + message,
      { count: failed, total: formatCount(failed, currentFormattingLocale()) }),
      details: { lastReceivedAt: health.lastReceivedAt, lastProcessedAt: health.lastProcessedAt,
        pending: health.pendingCount, failed: health.failedCount } };
  });
}
