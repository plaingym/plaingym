// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, it, vi } from 'vitest';
import { and, asc, eq, inArray } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- EXPLAIN inspects the production query on the disposable database.
import { sql } from 'drizzle-orm';
import { auditEvents, stripeEventRecovery, stripeEvents, uuidv7, type Transaction } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- Each test owns this isolated database's queue rows.
import { jobs } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- ANALYZE needs the table owner on the disposable database.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { isInTransaction } from '@plaingym/shared/transaction';
import { TestClock } from '../../../core/clock.js';
import { setLogSink } from '../../../core/log.js';
import { FakeJobs, PostgresJobs, withJobTransaction } from '../../../infra/jobs/index.js';
import { FakePayments, type PaymentEvent } from '../../../infra/payments/index.js';
import { jobs as billingJobs } from '../jobs.js';
import { configureWebhookInboxJobs, createWebhookInboxJobs } from './inbox.jobs.js';
import { createWebhookHealthQuery, createWebhookInbox, webhookDispatchJob, webhookRequeueJob } from './inbox.js';
import { closedEvent, openEvents, resetRedeliveredDispatch, webhookDispatchRecoveryExhausted, webhookDispatchRetried, webhookRecoveryDelayMs,
  webhookRecoveryLimit, webhookRecoveryPage } from './inbox-recovery.js';
import { webhookRecoveryJob } from './inbox-recovery.jobs.js';
import { unfinishedEventRows, unprocessedStripeEvents } from './inbox-unfinished.js';

const db = useTestDatabase(), factory = createFactories(db);
beforeEach(async () => { await db.forSystem(tx => tx.delete(jobs)); });
async function fixture(scope: typeof db.forGym = db.forGym) {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const clock = new TestClock('2028-03-01T09:00:00Z'), queue = new PostgresJobs({ database: db, clock });
  const provider = new FakePayments(gymId, clock);
  const options = { scope, system: db.forSystem, clock, jobs: queue, recovery: queue,
    paymentsFor: async () => provider, gymSettings: { get: async () => ({ timezone: 'UTC' }) } };
  const build = () => createWebhookInbox(options), inbox = build(), handler = vi.fn(async () => {});
  inbox.register('payment_intent.succeeded', handler);
  for (const job of createWebhookInboxJobs(inbox)) queue.handle(job.id, job.handler);
  const event: PaymentEvent = { id: 'evt_' + gymId, gymId, type: 'payment_intent.succeeded', objectId: 'pi_fixture', objectKind: 'charge' };
  const deliver = async () => {
    const body = new TextEncoder().encode(JSON.stringify(event));
    await inbox.receive(gymId, body, provider.signWebhook(body));
  };
  const stored = async () => (await db.forGym(gymId, tx => tx.select().from(stripeEvents)))[0]!;
  const audits = () => db.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, webhookDispatchRetried))
    .orderBy(asc(auditEvents.occurredAt)));
  const exhaust = async (beforeAttempt?: () => void) => {
    for (let attempt = 0; attempt < 10; attempt++) {
      beforeAttempt?.();
      expect(await queue.runNext()).toBe(true);
      if (attempt < 9) clock.advance(1000 * 2 ** attempt);
    }
  };
  return { gymId, clock, queue, options, build, inbox, handler, deliver, stored, audits, exhaust };
}

/**
 * Inserts dispatch audits as an earlier release wrote them, then saves the event's recovery row as the upgrade copies
 * it from all of the event's dispatch audits: resets at or after the latest exhaustion, the latest of them by stamp
 * (its own `after.at`, else its stamp), and the latest stamp.
 */
async function seedDispatchAudits(gymId: string, eventId: string,
  rows: { action: string; occurredAt: Date; after?: Record<string, unknown> }[]) {
  await db.forGym(gymId, async tx => {
    await tx.insert(auditEvents).values(rows.map(row => ({ gymId, actorKind: 'system' as const, targetType: 'stripe_event',
      targetId: eventId, ...row, after: row.after ?? {} })));
    const audits = await tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, eventId),
      inArray(auditEvents.action, [webhookDispatchRetried, webhookDispatchRecoveryExhausted]))).orderBy(asc(auditEvents.id));
    const time = (audit: { occurredAt: Date }) => audit.occurredAt.getTime();
    const exhaustedAt = Math.max(-Infinity, ...audits.filter(audit => audit.action === webhookDispatchRecoveryExhausted).map(time));
    const resets = audits.filter(audit => audit.action === webhookDispatchRetried && time(audit) >= exhaustedAt);
    const latest = resets.reduce<typeof resets[number] | undefined>((last, audit) => !last || time(audit) >= time(last) ? audit : last, undefined);
    const ownAt = (latest?.after as { at?: string } | undefined)?.at;
    const state = { resets: resets.length, lastResetAt: latest ? (ownAt ? new Date(ownAt) : latest.occurredAt) : null,
      lastResetStamp: latest?.occurredAt ?? null, exhaustedAt: Number.isFinite(exhaustedAt) ? new Date(exhaustedAt) : null,
      lastDispatchStamp: new Date(Math.max(...audits.map(time))) };
    await tx.insert(stripeEventRecovery).values({ gymId, eventId, ...state })
      .onConflictDoUpdate({ target: [stripeEventRecovery.gymId, stripeEventRecovery.eventId], set: state });
  });
}

it('the registered hourly sweep recovers ten failed dispatches without a redelivery and dispatches once', async () => {
  const f = await fixture();
  f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver(); await f.exhaust();
  const saved = await f.stored(), [failed] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  expect(failed).toBeDefined(); expect(f.handler).toHaveBeenCalledTimes(10);
  f.clock.advance(webhookRecoveryDelayMs - 1);
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
  f.clock.advance(1); f.handler.mockResolvedValue();
  configureWebhookInboxJobs(f.inbox);
  const sweep = billingJobs.find(job => job.id === webhookRecoveryJob)!;
  expect(sweep.cron).toBe('17 * * * *');
  const context = { gymId: f.gymId, timezone: 'UTC', clock: f.clock, jobId: uuidv7(), attempt: 1 };
  await Promise.all([sweep.handler({}, context), sweep.handler({}, context)]);
  expect(await f.audits()).toMatchObject([{ targetId: saved.id, after: { jobId: failed!.jobId, delayMs: webhookRecoveryDelayMs } }]);
  expect(await f.queue.runNext()).toBe(true); expect(await f.queue.runNext()).toBe(false);
  expect(f.handler).toHaveBeenCalledTimes(11);
  expect(await f.stored()).toMatchObject({ id: saved.id, payload: saved.payload, receivedAt: saved.receivedAt,
    processedAt: f.clock.now(), error: null });
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
});

it('audits the five-reset limit once across concurrent sweeps and stops paging the failed event', async () => {
  const f = await fixture(); f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver(); await f.exhaust();
  const saved = await f.stored(), [failed] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  for (let reset = 0; reset < webhookRecoveryLimit; reset++) {
    const delay = webhookRecoveryDelayMs * 2 ** reset;
    f.clock.advance(delay - 1);
    expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
    f.clock.advance(1);
    expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 1, exhausted: 0 });
    await f.exhaust();
    expect(await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId })).toMatchObject([{ jobId: failed!.jobId }]);
  }
  f.clock.advance(100 * 86_400_000);
  const outcomes = await Promise.all([f.build().recoverFailed(f.gymId), f.build().recoverFailed(f.gymId)]);
  expect(outcomes.map(outcome => outcome.exhausted).sort()).toEqual([0, 1]);
  const exhausted = await db.forGym(f.gymId, tx => tx.select().from(auditEvents)
    .where(eq(auditEvents.action, webhookDispatchRecoveryExhausted)));
  expect(exhausted).toMatchObject([{ targetId: saved.id, after: { jobId: failed!.jobId, resets: webhookRecoveryLimit } }]);
  const lookup = vi.spyOn(f.queue, 'failedJobs');
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
  expect(lookup).not.toHaveBeenCalled();
  expect(await f.audits()).toHaveLength(webhookRecoveryLimit);
  expect(await createWebhookHealthQuery(db.forGym, f.clock).get(f.gymId)).toMatchObject({
    pendingCount: 0, failedCount: 1, recentFailedCount: 0,
  });
  expect(await f.queue.runNext()).toBe(false);
});

it('reopens automatic recovery after a redelivery resets an exhausted dispatch', async () => {
  const f = await fixture(); f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver(); await f.exhaust();
  const saved = await f.stored(), [failed] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  const sweep = () => f.build().recoverFailed(f.gymId);
  const paged = async () => (await db.forGym(f.gymId, tx => webhookRecoveryPage(tx, f.gymId))).map(row => row.id);
  const closings = () => db.forGym(f.gymId, tx => tx.select().from(auditEvents)
    .where(eq(auditEvents.action, webhookDispatchRecoveryExhausted)).orderBy(asc(auditEvents.occurredAt)));
  const resetAfter = async (resets: number) => {
    const delay = webhookRecoveryDelayMs * 2 ** resets;
    f.clock.advance(delay - 1);
    expect(await sweep()).toEqual({ recovered: 0, exhausted: 0 });
    f.clock.advance(1);
    expect(await sweep()).toEqual({ recovered: 1, exhausted: 0 });
    expect((await f.audits()).at(-1)).toMatchObject({ targetId: saved.id, after: { jobId: failed!.jobId, delayMs: delay } });
    await f.exhaust();
  };
  for (let reset = 0; reset < webhookRecoveryLimit; reset++) await resetAfter(reset);
  expect(await sweep()).toEqual({ recovered: 0, exhausted: 1 });
  expect(await closings()).toMatchObject([{ targetId: saved.id, after: { resets: webhookRecoveryLimit } }]);
  // Closed: a job failed past every delay gets no reset, and the page leaves the event out.
  f.clock.advance(100 * 86_400_000);
  expect(await sweep()).toEqual({ recovered: 0, exhausted: 0 });
  expect(await paged()).not.toContain(saved.id);
  // The redelivery's reset comes after the exhaustion audit, so it reopens recovery as the first reset since then.
  await f.deliver();
  expect(await f.audits()).toHaveLength(webhookRecoveryLimit + 1);
  expect(await paged()).toContain(saved.id);
  await f.exhaust();
  await resetAfter(1);
  expect((await f.audits()).at(-1)).toMatchObject({ after: { delayMs: 1_800_000 } });
  for (let reset = 2; reset < webhookRecoveryLimit; reset++) await resetAfter(reset);
  const outcomes = await Promise.all([sweep(), sweep()]);
  expect(outcomes.map(outcome => outcome.exhausted).sort()).toEqual([0, 1]);
  const [first, second] = await closings();
  expect(await closings()).toHaveLength(2);
  expect(second).toMatchObject({ targetId: saved.id, after: { jobId: failed!.jobId, resets: webhookRecoveryLimit } });
  expect(second!.occurredAt.getTime()).toBeGreaterThan(first!.occurredAt.getTime());
  f.clock.advance(100 * 86_400_000);
  const lookup = vi.spyOn(f.queue, 'failedJobs');
  expect(await sweep()).toEqual({ recovered: 0, exhausted: 0 });
  expect(lookup).not.toHaveBeenCalled();
  expect(await paged()).not.toContain(saved.id);
  expect(await f.audits()).toHaveLength(2 * webhookRecoveryLimit);
});

