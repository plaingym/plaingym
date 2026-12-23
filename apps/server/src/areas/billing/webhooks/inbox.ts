// SPDX-License-Identifier: AGPL-3.0-only
import { and, count, eq, gte, inArray, isNotNull, isNull, max, min, or } from 'drizzle-orm';
import { auditEvents, forGym, forSystem, paymentAttempts, stripeEvents, uuidv7, writeAudit } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { z } from 'zod';
import type { EnsureCaughtUp } from '../../../core/audit-catchup.js';
import { clock as systemClock } from '../../../core/clock.js';
import { logError, stackFrames, type LogFields } from '../../../core/log.js';
import { recentWebhookFailureMs, type WebhookHealthQuery } from '../../../core/interfaces/webhook-health.js';
import type { JobContext, Jobs, JobRecovery, JobTransaction } from '../../../infra/jobs/index.js';
import type { PaymentEvent, Payments } from '../../../infra/payments/index.js';
import { PaymentWebhookError } from '../../../infra/payments/webhook-error.js';
import { ensureCaughtUp } from '../../../core/ensure-caught-up.js';
import { stripeDisconnected } from '../../settings/stripe-disconnected.js';
import { recordExpiredSessions } from '../expired-sessions.js';
import { createWebhookInboxRecovery, discountEarlierAttempt, ownRequeueKey, putBackSkipped, recoveryStart, resetRedeliveredDispatch,
  restartTriedEvents, untriedEvents, type FailedOwnRequeue } from './inbox-recovery.js';
import { createMissedEventReader, deliveredEvent, isReadBack, type MissedEvents } from './inbox-missed.js';
import { closingEvent, unprocessedStripeEvents } from './inbox-unfinished.js';
import { expiryFinishedAction, latestTestSwitch, stripeSwitchSnapshot, StripeTestModeSwitched, withProviderWrites } from '../stripe-writes.js';

export const webhookDispatchJob = 'billing.webhooks.dispatch';
export const webhookRequeueJob = 'billing.webhooks.requeue';
export interface PaymentsResolver {
  (gymId: string): Promise<Payments | null>;
  /** What the stored key can still read back after its webhook endpoint was off. A resolver without it reads nothing back. */
  readonly missedEvents?: MissedEvents;
}
/** What a handler answers for an event about a payment only a later snapshot than the one restored would have: it is finished unread. */
export interface LostToRestore { lostPaymentIntentId: string }
/**
 * Handlers re-read payment objects through Payments and apply idempotent transitions. `readBack` marks an event the app read
 * back and no webhook has delivered since, and `createdAt` is when Stripe created it, known only for such an event.
 */
export type WebhookHandler = (event: PaymentEvent & { readonly readBack?: true | undefined; readonly createdAt?: Date | undefined },
  context: JobContext & { payments: Payments }) => Promise<LostToRestore | void>;
/**
 * `livemode` is stored with the event: the mode of the key that verified it, which the provider checks against the
 * event's own. Events stored before it was recorded have none.
 */
const eventSchema = z.strictObject({
  id: z.string().min(1), type: z.string().min(1), gymId: z.uuid(), objectId: z.string().min(1),
  objectKind: z.enum(['charge', 'checkout', 'setup', 'payment_method', 'refund', 'dispute']),
  livemode: z.boolean().optional(),
});
// A newer release may persist more fields. An older reader keeps the fields it knows after rollback.
const storedEventSchema = z.object({ ...eventSchema.shape, readBack: z.literal(true).optional(), createdAt: z.coerce.date().optional() });
/** Audited when a Stripe test-mode event is finished, unread, for a gym whose key is now live. */
export const testEventSkippedAction = 'billing.webhook.test_event_skipped';
/** Audited when an event is finished, unread, because a restore lost the invoice and attempt of the payment it is about. */
export const restoredEventSkippedAction = 'billing.webhook.restored_event_skipped';
/**
 * The billing handlers' own fixed failure texts. A failed handler's message is logged only when it is one of
 * these, thrown as a plain `Error`; any other text (a provider's, or one holding an ID or a name) is left out.
 */
