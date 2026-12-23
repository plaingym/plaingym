// SPDX-License-Identifier: AGPL-3.0-only
import { and, arrayContains, eq, inArray, max, not } from 'drizzle-orm';
import { stripeEvents, writeAudit, type forGym, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { z } from 'zod';
import { logError } from '../../../core/log.js';
import { JobDeferred, withJobTransaction, type JobContext, type JobRecovery, type Jobs, type JobTransaction } from '../../../infra/jobs/index.js';
import { isProviderOutage, type ListedPaymentEvent, type PaymentObjectResult, type Payments } from '../../../infra/payments/index.js';
import { rejectedKey } from '../payments.js';

export const webhookReadBackJob = 'billing.webhooks.read_back';
/** Audited once a read of the events missed while the webhook endpoint was off reaches its end. */
export const missedEventsReadAction = 'billing.webhook.missed_events_read';
/** Audited for each event passed over because Stripe refuses to show the object it is about. */
export const missedEventRefusedAction = 'billing.webhook.missed_event_refused';
const readBackAttempts = 10;
/** Every event of a page is stored and queued in one short transaction. */
const pageSize = 50;
const payloadSchema = z.object({ id: z.string().min(1) });

/**
 * The gym's read of missed events, kept in its stored Stripe settings (`areas/setup/stripe-step.missed.ts`): a
 * disconnect, or a key for another account or mode, drops it, and a later repair or reconnect replaces it under a new ID.
 */
export interface MissedEvents {
  /** The read that hasn't finished, or null. */
  read(gymId: string): Promise<{ id: string; since: Date; cursor?: string } | null>;
  /**
   * Saves how far read `id` got, in the caller's transaction; a null cursor ends it. Null, saving nothing, when the
   * settings no longer hold that read. It locks the gym's row, so the settings can't change before the caller commits.
   * `refused` are the times of the events passed over, whose dates Health names.
   */
  advance(tx: Transaction, gymId: string, id: string, progress: { cursor: string | null; stored: number; refused?: readonly Date[] }):
    Promise<{ since: Date; stored: number } | null>;
}

/**
 * Kept in the payload of an event the job stored, until Stripe delivers that event too: it says nothing about whether
 * webhooks arrive. Earlier releases ignore it.
 */
const readBackMark = { readBack: true };
const markedSchema = z.object({ readBack: z.literal(true) });
export const isReadBack = (payload: unknown) => markedSchema.safeParse(payload).success;
/** The events a webhook delivered, without those only read back. */
export const deliveredEvent = not(arrayContains(stripeEvents.payload, readBackMark));
/** When a webhook last brought the gym a new event, or null. Called inside forGym. */
export async function lastDeliveryAt(tx: Transaction, gymId: string): Promise<Date | null> {
  const [row] = await tx.select({ at: max(stripeEvents.receivedAt) }).from(stripeEvents).where(and(eq(stripeEvents.gymId, gymId), deliveredEvent));
  return row?.at ?? null;
}

/**
 * Lists the events Stripe created while the gym's webhook endpoint was off and stores the gym's own in the inbox, whose
 * unique event ID and one dispatch job per event keep each handled once, however it arrives.
 */
export function createMissedEventReader(options: {
  /** The payments resolver's own record of what was missed; without one there is nothing to read. */
  missed: MissedEvents | undefined;
  paymentsFor: (gymId: string) => Promise<Payments | null>;
  jobs: Jobs;
  recovery?: JobRecovery | undefined;
  dispatchJob: string;
  /** The event types the app handles. */
  types: () => readonly string[];
  scope: typeof forGym;
  clock: Clock;
}) {
  const { scope, clock, jobs } = options;
  /**
   * Whether the event's object is this gym's, by a fresh read: another gym or app may share the Stripe account. With
   * `passRefused`, the path of the object Stripe refuses by itself: the event's own, or one behind it.
   */
  async function own(gymId: string, provider: Payments, event: ListedPaymentEvent, reads: Map<string, Promise<PaymentObjectResult>>, passRefused: boolean):
    Promise<boolean | { refused: string }> {
    if (event.refused) return { refused: event.refused };
    const object = event.objectKind + ':' + event.objectId;
    let read = reads.get(object);
    if (!read) reads.set(object, read = provider.readPaymentObject({ kind: event.objectKind, id: event.objectId }, { passRefused }));
    try {
      const result = await read;
      if (result.status === 'unknown' && result.refused) return { refused: result.refused };
      return result.status === 'found' || result.incompleteBankMethod !== undefined;
    } catch (error) {
      // An error Stripe answered with, or no answer, is retried. An object the app can't read (a kind of payment method
      // it doesn't support) never becomes readable, and must not keep the events after it from being read.
      if (isProviderOutage(error) || typeof (error as { statusCode?: unknown } | null)?.statusCode === 'number') throw error;
      logError('billing.webhook.missed_event_unreadable', { gymId, eventId: event.id, type: event.type }, error);
      return false;
    }
  }
  /**
   * The page's new events that are this gym's, and those to pass over. Several objects that Stripe refuses for events of one
   * kind while it shows none of that kind aren't refused one by one, whatever the key may list, so they fail the read. The
   * objects refused are counted, not the events: one refused charge can be behind several refunds and disputes.
   */
  async function sort(gymId: string, provider: Payments, events: readonly ListedPaymentEvent[], passRefused: boolean) {
    const missed: ListedPaymentEvent[] = [], refused: ListedPaymentEvent[] = [], reads = new Map<string, Promise<PaymentObjectResult>>();
    // Only a refunded charge is looked up before its payment is read, so that type counts apart.
    const kindOf = (event: ListedPaymentEvent) => event.type === 'charge.refunded' ? event.type : event.objectKind;
    const shown = new Set<string>(), objects = new Map<string, Set<string>>();
    for (const event of events) {
      const answer = await own(gymId, provider, event, reads, passRefused), kind = kindOf(event);
      if (typeof answer === 'object') {
        refused.push(event);
        objects.set(kind, (objects.get(kind) ?? new Set()).add(answer.refused));
        continue;
      }
      shown.add(kind);
      if (answer) missed.push(event);
    }
    for (const [kind, paths] of objects)
      if (!shown.has(kind) && paths.size > 1) throw new Error('Stripe refuses every payment object of a kind');
    return { missed, refused };
  }
  /**
   * Reads one page at a time, newest first. Each page commits with the place it reached, where a restart goes on. An object
   * Stripe refuses fails the try, except on the job's last one, which passes over it so that the older events are read.
   */
  async function readPages(id: string, { gymId, timezone, attempt }: JobContext): Promise<void> {
    const passRefused = attempt >= readBackAttempts;
    for (;;) {
      // Read before the key: if the settings change in between, `advance` finds this read gone and nothing is stored.
      const state = await options.missed?.read(gymId);
      if (state?.id !== id) return;
      const provider = await options.paymentsFor(gymId);
      // The read is still wanted, so the job fails: a finished one could never be queued again under this read's ID.
      if (!provider) throw new AppError('unavailable', 'Payments are not set up for this gym');
      const page = await provider.listEventsSince(state.since,
        { limit: pageSize, types: options.types(), passRefused, ...(state.cursor === undefined ? {} : { cursor: state.cursor }) });
      const listed = inArray(stripeEvents.eventId, page.events.map(event => event.id)), inGym = eq(stripeEvents.gymId, gymId);
      const known = new Set((await scope(gymId, tx => tx.select({ eventId: stripeEvents.eventId }).from(stripeEvents).where(and(inGym, listed))))
        .map(row => row.eventId));
      const { missed, refused } = await sort(gymId, provider, page.events.filter(event => !known.has(event.id)), passRefused);
      const more = await withJobTransaction(scope, gymId, async (transaction) => {
        const { tx } = transaction;
        const progress = await options.missed!.advance(tx, gymId, id,
          { cursor: page.nextCursor, stored: missed.length, refused: refused.map(event => event.createdAt) });
        if (!progress) return false;
        for (const event of refused) {
          logError('billing.webhook.missed_event_refused', { gymId, eventId: event.id, type: event.type });
          await writeAudit(tx, { gymId, actorKind: 'system', action: missedEventRefusedAction, targetType: 'gym', targetId: gymId,
            before: null, after: { eventId: event.id, type: event.type, createdAt: event.createdAt.toISOString() }, occurredAt: clock.now() });
        }
        if (missed.length) await tx.insert(stripeEvents).values(missed.map(event => ({ eventId: event.id, gymId, type: event.type,
          payload: { ...event, gymId, ...readBackMark, ...(provider.keyMode ? { livemode: provider.keyMode === 'live' } : {}) }, receivedAt: clock.now() })))
          .onConflictDoNothing({ target: stripeEvents.eventId });
        // One the webhook stored before it could queue its dispatch is queued here too; any other keeps its own job.
        const rows = await tx.select({ id: stripeEvents.id, eventId: stripeEvents.eventId, processedAt: stripeEvents.processedAt })
          .from(stripeEvents).where(and(inGym, listed));
        for (const row of rows) if (!row.processedAt) await jobs.enqueue(options.dispatchJob, { eventId: row.eventId },
          { gymId, timezone, idempotencyKey: row.id, maxAttempts: 10 }, transaction);
        if (page.nextCursor === null) await writeAudit(tx, { gymId, actorKind: 'system', action: missedEventsReadAction, targetType: 'gym',
          targetId: gymId, before: null, after: { since: progress.since.toISOString(), stored: progress.stored }, occurredAt: clock.now() });
        return page.nextCursor !== null;
      });
      if (!more) return;
    }
  }
  return {
    /** Queues read `id` in the transaction that recorded its repair, or tries again one whose job used up its attempts. */
    async queueReadBack(transaction: JobTransaction, read: { id: string; timezone: string }): Promise<void> {
      const { gymId } = transaction;
      await jobs.enqueue(webhookReadBackJob, { id: read.id },
        { gymId, timezone: read.timezone, idempotencyKey: read.id, maxAttempts: readBackAttempts }, transaction);
      for (const job of await options.recovery?.failedJobs(webhookReadBackJob, [read.id], { gymId }, transaction) ?? [])
        await options.recovery!.retryFailed(job.jobId, { gymId, runAt: clock.now() }, transaction);
    },
    async readBack(payload: unknown, context: JobContext): Promise<void> {
      const { id } = payloadSchema.parse(payload);
      try { await readPages(id, context); }
      catch (error) {
        // An outage or rate limit can outlast every attempt, and nothing would queue the read again before the next start.
        // A rejected key doesn't end by itself: saving a new one tries again at once a job whose attempts ran out.
        if (isProviderOutage(error) && !rejectedKey(error)) throw new JobDeferred('Stripe is not answering', { cause: error });
        throw error;
      }
    },
  };
}
