// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Reviewed expression: the advisory lock that serializes a gym's timer creation.
import { and, asc, eq, sql } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import { assertRevised, forGym, RevisionConflictError, revisionGuard, roundTimers, uuidv7, writeAudit,
  type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { createRoundTimerRequestSchema, deleteRoundTimerRequestSchema, newTimerPublicKeyRequestSchema, roundTimerLimit,
  updateRoundTimerRequestSchema, type RoundTimer } from '@plaingym/shared/contracts';
import type { MutationContext } from '../../core/interfaces/common.js';
import { clock as defaultClock } from '../../core/clock.js';
import { createTimerRuns, resetRunColumns, roundTimerOf, type RoundTimerRow, type TimerSelector } from './run.js';

/** What an audit row keeps of a timer: its settings, never its public key. */
const audited = (row: RoundTimerRow) => ({ name: row.name, rounds: row.rounds, roundSeconds: row.roundSeconds,
  restSeconds: row.restSeconds, prepSeconds: row.prepSeconds, warningSeconds: row.warningSeconds });
const actorOf = (context: MutationContext) => ({ gymId: context.gymId, actorKind: context.actor.kind,
  ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}) });
const notFound = () => new AppError('not_found', 'Timer not found');
/** A timer's public key: 128 random bits as base64url. */
export const newTimerKey = () => randomBytes(16).toString('base64url');