it('keeps an exhausted event closed until a redelivery resets it, counting and timing only the resets since', async () => {
  const f = await fixture(); f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver(); await f.exhaust();
  const saved = await f.stored(), sweep = () => f.build().recoverFailed(f.gymId);
  // What the sweep reads: whether recovery is closed, and an open event's resets and latest reset time.
  const state = async () => db.forGym(f.gymId, async tx => {
    const closed = (await tx.select({ id: stripeEvents.id }).from(stripeEvents)
      .where(and(eq(stripeEvents.id, saved.id), closedEvent(tx, f.gymId, saved.id)))).length > 0;
    const [open] = await openEvents(tx, f.gymId, [saved.id]);
    return { closed, open: open ? { resets: Number(open.resets ?? 0), lastReset: open.lastReset == null ? null : new Date(open.lastReset) } : null };
  });
  expect(await state()).toEqual({ closed: false, open: { resets: 0, lastReset: null } });
  f.clock.advance(60_000);
  await f.deliver();
  expect(await state()).toEqual({ closed: false, open: { resets: 1, lastReset: f.clock.now() } });
  for (let reset = 1; reset < webhookRecoveryLimit; reset++) {
    await f.exhaust();
    f.clock.advance(webhookRecoveryDelayMs * 2 ** reset);
    expect(await sweep()).toEqual({ recovered: 1, exhausted: 0 });
    expect(await state()).toEqual({ closed: false, open: { resets: reset + 1, lastReset: f.clock.now() } });
  }
  await f.exhaust();
  expect(await sweep()).toEqual({ recovered: 0, exhausted: 1 });
  expect(await state()).toEqual({ closed: true, open: null });
  // Neither later sweeps nor a failed staff replay reopen it.
  f.clock.advance(100 * 86_400_000);
  expect(await sweep()).toEqual({ recovered: 0, exhausted: 0 });
  await expect(f.inbox.dispatch({ eventId: saved.eventId, replay: true },
    { gymId: f.gymId, timezone: 'UTC', clock: f.clock, jobId: uuidv7(), attempt: 1 })).rejects.toThrow('Unavailable');
  expect(await sweep()).toEqual({ recovered: 0, exhausted: 0 });
  expect(await state()).toEqual({ closed: true, open: null });
  // A redelivery from a clock behind the exhaustion reopens it: one reset since, timed by that process's own clock.
  const behind = new TestClock(new Date(f.clock.now().getTime() - 10 * 60_000));
  const skewedProvider = new FakePayments(f.gymId, behind);
  const body = new TextEncoder().encode(JSON.stringify({
    id: saved.eventId, gymId: f.gymId, type: 'payment_intent.succeeded', objectId: 'pi_fixture', objectKind: 'charge',
  }));
  await createWebhookInbox({ ...f.options, clock: behind, paymentsFor: async () => skewedProvider })
    .receive(f.gymId, body, skewedProvider.signWebhook(body));
  expect(await state()).toEqual({ closed: false, open: { resets: 1, lastReset: behind.now() } });
  await f.exhaust();
  f.clock.advance(2 * webhookRecoveryDelayMs);
  expect(await sweep()).toEqual({ recovered: 1, exhausted: 0 });
  expect(await state()).toEqual({ closed: false, open: { resets: 2, lastReset: f.clock.now() } });
  // Every dispatch audit is stamped after the one written before it.
  const stamps = (await db.forGym(f.gymId, tx => tx.select().from(auditEvents)
    .where(inArray(auditEvents.action, [webhookDispatchRetried, webhookDispatchRecoveryExhausted])).orderBy(asc(auditEvents.id))))
    .map(audit => audit.occurredAt.getTime());
  expect(stamps).toHaveLength(2 * webhookRecoveryLimit - 2);
  expect(stamps.every((stamp, index) => index === 0 || stamp > stamps[index - 1]!)).toBe(true);
});

it.each(['redelivery', 'saved key'] as const)('reopens an exhausted event whose dispatch job was deleted when a %s queues it anew', async (by) => {
  const f = await fixture();
  f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver();
  const saved = await f.stored(), before = new Date(f.clock.now().getTime() - 91 * 86_400_000);
  await db.forSystem(tx => tx.delete(jobs));
  await db.forGym(f.gymId, async tx => {
    await tx.update(stripeEvents).set({ error: 'handler_failed', failedAt: before }).where(eq(stripeEvents.id, saved.id));
    await tx.insert(stripeEventRecovery).values({ gymId: f.gymId, eventId: saved.id, resets: 0, exhaustedAt: before, lastDispatchStamp: before });
  });
  if (by === 'redelivery') await Promise.all([f.deliver(), f.deliver()]);
  else {
    await withJobTransaction(db.forGym, f.gymId, transaction => f.inbox.keySaved(transaction, { id: uuidv7(), timezone: 'UTC', sameAccount: true }));
    expect(await f.queue.runNext()).toBe(true);
  }
  // Counted once, as a reset of the old job would be, and open again while it runs.
  expect(await f.audits()).toMatchObject([{ targetId: saved.id, after: { at: f.clock.now().toISOString() } }]);
  expect(await db.forGym(f.gymId, tx => unfinishedEventRows(tx, f.gymId))).toMatchObject([{ id: saved.id }]);
  await f.exhaust();
  const [failed] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  expect((await f.audits())[0]!.after).toMatchObject({ jobId: failed!.jobId });
  f.clock.advance(2 * webhookRecoveryDelayMs);
  expect(await f.inbox.recoverFailed(f.gymId)).toEqual({ recovered: 1, exhausted: 0 });
  f.handler.mockResolvedValue(undefined);
  expect(await f.queue.runNext()).toBe(true);
  expect(await f.stored()).toMatchObject({ processedAt: f.clock.now(), error: null });
});

/**
 * An event whose dispatch used its attempts, which an earlier saved key queued again: it has failed under that key
 * since (`tried`), or not yet. `live` stores it as a live-mode event.
 */