export const handlerFailureReasons: ReadonlySet<string> = new Set([
  'Payments are not configured for this gym', 'Billing retry runner is not configured',
  'Webhook payment object is unresolved', 'Payment success time is unresolved', 'Checkout link gym mismatch',
  'Checkout link session is unresolved', 'Checkout link session mismatch', 'Checkout link association is unresolved',
  'Webhook PaymentIntent is unresolved', 'Webhook payment gym mismatch', 'Webhook invoice is unmatched or ambiguous',
  'Webhook invoice is unresolved', 'Webhook payment customer mismatch', 'Webhook attempt is unresolved',
  'Webhook payment amount mismatch', 'Webhook bank account mismatch', 'Refund payment is unresolved',
  'Dispute payment is unresolved', 'Refund payment mismatch', 'Webhook gym mismatch', 'Webhook object kind mismatch',
  'Expected PaymentIntent', 'Refunded charge has no resolved refunds', 'Refund parent mismatch',
  'Checkout gym mismatch', 'Another Checkout page is unresolved', 'Collected payment method is unresolved', 'Completed Checkout setup is unresolved',
  'Payment method creation time is unresolved', 'Saved card household is unresolved', 'Saved card household mismatch',
  'SetupIntent is unresolved', 'SetupIntent gym mismatch', 'Successful SetupIntent has no payment method',
]);
const fixedReasonText = /^[A-Za-z][A-Za-z ]{0,99}$/;
function failureReason(error: unknown) {
  return error instanceof Error && error.constructor === Error && handlerFailureReasons.has(error.message)
    && fixedReasonText.test(error.message) ? error.message : undefined;
}
const errorIdentifier = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const errorCode = /^[A-Za-z0-9_]{1,32}$/;
function errorNameAndCode(error: unknown) {
  const name = error instanceof Error && errorIdentifier.test(error.name) ? error.name : typeof error;
  const code = error instanceof Error ? (error as unknown as Record<string, unknown>).code : undefined;
  return { name, ...(typeof code === 'string' && errorCode.test(code) ? { code } : {}) };
}
/**
 * A failed handler's diagnostics, built here rather than by the shared logger: the error's name and code, its
 * stack frames, and its cause's name and code. No field is read from message text. Frames come from the shared
 * logger's `stackFrames`, taken only after the stack's exact `name: message` header, so a multiline message never
 * passes for a frame.
 */
export function handlerFailureFields(error: unknown): LogFields {
  const { name, code } = errorNameAndCode(error);
  const fields: Record<string, string> = { errorName: name, ...(code ? { errorCode: code } : {}) };
  if (error instanceof Error) {
    const frames = stackFrames(error);
    if (frames.length > 0) fields.errorFrames = frames.join('\n');
  }
  if (error instanceof Error && error.cause !== undefined) {
    const cause = errorNameAndCode(error.cause);
    fields.causeName = cause.name;
    if (cause.code) fields.causeCode = cause.code;
  }
  return fields;
}
// Read from a stored job: unknown keys are ignored for the same reason.
const dispatchSchema = z.object({ eventId: z.string().min(1), replay: z.boolean().optional() });
// An earlier release's payload also lists the events its save restarted; the job reads their recovery rows instead.
// `restartedAt`: the start the save gave its events; in an event's own job, the save's start the event counted from when
// it was queued (`ownStart`), or null when a key had started none it still waits on. `savedStart`, only in an own job: the
// start its own save gave, which differs when that save found the recovery row locked or the event untouched by a key.
const requeueSchema = z.object({ sameAccount: z.boolean(), eventId: z.string().min(1).optional(),
  restartedAt: z.string().nullable().optional(), savedStart: z.string().optional() });
const requeueAttempts = 10;