/** Held to the end of the transaction, so this gym creates no timer meanwhile. */
async function lockTimerCreation(tx: Transaction, gymId: string) {
  // eslint-disable-next-line database/system-tables -- Reviewed expression: serializes this gym's creations so the limit holds.
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${'timers.create:' + gymId}, 0))`);
}

/**
 * Gives a timer whose row this transaction has locked a new public key and moves its revision on by one; its settings
 * and run stay as they are. Audited without either key.
 */
async function replaceKey(tx: Transaction, context: MutationContext, before: RoundTimerRow, publicKey: string, now: Date) {
  const guard = revisionGuard(roundTimers.revision, before.revision);
  const after = assertRevised(await tx.update(roundTimers).set({ publicKey, revision: guard.next })
    .where(and(eq(roundTimers.gymId, context.gymId), eq(roundTimers.id, before.id), guard.matches)).returning());
  await writeAudit(tx, { ...actorOf(context), action: 'timer.public_key_changed', targetType: 'round_timer', targetId: before.id,
    before: audited(before), after: audited(after), occurredAt: now });
  return after;
}

/**
 * Gives every timer of the gym a new public key inside the caller's `forGym` transaction, so they change together
 * with whatever else it writes, or not at all. Creations wait until it ends, so no timer keeps an old key. The rows
 * are locked in ID order; every other change to a timer locks only its own row.
 */
export async function replaceEveryTimerKey(tx: Transaction, context: MutationContext, now: Date, newKey: () => string = newTimerKey) {
  await lockTimerCreation(tx, context.gymId);
  const rows = await tx.select().from(roundTimers).where(eq(roundTimers.gymId, context.gymId)).orderBy(asc(roundTimers.id)).for('update');
  for (const row of rows) await replaceKey(tx, context, row, newKey(), now);
}

/**
 * The gym's round timers for staff: list, read, create (at most `roundTimerLimit`, each with its own random 128-bit
 * public key that no edit changes), edit (which resets the run), a new public key and delete, each change audited
 * without the key.
 * Run actions go through `createTimerRuns`.
 */
export function createTimerService(options: { scope?: typeof forGym; clock?: Clock; random?: () => string } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const newKey = options.random ?? newTimerKey;
  const runs = createTimerRuns({ scope, clock });
  async function lock(tx: Transaction, gymId: string, id: string) {
    const [row] = await tx.select().from(roundTimers).where(and(eq(roundTimers.gymId, gymId), eq(roundTimers.id, id))).for('update');
    if (!row) throw notFound();
    return row;
  }
  return {
    async list(gymId: string): Promise<RoundTimer[]> {
      const rows = await scope(gymId, (tx) => tx.select().from(roundTimers).where(eq(roundTimers.gymId, gymId))
        .orderBy(asc(roundTimers.createdAt), asc(roundTimers.id)));
      return rows.map(roundTimerOf);
    },
    async read(gymId: string, id: string): Promise<RoundTimer> {
      const [row] = await scope(gymId, (tx) => tx.select().from(roundTimers).where(and(eq(roundTimers.gymId, gymId), eq(roundTimers.id, id))));
      if (!row) throw notFound();
      return roundTimerOf(row);
    },
    async create(context: MutationContext, input: unknown): Promise<RoundTimer> {
      const settings = createRoundTimerRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
        const now = clock.now();
        await lockTimerCreation(tx, context.gymId);
        const count = await tx.$count(roundTimers, eq(roundTimers.gymId, context.gymId));
        if (count >= roundTimerLimit)
          throw new AppError('conflict', `A gym can have at most ${roundTimerLimit} timers.`, { reason: ['timer_limit'] });
        const [row] = await tx.insert(roundTimers).values({ id: uuidv7(now.getTime()), gymId: context.gymId, createdAt: now,
          ...settings, publicKey: newKey() }).returning();
        await writeAudit(tx, { ...actorOf(context), action: 'timer.created', targetType: 'round_timer', targetId: row!.id,
          before: null, after: audited(row!), occurredAt: now });
        return roundTimerOf(row!);
      });
    },
    /** Saves a timer's settings and resets its run, so every screen goes idle. */
    async update(context: MutationContext, id: string, input: unknown): Promise<RoundTimer> {
      const { revision, ...settings } = updateRoundTimerRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
        const now = clock.now(), before = await lock(tx, context.gymId, id);
        if (before.revision !== revision) throw new RevisionConflictError();
        const guard = revisionGuard(roundTimers.revision, revision);
        const after = assertRevised(await tx.update(roundTimers).set({ ...settings, ...resetRunColumns(), revision: guard.next })
          .where(and(eq(roundTimers.gymId, context.gymId), eq(roundTimers.id, id), guard.matches)).returning());
        await writeAudit(tx, { ...actorOf(context), action: 'timer.updated', targetType: 'round_timer', targetId: id,
          before: audited(before), after: audited(after), occurredAt: now });
        return roundTimerOf(after);
      });
    },
    async remove(context: MutationContext, id: string, input: unknown): Promise<{ id: string }> {
      const { revision } = deleteRoundTimerRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
        const now = clock.now(), before = await lock(tx, context.gymId, id);
        if (before.revision !== revision) throw new RevisionConflictError();
        await tx.delete(roundTimers).where(and(eq(roundTimers.gymId, context.gymId), eq(roundTimers.id, id)));
        await writeAudit(tx, { ...actorOf(context), action: 'timer.deleted', targetType: 'round_timer', targetId: id,
          before: audited(before), after: null, occurredAt: now });
        return { id };
      });
    },
    /**
     * Gives a timer a new random public key: the old one is not found from this commit on. The timer's revision moves
     * on; its settings, run and run revision stay as they are. Audited without either key.
     */
    async newPublicKey(context: MutationContext, id: string, input: unknown): Promise<RoundTimer> {
      const { revision } = newTimerPublicKeyRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
        const now = clock.now(), before = await lock(tx, context.gymId, id);
        if (before.revision !== revision) throw new RevisionConflictError();
        return roundTimerOf(await replaceKey(tx, context, before, newKey(), now));
      });
    },
    /** Start, Pause, Resume or Reset a timer's run; not audited. */
    async run(gymId: string, id: string, input: unknown): Promise<RoundTimer> {
      const selector: TimerSelector = { id };
      return roundTimerOf(await runs.apply(gymId, selector, input));
    },
  };
}
export type TimerService = ReturnType<typeof createTimerService>;
