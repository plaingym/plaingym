// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'drizzle-orm';
import type { forGym, Transaction } from '@plaingym/db';
import { isInTransaction } from '@plaingym/shared/transaction';

/** Caller-owned gym transaction, including commit notification for in-memory queues. */
export interface JobTransaction {
  readonly tx: Transaction;
  readonly gymId: string;
}
/** Lets the in-memory queue publish on commit; not part of the jobs interface. */
export const jobTransactionStates = new WeakMap<JobTransaction, { active: boolean; committed: (() => void)[]; settled: Promise<void> }>();
/** Opens the caller's scope once; queue inserts use its handle and fake jobs publish only after commit. */
export async function withJobTransaction<T>(scope: typeof forGym, gymId: string,
  fn: (transaction: JobTransaction) => Promise<T>): Promise<T> {
  let settle!: () => void;
  const settled = new Promise<void>(resolve => { settle = resolve; });
  const state = { active: true, committed: [] as (() => void)[], settled };
  try {
    const result = await scope(gymId, tx => {
      const transaction = Object.freeze({ tx, gymId });
      jobTransactionStates.set(transaction, state);
      return fn(transaction);
    });
    for (const commit of state.committed) commit();
    return result;
  } finally { state.active = false; settle(); }
}
/**
 * Queues work inside a savepoint of the caller's transaction, so a job that can't be queued takes only itself back: the
 * error reaches the caller, who may catch it and still commit the rest. The savepoint keeps the gym's scope but not system
 * context, which a transaction on the authentication pool also has and the queue refuses; the caller's context is back
 * once it ends, either way. Jobs queued in it are published, like the caller's own, when the caller's transaction commits.
 */
export async function withJobSavepoint<T>(transaction: JobTransaction, fn: (transaction: JobTransaction) => Promise<T>): Promise<T> {
  assertJobTransaction(transaction, transaction.gymId);
  const outer = jobTransactionStates.get(transaction)!;
  const state = { active: true, committed: [] as (() => void)[], settled: outer.settled };
  try {
    const result = await transaction.tx.transaction(async tx => {
      const [context] = await tx.execute<{ system: string | null }>(sql`select current_setting('app.system', true) as system`);
      await tx.execute(sql`select set_config('app.system', '', true)`);
      const nested = Object.freeze({ tx, gymId: transaction.gymId });
      jobTransactionStates.set(nested, state);
      const queued = await fn(nested);
      await tx.execute(sql`select set_config('app.system', ${context?.system ?? ''}, true)`);
      return queued;
    });
    outer.committed.push(...state.committed);
    return result;
  } finally { state.active = false; }
}
/** Rejects missing, expired or foreign-gym caller scopes before accessing the queue. */
export function assertJobTransaction(transaction: JobTransaction, gymId: string): void {
  if (!isInTransaction() || !jobTransactionStates.get(transaction)?.active || transaction.gymId !== gymId)
    throw new Error('Job transaction must be active and belong to the job gym');
}
