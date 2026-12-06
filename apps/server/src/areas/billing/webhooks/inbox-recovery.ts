// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, not, type SQL, type SQLWrapper } from 'drizzle-orm';
import { forGym, stripeEventRecovery, stripeEvents, writeAudit, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../../core/clock.js';
import { logError } from '../../../core/log.js';
import { withJobTransaction, type JobRecovery } from '../../../infra/jobs/index.js';

/** Audited by every dispatch reset, from this sweep or a redelivery; the sweep's limit counts both. */
export const webhookDispatchRetried = 'billing.webhook.dispatch_retried';
export const webhookDispatchRecoveryExhausted = 'billing.webhook.dispatch_recovery_exhausted';
export const webhookRecoveryDelayMs = 15 * 60_000, webhookRecoveryLimit = 5;

type EventId = string | SQLWrapper;

/**
 * An event's dispatch recovery, kept in its `stripe_event_recovery` row and written under the event's row lock beside
 * each dispatch audit (the audits stay as history). `resets` counts the resets since the latest exhaustion, or all of
 * them before the first one. `lastResetAt` is the latest of those resets' own time: the run time the resetting process
 * set by its own clock, which its stamp can follow a skewed earlier audit past. `lastDispatchStamp` is the latest
 * dispatch audit's stamp.
 */
type RecoveryState = Pick<typeof stripeEventRecovery.$inferSelect,
  'resets' | 'lastResetAt' | 'lastResetStamp' | 'exhaustedAt' | 'lastDispatchStamp'>;
const noRecovery: RecoveryState = { resets: 0, lastResetAt: null, lastResetStamp: null, exhaustedAt: null, lastDispatchStamp: null };

function recoveryOf(gymId: string, eventId: EventId) {
  return and(eq(stripeEventRecovery.gymId, gymId), eq(stripeEventRecovery.eventId, eventId));
}

/** True for a recovery row exhausted with no reset since; false for a missing (left-joined) row. */
const closedRecovery = and(isNotNull(stripeEventRecovery.exhaustedAt), eq(stripeEventRecovery.resets, 0))!;
const isClosed = (state: RecoveryState) => state.exhaustedAt !== null && state.resets === 0;

/** Automatic recovery is closed once the event is exhausted with no reset since; a redelivery's reset reopens it. */
export function closedEvent(tx: Transaction, gymId: string, eventId: EventId): SQL {
  return exists(tx.select({ id: stripeEventRecovery.id }).from(stripeEventRecovery)
    .where(and(recoveryOf(gymId, eventId), closedRecovery)));
}

export function webhookRecoveryPage(tx: Transaction, gymId: string, cursor?: string) {
  // Keep the predicates separate so each branch can use its own partial index.
  const events = (marker: SQL) => tx.select({ id: stripeEvents.id }).from(stripeEvents).where(and(
    eq(stripeEvents.gymId, gymId), isNull(stripeEvents.processedAt), marker,
    cursor ? gt(stripeEvents.id, cursor) : undefined));
  const candidates = events(isNotNull(stripeEvents.error)).unionAll(events(isNull(stripeEvents.error))).as('candidates');
  return tx.select({ id: candidates.id }).from(candidates)
    .where(not(closedEvent(tx, gymId, candidates.id)))
    .orderBy(asc(candidates.id)).limit(100);
}

/** Locks the gym's stored events among `eventIds`, in ID order, and returns their IDs (`recovery.catchup.ts`). */
export async function lockStoredEvents(tx: Transaction, gymId: string, eventIds: string[]): Promise<string[]> {
  const rows = await tx.select({ id: stripeEvents.id }).from(stripeEvents)
    .where(and(eq(stripeEvents.gymId, gymId), inArray(stripeEvents.id, eventIds))).orderBy(asc(stripeEvents.id)).for('update');
  return rows.map(row => row.id);
}

/** The event's recovery state, read under its row lock; an event never reset or exhausted has none yet. */
async function recoveryState(tx: Transaction, gymId: string, eventId: string): Promise<RecoveryState> {
  const [row] = await tx.select({
    resets: stripeEventRecovery.resets, lastResetAt: stripeEventRecovery.lastResetAt,
    lastResetStamp: stripeEventRecovery.lastResetStamp, exhaustedAt: stripeEventRecovery.exhaustedAt,
    lastDispatchStamp: stripeEventRecovery.lastDispatchStamp,
  }).from(stripeEventRecovery).where(recoveryOf(gymId, eventId));
  return row ?? noRecovery;
}

/**
 * Unlocked read of the open, unprocessed events among `eventIds`: their marker, resets since exhaustion (null when
 * the event has no recovery row yet) and the latest reset's own time.
 */
export function openEvents(tx: Transaction, gymId: string, eventIds: string[]) {
  return tx.select({
    id: stripeEvents.id, error: stripeEvents.error, failedAt: stripeEvents.failedAt,
    resets: stripeEventRecovery.resets, lastReset: stripeEventRecovery.lastResetAt,
  })
    .from(stripeEvents)
    .leftJoin(stripeEventRecovery, recoveryOf(gymId, stripeEvents.id))
    .where(and(eq(stripeEvents.gymId, gymId), inArray(stripeEvents.id, eventIds), isNull(stripeEvents.processedAt),
      not(closedRecovery)));
}

/**
 * A dispatch audit's stamp: at least 1 ms after the event's latest one, so its stamps strictly increase in commit
 * order across skewed process clocks (IDs come from each process's own clock).
 */
function dispatchStamp(state: RecoveryState, now: Date): Date {
  if (!state.lastDispatchStamp) return now;
  const floor = state.lastDispatchStamp.getTime() + 1;
  return now.getTime() >= floor ? now : new Date(floor);
}

/**
 * Audits a reset (`now` is the run time it set) or an exhaustion and saves the event's recovery row in the same
 * transaction, under the event's row lock. An exhaustion closes recovery and restarts the count; each reset reopens it.
 */
async function recordDispatch(
  tx: Transaction, gymId: string, eventId: string, state: RecoveryState, now: Date,
  kind: 'reset' | 'exhausted', after: Record<string, unknown>,
): Promise<RecoveryState> {
  const stamp = dispatchStamp(state, now);
  await writeAudit(tx, {
    gymId, actorKind: 'system', action: kind === 'reset' ? webhookDispatchRetried : webhookDispatchRecoveryExhausted,
    targetType: 'stripe_event', targetId: eventId, after, occurredAt: stamp,
  });
  const next: RecoveryState = kind === 'reset'
    ? { ...state, resets: state.resets + 1, lastResetAt: now, lastResetStamp: stamp, lastDispatchStamp: stamp }
    : { resets: 0, lastResetAt: null, lastResetStamp: null, exhaustedAt: stamp, lastDispatchStamp: stamp };
  await tx.insert(stripeEventRecovery).values({ gymId, eventId, ...next })
    .onConflictDoUpdate({ target: [stripeEventRecovery.gymId, stripeEventRecovery.eventId], set: next });
  return next;
}

/** Resets failed original dispatch jobs for a redelivered event and audits each reset under the event's row lock. */
export function resetRedeliveredDispatch(
  options: { job: string; scope: typeof forGym; clock: Clock; recovery: JobRecovery },
  gymId: string,
  eventId: string,
): Promise<number> {
  return withJobTransaction(options.scope, gymId, async transaction => {
    const { tx } = transaction;
    const [row] = await tx.select({ id: stripeEvents.id }).from(stripeEvents)
      .where(and(eq(stripeEvents.gymId, gymId), eq(stripeEvents.id, eventId), isNull(stripeEvents.processedAt))).for('update');
    // A replay that processed the event before this lock leaves its failed original job alone, as the sweep does.
    if (!row) return 0;
    const now = options.clock.now();
    let reset = 0, state: RecoveryState | undefined;
    for (const failed of await options.recovery.failedJobs(options.job, [eventId], { gymId }, transaction)) {
      if (!await options.recovery.retryFailed(failed.jobId, { gymId, runAt: now }, transaction)) continue;
      state = await recordDispatch(tx, gymId, eventId, state ?? await recoveryState(tx, gymId, eventId), now, 'reset',
        { jobId: failed.jobId, at: now.toISOString() });
      reset++;
    }
    return reset;
  });
}

// Health can count a failed dispatch whose attempts never recorded a handler error, from when its job failed;
// a dispatch_failed marker's failure time follows the job's latest failure, while a handler_failed marker moves
// only when it has no time or predates the latest reset by the resetting process's own clock — a handler failure
// that dispatch recorded after the latest reset keeps its own time.
function markerUpdate(
  row: { error: string | null; failedAt: Date | null; lastReset: Date | null }, failedAt: Date,
): 'dispatch_failed' | 'failed_at' | null {
  if (row.error === null) return 'dispatch_failed';
  if (row.error === 'dispatch_failed' && (!row.failedAt || row.failedAt < failedAt)) return 'dispatch_failed';
  if (row.error === 'handler_failed' && (!row.failedAt || (row.lastReset !== null && row.failedAt < row.lastReset && row.failedAt < failedAt)))
    return 'failed_at';
  return null;
}

/** Reset the original dispatch (`job`), never a replay or a newly enqueued copy. */
export function createWebhookInboxRecovery(options: { job: string; scope?: typeof forGym; clock?: Clock; recovery?: JobRecovery }) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return async (gymId: string) => {
    const recovery = options.recovery;
    let recovered = 0, exhausted = 0, cursor: string | undefined;
    if (!recovery) return { recovered, exhausted };
    for (;;) {
      const rows = await scope(gymId, tx => webhookRecoveryPage(tx, gymId, cursor));
      if (!rows.length) break;
      cursor = rows.at(-1)!.id;
      const failed = await recovery.failedJobs(options.job, rows.map(row => row.id), { gymId });
      if (!failed.length) continue;
      // Decide the cooldown without a lock; only an event the sweep may mark, reset or close goes on to the locked step.
      let open: Map<string, Awaited<ReturnType<typeof openEvents>>[number]>;
      try {
        open = new Map((await scope(gymId, tx => openEvents(tx, gymId, failed.map(job => job.idempotencyKey))))
          .map(row => [row.id, row]));
      } catch (error) {
        logError('billing.webhook.recovery_failed', { gymId }, error);
        continue;
      }
      const checkedAt = clock.now().getTime();
      for (const job of failed) {
        const eventId = job.idempotencyKey, seen = open.get(eventId);
        if (!seen) continue;
        const resets = Math.min(seen.resets ?? 0, webhookRecoveryLimit);
        if (!markerUpdate(seen, job.failedAt) && resets < webhookRecoveryLimit
          && checkedAt - job.failedAt.getTime() < webhookRecoveryDelayMs * 2 ** resets) continue;
        try {
          const outcome = await withJobTransaction(scope, gymId, async transaction => {
            const { tx } = transaction;
            const event = and(eq(stripeEvents.gymId, gymId), eq(stripeEvents.id, eventId), isNull(stripeEvents.processedAt));
            // Serialize sweeps of this event, then recheck in a new statement that sees what they committed.
            const [row] = await tx.select({ error: stripeEvents.error, failedAt: stripeEvents.failedAt }).from(stripeEvents)
              .where(event).for('update');
            if (!row) return;
            const state = await recoveryState(tx, gymId, eventId);
            if (isClosed(state)) return;
            // A redelivery waits for this row lock, so dispatch audits and the recovery row commit in lock order.
            const now = clock.now();
            const [current] = await recovery.failedJobs(options.job, [eventId], { gymId }, transaction);
            if (!current) return;
            const update = markerUpdate({ ...row, lastReset: state.lastResetAt }, current.failedAt);
            if (update === 'dispatch_failed')
              await tx.update(stripeEvents).set({ error: 'dispatch_failed', failedAt: current.failedAt }).where(event);
            else if (update === 'failed_at')
              await tx.update(stripeEvents).set({ failedAt: current.failedAt }).where(event);
            const resets = Math.min(state.resets, webhookRecoveryLimit);
            if (resets >= webhookRecoveryLimit) {
              await recordDispatch(tx, gymId, eventId, state, now, 'exhausted', { jobId: current.jobId, resets });
              return 'exhausted';
            }
            const delayMs = webhookRecoveryDelayMs * 2 ** resets;
            if (now.getTime() - current.failedAt.getTime() < delayMs) return;
            if (!await recovery.retryFailed(current.jobId, { gymId, runAt: now }, transaction)) return;
            await recordDispatch(tx, gymId, eventId, state, now, 'reset', { jobId: current.jobId, delayMs, at: now.toISOString() });
            return 'recovered';
          });
          if (outcome === 'exhausted') exhausted++;
          if (outcome === 'recovered') recovered++;
        } catch (error) {
          logError('billing.webhook.recovery_failed', { gymId, eventId, jobId: job.jobId }, error);
        }
      }
    }
    return { recovered, exhausted };
  };
}
