// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, type SQL } from 'drizzle-orm';
import { forGym, households, invoices, members, signedLinks, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';

type Table = typeof households | typeof invoices | typeof members | typeof signedLinks;
type Strength = 'update' | 'no key update';

/** Another transaction holds rows that a removal (a member's erasure or deletion) or a sign-in email change needs. */
class RowsBusy extends Error {
  constructor(readonly table: Table, readonly ids: string[], readonly strength: Strength) { super('Rows are locked'); }
}
/** Each follows a wait for the transactions in the way. */
const maxRestarts = 3;

/**
 * Locks the matching rows by ID without waiting and returns their IDs, or starts the work over ({@link restartWhileBusy})
 * when another transaction holds one. The caller holds what the other transaction may need next (a removal the household,
 * an email change the login), so waiting here could deadlock with it.
 */
export async function lockWithoutWaiting(tx: Transaction, table: Table, matching: SQL | undefined, strength: Strength): Promise<string[]> {
  const locked = (await tx.select({ id: table.id }).from(table).where(matching).orderBy(asc(table.id)).for(strength, { skipLocked: true })).map(row => row.id);
  const busy = (await tx.select({ id: table.id }).from(table).where(matching)).map(row => row.id).filter(id => !locked.includes(id));
  if (busy.length) throw new RowsBusy(table, busy.sort(), strength);
  return locked;
}

const memberBusy = () => new AppError('conflict', 'The member is in use right now. Nothing was changed; try again.', { reason: ['member_busy'] });
/**
 * Runs `work`, which opens its own transaction. When it finds rows busy, that transaction has rolled back and holds
 * nothing: this waits for each busy row in turn, in a transaction of its own, and runs `work` again. Rows still busy
 * after the last restart are refused with nothing changed, as a conflict or with the caller's own `refusal`.
 */
export async function restartWhileBusy<T>(scope: typeof forGym, gymId: string, work: () => Promise<T>, refusal: () => AppError = memberBusy): Promise<T> {
  for (let restarts = 0; ; restarts++) {
    try { return await work(); }
    catch (error) {
      if (!(error instanceof RowsBusy)) throw error;
      if (restarts === maxRestarts) throw refusal();
      const { table, strength } = error;
      for (const id of error.ids) await scope(gymId, tx => tx.select({ id: table.id }).from(table)
        .where(and(eq(table.gymId, gymId), eq(table.id, id))).for(strength));
    }
  }
}