async function restartedEvent(tried: boolean, live = false, scope?: typeof db.forGym) {
  const f = await fixture(scope), provider = (await f.options.paymentsFor())!;
  if (live) provider.keyMode = 'live';
  f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver(); await f.exhaust();
  const saved = await f.stored(), earlier = new Date(f.clock.now().getTime() - 3_600_000);
  await db.forGym(f.gymId, async tx => {
    await tx.update(stripeEvents).set({ error: 'handler_failed', failedAt: tried ? f.clock.now() : earlier }).where(eq(stripeEvents.id, saved.id));
    await tx.insert(stripeEventRecovery).values({ gymId: f.gymId, eventId: saved.id, resets: 1,
      restartedAt: tried ? earlier : f.clock.now(), lastDispatchStamp: earlier });
  });
  const blocking = async () => (await db.forGym(f.gymId, tx => unfinishedEventRows(tx, f.gymId))).map(row => row.id);
  // `sameAccount: false`: the new key can read none of the gym's own objects (a gym with only imported customers),
  // and it can't read the event's object either, so the requeue skips the event.
  const save = (sameAccount = false) => withJobTransaction(db.forGym, f.gymId,
    transaction => f.inbox.keySaved(transaction, { id: uuidv7(), timezone: 'UTC', sameAccount }));
  const failedDispatch = () => f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  const dropRequeues = () => db.forSystem(tx => tx.delete(jobs).where(eq(jobs.name, webhookRequeueJob)));
  const context = () => ({ jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
  return { ...f, provider, saved, earlier, blocking, save, failedDispatch, dropRequeues, context };
}

it.each([true, false])('a saved key whose requeue skips an event with no dispatch waiting puts it back (failed under the earlier key: %s)', async (tried) => {
  const f = await restartedEvent(tried);
  expect(await f.blocking()).toEqual(tried ? [] : [f.saved.id]);
  await f.save();
  expect(await f.blocking()).toEqual([f.saved.id]);
  const queued = await f.failedDispatch();
  expect(await f.queue.runNext()).toBe(true);
  expect(await f.failedDispatch()).toEqual(queued);
  // The new key won't try it, and no try under an earlier key is still to come.
  expect(await f.blocking()).toEqual([]);
  expect(await f.audits()).toEqual([]);
});

it('two saves before the first requeue runs: the skipped event stops blocking once the jobs have run', async () => {
  const f = await restartedEvent(true);
  await f.save();
  f.clock.advance(1000);
  await f.save();
  expect(await f.blocking()).toEqual([f.saved.id]);
  expect(await f.queue.runNext()).toBe(true);
  expect(await f.queue.runNext()).toBe(true);
  expect(await f.queue.runNext()).toBe(false);
  expect(await f.blocking()).toEqual([]);
  expect(await f.audits()).toEqual([]);
});

it('a skipped event whose dispatch still waits blocks until that dispatch fails under the new key', async () => {
  const f = await restartedEvent(true);
  const [failed] = await f.failedDispatch();
  expect(await f.queue.retryFailed(failed!.jobId, { gymId: f.gymId, runAt: new Date(f.clock.now().getTime() + 60_000) })).toBe(true);
  await f.save();
  expect(await f.queue.runNext()).toBe(true);
  expect(await f.blocking()).toEqual([f.saved.id]);
  f.clock.advance(60_000);
  expect(await f.queue.runNext()).toBe(true);
  expect(await f.stored()).toMatchObject({ error: 'handler_failed', failedAt: f.clock.now() });
  expect(await f.blocking()).toEqual([]);
});

it('a test key’s requeue skips a live event and puts it back', async () => {
  const f = await restartedEvent(true, true);
  f.provider.keyMode = 'test';
  await f.save(true);
  expect(await f.blocking()).toEqual([f.saved.id]);
  const queued = await f.failedDispatch();
  expect(await f.queue.runNext()).toBe(true);
  expect(await f.failedDispatch()).toEqual(queued);
  expect(await f.blocking()).toEqual([]);
});

it.each(['the requeue', 'an earlier release'] as const)('a requeue job of one event, queued by %s, puts it back when it skips it', async (by) => {
  const f = await restartedEvent(true);
  const read = vi.spyOn(f.provider, 'readPaymentObject');
  if (by === 'the requeue') {
    read.mockRejectedValueOnce(new Error('Stripe is unavailable'));
    await f.save();
    expect(await f.queue.runNext()).toBe(true);
  } else {
    await f.save();
    await f.dropRequeues();
    // The payload an earlier release wrote, with the restart in it: the job reads the row instead.
    await f.queue.enqueue(webhookRequeueJob, { sameAccount: false, eventId: f.saved.eventId,
      restarted: { start: f.clock.now().toISOString(), tried: [f.saved.id] } }, { gymId: f.gymId, timezone: 'UTC', idempotencyKey: uuidv7(), maxAttempts: 10 });
  }
  expect(await f.blocking()).toEqual([f.saved.id]);
  expect(await f.queue.runNext()).toBe(true);
  expect(read).toHaveBeenLastCalledWith({ kind: 'charge', id: 'pi_fixture' });
  expect(await f.blocking()).toEqual([]);
  expect(await f.audits()).toEqual([]);
});

it('a requeue job of one event that runs out of attempts puts its event back', async () => {
  const f = await restartedEvent(true);
  vi.spyOn(f.provider, 'readPaymentObject').mockRejectedValue(new Error('Stripe is unavailable'));
  await f.save();
  expect(await f.queue.runNext()).toBe(true);
  for (let attempt = 1; attempt <= 10; attempt++) {
    expect(await f.blocking()).toEqual([f.saved.id]);
    expect(await f.queue.runNext()).toBe(true);
    f.clock.advance(3_600_000);
  }
  const [requeue] = await db.forSystem(tx => tx.select().from(jobs).where(and(eq(jobs.name, webhookRequeueJob), eq(jobs.status, 'failed'))));
  expect(requeue).toMatchObject({ attempts: 10 });
  expect(await f.blocking()).toEqual([]);
  expect(await f.failedDispatch()).toHaveLength(1);
});

it.each(['before', 'after'] as const)('a dispatch that began %s the save and fails after the put-back counts as a try under the new key', async (when) => {
  const f = await restartedEvent(true);
  // The save's requeue job runs where the test says, as a direct call.
  const save = async () => { await f.save(); await f.dropRequeues(); };
  if (when === 'after') await save();
  let putBack: string[] | undefined;
  f.handler.mockClear();
  f.handler.mockImplementation(async () => {
    if (when === 'before') await save();
    await f.inbox.requeue({ sameAccount: false }, f.context());
    putBack = await f.blocking();
    f.clock.advance(1000);
    throw new Error('Unavailable');
  });
  // A replay runs apart from the failed dispatch job.
  await f.inbox.replay(f.gymId, f.saved.eventId);
  expect(await f.queue.runNext()).toBe(true);
  expect(f.handler).toHaveBeenCalledTimes(1);
  expect(putBack).toEqual([]);
  expect(await f.stored()).toMatchObject({ error: 'handler_failed', failedAt: f.clock.now() });
  expect(await f.blocking()).toEqual([]);
});

it('an event a redelivery reopened after an exhaustion an earlier release recorded blocks a disconnect when it fails again', async () => {
  const f = await fixture();
  f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver(); await f.exhaust();
  const saved = await f.stored(), exhaustedAt = new Date(f.clock.now().getTime() - 3_600_000);
  const blocking = async () => (await db.forGym(f.gymId, tx => unfinishedEventRows(tx, f.gymId))).map(row => row.id);
  // The upgrade keeps the old exhaustion on the row the redelivery's reset reopened.
  await seedDispatchAudits(f.gymId, saved.id, [{ action: webhookDispatchRecoveryExhausted, occurredAt: exhaustedAt },
    { action: webhookDispatchRetried, occurredAt: new Date(exhaustedAt.getTime() + 60_000) }]);
  expect((await db.forGym(f.gymId, tx => tx.select().from(stripeEventRecovery)))).toMatchObject([{ resets: 1, exhaustedAt, restartedAt: null }]);
  expect(await blocking()).toEqual([saved.id]);
  const [failed] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  expect(await f.queue.retryFailed(failed!.jobId, { gymId: f.gymId, runAt: f.clock.now() })).toBe(true);
  expect(await f.queue.runNext()).toBe(true);
  expect(await f.stored()).toMatchObject({ error: 'handler_failed', failedAt: f.clock.now() });
  expect(await blocking()).toEqual([saved.id]);
  // A saved key's restart still lets it go once it fails under that key.
  f.clock.advance(1000);
  await withJobTransaction(db.forGym, f.gymId, transaction => f.inbox.keySaved(transaction, { id: uuidv7(), timezone: 'UTC', sameAccount: true }));
  expect(await blocking()).toEqual([saved.id]);
  for (let round = 0; round < 3; round++) { while (await f.queue.runNext()); f.clock.advance(60_000); }
  expect((await db.forGym(f.gymId, tx => tx.select().from(stripeEventRecovery)))[0]!.restartedAt).not.toBeNull();
  expect(await blocking()).toEqual([]);
});

it('a saved key whose requeue finds the gym disconnected again puts back the events it restarted', async () => {
  const f = await fixture();
  f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver(); await f.exhaust();
  const saved = await f.stored(), earlier = new Date(f.clock.now().getTime() - 3_600_000);
  await db.forGym(f.gymId, async tx => {
    await tx.update(stripeEvents).set({ error: 'handler_failed', failedAt: f.clock.now() }).where(eq(stripeEvents.id, saved.id));
    await tx.insert(stripeEventRecovery).values({ gymId: f.gymId, eventId: saved.id, resets: 1, restartedAt: earlier, lastDispatchStamp: earlier });
  });
  const blocking = async () => (await db.forGym(f.gymId, tx => unfinishedEventRows(tx, f.gymId))).map(row => row.id);
  await withJobTransaction(db.forGym, f.gymId, transaction => f.inbox.keySaved(transaction, { id: uuidv7(), timezone: 'UTC', sameAccount: true }));
  expect(await blocking()).toEqual([saved.id]);
  // The gym is disconnected before the requeue job runs.
  Object.assign(f.options, { paymentsFor: async () => null });
  expect(await f.queue.runNext()).toBe(true);
  expect(await blocking()).toEqual([]);
  expect(await f.audits()).toEqual([]);
});

/**
 * A restarted event that a saved key's requeue couldn't queue, so it has a requeue job of its own, not yet run. It still
 * blocks a disconnect.
 */
async function ownRequeue(scope?: typeof db.forGym) {
  const f = await restartedEvent(true, false, scope);
  vi.spyOn(f.provider, 'readPaymentObject').mockRejectedValueOnce(new Error('Stripe is unavailable'));
  await f.save();
  expect(await f.queue.runNext()).toBe(true);
  const [queued] = await db.forGym(f.gymId, tx => tx.select().from(jobs)
    .where(and(eq(jobs.name, webhookRequeueJob), eq(jobs.status, 'pending'))));
  const own = async () => (await db.forGym(f.gymId, tx => tx.select().from(jobs).where(eq(jobs.id, queued!.id))))[0]!;
  const payload = (queued!.payload as { value: unknown }).value;
  const recovery = async () => (await db.forGym(f.gymId, tx => tx.select().from(stripeEventRecovery)))[0]!;
  const fail = async (attempts: number) => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      expect(await f.queue.runNext()).toBe(true);
      f.clock.advance(3_600_000);
    }
  };
  /** The last attempt's worker dies: its lease runs out, and the next claim marks the job failed. */
  const loseLastLease = async () => {
    await db.forSystem(tx => tx.update(jobs).set({ status: 'running', attempts: 10, lockToken: uuidv7(),
      lockedUntil: new Date(f.clock.now().getTime() - 1) }).where(eq(jobs.id, queued!.id)));
    expect(await f.queue.runNext()).toBe(false);
    expect(await own()).toMatchObject({ status: 'failed', attempts: 10 });
  };
  const lastAttempt = () => f.inbox.requeue(payload, { ...f.context(), attempt: 10 });
  const loseKey = () => Object.assign(f.options, { paymentsFor: async () => { throw new Error('The key can’t be read'); } });
  expect(await f.blocking()).toEqual([f.saved.id]);
  return { ...f, own, payload, recovery, fail, loseLastLease, lastAttempt, loseKey };
}

