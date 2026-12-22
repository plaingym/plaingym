// SPDX-License-Identifier: AGPL-3.0-only
import { and, desc, eq, gte } from 'drizzle-orm';
import { stripeDisconnects, type forGym, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { JobDeferred } from '../../infra/jobs/index.js';
import { lastSavedStripeMode } from '../billing/stripe-writes.js';
import { stripeConfigStored } from './go-live.restore.js';

/** Whether the gym had a Stripe key and has none now. Stored settings that can't be read or that Stripe refuses still count as connected. */
export const stripeDisconnected = async (tx: Transaction, gymId: string) =>
  !await stripeConfigStored(tx, gymId) && await lastSavedStripeMode(tx, gymId) !== null;

/** Whether Stripe is disconnected now, or was at some time since `since` even if it has been connected again. */
export async function stripeDisconnectedSince(tx: Transaction, gymId: string, since: Date | undefined) {
  if (await stripeDisconnected(tx, gymId)) return true;
  if (!since) return false;
  return (await tx.select({ id: stripeDisconnects.id }).from(stripeDisconnects).where(and(eq(stripeDisconnects.gymId, gymId),
    gte(stripeDisconnects.disconnectedAt, since))).limit(1)).length > 0;
}

/** When the gym last disconnected Stripe, also if it has been connected again; undefined when it never did. */
export async function lastStripeDisconnect(tx: Transaction, gymId: string) {
  return (await tx.select({ at: stripeDisconnects.disconnectedAt }).from(stripeDisconnects).where(eq(stripeDisconnects.gymId, gymId))
    .orderBy(desc(stripeDisconnects.disconnectedAt)).limit(1))[0]?.at;
}

/** Records a disconnect beside its audit row, in the disconnect's transaction, with what a reconnect needs (`disconnectedGap`). */
export async function recordStripeDisconnect(tx: Transaction, gymId: string, audit: { id: string; occurredAt: Date },
  gap: Partial<Pick<typeof stripeDisconnects.$inferInsert, 'accountReference' | 'mode' | 'lastEventAt' | 'unreadSince'>> = {}) {
  await tx.insert(stripeDisconnects).values({ ...gap, id: audit.id, gymId, disconnectedAt: audit.occurredAt });
}

/**
 * Runs a job's cleanup at Stripe (an erased customer's redaction, a removed card's detach). With Stripe disconnected, the
 * cleanup is still owed to the account: the job waits for a key instead of using up its attempts, so connecting the
 * account again finishes it. A gym that never saved a key fails as before.
 */
export async function untilStripeConnected<T>(scope: typeof forGym, gymId: string, work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof AppError && error.code === 'unavailable' && await scope(gymId, tx => stripeDisconnected(tx, gymId)))
      throw new JobDeferred('Stripe is disconnected', { cause: error });
    throw error;
  }
}
