// SPDX-License-Identifier: AGPL-3.0-only
import { inArray } from 'drizzle-orm';
import { expiredCheckoutSessions, type Transaction } from '@plaingym/db';
import { holdGymSettings } from '../settings/settings.js';

/**
 * Records Checkout sessions Stripe reported expired, in the transaction that acts on the expiry, and returns the ones not
 * on record before. The gym row is held first, as each insert's reference to it would: a disconnect holds that row while it
 * records sessions, so waiting for it with a session already inserted could deadlock. A caller that locks an invoice locks
 * it before this.
 */
export async function recordExpiredSessions(tx: Transaction, gymId: string, sessionIds: Iterable<string>, at: Date): Promise<string[]> {
  const ids = [...new Set(sessionIds)].sort(), added: string[] = [];
  if (ids.length) await holdGymSettings(tx, gymId);
  for (let index = 0; index < ids.length; index += 500)
    added.push(...(await tx.insert(expiredCheckoutSessions).values(ids.slice(index, index + 500).map(sessionId => ({ gymId, sessionId, recordedAt: at })))
      .onConflictDoNothing({ target: [expiredCheckoutSessions.gymId, expiredCheckoutSessions.sessionId] })
      .returning({ sessionId: expiredCheckoutSessions.sessionId })).map(row => row.sessionId));
  return added;
}

/** Those of `sessionIds` on record as expired: none of them can be paid any more. Called inside forGym. */
export async function expiredSessionsAmong(tx: Transaction, sessionIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (!sessionIds.length) return new Set();
  const rows = await tx.select({ sessionId: expiredCheckoutSessions.sessionId }).from(expiredCheckoutSessions)
    .where(inArray(expiredCheckoutSessions.sessionId, [...sessionIds]));
  return new Set(rows.map(row => row.sessionId));
}