it.each(['the key', 'the stored event'])('an event’s own requeue job that fails its last attempt reading %s puts the event back', async (what) => {
  let failNextScope = false;
  const f = await ownRequeue((gymId, fn) => {
    if (!failNextScope) return db.forGym(gymId, fn);
    failNextScope = false;
    return Promise.reject(new Error('The database is unavailable'));
  });
  if (what === 'the key') f.loseKey();
  const before = await f.recovery();
  const attempt = async () => {
    failNextScope = what === 'the stored event';
    await f.fail(1);
    expect(failNextScope).toBe(false);
  };
  // An earlier attempt changes nothing.
  for (let index = 0; index < 9; index++) {
    await attempt();
    expect(await f.recovery()).toEqual(before);
    expect(await f.blocking()).toEqual([f.saved.id]);
  }
  await attempt();
  expect(await f.own()).toMatchObject({ status: 'failed', attempts: 10 });
  // The disconnect's count no longer holds the event.
  expect(await f.blocking()).toEqual([]);
  expect(await f.failedDispatch()).toHaveLength(1);
});

it('the sweep puts back an event whose own requeue job lost its last lease, before it resets the dispatch', async () => {
  const f = await ownRequeue();
  f.loseKey();
  await f.fail(9);
  // Its job still has an attempt left, so the sweep leaves the event, though it resets the dispatch.
  const before = await f.recovery();
  expect(await f.inbox.recoverFailed(f.gymId)).toEqual({ recovered: 1, exhausted: 0 });
  expect(await f.blocking()).toEqual([f.saved.id]);
  expect((await f.recovery()).restartedAt).toEqual(before.restartedAt);
  // That dispatch used its attempts again without a try the event could count.
  await db.forSystem(tx => tx.update(jobs).set({ status: 'failed', attempts: 10 }).where(eq(jobs.name, webhookDispatchJob)));
  await f.loseLastLease();
  expect(await f.blocking()).toEqual([f.saved.id]);
  f.clock.advance(4 * webhookRecoveryDelayMs);
  const count = async () => (await db.forSystem(tx => tx.select({ id: jobs.id }).from(jobs))).length;
  const queued = await count(), { failedAt } = await f.stored();
  expect(await f.inbox.recoverFailed(f.gymId)).toEqual({ recovered: 1, exhausted: 0 });
  expect(await f.blocking()).toEqual([]);
  expect((await f.recovery()).restartedAt).toEqual(failedAt);
  expect(await count()).toBe(queued);
});

it('a failed put-back is logged, leaves the job’s first error, and the sweep tries it again', async () => {
  const f = await ownRequeue(), lines: string[] = [];
  f.loseKey();
  vi.spyOn(f.queue, 'unfinishedJobs').mockRejectedValueOnce(new Error('The queue is unavailable'));
  const previous = setLogSink(line => lines.push(line));
  try {
    await expect(f.lastAttempt()).rejects.toThrow('The key can’t be read');
  } finally { setLogSink(previous); }
  expect(lines.map(line => JSON.parse(line) as Record<string, unknown>)).toMatchObject([
    { event: 'billing.webhook.requeue_failed', gymId: f.gymId, eventId: f.saved.eventId }]);
  expect(await f.blocking()).toEqual([f.saved.id]);
  await f.fail(9);
  await f.loseLastLease();
  await f.inbox.recoverFailed(f.gymId);
  expect(await f.blocking()).toEqual([]);
});

it.each(['its last attempt', 'the sweep'])('an event a newer key restarted is left alone by %s', async (by) => {
  const f = await ownRequeue();
  f.loseKey();
  if (by === 'the sweep') { await f.fail(9); await f.loseLastLease(); }
  f.clock.advance(1000);
  await f.save();
  const restarted = await f.recovery();
  if (by === 'the sweep') await f.inbox.recoverFailed(f.gymId);
  else await expect(f.lastAttempt()).rejects.toThrow('The key can’t be read');
  expect((await f.recovery()).restartedAt).toEqual(restarted.restartedAt);
  expect(await f.blocking()).toEqual([f.saved.id]);
});

it.each(['still waits', 'used its attempts'])('a later requeue under the same start gets the event a job of its own, when the first %s', async (first) => {
  const f = await ownRequeue();
  if (first === 'used its attempts') await f.loseLastLease();
  vi.spyOn(f.provider, 'readPaymentObject').mockRejectedValueOnce(new Error('Stripe is unavailable'));
  // A save that found the event's recovery row locked leaves its start as it was.
  const savedStart = new Date(f.clock.now().getTime() + 1000).toISOString();
  await f.inbox.requeue({ sameAccount: false, restartedAt: savedStart }, f.context());
  const jobsNow = await db.forGym(f.gymId, tx => tx.select().from(jobs).where(eq(jobs.name, webhookRequeueJob)));
  const { id } = await f.own(), later = jobsNow.filter(job => job.status === 'pending' && job.id !== id);
  expect(later.map(job => (job.payload as { value: unknown }).value)).toEqual([{ ...f.payload as object, savedStart }]);
});

it('a retry of the list’s job gives an event it still can’t queue no second job of its own', async () => {
  const f = await restartedEvent(true), requeues = () => db.forGym(f.gymId, tx => tx.select().from(jobs).where(eq(jobs.name, webhookRequeueJob)));
  vi.spyOn(f.provider, 'readPaymentObject').mockRejectedValue(new Error('Stripe is unavailable'));
  await f.save();
  const [list] = await requeues(), payload = (list!.payload as { value: unknown }).value;
  // The first attempt queues the event's own job, then its worker dies before the job is marked done.
  await f.inbox.requeue(payload, { ...f.context(), jobId: list!.id });
  expect(await requeues()).toHaveLength(2);
  await f.inbox.requeue(payload, { ...f.context(), jobId: list!.id, attempt: 2 });
  expect(await requeues()).toHaveLength(2);
  // Also when the event has a later start by then, as its own job gives it.
  await db.forGym(f.gymId, tx => tx.update(stripeEventRecovery).set({ restartedAt: new Date(f.clock.now().getTime() + 5000) }));
  await f.inbox.requeue(payload, { ...f.context(), jobId: list!.id, attempt: 3 });
  expect(await requeues()).toHaveLength(2);
});

it('an event’s own requeue job changes only its gym’s event', async () => {
  const one = await ownRequeue();
  one.loseKey();
  await one.fail(9);
  await one.loseLastLease();
  const other = await ownRequeue();
  other.loseKey();
  await other.fail(9);
  await other.loseLastLease();
  // One gym's job naming the other's event finds nothing.
  await expect(one.inbox.requeue(other.payload, { ...one.context(), attempt: 10 })).rejects.toThrow('The key can’t be read');
  expect(await other.blocking()).toEqual([other.saved.id]);
  await one.inbox.recoverFailed(one.gymId);
  expect(await one.blocking()).toEqual([]);
  expect(await other.blocking()).toEqual([other.saved.id]);
  await other.inbox.recoverFailed(other.gymId);
  expect(await other.blocking()).toEqual([]);
});

/**
 * A restarted event whose replay began before a key was saved and fails after the save's requeue job gave the event a
 * job of its own. The replay is then dropped, so only that own job is left to run, with a key that can't be read.
 */
async function attemptAcrossSave() {
  const f = await restartedEvent(true);
  const requeues = () => db.forGym(f.gymId, tx => tx.select().from(jobs).where(eq(jobs.name, webhookRequeueJob)));
  f.handler.mockClear();
  f.handler.mockImplementationOnce(async () => {
    vi.spyOn(f.provider, 'readPaymentObject').mockRejectedValueOnce(new Error('Stripe is unavailable'));
    await f.save();
    // The gym runs one job at a time, so the save's job runs here as a direct call.
    const [list] = await requeues();
    await f.inbox.requeue((list!.payload as { value: unknown }).value, { ...f.context(), jobId: list!.id });
    await db.forSystem(tx => tx.delete(jobs).where(eq(jobs.id, list!.id)));
    f.clock.advance(1000);
    throw new Error('Unavailable');
  });
  const { jobId } = await f.inbox.replay(f.gymId, f.saved.eventId);
  expect(await f.queue.runNext()).toBe(true);
  expect(f.handler).toHaveBeenCalledTimes(1);
  await db.forSystem(tx => tx.delete(jobs).where(eq(jobs.id, jobId)));
  expect(await requeues()).toHaveLength(1);
  Object.assign(f.options, { paymentsFor: async () => { throw new Error('The key can’t be read'); } });
  const fail = async (attempts: number) => {
    for (let attempt = 0; attempt < attempts; attempt++) {
      expect(await f.queue.runNext()).toBe(true);
      f.clock.advance(3_600_000);
    }
  };
  return { ...f, fail };
}

const recoveryRow = async (gymId: string) => (await db.forGym(gymId, tx => tx.select().from(stripeEventRecovery)))[0]!;
const requeueJobs = (gymId: string) => db.forGym(gymId, tx => tx.select().from(jobs).where(eq(jobs.name, webhookRequeueJob))
  .orderBy(asc(jobs.id)));
const inputOf = (job: { payload: unknown }) => (job.payload as { value: { eventId?: string; restartedAt: string | null } }).value;
/** A run time no test clock reaches, so the job waits. */
const never = new Date('2100-01-01T00:00:00Z');
/** The sweep, with the dispatch it resets failed again, as when that used its attempts without a try the event could count. */
async function sweepAndFailDispatch(f: { gymId: string; inbox: { recoverFailed(gymId: string): Promise<unknown> } }) {
  await f.inbox.recoverFailed(f.gymId);
  await db.forSystem(tx => tx.update(jobs).set({ status: 'failed', attempts: 10 })
    .where(and(eq(jobs.gymId, f.gymId), eq(jobs.name, webhookDispatchJob))));
}

it.each(['its last attempt', 'the sweep'])('an attempt across the save that fails afterwards leaves the event’s own job able to put it back, at %s', async (by) => {
  const f = await attemptAcrossSave();
  // The attempt may have used the old key, so it doesn't count as a try: it moved the event's start, not the save's.
  expect(await f.blocking()).toEqual([f.saved.id]);
  const row = await recoveryRow(f.gymId), [own] = await requeueJobs(f.gymId);
  expect(row.restartedAt!.getTime()).toBeGreaterThan(row.savedRestartAt!.getTime());
  expect(inputOf(own!).restartedAt).toBe(row.savedRestartAt!.toISOString());
  if (by === 'the sweep') vi.spyOn(f.queue, 'unfinishedJobs').mockRejectedValueOnce(new Error('The queue is unavailable'));
  await f.fail(10);
  if (by === 'the sweep') {
    expect(await f.blocking()).toEqual([f.saved.id]);
    await f.inbox.recoverFailed(f.gymId);
  }
  expect(await f.blocking()).toEqual([]);
  expect(await recoveryRow(f.gymId)).toMatchObject({ restartedAt: (await f.stored()).failedAt, savedRestartAt: row.savedRestartAt });
});

