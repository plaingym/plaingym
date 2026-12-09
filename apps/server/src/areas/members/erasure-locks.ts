// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, type SQL } from 'drizzle-orm';
import { forGym, invoices, members, signedLinks, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';

type Table = typeof invoices | typeof members | typeof signedLinks;
type Strength = 'update' | 'no key update';

/** Another transaction holds rows a removal (a member's erasure or deletion) needs. */
class RowsBusy extends Error {
  constructor(readonly table: Table, readonly ids: string[], readonly strength: Strength) { super('Rows of a removal are locked'); }
}
/** Each follows a wait for the transactions in the way. */
const maxRestarts = 3;

/**
 * Locks the matching rows by ID without waiting and returns their IDs, or starts the removal over ({@link restartWhileBusy})
 * when another transaction holds one. The caller holds the household, which the other transaction may need next, so
 * waiting here could deadlock with it.
 */
export async function lockWithoutWaiting(tx: Transaction, table: Table, matching: SQL | undefined, strength: Strength): Promise<string[]> {
  const locked = (await tx.select({ id: table.id }).from(table).where(matching).orderBy(asc(table.id)).for(strength, { skipLocked: true })).map(row => row.id);
  const busy = (await tx.select({ id: table.id }).from(table).where(matching)).map(row => row.id).filter(id => !locked.includes(id));
  if (busy.length) throw new RowsBusy(table, busy.sort(), strength);
  return locked;
}

/**
 * Runs `remove`, which opens its own transaction. When it finds rows busy, that transaction has rolled back and holds
 * nothing: this waits for each busy row in turn, in a transaction of its own, and runs `remove` again. Rows still busy
 * after the last restart are a conflict, with nothing changed.
 */
export async function restartWhileBusy<T>(scope: typeof forGym, gymId: string, remove: () => Promise<T>): Promise<T> {
  for (let restarts = 0; ; restarts++) {
    try { return await remove(); }
    catch (error) {
      if (!(error instanceof RowsBusy)) throw error;
      if (restarts === maxRestarts) throw new AppError('conflict', 'The member is in use right now. Nothing was changed; try again.', { reason: ['member_busy'] });
      const { table, strength } = error;
      for (const id of error.ids) await scope(gymId, tx => tx.select({ id: table.id }).from(table)
        .where(and(eq(table.gymId, gymId), eq(table.id, id))).for(strength));
    }
  }
}
