// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Reviewed SQL: parameterized advisory key and ledger balance arithmetic only.
import { and, asc, eq, gt, isNull, lte, notExists, sql, sum } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Self-join alias of class_credit_entries for a correlated lot balance; no raw SQL.
import { alias } from 'drizzle-orm/pg-core';
import { classCreditEntries, type Transaction } from '@plaingym/db';

const movement = alias(classCreditEntries, 'movement');

/** Serializes one gym's command across members, before any member lock is taken. */
export async function lockAdjustment(tx: Transaction, gymId: string, adjustmentId: string) {
  // eslint-disable-next-line database/system-tables -- Transaction-scoped lock only; no table or unscoped connection access.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`class-credit-adjustment:${gymId}:${adjustmentId}`}, 0))`);
}

/** Openings use the expiry index; each one sums and checks only its own lot's movements through the lot index. */
export async function expiryCandidates(tx: Transaction, cutoff: Date, cursor?: string) {
  const balance = tx.select({ credits: sum(movement.credits) }).from(movement)
    .where(and(eq(movement.gymId, classCreditEntries.gymId), eq(movement.memberId, classCreditEntries.memberId),
      eq(movement.lotId, classCreditEntries.id)));
  const expired = tx.select({ id: movement.id }).from(movement)
    .where(and(eq(movement.gymId, classCreditEntries.gymId), eq(movement.lotId, classCreditEntries.id), eq(movement.kind, 'expire')));
  return tx.selectDistinct({ memberId: classCreditEntries.memberId }).from(classCreditEntries)
    .where(and(isNull(classCreditEntries.lotId), lte(classCreditEntries.expiresAt, cutoff),
      cursor ? gt(classCreditEntries.memberId, cursor) : undefined, notExists(expired),
      gt(sql`${classCreditEntries.credits} + coalesce((${balance}), 0)`, 0)))
    .orderBy(asc(classCreditEntries.memberId)).limit(100);
}