it('after an attempt across a save, a newer key still keeps the earlier save’s job from putting the event back', async () => {
  const f = await attemptAcrossSave(), { savedRestartAt } = await recoveryRow(f.gymId);
  f.clock.advance(1000);
  await f.save();
  // The newer save's own requeue hasn't run yet.
  const [, list] = await requeueJobs(f.gymId);
  await db.forSystem(tx => tx.update(jobs).set({ runAt: never }).where(eq(jobs.id, list!.id)));
  expect((await recoveryRow(f.gymId)).savedRestartAt!.getTime()).toBeGreaterThan(savedRestartAt!.getTime());
  await f.fail(10);
  await f.inbox.recoverFailed(f.gymId);
  expect(await f.blocking()).toEqual([f.saved.id]);
});

/** A save that finds the event's recovery row locked, so it gives the event no new start, and whose requeue gives it an own job. */
async function lockedSave(f: Awaited<ReturnType<typeof ownRequeue>>) {
  const first = await f.own();
  f.clock.advance(1000);
  let locked!: () => void, release!: () => void;
  const isLocked = new Promise<void>(resolve => { locked = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const holder = db.forGym(f.gymId, async tx => {
    await tx.select().from(stripeEventRecovery).for('update');
    locked();
    await held;
  });
  await isLocked;
  await f.save();
  release();
  await holder;
  const list = (await requeueJobs(f.gymId)).find(job => job.status === 'pending' && job.id !== first.id)!;
  vi.spyOn(f.provider, 'readPaymentObject').mockRejectedValueOnce(new Error('Stripe is unavailable'));
  await f.inbox.requeue(inputOf(list), { ...f.context(), jobId: list.id });
  await db.forSystem(tx => tx.delete(jobs).where(eq(jobs.id, list.id)));
  const second = (await requeueJobs(f.gymId)).find(job => job.status === 'pending' && job.id !== first.id)!;
  return { first, second, start: new Date(inputOf(list).restartedAt!) };
}

/** Two own jobs that hold one start: a second save found the event's recovery row locked, and couldn't queue the event either. */
async function twoOwnJobs() {
  const f = await ownRequeue(), { first, second } = await lockedSave(f);
  expect(inputOf(second).restartedAt).toBe(inputOf(first).restartedAt);
  const runAt = (id: string, at: Date) => db.forSystem(tx => tx.update(jobs).set({ runAt: at }).where(eq(jobs.id, id)));
  return { ...f, first, second, runAt };
}

it.each(['first', 'second'])('two own jobs with one start leave the event blocking until both have used their attempts, the %s save’s job going first', async (which) => {
  const f = await twoOwnJobs();
  f.loseKey();
  const [early, late] = which === 'first' ? [f.first, f.second] : [f.second, f.first];
  await f.runAt(late.id, never);
  await f.fail(10);
  expect((await requeueJobs(f.gymId)).find(job => job.id === early.id)).toMatchObject({ status: 'failed', attempts: 10 });
  expect(await f.blocking()).toEqual([f.saved.id]);
  // Nor does the sweep put it back while the other one waits.
  await sweepAndFailDispatch(f);
  expect(await f.blocking()).toEqual([f.saved.id]);
  await f.runAt(late.id, f.clock.now());
  await f.fail(10);
  expect(await f.blocking()).toEqual([]);
});

it('the sweep puts back an event with two own jobs once neither waits, after the last lease of each ran out', async () => {
  const f = await twoOwnJobs();
  f.loseKey();
  await f.runAt(f.second.id, never);
  await f.fail(9);
  await f.loseLastLease();
  await sweepAndFailDispatch(f);
  expect(await f.blocking()).toEqual([f.saved.id]);
  await db.forSystem(tx => tx.update(jobs).set({ status: 'failed', attempts: 10 }).where(eq(jobs.id, f.second.id)));
  await f.inbox.recoverFailed(f.gymId);
  expect(await f.blocking()).toEqual([]);
});

it('an own job that queues the event records its save’s start, so the sweep doesn’t put the event back for an earlier save’s failed job', async () => {
  const f = await ownRequeue(), { paymentsFor } = f.options;
  f.loseKey();
  await f.fail(10);
  expect(await f.blocking()).toEqual([]);
  Object.assign(f.options, { paymentsFor });
  const { second, start } = await lockedSave(f);
  expect((await recoveryRow(f.gymId)).savedRestartAt!.getTime()).toBeLessThan(start.getTime());
  await db.forSystem(tx => tx.delete(jobs).where(eq(jobs.id, second.id)));
  // The second save's own job queues the event while an attempt that began before it still runs, and fails afterwards.
  f.handler.mockImplementationOnce(async () => {
    vi.spyOn(f.provider, 'readPaymentObject').mockResolvedValueOnce({ status: 'found' } as never);
    await f.inbox.requeue(inputOf(second), { ...f.context(), jobId: second.id });
    f.clock.advance(1000);
    throw new Error('Unavailable');
  });
  await db.forSystem(tx => tx.update(jobs).set({ runAt: never }).where(and(eq(jobs.gymId, f.gymId), eq(jobs.status, 'pending'))));
  await f.inbox.replay(f.gymId, f.saved.eventId);
  f.handler.mockClear();
  expect(await f.queue.runNext()).toBe(true);
  expect(f.handler).toHaveBeenCalledTimes(1);
  await db.forSystem(tx => tx.update(jobs).set({ status: 'failed', attempts: 10 })
    .where(and(eq(jobs.gymId, f.gymId), eq(jobs.name, webhookDispatchJob))));
  // The newer key hasn't tried it.
  await f.inbox.recoverFailed(f.gymId);
  expect(await f.blocking()).toEqual([f.saved.id]);
  expect(await recoveryRow(f.gymId)).toMatchObject({ savedRestartAt: start });
});

it('another gym’s unfinished requeue job doesn’t hold this gym’s event, also when it names the same provider event', async () => {
  const f = await ownRequeue(), other = uuidv7();
  await factory('gyms', other);
  await f.queue.enqueue(webhookRequeueJob, { sameAccount: false, eventId: f.saved.eventId, restartedAt: null },
    { gymId: other, timezone: 'UTC', idempotencyKey: 'other gym', maxAttempts: 10, runAt: never });
  f.loseKey();
  await f.fail(10);
  expect(await f.blocking()).toEqual([]);
});

it.each(['where its save left it', 'moved by an earlier attempt'])('an event restarted before the save’s start was recorded keeps to where its count stands, %s', async (where) => {
  const f = await ownRequeue(), { failedAt } = await f.stored();
  await db.forGym(f.gymId, tx => tx.update(stripeEventRecovery)
    .set({ savedRestartAt: null, ...where === 'moved by an earlier attempt' ? { restartedAt: new Date(f.clock.now().getTime() + 5000) } : {} }));
  f.loseKey();
  await f.fail(10);
  await f.inbox.recoverFailed(f.gymId);
  if (where === 'where its save left it') {
    expect(await f.blocking()).toEqual([]);
    expect(await recoveryRow(f.gymId)).toMatchObject({ restartedAt: failedAt, savedRestartAt: null });
  } else expect(await f.blocking()).toEqual([f.saved.id]);
});

it('a saved key’s requeue records the save’s start for an event it starts for the first time, and a later retry keeps it', async () => {
  const f = await fixture();
  f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver(); await f.exhaust();
  f.clock.advance(1000);
  await withJobTransaction(db.forGym, f.gymId, transaction => f.inbox.keySaved(transaction, { id: uuidv7(), timezone: 'UTC', sameAccount: true }));
  const [list] = await requeueJobs(f.gymId), start = new Date(inputOf(list!).restartedAt!);
  f.clock.advance(1000);
  const context = { jobId: list!.id, gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock };
  await f.inbox.requeue(inputOf(list!), context);
  expect(await recoveryRow(f.gymId)).toMatchObject({ savedRestartAt: start, restartedAt: f.clock.now() });
  f.clock.advance(1000);
  await f.inbox.requeue(inputOf(list!), { ...context, attempt: 2 });
  expect(await recoveryRow(f.gymId)).toMatchObject({ savedRestartAt: start, restartedAt: f.clock.now() });
});

it('an exhaustion clears the save’s start with the event’s own, as does a reset that reopens one', async () => {
  const f = await restartedEvent(true), start = f.clock.now(), cleared = { restartedAt: null, savedRestartAt: null };
  const set = (values: { resets: number; exhaustedAt: Date | null }) => db.forGym(f.gymId, tx => tx.update(stripeEventRecovery)
    .set({ ...values, restartedAt: start, savedRestartAt: start }));
  await set({ resets: webhookRecoveryLimit, exhaustedAt: null });
  f.clock.advance(webhookRecoveryDelayMs * 2 ** webhookRecoveryLimit);
  expect(await f.inbox.recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 1 });
  expect(await recoveryRow(f.gymId)).toMatchObject(cleared);
  await set({ resets: 0, exhaustedAt: start });
  await f.deliver();
  expect(await recoveryRow(f.gymId)).toMatchObject({ ...cleared, exhaustedAt: null, resets: 1 });
});

it('marks and recovers a terminal dispatch whose stored-event reads failed before the marker path', async () => {
  let failRead = false;
  const f = await fixture(async (gymId, fn) => {
    if (failRead) {
      failRead = false;
      throw new Error('Inbox read interrupted');
    }
    return db.forGym(gymId, fn);
  });
  await f.deliver();
  await f.exhaust(() => { failRead = true; });
  const saved = await f.stored();
  const health = createWebhookHealthQuery(db.forGym, f.clock);
  expect(saved).toMatchObject({ error: null, processedAt: null });
  expect(f.handler).not.toHaveBeenCalled();
  expect(await health.get(f.gymId)).toMatchObject({ pendingCount: 1, failedCount: 0 });
  const [failed] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  expect(failed).toBeDefined();
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
  expect(await f.stored()).toMatchObject({ error: 'dispatch_failed', failedAt: failed!.failedAt, processedAt: null });
  expect(await health.get(f.gymId)).toMatchObject({ pendingCount: 0, failedCount: 1, recentFailedCount: 1 });
  f.clock.advance(webhookRecoveryDelayMs);
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 1, exhausted: 0 });
  expect(await f.audits()).toMatchObject([{ targetId: saved.id, after: { jobId: failed!.jobId } }]);
  expect(await f.queue.runNext()).toBe(true);
  expect(f.handler).toHaveBeenCalledTimes(1);
  expect(await f.stored()).toMatchObject({ id: saved.id, error: null, processedAt: f.clock.now() });
  expect(await health.get(f.gymId)).toMatchObject({ pendingCount: 0, failedCount: 0, recentFailedCount: 0 });
});

