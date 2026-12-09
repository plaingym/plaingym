// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, gt, inArray, isNotNull, isNull, not, type SQL } from 'drizzle-orm';
import { stripeEvents, type Transaction } from '@plaingym/db';
import { leftForLaterKey } from './inbox-recovery.js';

/** The events Stripe sends when a Checkout page is expired or a PaymentIntent cancelled. */
const closings = new Set(['checkout.session.expired', 'payment_intent.canceled']);
/** Whether an event of this type reports only that a page or PaymentIntent closed, never money. */
export const closingEvent = (type: string) => closings.has(type);

/** The query of `unfinishedStripeEvents`: a branch for events with and without an error marker, each with its own partial index. */
export function unfinishedEventRows(tx: Transaction, gymId: string) {
  const events = (marker: SQL) => tx.select({ id: stripeEvents.id, type: stripeEvents.type, payload: stripeEvents.payload }).from(stripeEvents)
    .where(and(eq(stripeEvents.gymId, gymId), isNull(stripeEvents.processedAt), marker, not(leftForLaterKey(tx, gymId))));
  return events(isNotNull(stripeEvents.error)).unionAll(events(isNull(stripeEvents.error)));
}

/**
 * The gym's received events still to be processed: waiting, running, or failed with automatic retries left. An event
 * whose retries ran out waits for a saved key, a redelivery or a replay and isn't listed, nor is one that a saved key
 * queued again and that has failed since. `closing` names the Stripe object an expiry or cancellation event is about,
 * null for every other event. Called inside forGym.
 */
export async function unfinishedStripeEvents(tx: Transaction, gymId: string): Promise<{ id: string; closing: string | null }[]> {
  return (await unfinishedEventRows(tx, gymId)).map(({ id, type, payload }) => {
    const objectId = (payload as { objectId?: unknown } | null)?.objectId;
    return { id, closing: closingEvent(type) && typeof objectId === 'string' ? objectId : null };
  });
}

/**
 * The Checkout sessions of the gym's expiry events that were never processed, those whose retries ran out included:
 * Stripe reported each one expired. Called inside forGym.
 */
export async function unprocessedExpiredSessions(tx: Transaction, gymId: string): Promise<string[]> {
  const rows = await tx.select({ payload: stripeEvents.payload }).from(stripeEvents).where(and(eq(stripeEvents.gymId, gymId),
    eq(stripeEvents.type, 'checkout.session.expired'), isNull(stripeEvents.processedAt)));
  return rows.map(({ payload }) => (payload as { objectId?: unknown } | null)?.objectId).filter(id => typeof id === 'string');
}

/** A page of the gym's unprocessed events by ID, those whose retries ran out included. Called inside forGym. */
export function unprocessedStripeEvents(tx: Transaction, gymId: string, after: string | undefined, limit: number) {
  const events = (marker: SQL) => tx.select().from(stripeEvents).where(and(eq(stripeEvents.gymId, gymId), isNull(stripeEvents.processedAt),
    marker, after ? gt(stripeEvents.id, after) : undefined));
  return events(isNotNull(stripeEvents.error)).unionAll(events(isNull(stripeEvents.error))).orderBy(asc(stripeEvents.id)).limit(limit);
}

/**
 * Finishes events whose outcome the caller records itself, in the caller's transaction; their dispatch jobs then do
 * nothing. The rows are locked without waiting: one another write holds throws `lock_not_available`.
 */
export async function finishStripeEvents(tx: Transaction, gymId: string, ids: readonly string[], at: Date): Promise<void> {
  for (let index = 0; index < ids.length; index += 500) {
    const events = and(eq(stripeEvents.gymId, gymId), inArray(stripeEvents.id, ids.slice(index, index + 500)), isNull(stripeEvents.processedAt));
    await tx.select({ id: stripeEvents.id }).from(stripeEvents).where(events).for('update', { noWait: true });
    await tx.update(stripeEvents).set({ processedAt: at, error: null, failedAt: null }).where(events);
  }
}
