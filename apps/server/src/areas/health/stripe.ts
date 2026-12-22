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
  /**
   * Asks Stripe whether the gym's webhook endpoint is disabled. A failed or slow answer is logged and ignored. Its
   * `enabledAt`, asked only before a silence warning, gives when the app last enabled the endpoint again, from the
   * database: charges before that say nothing about whether webhooks arrive now. Its `missed` gives, also from the
   * database, the dates whose events couldn't be read back after the endpoint was off or Stripe disconnected: a `gap` (`retry`
   * when trying again can help), and those of the events Stripe `refused` to show.
   */
  endpointDisabled?: (((gymId: string) => Promise<boolean>) & { enabledAt?: (gymId: string) => Promise<Date | null>;
    missed?: (gymId: string, now: Date) => Promise<{ gap: { from: Date; to: Date; retry: boolean } | null;
      refused: { from: Date; to: Date } | null; timezone: string } | null> }) | undefined;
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
  /** The first charge attempt after `received` (any, when null) and at or after `from`, or null. */
  async function firstAttempt(gymId: string, received: Date | null, from: Date): Promise<number | null> {
    const [next] = await scope(gymId, (tx) => tx.select({ at: min(paymentAttempts.createdAt) }).from(paymentAttempts)
      .where(and(eq(paymentAttempts.gymId, gymId), isNotNull(paymentAttempts.paymentIntentId),
        received ? gt(paymentAttempts.createdAt, received) : undefined, gte(paymentAttempts.createdAt, from))));
    return next?.at?.getTime() ?? null;
  }
  /**
   * Whether a charge attempt since the latest Stripe save, and since the endpoint was last enabled again, has gone a day
   * with no event after it. Creating a charge sends an event at once, so then webhooks have stopped.
   */
  async function isSilent(gymId: string, health: WebhookHealth, now: number): Promise<boolean> {
    if (health.firstChargeAttemptAt == null) return false;
    const overdue = (at: number | null) => at !== null && now - at >= silenceWarningMs;
    const first = new Date(health.firstChargeAttemptAt), received = health.lastReceivedAt ? new Date(health.lastReceivedAt) : null;
    // Anything after a recent event is too new to warn about.
    if (received && !overdue(received.getTime())) return false;
    const unanswered = !received || first > received ? first.getTime() : await firstAttempt(gymId, received, first);
    if (!overdue(unanswered)) return false;
    const enabledAt = await options.endpointDisabled?.enabledAt?.(gymId);
    if (!enabledAt || enabledAt.getTime() <= unanswered!) return true;
    return overdue(await firstAttempt(gymId, received, enabledAt));
  }

  return healthProvider('stripe_webhooks', async context => {
    const checkedAt = context.clock.now().toISOString();
    if (!await options.configured(context.gymId)) return { id: 'stripe_webhooks', status: 'not_configured',
      checkedAt, details: null, message: t('health/stripe:missing') };
    const [health, off, missed] = await Promise.all([options.webhooks.get(context.gymId), disabled(context.gymId),
      options.endpointDisabled?.missed?.(context.gymId, context.clock.now()) ?? null]);
    let silent = await isSilent(context.gymId, health, context.clock.now().getTime());
    if (silent && options.silenceCheck) silent = await options.silenceCheck(context.gymId);
    // A disabled endpoint comes first: until it is repaired, no payment, refund or dispute reaches the gym.
    // A failure from the last 7 days needs attention now; an older one that nobody replayed is a reminder, not an alarm.
    // Dates staff must check come before older failures, which would hide them for as long as nobody replays those. Dates
    // Stripe no longer has or refuses to show stay named for 30 days, so webhooks that stop meanwhile come before them.
    const silence = health.lastReceivedAt ? 'stopped' : 'neverArrived';
    const date = (at: Date) => new Intl.DateTimeFormat(currentFormattingLocale(), { timeZone: missed!.timezone, dateStyle: 'medium' }).format(at);
    const gap = missed?.gap, refused = missed?.refused && { from: date(missed.refused.from), to: date(missed.refused.to) };
    const refusal = refused && (refused.from === refused.to ? 'refusedOn' : 'refusedBetween');
    const message = off ? 'disabled' : health.recentFailedCount ? 'failed' : gap?.retry ? 'unread' : missed && silent ? silence : gap ? 'missed' : refusal ? refusal
      : health.failedCount ? 'failedOlder' : health.pendingCount ? 'pending' : silent ? silence
        : health.lastReceivedAt ? 'healthy' : 'waiting';
    const status = off || health.recentFailedCount ? 'error' : missed || health.failedCount || health.pendingCount || silent ? 'warning' : 'healthy';
    const failed = health.recentFailedCount || health.failedCount;
    const text = t('health/stripe:' + message, { count: failed, total: formatCount(failed, currentFormattingLocale()),
      ...(message === refusal ? refused : gap ? { from: date(gap.from), to: date(gap.to) } : {}) });
    // Both are named at once: each asks staff to check other dates.
    const also = refusal && (message === 'missed' || message === 'unread') ? ' ' + t('health/stripe:' + refusal, refused) : '';
    return { id: 'stripe_webhooks', status, checkedAt, message: text + also,
      details: { lastReceivedAt: health.lastReceivedAt, lastProcessedAt: health.lastProcessedAt,
        pending: health.pendingCount, failed: health.failedCount } };
  });
}