it('moves the sweep marker’s failure time to the dispatch’s latest failure after a reset', async () => {
  let failRead = false;
  const f = await fixture(async (gymId, fn) => {
    if (failRead) {
      failRead = false;
      throw new Error('Inbox read interrupted');
    }
    return db.forGym(gymId, fn);
  });
  await f.deliver();
  await f.exhaust(() => { failRead = true; });
  const saved = await f.stored(), health = createWebhookHealthQuery(db.forGym, f.clock);
  const [first] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
  expect(await f.stored()).toMatchObject({ error: 'dispatch_failed', failedAt: first!.failedAt });
  f.clock.advance(8 * 86_400_000);
  expect(await health.get(f.gymId)).toMatchObject({ failedCount: 1, recentFailedCount: 0 });
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 1, exhausted: 0 });
  await f.exhaust(() => { failRead = true; });
  const [second] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  expect(second!.failedAt.getTime()).toBeGreaterThan(first!.failedAt.getTime());
  // Still inside the next cooldown: the sweep records the new failure time without another reset.
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
  expect(await f.stored()).toMatchObject({ error: 'dispatch_failed', failedAt: second!.failedAt, processedAt: null });
  expect(await health.get(f.gymId)).toMatchObject({ failedCount: 1, recentFailedCount: 1 });
});

it('moves a handler_failed row’s failure time forward to its reset job’s latest failure without changing the marker', async () => {
  let failRead = false;
  const f = await fixture(async (gymId, fn) => {
    if (failRead) {
      failRead = false;
      throw new Error('Inbox read interrupted');
    }
    return db.forGym(gymId, fn);
  });
  f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver();
  await f.exhaust();
  const saved = await f.stored(), firstFailedAt = saved.failedAt!, health = createWebhookHealthQuery(db.forGym, f.clock);
  expect(saved).toMatchObject({ error: 'handler_failed', failedAt: firstFailedAt, processedAt: null });
  f.clock.advance(9 * 86_400_000);
  expect(await health.get(f.gymId)).toMatchObject({ failedCount: 1, recentFailedCount: 0 });
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 1, exhausted: 0 });
  await f.exhaust(() => { failRead = true; });
  expect(await f.stored()).toMatchObject({ error: 'handler_failed', failedAt: firstFailedAt, processedAt: null });
  const [second] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  expect(second!.failedAt.getTime()).toBeGreaterThan(firstFailedAt.getTime());
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
  expect(await f.stored()).toMatchObject({ error: 'handler_failed', failedAt: second!.failedAt, processedAt: null });
  expect(await health.get(f.gymId)).toMatchObject({ failedCount: 1, recentFailedCount: 1 });
});

it('leaves a handler_failed row unchanged when its failure time is later than its job’s failure', async () => {
  const f = await fixture();
  f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver();
  await f.exhaust();
  const saved = await f.stored();
  const [failed] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  f.clock.advance(60_000);
  await expect(f.inbox.dispatch({ eventId: saved.eventId, replay: true },
    { gymId: f.gymId, timezone: 'UTC', clock: f.clock, jobId: uuidv7(), attempt: 1 })).rejects.toThrow('Unavailable');
  const laterFailedAt = f.clock.now();
  expect(laterFailedAt.getTime()).toBeGreaterThan(failed!.failedAt.getTime());
  expect(await f.stored()).toMatchObject({ error: 'handler_failed', failedAt: laterFailedAt, processedAt: null });
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
  expect(await f.stored()).toMatchObject({ error: 'handler_failed', failedAt: laterFailedAt, processedAt: null });
});

it('moves a handler_failed row’s failure time only when it predates the latest reset audit', async () => {
  const f = await fixture();
  const queue = new PostgresJobs({ database: db, clock: f.clock });
  const id = uuidv7(), resetAt = new Date(f.clock.now().getTime() - 60_000);
  const afterReset = new Date(f.clock.now().getTime() - 3);
  await db.forGym(f.gymId, tx => tx.insert(stripeEvents).values({
    id, gymId: f.gymId, eventId: 'evt_' + id, type: 'payment_intent.succeeded',
    payload: {}, receivedAt: resetAt, error: 'handler_failed', failedAt: afterReset,
  }));
  await seedDispatchAudits(f.gymId, id, [{ action: webhookDispatchRetried, occurredAt: resetAt }]);
  queue.handle(webhookDispatchJob, async () => { throw new Error('Unavailable'); });
  await queue.enqueue(webhookDispatchJob, { eventId: 'evt_' + id }, { gymId: f.gymId, timezone: 'UTC', idempotencyKey: id, maxAttempts: 1 });
  expect(await queue.runNext()).toBe(true);
  const [failed] = await queue.failedJobs(webhookDispatchJob, [id], { gymId: f.gymId });
  expect(failed!.failedAt.getTime() - afterReset.getTime()).toBe(3);
  f.clock.advance(60_000);
  let scopes = 0;
  const scope: typeof db.forGym = (gymId, fn) => { scopes++; return db.forGym(gymId, fn); };
  const recover = () => createWebhookInbox({ ...f.options, scope, jobs: queue, recovery: queue }).recoverFailed(f.gymId);
  // Failure recorded 3 ms before the job failed and after the reset: no locked transaction, row unchanged.
  expect(await recover()).toEqual({ recovered: 0, exhausted: 0 });
  expect(scopes).toBe(3);
  expect(await f.stored()).toMatchObject({ error: 'handler_failed', failedAt: afterReset, processedAt: null });
  // Failure recorded 1 ms before the reset audit: sweep locks and advances failed_at to the job's failure.
  const beforeReset = new Date(resetAt.getTime() - 1);
  await db.forGym(f.gymId, tx => tx.update(stripeEvents).set({ failedAt: beforeReset }).where(eq(stripeEvents.id, id)));
  scopes = 0;
  expect(await recover()).toEqual({ recovered: 0, exhausted: 0 });
  expect(scopes).toBe(4);
  expect(await f.stored()).toMatchObject({ error: 'handler_failed', failedAt: failed!.failedAt, processedAt: null });
});