export function createWebhookInbox(options: {
  paymentsFor: PaymentsResolver;
  jobs: Jobs;
  recovery?: JobRecovery;
  gymSettings: { get(gymId: string): Promise<{ timezone: string }> };
  clock?: Clock;
  scope?: typeof forGym;
  system?: typeof forSystem;
  /** Run before a redelivery resets its failed dispatch, so the resets an earlier release only audited count. */
  caughtUp?: EnsureCaughtUp;
}) {
  const scope = options.scope ?? forGym, system = options.system ?? forSystem, clock = options.clock ?? systemClock;
  const caughtUp = options.caughtUp ?? (gymId => ensureCaughtUp(gymId, scope));
  const handlers = new Map<string, WebhookHandler>();
  const match = (gymId: string, eventId: string) => and(eq(stripeEvents.gymId, gymId), eq(stripeEvents.eventId, eventId));
  const notSetUp = () => new AppError('unavailable', 'Payments are not set up for this gym');
  /**
   * Whether a stored event is from Stripe test mode: its recorded `livemode`, or, for one stored before that was recorded,
   * whether it arrived before the gym's latest switch from test to live (the key was a test key until then).
   */
  async function testMode(gymId: string, row: typeof stripeEvents.$inferSelect, event: z.infer<typeof eventSchema>) {
    if (event.livemode !== undefined) return !event.livemode;
    return scope(gymId, async (tx) => {
      const latest = await latestTestSwitch(tx, gymId);
      return latest !== null && row.receivedAt < latest.occurredAt;
    });
  }
  async function stored(gymId: string, eventId: string) {
    return scope(gymId, async (tx) => (await tx.select().from(stripeEvents).where(match(gymId, eventId)))[0]);
  }
  /**
   * Queues a stored event's one dispatch job, or recovers the one that used all its attempts; the reset counts toward the
   * sweep's limit. Only this gym's failed original job is reset, never queued or running work. Only a call that finds one
   * waits for the catch-up, and so does one that queues the job anew while the event has an error marker (the job was
   * deleted, and a release that was rolled back may have audited its exhaustion); the reset checks again under the event's
   * row lock. An exhausted event always has an error marker, so a first delivery never takes that lock. `savedKey`, from a
   * saved key's requeue, starts a failed event's count again.
   */
  async function queueDispatch(gymId: string, timezone: string, row: { id: string; eventId: string; error: string | null },
    savedKey?: { start: Date | null }) {
    if (options.recovery && row.error !== null
      && !(await options.recovery.existingJobs?.(webhookDispatchJob, [row.id], { gymId }) ?? [row.id]).length) await caughtUp(gymId);
    const { jobId } = await options.jobs.enqueue(webhookDispatchJob, { eventId: row.eventId },
      { gymId, timezone, idempotencyKey: row.id, maxAttempts: 10 });
    if (!options.recovery) return;
    const failed = (await options.recovery.failedJobs(webhookDispatchJob, [row.id], { gymId })).length > 0;
    if (failed) await caughtUp(gymId);
    if (failed || row.error !== null)
      await resetRedeliveredDispatch({ job: webhookDispatchJob, scope, clock, recovery: options.recovery }, gymId, row.id, jobId, savedKey);
  }
  const skip = (gymId: string, ids: string[], failed?: FailedOwnRequeue) =>
    putBackSkipped({ job: webhookDispatchJob, scope, recovery: options.recovery }, gymId, ids, failed);
  /** A requeue job's work: the gym's whole list, or the one event of an event's own job (`eventId`). */
  async function queueAgain(input: z.infer<typeof requeueSchema>, { gymId, timezone, jobId }: JobContext) {
    const { sameAccount, eventId } = input;
    const start = input.savedStart ?? input.restartedAt, savedKey = { start: start ? new Date(start) : null };
    const provider = await options.paymentsFor(gymId);
    let cursor: string | undefined;
    for (;;) {
      let rows: (typeof stripeEvents.$inferSelect)[];
      if (eventId === undefined) rows = await scope(gymId, tx => unprocessedStripeEvents(tx, gymId, cursor, 100));
      else {
        const row = cursor === undefined ? await stored(gymId, eventId) : undefined;
        rows = row && !row.processedAt ? [row] : [];
      }
      if (!rows.length) break;
      cursor = rows.at(-1)!.id;
      // Disconnected again: the next saved key queues them, and every event is skipped.
      if (!provider) {
        await skip(gymId, rows.map(row => row.id));
        continue;
      }
      for (const row of rows) {
        try {
          const event = storedEventSchema.parse(row.payload);
          // A test event never runs with a live key, whatever its account: dispatch finishes it unread.
          const unread = provider.keyMode === 'live' && await testMode(gymId, row, event);
          if (provider.keyMode === 'test' && event.livemode === true) { await skip(gymId, [row.id]); continue; }
          // The save had nothing of the gym's own to check the account with, so the event's own object decides.
          if (!unread && !sameAccount && (await provider.readPaymentObject({ kind: event.objectKind, id: event.objectId })).status !== 'found') {
            await skip(gymId, [row.id]);
            continue;
          }
          await queueDispatch(gymId, timezone, row, savedKey);
        } catch (error) {
          logError('billing.webhook.requeue_failed', { gymId, eventId: row.eventId, ...handlerFailureFields(error) });
          if (eventId !== undefined) throw error;
          await queueOwnRequeue(input, row, { gymId, timezone, jobId });
        }
      }
    }
  }
  /**
   * Gives an event the whole list's job (`list`) couldn't queue a job of its own, so retrying it retries no other event.
   * Its key is the save's own, never the event's current start, so a retry of the list's job queues no second one, and a
   * save that found the recovery row locked doesn't get an earlier save's job. An earlier release's list names no start.
   */
  async function queueOwnRequeue(list: z.infer<typeof requeueSchema>, row: typeof stripeEvents.$inferSelect,
    { gymId, timezone, jobId }: Pick<JobContext, 'gymId' | 'timezone' | 'jobId'>) {
    const start = await scope(gymId, async tx => (await untriedEvents(tx, gymId, [row.id]))[0]?.ownStart);
    await options.jobs.enqueue(webhookRequeueJob,
      { sameAccount: list.sameAccount, eventId: row.eventId, restartedAt: start?.toISOString() ?? null,
        ...(list.restartedAt ? { savedStart: list.restartedAt } : {}) }, { gymId, timezone,
        idempotencyKey: list.restartedAt ? ownRequeueKey(row.id, new Date(list.restartedAt)) : jobId + ':' + row.id, maxAttempts: requeueAttempts });
  }
  return {
    ...createMissedEventReader({ missed: options.paymentsFor.missedEvents, paymentsFor: options.paymentsFor, jobs: options.jobs,
      recovery: options.recovery, dispatchJob: webhookDispatchJob, types: () => [...handlers.keys()], scope, clock }),
    recoverFailed: createWebhookInboxRecovery({ job: webhookDispatchJob, requeueJob: webhookRequeueJob, scope, clock,
      ...(options.recovery ? { recovery: options.recovery } : {}) }),
    register(type: string, handler: WebhookHandler) {
      if (!type || handlers.has(type)) throw new Error('Duplicate or empty webhook handler');
      handlers.set(type, handler);
    },
    async receive(gymId: string, body: Uint8Array, signature: string): Promise<void> {
      // Verification and any provider ownership lookups must finish before the inbox write.
      const provider = await options.paymentsFor(gymId);
      if (!provider) throw notSetUp();
      const event = eventSchema.parse(await provider.parseWebhook(body, signature));
      if (event.gymId !== gymId) throw new PaymentWebhookError('webhook_not_for_gym');
      const { timezone } = await options.gymSettings.get(gymId);
      const payload = provider.keyMode ? { ...event, livemode: provider.keyMode === 'live' } : event;
      await system((tx) => tx.insert(stripeEvents).values({ eventId: event.id, gymId, type: event.type,
        payload, receivedAt: clock.now() }).onConflictDoNothing({ target: stripeEvents.eventId }));
      // A delivery can die after insertion but before enqueue. A duplicate repairs that gap;
      // the queue's persistent idempotency key still creates only one dispatch job.
      const row = await stored(gymId, event.id);
      // One already read back has now arrived by webhook, so from here on it counts as delivered.
      if (row && isReadBack(row.payload)) await scope(gymId, tx => tx.update(stripeEvents).set({ payload, receivedAt: clock.now() })
        .where(match(gymId, event.id)));
      if (!row || row.processedAt) return;
      await queueDispatch(gymId, timezone, row);
    },
    /**
     * Called in the transaction that saves a Stripe key, so the job exists only if the key was saved. It queues the gym's
     * unprocessed events again: their retries may have run out while no key worked. `sameAccount` says the save read, with
     * the new key, an object the app made or linked at Stripe (not an imported one).
     */
    async keySaved(transaction: JobTransaction, save: { id: string; timezone: string; sameAccount: boolean }): Promise<void> {
      const { tx, gymId } = transaction;
      if (!(await unprocessedStripeEvents(tx, gymId, undefined, 1)).length) return;
      const start = await restartTriedEvents(tx, gymId, clock.now());
      await options.jobs.enqueue(webhookRequeueJob, { sameAccount: save.sameAccount, restartedAt: start.toISOString() },
        { gymId, timezone: save.timezone, idempotencyKey: save.id, maxAttempts: requeueAttempts }, transaction);
    },
    /**
     * Queues the unprocessed events of the saved key's account and mode, as a redelivery would, and under a live key the
     * leftover test events, which dispatch finishes unread. One it can't queue gets a job of its own (`eventId`), so
     * retrying that one gives the others no second fresh start. An event it skips, or whose own job runs out of attempts,
     * goes back to not blocking a disconnect if a save had restarted it from there (`putBackSkipped`); the sweep does that
     * for an own job whose last lease ran out. An own job that fails leaves the event while another one for it has yet to
     * finish.
     */
    async requeue(payload: unknown, context: JobContext): Promise<void> {
      const input = requeueSchema.parse(payload);
      try {
        await queueAgain(input, context);
      } catch (error) {
        const { gymId } = context, { eventId, restartedAt } = input;
        // An event's own job on its last attempt: the key won't queue the event, wherever the attempt failed.
        if (eventId !== undefined && context.attempt >= requeueAttempts) {
          try {
            const row = await stored(gymId, eventId);
            // Left alone once a later save started it again. An earlier release's job names no start.
            if (row) await skip(gymId, [row.id], { job: webhookRequeueJob, jobId: context.jobId,
              queuedFor: event => restartedAt === undefined || event.ownStart.toISOString() === restartedAt });
          } catch (putBackError) {
            logError('billing.webhook.requeue_failed', { gymId, eventId, ...handlerFailureFields(putBackError) });
          }
        }
        throw error;
      }
    },
    async dispatch(payload: unknown, context: JobContext): Promise<void> {
      const input = dispatchSchema.parse(payload);
      const logFailure = (error: unknown, type?: string) => {
        const reason = failureReason(error);
        logError('billing.webhooks.handler_failed', { gymId: context.gymId, eventId: input.eventId,
          ...(type ? { type } : {}), ...(reason ? { reason } : {}), ...handlerFailureFields(error) });
      };
      let row: Awaited<ReturnType<typeof stored>>, began: Date | null;
      try {
        ({ row, began } = await scope(context.gymId, async (tx) => {
          const [event] = await tx.select().from(stripeEvents).where(match(context.gymId, input.eventId));
          return { row: event, began: event ? await recoveryStart(tx, context.gymId, event.id) : null };
        }));
      } catch (error) {
        if (input.replay === true) {
          try {
            await scope(context.gymId, (tx) => tx.update(stripeEvents).set({ error: 'handler_failed', failedAt: clock.now() })
              .where(match(context.gymId, input.eventId)));
          } catch (writeError) {
            logError('billing.webhooks.marker_write_failed', { gymId: context.gymId, eventId: input.eventId }, writeError);
          }
        }
        logFailure(error);
        throw error;
      }
      if (!row || (row.processedAt && !input.replay)) return;
      try {
        const event = storedEventSchema.parse(row.payload);
        if (event.gymId !== context.gymId || event.id !== row.eventId || event.type !== row.type)
          throw new Error('Invalid stored webhook identity');
        const handler = handlers.get(event.type);
        const switched = handler ? await scope(context.gymId, tx => stripeSwitchSnapshot(tx, context.gymId)) : null;
        const payments = handler ? await options.paymentsFor(context.gymId) : null;
        // An expiry or cancellation stored just after a disconnect, usually one the disconnect caused: it reports no money
        // and the disconnect already dropped the page, so it is finished unread. Any other event waits for a key.
        if (handler && !payments && !(closingEvent(event.type) && await scope(context.gymId, tx => stripeDisconnected(tx, context.gymId))))
          throw notSetUp();
        // The live key can't read a test-mode object, so its handler would fail every retry: the event is finished unread.
        let skipped = payments?.keyMode === 'live' && await testMode(context.gymId, row, event), lost: LostToRestore | void;
        if (handler && payments && !skipped) {
          const handle = () => handler(event, { ...context, payments });
          try {
            lost = event.livemode === true ? await handle() : await withProviderWrites(payments, context.gymId, switched, handle);
          } catch (error) {
            if (!(error instanceof StripeTestModeSwitched)) throw error;
            skipped = true;
          }
        }
        await scope(context.gymId, async (tx) => {
          await tx.update(stripeEvents).set({ processedAt: clock.now(), error: null, failedAt: null }).where(match(context.gymId, input.eventId));
          if (skipped) await writeAudit(tx, { gymId: context.gymId, actorKind: 'system', action: testEventSkippedAction,
            targetType: 'stripe_event', targetId: row.id, before: null, after: { eventId: event.id, type: event.type }, occurredAt: clock.now() });
          if (lost) await writeAudit(tx, { gymId: context.gymId, actorKind: 'system', action: restoredEventSkippedAction, targetType: 'stripe_event',
            targetId: row.id, before: null, after: { eventId: event.id, type: event.type, paymentIntentId: lost.lostPaymentIntentId }, occurredAt: clock.now() });
          // An expiry finished without its handler: a disconnect may have left the page open, and an unpaid join's cleanup
          // can't ask Stripe about it without a key.
          if (handler && (skipped || !payments) && event.type === 'checkout.session.expired') {
            await recordExpiredSessions(tx, context.gymId, [event.objectId], clock.now());
            if (!payments) await writeAudit(tx, { gymId: context.gymId, actorKind: 'system',
              action: expiryFinishedAction, targetType: 'stripe_event', targetId: row.id, after: { expiredSessionId: event.objectId }, occurredAt: clock.now() });
          }
        });
      } catch (error) {
        try {
          await scope(context.gymId, async (tx) => {
            const failedAt = clock.now();
            await discountEarlierAttempt(tx, context.gymId, row.id, began, failedAt);
            await tx.update(stripeEvents).set({ error: 'handler_failed', failedAt }).where(match(context.gymId, input.eventId));
          });
        } catch (writeError) {
          logError('billing.webhooks.marker_write_failed', { gymId: context.gymId, eventId: input.eventId }, writeError);
        }
        logFailure(error, row.type);
        throw error; // The job queue owns retry/backoff and the attempt limit.
      }
    },
    async replay(gymId: string, eventId: string): Promise<{ jobId: string }> {
      if (!await stored(gymId, eventId)) throw new AppError('not_found', 'Webhook event not found');
      const { timezone } = await options.gymSettings.get(gymId);
      // Replays deliberately bypass both the delivery key and the processed guard.
      return options.jobs.enqueue(webhookDispatchJob, { eventId, replay: true }, {
        gymId, timezone, idempotencyKey: 'replay:' + uuidv7(), maxAttempts: 10,
      });
    },
  };
}
export type WebhookInbox = ReturnType<typeof createWebhookInbox>;

