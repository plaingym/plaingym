// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Only increments the effect's own reset count in place, on one gym table.
import { and, asc, eq, gte, isNotNull, isNull, sql } from 'drizzle-orm';
import { billingTransitionEffects as effects, uuidv7, type Transaction } from '@plaingym/db';
import type { JobRecovery, JobTransaction } from '../../../infra/jobs/index.js';
import type { TransitionEffect } from './store.js';

/**
 * Billing's follow-up instructions, one row each, read and written on a caller's `forGym` transaction.
 * Every change below happens at most once: marking a state again leaves the row as it is and returns false.
 */
export type EffectRow = typeof effects.$inferSelect;

/** The queue job that runs an effect; its idempotency key is the effect's ID. */
export const effectJob = 'billing.transitions.effect';
/**
 * Acknowledges the effect's retained failed job, if it has one, in the transaction that dismisses the effect: nothing
 * runs that job again, so Health must not go on counting it. The caller holds the invoice lock, as recovery does when it
 * resets the job.
 */
export async function acknowledgeFailedJob(recovery: JobRecovery | undefined, transaction: JobTransaction, effectId: string, at: Date): Promise<void> {
  if (!recovery?.acknowledgeFailed) return;
  const { gymId } = transaction, [failed] = await recovery.failedJobs(effectJob, [effectId], { gymId }, transaction);
  if (failed) await recovery.acknowledgeFailed(failed.jobId, { gymId, at }, transaction);
}

/** Stores an instruction under `id` (the effect's job payload and idempotency key) at the transition's time. */
export async function insertEffect(tx: Transaction, gymId: string, work: TransitionEffect, at: Date, id = uuidv7()): Promise<string> {
  await tx.insert(effects).values({ id, gymId, invoiceId: work.invoiceId, kind: work.kind, work, createdAt: at });
  return id;
}

export async function readEffect(tx: Transaction, effectId: string): Promise<EffectRow | undefined> {
  return (await tx.select().from(effects).where(eq(effects.id, effectId)))[0];
}

/** Unpublished instructions created since `since`, oldest first (the ID breaks ties). */
export function listUnpublished(tx: Transaction, gymId: string, since: Date, limit = 100): Promise<EffectRow[]> {
  return tx.select().from(effects).where(and(eq(effects.gymId, gymId), isNull(effects.publishedAt), gte(effects.createdAt, since)))
    .orderBy(asc(effects.createdAt), asc(effects.id)).limit(limit);
}

async function changed(rows: Promise<{ id: string }[]>) {
  return (await rows).length > 0;
}

export function markPublished(tx: Transaction, effectId: string, at: Date): Promise<boolean> {
  return changed(tx.update(effects).set({ publishedAt: at })
    .where(and(eq(effects.id, effectId), isNull(effects.publishedAt))).returning({ id: effects.id }));
}

export function markCompleted(tx: Transaction, effectId: string, at: Date): Promise<boolean> {
  return changed(tx.update(effects).set({ completedAt: at })
    .where(and(eq(effects.id, effectId), isNull(effects.completedAt))).returning({ id: effects.id }));
}

const unfinished = () => and(isNull(effects.completedAt), isNull(effects.dismissedAt));

/** Dismisses an unfinished effect: a completed one stays completed. */
export function markDismissed(tx: Transaction, effectId: string, at: Date): Promise<boolean> {
  return changed(tx.update(effects).set({ dismissedAt: at })
    .where(and(eq(effects.id, effectId), unfinished())).returning({ id: effects.id }));
}

/**
 * Counts one automatic reset of an unfinished effect's failed job without an open exhaustion; returns the resets since
 * the last staff retry, or undefined when nothing was counted.
 */
export async function recordReset(tx: Transaction, effectId: string): Promise<number | undefined> {
  const [row] = await tx.update(effects).set({ recoveryResets: sql`${effects.recoveryResets} + 1` })
    .where(and(eq(effects.id, effectId), isNull(effects.exhaustedAt), unfinished())).returning({ resets: effects.recoveryResets });
  return row?.resets;
}

/** Opens an exhaustion on an unfinished effect without one. */
export function recordExhausted(tx: Transaction, effectId: string, at: Date): Promise<boolean> {
  return changed(tx.update(effects).set({ exhaustedAt: at })
    .where(and(eq(effects.id, effectId), isNull(effects.exhaustedAt), unfinished())).returning({ id: effects.id }));
}

/** A staff retry closes the open exhaustion and starts a fresh automatic recovery budget. */
export function recordStaffRetry(tx: Transaction, effectId: string, at: Date): Promise<boolean> {
  return changed(tx.update(effects).set({ staffRetriedAt: at, exhaustedAt: null, recoveryResets: 0 })
    .where(and(eq(effects.id, effectId), isNotNull(effects.exhaustedAt), unfinished())).returning({ id: effects.id }));
}

/** Unfinished effects with an open exhaustion, oldest exhaustion first. */
export function listOpenExhaustions(tx: Transaction, gymId: string): Promise<EffectRow[]> {
  return tx.select().from(effects).where(and(eq(effects.gymId, gymId), isNotNull(effects.exhaustedAt), unfinished()))
    .orderBy(asc(effects.exhaustedAt), asc(effects.id));
}

/** The first effect on `work`'s invoice with exactly this instruction, created at or after `since` when given. */
export async function findEffect(tx: Transaction, gymId: string, work: TransitionEffect, since?: Date): Promise<EffectRow | undefined> {
  return (await tx.select().from(effects).where(and(eq(effects.gymId, gymId), eq(effects.invoiceId, work.invoiceId), eq(effects.kind, work.kind),
    eq(effects.work, work), since ? gte(effects.createdAt, since) : undefined))
    .orderBy(asc(effects.createdAt), asc(effects.id)).limit(1))[0];
}

/** Whether `work`'s invoice has an effect with exactly this instruction that never completed: it is still to run, or staff dismissed it. */
export async function hasUncompleted(tx: Transaction, gymId: string, work: TransitionEffect): Promise<boolean> {
  return (await tx.select({ id: effects.id }).from(effects).where(and(eq(effects.gymId, gymId), eq(effects.invoiceId, work.invoiceId),
    eq(effects.kind, work.kind), eq(effects.work, work), isNull(effects.completedAt))).limit(1)).length > 0;
}

/**
 * Whether a failure notice is already queued for a failed debit: any dunning effect naming its attempt, or, for a debit
 * with no attempt row, one created at or after `since` (when the debit began).
 */
export async function hasFailureNotice(tx: Transaction, invoiceId: string, debit: { attemptId: string } | { since: Date }): Promise<boolean> {
  const named = 'attemptId' in debit ? sql`${effects.work}->>'attemptId' = ${debit.attemptId}` : gte(effects.createdAt, debit.since);
  return (await tx.select({ id: effects.id }).from(effects)
    .where(and(eq(effects.invoiceId, invoiceId), eq(effects.kind, 'dunning'), named)).limit(1)).length > 0;
}

/** The invoice's retry instructions that have neither finished nor been dismissed, oldest first. */
export function listUnfinishedRetries(tx: Transaction, invoiceId: string): Promise<EffectRow[]> {
  return tx.select().from(effects).where(and(eq(effects.invoiceId, invoiceId), eq(effects.kind, 'retry'), unfinished()))
    .orderBy(asc(effects.createdAt), asc(effects.id));
}