it('keeps a handler failure recorded after a reset whose stamp a clock ahead raised past its own clock', async () => {
  let failRead = false;
  const f = await fixture(async (gymId, fn) => {
    if (failRead) {
      failRead = false;
      throw new Error('Inbox read interrupted');
    }
    return db.forGym(gymId, fn);
  });
  f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver(); await f.exhaust();
  const saved = await f.stored(), [failed] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  const resetAt = f.clock.now(), ahead = new Date(resetAt.getTime() + 10 * 60_000);
  await seedDispatchAudits(f.gymId, saved.id, [{ action: webhookDispatchRecoveryExhausted, occurredAt: ahead,
    after: { jobId: failed!.jobId, resets: webhookRecoveryLimit } }]);
  expect(await resetRedeliveredDispatch({ job: webhookDispatchJob, scope: db.forGym, clock: f.clock, recovery: f.queue },
    f.gymId, saved.id)).toBe(1);
  // The stamp follows the exhaustion audit by 1 ms; the reset's own clock read stays in the audit.
  expect(await f.audits()).toMatchObject([{ targetId: saved.id, occurredAt: new Date(ahead.getTime() + 1),
    after: { jobId: failed!.jobId, at: resetAt.toISOString() } }]);
  f.clock.advance(1000);
  await expect(f.inbox.dispatch({ eventId: saved.eventId, replay: true },
    { gymId: f.gymId, timezone: 'UTC', clock: f.clock, jobId: uuidv7(), attempt: 1 })).rejects.toThrow('Unavailable');
  const handlerFailedAt = f.clock.now();
  expect(await f.stored()).toMatchObject({ error: 'handler_failed', failedAt: handlerFailedAt });
  // The reset job then fails before reaching the handler, later than the handler failure and before the stamp.
  await f.exhaust(() => { failRead = true; });
  const [current] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  expect(current!.failedAt.getTime()).toBeGreaterThan(handlerFailedAt.getTime());
  expect(current!.failedAt.getTime()).toBeLessThan(ahead.getTime());
  let scopes = 0;
  const scope: typeof db.forGym = (gymId, fn) => { scopes++; return db.forGym(gymId, fn); };
  expect(await createWebhookInbox({ ...f.options, scope }).recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
  expect(scopes).toBe(3);
  expect(await f.stored()).toMatchObject({ error: 'handler_failed', failedAt: handlerFailedAt, processedAt: null });
});

/**
 * A handler_failed event whose failed dispatch job redeliveries reset, each from a process on its own clock (`resets`,
 * in commit order); the job fails again after each reset, the last time at 10:20, and then one sweep runs.
 */
async function skewedResets(failedAt: string, resets: string[], sweepAt?: string) {
  const f = await fixture();
  const queue = new PostgresJobs({ database: db, clock: f.clock }), id = uuidv7();
  await db.forGym(f.gymId, tx => tx.insert(stripeEvents).values({
    id, gymId: f.gymId, eventId: 'evt_' + id, type: 'payment_intent.succeeded',
    payload: {}, receivedAt: new Date('2028-03-01T09:00:00Z'), error: 'handler_failed', failedAt: new Date(failedAt),
  }));
  queue.handle(webhookDispatchJob, async () => { throw new Error('Unavailable'); });
  await queue.enqueue(webhookDispatchJob, { eventId: 'evt_' + id }, { gymId: f.gymId, timezone: 'UTC', idempotencyKey: id, maxAttempts: 1 });
  expect(await queue.runNext()).toBe(true);
  for (const [n, at] of resets.entries()) {
    expect(await resetRedeliveredDispatch({ job: webhookDispatchJob, scope: db.forGym, clock: new TestClock(at), recovery: queue },
      f.gymId, id)).toBe(1);
    f.clock.set(new Date(n === resets.length - 1 ? '2028-03-01T10:20:00Z' : at));
    expect(await queue.runNext()).toBe(true);
  }
  const [failed] = await queue.failedJobs(webhookDispatchJob, [id], { gymId: f.gymId });
  expect(failed!.failedAt).toEqual(new Date('2028-03-01T10:20:00Z'));
  const audits = await f.audits();
  if (sweepAt) f.clock.set(new Date(sweepAt));
  let scopes = 0;
  const scope: typeof db.forGym = (gymId, fn) => { scopes++; return db.forGym(gymId, fn); };
  const result = await createWebhookInbox({ ...f.options, scope, jobs: queue, recovery: queue }).recoverFailed(f.gymId);
  return { result, scopes, audits, stored: await f.stored(), failed: failed! };
}

it('compares a handler failure with the latest reset’s own time, not an earlier reset’s clock ahead', async () => {
  // The first reset came from a clock ten minutes ahead; the later one from a correct clock, before the handler failure.
  const { result, scopes, audits, stored } = await skewedResets('2028-03-01T10:07:00Z',
    ['2028-03-01T10:10:00Z', '2028-03-01T10:05:00Z']);
  // The later reset's stamp passes the earlier one's, so stamps alone give commit order; each keeps its own clock read.
  expect(audits).toMatchObject([
    { occurredAt: new Date('2028-03-01T10:10:00Z'), after: { at: '2028-03-01T10:10:00.000Z' } },
    { occurredAt: new Date('2028-03-01T10:10:00.001Z'), after: { at: '2028-03-01T10:05:00.000Z' } },
  ]);
  expect(result).toEqual({ recovered: 0, exhausted: 0 });
  // Page, pre-check, empty page: no locked transaction.
  expect(scopes).toBe(3);
  expect(stored).toMatchObject({ error: 'handler_failed', failedAt: new Date('2028-03-01T10:07:00Z'), processedAt: null });
});

it('keeps a handler failure in the locked step when it follows the latest reset’s own time', async () => {
  // Two resets make the cooldown 60 minutes from the job's failure at 10:20, so this sweep takes the locked step.
  const { result, scopes, stored } = await skewedResets('2028-03-01T10:07:00Z',
    ['2028-03-01T10:10:00Z', '2028-03-01T10:05:00Z'], '2028-03-01T11:20:00Z');
  expect(result).toEqual({ recovered: 1, exhausted: 0 });
  expect(scopes).toBe(4);
  expect(stored).toMatchObject({ error: 'handler_failed', failedAt: new Date('2028-03-01T10:07:00Z'), processedAt: null });
});

it('moves a handler failure that predates the latest reset’s own time to its job’s failure', async () => {
  const { result, scopes, stored, failed } = await skewedResets('2028-03-01T10:00:00Z', ['2028-03-01T10:05:00Z']);
  expect(result).toEqual({ recovered: 0, exhausted: 0 });
  expect(scopes).toBe(4);
  expect(stored).toMatchObject({ error: 'handler_failed', failedAt: failed.failedAt, processedAt: null });
});

it('records the run time each reset set in its audit, from a redelivery and from the sweep', async () => {
  const f = await fixture(); f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver(); await f.exhaust();
  const saved = await f.stored(), [failed] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  const runAt = async () => (await db.forSystem(tx => tx.select({ runAt: jobs.runAt }).from(jobs)
    .where(eq(jobs.id, failed!.jobId))))[0]!.runAt;
  f.clock.advance(60_000);
  expect(await resetRedeliveredDispatch({ job: webhookDispatchJob, scope: db.forGym, clock: f.clock, recovery: f.queue },
    f.gymId, saved.id)).toBe(1);
  const redelivered = await runAt();
  expect(redelivered).toEqual(f.clock.now());
  expect(await f.audits()).toMatchObject([{ after: { jobId: failed!.jobId, at: redelivered.toISOString() } }]);
  await f.exhaust();
  f.clock.advance(2 * webhookRecoveryDelayMs);
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 1, exhausted: 0 });
  const swept = await runAt();
  expect(swept).toEqual(f.clock.now());
  expect((await f.audits()).at(-1)).toMatchObject({
    after: { jobId: failed!.jobId, delayMs: 2 * webhookRecoveryDelayMs, at: swept.toISOString() } });
});

it('fills a missing failure time on a handler_failed row from its failed job without changing the marker', async () => {
  const f = await fixture();
  const queue = new PostgresJobs({ database: db, clock: f.clock });
  const id = uuidv7();
  await db.forGym(f.gymId, tx => tx.insert(stripeEvents).values({
    id, gymId: f.gymId, eventId: 'evt_' + id, type: 'payment_intent.succeeded',
    payload: {}, receivedAt: f.clock.now(), error: 'handler_failed', failedAt: null,
  }));
  queue.handle(webhookDispatchJob, async () => { throw new Error('Unavailable'); });
  await queue.enqueue(webhookDispatchJob, { eventId: 'evt_' + id }, { gymId: f.gymId, timezone: 'UTC', idempotencyKey: id, maxAttempts: 1 });
  expect(await queue.runNext()).toBe(true);
  const [failed] = await queue.failedJobs(webhookDispatchJob, [id], { gymId: f.gymId });
  f.clock.advance(60_000);
  expect(await createWebhookInbox({ ...f.options, jobs: queue, recovery: queue }).recoverFailed(f.gymId))
    .toEqual({ recovered: 0, exhausted: 0 });
  expect(await f.stored()).toMatchObject({ error: 'handler_failed', failedAt: failed!.failedAt, processedAt: null });
});

it('reopens recovery when a redelivery reset ties the exhaustion time and keeps an earlier reset closed', async () => {
  const f = await fixture(), queue = new FakeJobs(f.clock);
  const id = uuidv7(), exhaustedAt = f.clock.now();
  await factory('stripeEvents', f.gymId, { id, eventId: 'evt_' + id, type: 'payment_intent.succeeded',
    payload: {}, receivedAt: exhaustedAt, error: 'handler_failed', failedAt: exhaustedAt });
  // Audits from an earlier release, stamped without the strict order, as the upgrade copies them.
  await seedDispatchAudits(f.gymId, id, [
    { action: webhookDispatchRecoveryExhausted, occurredAt: exhaustedAt, after: { resets: webhookRecoveryLimit } },
    { action: webhookDispatchRetried, occurredAt: new Date(exhaustedAt.getTime() - 1) },
  ]);
  const paged = async () => (await db.forGym(f.gymId, tx => webhookRecoveryPage(tx, f.gymId))).map(row => row.id);
  expect(await paged()).not.toContain(id);
  await seedDispatchAudits(f.gymId, id, [{ action: webhookDispatchRetried, occurredAt: exhaustedAt }]);
  expect(await paged()).toContain(id);
  queue.handle(webhookDispatchJob, async () => { throw new Error('Unavailable'); });
  await queue.enqueue(webhookDispatchJob, { eventId: 'evt_' + id }, { gymId: f.gymId, timezone: 'UTC', idempotencyKey: id, maxAttempts: 1 });
  expect(await queue.runNext()).toBe(true);
  const recover = () => createWebhookInbox({ ...f.options, jobs: queue, recovery: queue }).recoverFailed(f.gymId);
  f.clock.advance(webhookRecoveryDelayMs);
  expect(await recover()).toEqual({ recovered: 0, exhausted: 0 });
  f.clock.advance(webhookRecoveryDelayMs);
  expect(await recover()).toEqual({ recovered: 1, exhausted: 0 });
  expect((await f.audits()).at(-1)).toMatchObject({ targetId: id, after: { delayMs: 2 * webhookRecoveryDelayMs } });
});

it('reopens recovery when a redelivery arrives from a process whose clock is behind the exhaustion audit', async () => {
  const f = await fixture(); f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver(); await f.exhaust();
  const saved = await f.stored(), [failed] = await f.queue.failedJobs(webhookDispatchJob, [saved.id], { gymId: f.gymId });
  expect(failed).toBeDefined();
  const exhaustedAt = f.clock.now();
  await seedDispatchAudits(f.gymId, saved.id, [{ action: webhookDispatchRecoveryExhausted, occurredAt: exhaustedAt,
    after: { jobId: failed!.jobId, resets: webhookRecoveryLimit } }]);
  const paged = async () => (await db.forGym(f.gymId, tx => webhookRecoveryPage(tx, f.gymId))).map(row => row.id);
  expect(await paged()).not.toContain(saved.id);
  const behind = new TestClock(new Date(exhaustedAt.getTime() - 10 * 60_000));
  const skewedProvider = new FakePayments(f.gymId, behind);
  const skewedInbox = createWebhookInbox({ ...f.options, clock: behind, paymentsFor: async () => skewedProvider });
  const body = new TextEncoder().encode(JSON.stringify({
    id: saved.eventId, gymId: f.gymId, type: 'payment_intent.succeeded', objectId: 'pi_fixture', objectKind: 'charge',
  }));
  await skewedInbox.receive(f.gymId, body, skewedProvider.signWebhook(body));
  expect(await f.audits()).toMatchObject([{ targetId: saved.id, after: { jobId: failed!.jobId },
    occurredAt: new Date(exhaustedAt.getTime() + 1) }]);
  expect(await paged()).toContain(saved.id);
  await f.exhaust();
  const sweep = () => f.build().recoverFailed(f.gymId);
  f.clock.advance(2 * webhookRecoveryDelayMs - 1);
  expect(await sweep()).toEqual({ recovered: 0, exhausted: 0 });
  f.clock.advance(1);
  expect(await sweep()).toEqual({ recovered: 1, exhausted: 0 });
  expect((await f.audits()).at(-1)).toMatchObject({ targetId: saved.id, after: { jobId: failed!.jobId, delayMs: 2 * webhookRecoveryDelayMs } });
});