/** System-table ownership stays in the inbox; consumers receive safe per-gym aggregates only. */
export function createWebhookHealthQuery(scope: typeof forGym = forGym, clock: Clock = systemClock): WebhookHealthQuery {
  return { async get(gymId) {
    const since = new Date(clock.now().getTime() - recentWebhookFailureMs);
    return scope(gymId, async (tx) => {
      // An event only read back doesn't show that webhooks arrive. The counts below take it in: it still has to be processed.
      const [times] = await tx.select({ received: max(stripeEvents.receivedAt), processed: max(stripeEvents.processedAt) })
        .from(stripeEvents).where(and(eq(stripeEvents.gymId, gymId), deliveredEvent));
      const [pending] = await tx.select({ total: count() }).from(stripeEvents)
        .where(and(eq(stripeEvents.gymId, gymId), isNull(stripeEvents.processedAt), isNull(stripeEvents.error)));
      const [failed] = await tx.select({ total: count() }).from(stripeEvents)
        .where(and(eq(stripeEvents.gymId, gymId), isNull(stripeEvents.processedAt), isNotNull(stripeEvents.error)));
      const [recent] = await tx.select({ total: count() }).from(stripeEvents)
        .where(and(eq(stripeEvents.gymId, gymId), isNull(stripeEvents.processedAt), isNotNull(stripeEvents.error),
          // A row that failed before failure times were recorded counts by when it was received.
          or(gte(stripeEvents.failedAt, since), and(isNull(stripeEvents.failedAt), gte(stripeEvents.receivedAt, since)))));
      // A save or a new endpoint starts the wait again: earlier charges say nothing about whether webhooks arrive now.
      // occurredAt comes from the service clock that also dates charge attempts; createdAt is the database's own clock.
      const [saved] = await tx.select({ at: max(auditEvents.occurredAt) }).from(auditEvents)
        .where(and(eq(auditEvents.gymId, gymId), inArray(auditEvents.action, ['integrations.stripe_saved',
          'setup.stripe_configured', 'payments.webhook_endpoint_replaced', 'payments.webhook_endpoint_recreated'])));
      const [first] = await tx.select({ at: min(paymentAttempts.createdAt) }).from(paymentAttempts)
        .where(and(eq(paymentAttempts.gymId, gymId), isNotNull(paymentAttempts.paymentIntentId),
          saved?.at ? gte(paymentAttempts.createdAt, saved.at) : undefined));
      return {
        lastReceivedAt: times?.received?.toISOString() ?? null, lastProcessedAt: times?.processed?.toISOString() ?? null,
        pendingCount: pending?.total ?? 0, failedCount: failed?.total ?? 0, recentFailedCount: recent?.total ?? 0,
        firstChargeAttemptAt: first?.at?.toISOString() ?? null,
      };
    });
  } };
}
