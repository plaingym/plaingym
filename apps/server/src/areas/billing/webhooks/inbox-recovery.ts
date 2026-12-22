// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, ne, not, or, type SQL, type SQLWrapper } from 'drizzle-orm';
import { forGym, stripeEventRecovery, stripeEvents, writeAudit, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { z } from 'zod';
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
 *
 * A reset that reopens an exhausted event clears `exhaustedAt`; an open row can still hold an exhaustion an earlier
 * release or the audit catch-up left there, which nothing reads. A saved Stripe key starts a failed event's count again
 * and sets `restartedAt` to when the key queued the event, with no exhaustion audit, so a later failure is one under that
 * key (`triedSinceSave`). `savedRestartAt` is the start the latest save gave: `restartedAt` moves past an attempt that
 * may have used an older key (`discountEarlierAttempt`), this one doesn't, so the event's own requeue job still knows it.
 * A row restarted before it was recorded has none. An exhaustion, and a reset that reopens one, clear both.
 */
type RecoveryState = Pick<typeof stripeEventRecovery.$inferSelect,
  'resets' | 'lastResetAt' | 'lastResetStamp' | 'exhaustedAt' | 'lastDispatchStamp' | 'restartedAt' | 'savedRestartAt'>;
const noRecovery: RecoveryState = { resets: 0, lastResetAt: null, lastResetStamp: null, exhaustedAt: null, lastDispatchStamp: null,
  restartedAt: null, savedRestartAt: null };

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

const justAfter = (time: Date) => new Date(time.getTime() + 1);
/** Just after the latest of `times`, or `now` when that is later. */
const startAfter = (now: Date, times: (Date | null)[]) =>
  times.reduce<Date>((start, time) => time && time >= start ? justAfter(time) : start, now);
/** An event that a saved key queued again and that has failed since. */
const triedSinceSave = and(isNotNull(stripeEventRecovery.restartedAt), gte(stripeEvents.failedAt, stripeEventRecovery.restartedAt))!;

/** Whether a disconnect can leave the event (a `stripe_events` row of the outer query) for a later key: closed, or failed again since a key was saved. */
export function leftForLaterKey(tx: Transaction, gymId: string): SQL {
  return exists(tx.select({ id: stripeEventRecovery.id }).from(stripeEventRecovery)
    .where(and(recoveryOf(gymId, stripeEvents.id), or(closedRecovery, triedSinceSave))));
}

/** An event a saved key queued again that hasn't failed under that key yet. */
const untriedSinceSave = and(isNotNull(stripeEventRecovery.restartedAt), isNotNull(stripeEvents.failedAt),
  lt(stripeEvents.failedAt, stripeEventRecovery.restartedAt))!;
const unprocessed = (gymId: string) => and(eq(stripeEvents.gymId, gymId), isNull(stripeEvents.processedAt));

/**
 * In the transaction that saves a key: failed events an earlier saved key queued again count as untried until they fail
 * under this one, also when a try with the earlier key is still running. The new start is later than every failure and
 * every start so far, even one a clock ahead recorded. The save holds the gym row, so it never waits for a recovery row
 * another write holds; the requeue job marks that one. Returns the new start.
 */
export async function restartTriedEvents(tx: Transaction, gymId: string, now: Date): Promise<Date> {
  const rows = await tx.select({ id: stripeEventRecovery.id, failedAt: stripeEvents.failedAt, restartedAt: stripeEventRecovery.restartedAt,
    savedRestartAt: stripeEventRecovery.savedRestartAt })
    .from(stripeEventRecovery)
    .innerJoin(stripeEvents, and(eq(stripeEvents.gymId, gymId), eq(stripeEvents.id, stripeEventRecovery.eventId)))
    .where(and(eq(stripeEventRecovery.gymId, gymId), isNull(stripeEvents.processedAt), isNotNull(stripeEvents.error),
      isNotNull(stripeEventRecovery.restartedAt), not(closedRecovery)))
    .for('update', { of: stripeEventRecovery, skipLocked: true });
  const start = startAfter(now, rows.flatMap(row => [row.failedAt, row.restartedAt, row.savedRestartAt]));
  for (let index = 0; index < rows.length; index += 500)
    await tx.update(stripeEventRecovery).set({ restartedAt: start, savedRestartAt: start })
      .where(and(eq(stripeEventRecovery.gymId, gymId), inArray(stripeEventRecovery.id, rows.slice(index, index + 500).map(row => row.id))));
  return start;
}

/**
 * An event a saved key queued again that hasn't failed under it: its stored row's ID, the provider's event ID, where its
 * count stands (`restartedAt`), and the start its own requeue job goes by (`ownStart`): the save's (`savedRestartAt`), or
 * `restartedAt` on a row restarted before that was recorded.
 */
export interface UntriedEvent { id: string; eventId: string; restartedAt: Date; ownStart: Date }

/** The untried events among `eventIds`. */
export async function untriedEvents(tx: Transaction, gymId: string, eventIds: string[]): Promise<UntriedEvent[]> {
  const rows = await tx.select({ id: stripeEvents.id, eventId: stripeEvents.eventId, restartedAt: stripeEventRecovery.restartedAt,
    savedRestartAt: stripeEventRecovery.savedRestartAt })
    .from(stripeEvents).innerJoin(stripeEventRecovery, recoveryOf(gymId, stripeEvents.id))
    .where(and(unprocessed(gymId), inArray(stripeEvents.id, eventIds), untriedSinceSave, not(closedRecovery)));
  return rows.map(({ savedRestartAt, restartedAt, ...row }) => ({ ...row, restartedAt: restartedAt!,
    ownStart: savedRestartAt ?? restartedAt! }));
}

/**
 * The idempotency key of an event's own requeue job, queued for the save that gave its events the start `start`. It names
 * that start, so the sweep finds the job if it fails and passes it over once a later save starts the event again.
 */
export const ownRequeueKey = (eventId: string, start: Date) => eventId + ':' + start.toISOString();

const ownRequeuePayload = z.object({ eventId: z.string() });

/** For a put-back after an event's own requeue job used its attempts. */
export interface FailedOwnRequeue {
  /** The own requeue jobs' name. */
  job: string;
  /** Whether a failed job was queued for the save the event still counts from. */
  queuedFor: (event: UntriedEvent) => boolean;
  /** The calling job's ID while it still runs, so it doesn't count as another one. */
  jobId?: string;
}

/**
 * For events the current key won't try (`eventIds`, at most a page): a key save's requeue skipped them, or an event's
 * own requeue job used its attempts. One a saved key queued again and that hasn't failed under it counts as tried again,
 * with `restartedAt` set back to its failure time, so it goes on not blocking a disconnect. For a skipped event that
 * holds also when a later save restarted it before the requeue ran, or a try that didn't count failed under it, since
 * the current key won't try it either way. A failed own job passes `failed`, which keeps to the save that job was queued
 * for, and leaves an event that another own job still waits or runs for, since that one hasn't tried yet. One whose
 * dispatch job still waits or runs keeps blocking until that try fails. The row is changed only while it holds the start
 * read before the jobs were checked: a save or a fresh start since leaves it for that save's requeue.
 */
export async function putBackSkipped(
  options: { job: string; scope: typeof forGym; recovery?: JobRecovery | undefined }, gymId: string, eventIds: string[],
  failed?: FailedOwnRequeue,
): Promise<void> {
  const { job, scope, recovery } = options;
  if (!eventIds.length || !recovery?.unfinishedJobs || (failed && !recovery.unfinishedPayloads)) return;
  let untried = await scope(gymId, tx => untriedEvents(tx, gymId, eventIds));
  if (failed) untried = untried.filter(failed.queuedFor);
  if (!untried.length) return;
  const waiting = new Set(await recovery.unfinishedJobs(job, untried.map(row => row.id), { gymId }));
  // The provider's IDs of the events another own job still waits or runs for.
  const others = new Set(failed ? (await recovery.unfinishedPayloads!(failed.job, { gymId }))
    .flatMap(other => other.jobId === failed.jobId ? [] : ownRequeuePayload.safeParse(other.payload).data?.eventId ?? []) : []);
  const starts = new Map(untried.filter(row => !waiting.has(row.id) && !others.has(row.eventId))
    .map(row => [row.id, row.restartedAt.getTime()]));
  if (!starts.size) return;
  await scope(gymId, async tx => {
    await lockStoredEvents(tx, gymId, [...starts.keys()]);
    const rows = await tx.select({ id: stripeEvents.id, failedAt: stripeEvents.failedAt, restartedAt: stripeEventRecovery.restartedAt })
      .from(stripeEvents).innerJoin(stripeEventRecovery, recoveryOf(gymId, stripeEvents.id))
      .where(and(unprocessed(gymId), inArray(stripeEvents.id, [...starts.keys()]), untriedSinceSave, not(closedRecovery)));
    for (const row of rows) {
      if (row.restartedAt!.getTime() !== starts.get(row.id)) continue;
      await tx.update(stripeEventRecovery).set({ restartedAt: row.failedAt }).where(recoveryOf(gymId, row.id));
    }
  });
}

/** The event's `restartedAt`, which a dispatch reads before it resolves the key (`discountEarlierAttempt`). */
export async function recoveryStart(tx: Transaction, gymId: string, eventId: string): Promise<Date | null> {
  return (await recoveryState(tx, gymId, eventId)).restartedAt;
}

/**
 * Before the failure marker of a dispatch that read `began` (`recoveryStart`), in the same transaction: when a saved key
 * has started the event again since, the attempt may have used the key before it, so it doesn't count as a try. An event
 * that already counts as tried under the current key (a try failed under it, or its requeue skipped it) stays so.
 * Comparing the stored value, not times, keeps this right when processes' clocks differ.
 */
export async function discountEarlierAttempt(tx: Transaction, gymId: string, eventId: string, began: Date | null, failedAt: Date): Promise<void> {
  const [row] = await tx.select({ failedAt: stripeEvents.failedAt }).from(stripeEvents)
    .where(and(eq(stripeEvents.gymId, gymId), eq(stripeEvents.id, eventId))).for('update');
  if (!row) return;
  await tx.update(stripeEventRecovery).set({ restartedAt: justAfter(failedAt) })
    .where(and(recoveryOf(gymId, eventId), isNotNull(stripeEventRecovery.restartedAt),
      row.failedAt ? gt(stripeEventRecovery.restartedAt, row.failedAt) : undefined,
      began ? ne(stripeEventRecovery.restartedAt, began) : undefined));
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
    lastDispatchStamp: stripeEventRecovery.lastDispatchStamp, restartedAt: stripeEventRecovery.restartedAt,
    savedRestartAt: stripeEventRecovery.savedRestartAt,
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
    ? { ...state, resets: state.resets + 1, ...isClosed(state) ? { exhaustedAt: null, restartedAt: null, savedRestartAt: null } : {},
      lastResetAt: now, lastResetStamp: stamp, lastDispatchStamp: stamp }
    : { resets: 0, lastResetAt: null, lastResetStamp: null, exhaustedAt: stamp, lastDispatchStamp: stamp, restartedAt: null,
      savedRestartAt: null };
  await saveRecovery(tx, gymId, eventId, next);
  return next;
}
async function saveRecovery(tx: Transaction, gymId: string, eventId: string, state: RecoveryState): Promise<void> {
  await tx.insert(stripeEventRecovery).values({ gymId, eventId, ...state })
    .onConflictDoUpdate({ target: [stripeEventRecovery.gymId, stripeEventRecovery.eventId], set: state });
}

/**
 * Resets failed original dispatch jobs for a redelivered event and audits each reset under the event's row lock.
 * `queued` is the event's dispatch job: when an exhausted event has no failed one, that job was queued anew in place of a
 * deleted one, so it counts as a reset too and the sweep follows the event again. `savedKey`, set by a saved key's
 * requeue, starts a failed event's count again, also while its job is still queued or running. Its `start` is the one
 * that save gave, kept unless a later save already gave one; an earlier release's job names none.
 */
export function resetRedeliveredDispatch(
  options: { job: string; scope: typeof forGym; clock: Clock; recovery: JobRecovery },
  gymId: string,
  eventId: string,
  queued?: string,
  savedKey?: { start: Date | null },
): Promise<number> {
  return withJobTransaction(options.scope, gymId, async transaction => {
    const { tx } = transaction;
    const [row] = await tx.select({ error: stripeEvents.error, failedAt: stripeEvents.failedAt }).from(stripeEvents)
      .where(and(eq(stripeEvents.gymId, gymId), eq(stripeEvents.id, eventId), isNull(stripeEvents.processedAt))).for('update');
    // A replay that processed the event before this lock leaves its failed original job alone, as the sweep does.
    if (!row) return 0;
    const now = options.clock.now();
    let reset = 0, state = await recoveryState(tx, gymId, eventId);
    const failures = await options.recovery.failedJobs(options.job, [eventId], { gymId }, transaction);
    for (const failed of failures) {
      if (!await options.recovery.retryFailed(failed.jobId, { gymId, runAt: now }, transaction)) continue;
      state = await recordDispatch(tx, gymId, eventId, state, now, 'reset', { jobId: failed.jobId, at: now.toISOString() });
      reset++;
    }
    if (queued && !failures.length && isClosed(state))
      state = await recordDispatch(tx, gymId, eventId, state, now, 'reset', { jobId: queued, at: now.toISOString() });
    // An event that never failed keeps blocking a disconnect until it is processed. The start is later than the last
    // failure and the last start even when a clock ahead recorded them, and reopens a closed row.
    if (savedKey && (reset || row.error !== null)) await saveRecovery(tx, gymId, eventId, {
      ...state, resets: 1, exhaustedAt: null, restartedAt: startAfter(now, [row.failedAt, state.restartedAt]),
      savedRestartAt: savedKey.start && (!state.savedRestartAt || state.savedRestartAt < savedKey.start)
        ? savedKey.start : state.savedRestartAt,
    });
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

/**
 * Reset the original dispatch (`job`), never a replay or a newly enqueued copy. First, an untried event whose own
 * `requeueJob` used its attempts without putting it back (its last lease ran out, or the put-back failed) is put back.
 */
export function createWebhookInboxRecovery(options: {
  job: string; requeueJob?: string; scope?: typeof forGym; clock?: Clock; recovery?: JobRecovery;
}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return async (gymId: string) => {
    const recovery = options.recovery;
    let recovered = 0, exhausted = 0, cursor: string | undefined;
    if (!recovery) return { recovered, exhausted };
    for (;;) {
      const { rows, untried } = await scope(gymId, async tx => {
        const page = await webhookRecoveryPage(tx, gymId, cursor);
        return { rows: page, untried: options.requeueJob && page.length
          ? await untriedEvents(tx, gymId, page.map(row => row.id)) : [] };
      });
      if (!rows.length) break;
      cursor = rows.at(-1)!.id;
      // Before any reset below: a put-back leaves alone an event whose dispatch job waits.
      if (options.requeueJob && untried.length) {
        try {
          const key = (event: UntriedEvent) => ownRequeueKey(event.id, event.ownStart);
          const lost = new Set((await recovery.failedJobs(options.requeueJob, untried.map(key), { gymId }))
            .map(job => job.idempotencyKey));
          if (lost.size) await putBackSkipped({ job: options.job, scope, recovery }, gymId, untried.map(event => event.id),
            { job: options.requeueJob, queuedFor: event => lost.has(key(event)) });
        } catch (error) {
          logError('billing.webhook.recovery_failed', { gymId }, error);
        }
      }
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