it('stamps an exhaustion audit 1 ms after resets written by a clock ahead of the sweep', async () => {
  const f = await fixture(); f.handler.mockRejectedValue(new Error('Unavailable'));
  const now = f.clock.now(), ahead = new Date(now.getTime() + 10 * 60_000);
  const id = uuidv7(), eventId = 'evt_' + id;
  await db.forGym(f.gymId, tx => tx.insert(stripeEvents).values({
    id, gymId: f.gymId, eventId, type: 'payment_intent.succeeded',
    payload: { id: eventId, gymId: f.gymId, type: 'payment_intent.succeeded', objectId: 'pi_fixture', objectKind: 'charge' },
    receivedAt: now, error: 'handler_failed', failedAt: now,
  }));
  await seedDispatchAudits(f.gymId, id, Array.from({ length: webhookRecoveryLimit },
    () => ({ action: webhookDispatchRetried, occurredAt: ahead })));
  await f.queue.enqueue(webhookDispatchJob, { eventId }, { gymId: f.gymId, timezone: 'UTC', idempotencyKey: id, maxAttempts: 1 });
  expect(await f.queue.runNext()).toBe(true);
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 1 });
  const exhausted = await db.forGym(f.gymId, tx => tx.select().from(auditEvents)
    .where(eq(auditEvents.action, webhookDispatchRecoveryExhausted)));
  expect(exhausted).toMatchObject([{ targetId: id, after: { resets: webhookRecoveryLimit }, occurredAt: new Date(ahead.getTime() + 1) }]);
  const paged = (await db.forGym(f.gymId, tx => webhookRecoveryPage(tx, f.gymId))).map(row => row.id);
  expect(paged).not.toContain(id);
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
});

it('logs a failed pre-check read and continues to recover an eligible event on the next page', async () => {
  const f = await fixture(), queue = new FakeJobs(f.clock);
  const old = new Date(f.clock.now().getTime() - 86_400_000);
  const ids = Array.from({ length: 101 }, (_, n) => uuidv7(10 + n));
  await db.forGym(f.gymId, tx => tx.insert(stripeEvents).values(ids.map(id => ({
    id, gymId: f.gymId, eventId: 'evt_' + id, type: 'payment_intent.succeeded',
    payload: {}, receivedAt: old, error: 'handler_failed', failedAt: old,
  }))));
  queue.handle(webhookDispatchJob, async () => { throw new Error('Unavailable'); });
  for (const id of [ids[0]!, ids[100]!]) {
    await queue.enqueue(webhookDispatchJob, { eventId: 'evt_' + id }, { gymId: f.gymId, timezone: 'UTC', idempotencyKey: id, maxAttempts: 1 });
    expect(await queue.runNext()).toBe(true);
  }
  f.clock.advance(webhookRecoveryDelayMs);
  let scopeCalls = 0;
  const scope: typeof db.forGym = (gymId, fn) => {
    if (++scopeCalls === 2) throw new Error('Pre-check read interrupted');
    return db.forGym(gymId, fn);
  };
  const lines: string[] = [], previous = setLogSink(line => lines.push(line));
  try {
    expect(await createWebhookInbox({ ...f.options, scope, jobs: queue, recovery: queue }).recoverFailed(f.gymId))
      .toEqual({ recovered: 1, exhausted: 0 });
  } finally {
    setLogSink(previous);
  }
  expect(lines.map(line => JSON.parse(line))).toEqual(expect.arrayContaining([
    expect.objectContaining({ level: 'error', event: 'billing.webhook.recovery_failed', gymId: f.gymId,
      error: expect.objectContaining({ name: 'Error' }) }),
  ]));
  expect(queue.jobs.find(job => job.options.idempotencyKey === ids[0])?.status).toBe('failed');
  expect(queue.jobs.find(job => job.options.idempotencyKey === ids[100])?.status).toBe('queued');
  expect(await f.audits()).toMatchObject([{ targetId: ids[100] }]);
});

it('does not reset an event processed while the original dispatch was down', async () => {
  const f = await fixture(); f.handler.mockRejectedValue(new Error('Unavailable'));
  await f.deliver(); await f.exhaust();
  const saved = await f.stored();
  f.handler.mockResolvedValue();
  await f.inbox.dispatch({ eventId: saved.eventId, replay: true },
    { gymId: f.gymId, timezone: 'UTC', clock: f.clock, jobId: uuidv7(), attempt: 1 });
  f.clock.advance(webhookRecoveryDelayMs);
  const lookup = vi.spyOn(f.queue, 'failedJobs');
  expect(await f.build().recoverFailed(f.gymId)).toEqual({ recovered: 0, exhausted: 0 });
  expect(lookup).not.toHaveBeenCalled(); expect(await f.audits()).toEqual([]);
});

it('pages old unprocessed events in gym scope and resets only failed original jobs', async () => {
  const f = await fixture(), otherGym = uuidv7(), queue = new FakeJobs(f.clock), ids: string[] = [];
  await factory('gyms', otherGym);
  const old = new Date(f.clock.now().getTime() - 100 * 86_400_000);
  for (let n = 0; n < 105; n++) {
    const id = uuidv7(); ids.push(id);
    await factory('stripeEvents', f.gymId, { id, eventId: 'evt_' + id, type: 'payment_intent.succeeded', receivedAt: old,
      payload: {}, error: n === 0 ? null : 'handler_failed', processedAt: n === 1 ? old : null });
  }
  const foreignId = uuidv7();
  await factory('stripeEvents', otherGym, { id: foreignId, eventId: 'evt_' + foreignId, type: 'payment_intent.succeeded',
    payload: {}, receivedAt: old, error: 'handler_failed' });
  queue.handle(webhookDispatchJob, async () => { throw new Error('Unavailable'); });
  for (const id of [ids[0]!, ids[1]!, ids[104]!, foreignId]) {
    await queue.enqueue(webhookDispatchJob, { eventId: 'evt_' + id }, { gymId: id === foreignId ? otherGym : f.gymId,
      timezone: 'UTC', idempotencyKey: id, maxAttempts: 1 });
    expect(await queue.runNext()).toBe(true);
  }
  await queue.enqueue(webhookDispatchJob, {}, { gymId: f.gymId, timezone: 'UTC', idempotencyKey: ids[2]! });
  f.clock.advance(webhookRecoveryDelayMs);
  const failedJobs = queue.failedJobs.bind(queue), retryFailed = queue.retryFailed.bind(queue);
  const lookup = vi.spyOn(queue, 'failedJobs').mockImplementation(async (...args) => {
    expect(isInTransaction()).toBe(args[3] !== undefined);
    return failedJobs(...args);
  });
  vi.spyOn(queue, 'retryFailed').mockImplementation(async (...args) => {
    expect(isInTransaction()).toBe(true);
    return retryFailed(...args);
  });
  expect(await createWebhookInbox({ ...f.options, jobs: queue, recovery: queue }).recoverFailed(f.gymId))
    .toEqual({ recovered: 2, exhausted: 0 });
  const pages = lookup.mock.calls.filter(call => call[3] === undefined).map(call => call[1]);
  expect(pages.map(page => page.length)).toEqual([100, 4]);
  expect(pages.flat()).not.toContain(ids[1]);
  expect(pages.flat()).not.toContain(foreignId);
  expect(queue.jobs.filter(job => job.status === 'queued').map(job => job.options.idempotencyKey).sort())
    .toEqual([ids[0], ids[2], ids[104]].sort());
  expect(await f.audits()).toHaveLength(2);
  expect(await db.forGym(otherGym, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, webhookDispatchRetried)))).toEqual([]);
});

it('uses both partial indexes when paging the inbox as the app role', async () => {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const processedAt = new Date('2027-03-01T09:00:00Z');
  for (let offset = 0; offset < 4000; offset += 500) {
    await db.forGym(gymId, tx => tx.insert(stripeEvents).values(Array.from({ length: 500 }, (_, i) => ({
      id: uuidv7(10 + offset + i), gymId, eventId: `evt_history_${offset + i}`, type: 'payment_intent.succeeded', payload: {}, processedAt,
    }))));
  }
  const cursor = uuidv7(5);
  for (const error of [null, 'handler_failed']) {
    await factory('stripeEvents', gymId, { error });
  }
  const maintenance = openConnection(db.maintenanceUrl, 1);
  try { await maintenance.sql`analyze stripe_events`; } finally { await maintenance.close(); }
  const reads = [undefined, cursor].flatMap(after => [(tx: Transaction) => webhookRecoveryPage(tx, gymId, after).getSQL(),
    (tx: Transaction) => unprocessedStripeEvents(tx, gymId, after, 100).getSQL()]);
  // A saved key's first look, and the disconnect's count.
  reads.push(tx => unprocessedStripeEvents(tx, gymId, undefined, 1).getSQL(), tx => unfinishedEventRows(tx, gymId).getSQL());
  for (const read of reads) {
    const plan = await db.forGym(gymId, tx =>
      // eslint-disable-next-line database/system-tables -- Explain the gym-scoped production query under forced RLS.
      tx.execute(sql`explain (analyze, buffers) ${read(tx)}`));
    const text = plan.map(row => row['QUERY PLAN']).join('\n');
    expect(text).toContain('stripe_events_recovery_error_idx');
    expect(text).toContain('stripe_events_recovery_no_error_idx');
    expect(text).not.toContain('Seq Scan on stripe_events');
  }
});
