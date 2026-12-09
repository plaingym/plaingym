// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, it, vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- One test reads backend PIDs to see the step wait for a lock.
import { eq, sql } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, stripeEventRecovery, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- Each test owns this isolated database's queue and stored event rows.
import { jobs, stripeEvents } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createAuditCatchup } from '../../../core/audit-catchup.js';
import { TestClock } from '../../../core/clock.js';
import { PostgresJobs } from '../../../infra/jobs/index.js';
import { FakePayments } from '../../../infra/payments/index.js';
import { oldMarks, withFailingStep } from '../../health/audit-catchup.test-helper.js';
import { createWebhookInboxJobs } from './inbox.jobs.js';
import { createWebhookInbox } from './inbox.js';
import { webhookDispatchRecoveryExhausted as exhausted, webhookDispatchRetried as retried, webhookRecoveryDelayMs, webhookRecoveryLimit } from './inbox-recovery.js';
import { webhookRecoveryCatchup } from './recovery.catchup.js';

const db = useTestDatabase(), factory = createFactories(db);
const catchup = createAuditCatchup({ steps: () => [webhookRecoveryCatchup], scope: db.forGym });
beforeEach(async () => { await db.forSystem(tx => tx.delete(jobs)); });

/** Reads the gym's whole history again, as a first run does. */
async function catchUp(gymId: string) {
  await db.forGym(gymId, tx => tx.delete(auditCatchupMarks));
  await catchup.run(gymId);
}
/** A dispatch audit as the earlier release wrote it, with no recovery row beside it. */
const audit = (gymId: string, eventId: string, action: string, occurredAt: Date, after: Record<string, unknown> = {}) =>
  db.forGym(gymId, tx => tx.insert(auditEvents).values({ gymId, actorKind: 'system', action, targetType: 'stripe_event', targetId: eventId, after, occurredAt }));
const recovery = (gymId: string) => db.forGym(gymId, tx => tx.select().from(stripeEventRecovery));

/** A gym with one stored event whose dispatch failed all its attempts. */
async function fixture() {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const clock = new TestClock('2028-03-01T09:00:00Z'), queue = new PostgresJobs({ database: db, clock }), provider = new FakePayments(gymId, clock);
  const inbox = createWebhookInbox({ scope: db.forGym, system: db.forSystem, clock, jobs: queue, recovery: queue,
    paymentsFor: async () => provider, gymSettings: { get: async () => ({ timezone: 'UTC' }) } });
  inbox.register('payment_intent.succeeded', vi.fn(async () => { throw new Error('Unavailable'); }));
  for (const job of createWebhookInboxJobs(inbox, async () => undefined)) queue.handle(job.id, job.handler);
  const deliver = async () => {
    const body = new TextEncoder().encode(JSON.stringify({ id: 'evt_' + gymId, gymId, type: 'payment_intent.succeeded', objectId: 'pi_fixture', objectKind: 'charge' }));
    await inbox.receive(gymId, body, provider.signWebhook(body));
  };
  const fail = async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      expect(await queue.runNext()).toBe(true);
      if (attempt < 9) clock.advance(1000 * 2 ** attempt);
    }
  };
  await deliver(); await fail();
  const [event] = await db.forGym(gymId, tx => tx.select({ id: stripeEvents.id }).from(stripeEvents));
  return { gymId, eventId: event!.id, clock, deliver, fail, sweep: () => inbox.recoverFailed(gymId) };
}

it('leaves an event an earlier release exhausted closed, until a redelivery reopens it', async () => {
  const f = await fixture();
  await audit(f.gymId, f.eventId, retried, f.clock.now(), { at: f.clock.now().toISOString() });
  f.clock.advance(60_000);
  const closedAt = f.clock.now();
  await audit(f.gymId, f.eventId, exhausted, closedAt);
  await catchUp(f.gymId);
  const closed = await recovery(f.gymId);
  expect(closed).toMatchObject([{ eventId: f.eventId, resets: 0, lastResetAt: null, lastResetStamp: null, exhaustedAt: closedAt, lastDispatchStamp: closedAt }]);
  f.clock.advance(100 * 86_400_000);
  expect(await f.sweep()).toEqual({ recovered: 0, exhausted: 0 });
  await catchUp(f.gymId);
  expect(await recovery(f.gymId)).toEqual(closed);

  await f.deliver();
  const reopened = await recovery(f.gymId);
  expect(reopened).toMatchObject([{ resets: 1, lastResetAt: f.clock.now(), exhaustedAt: null }]);
  // The new release's own audits are found applied.
  await catchUp(f.gymId);
  expect(await recovery(f.gymId)).toEqual(reopened);
  await f.fail();
  f.clock.advance(2 * webhookRecoveryDelayMs);
  expect(await f.sweep()).toEqual({ recovered: 1, exhausted: 0 });
});

it('counts the resets an earlier release made before a redelivery resets the event, and only then', async () => {
  const f = await fixture();
  await oldMarks(db.forGym, f.gymId);
  for (let reset = 0; reset < 3; reset++) {
    f.clock.advance(1_000);
    await audit(f.gymId, f.eventId, retried, f.clock.now(), { at: f.clock.now().toISOString() });
  }
  f.clock.advance(1_000);
  await f.deliver();
  expect(await recovery(f.gymId)).toMatchObject([{ resets: 4, lastResetAt: f.clock.now() }]);

  // The dispatch is queued again, so another delivery has nothing to reset and doesn't wait for the steps.
  await oldMarks(db.forGym, f.gymId);
  const marks = () => db.forGym(f.gymId, tx => tx.select().from(auditCatchupMarks).orderBy(auditCatchupMarks.step));
  const before = await marks();
  await f.deliver();
  expect(await marks()).toEqual(before);
});

it('catches up before a redelivery queues a deleted dispatch job anew, so an exhaustion only an earlier release audited is reopened', async () => {
  const f = await fixture();
  await db.forSystem(tx => tx.delete(jobs));
  await oldMarks(db.forGym, f.gymId);
  f.clock.advance(60_000);
  await audit(f.gymId, f.eventId, exhausted, f.clock.now());
  expect(await recovery(f.gymId)).toEqual([]);
  f.clock.advance(1_000);
  await f.deliver();
  expect(await recovery(f.gymId)).toMatchObject([{ resets: 1, lastResetAt: f.clock.now(), exhaustedAt: null }]);
});

it('still resets a redelivered event when the step fails', async () => {
  const f = await fixture();
  await oldMarks(db.forGym, f.gymId);
  await audit(f.gymId, f.eventId, retried, f.clock.now(), { at: f.clock.now().toISOString() });
  f.clock.advance(1_000);
  await withFailingStep(webhookRecoveryCatchup, f.deliver);
  expect(await recovery(f.gymId)).toMatchObject([{ resets: 1, lastResetAt: f.clock.now() }]);
});

it('rebuilds a row from all its audits: the resets an earlier release made since count with the ones before', async () => {
  const f = await fixture();
  f.clock.advance(webhookRecoveryDelayMs);
  expect(await f.sweep()).toEqual({ recovered: 1, exhausted: 0 });
  await f.fail();
  // The last reset's own time is its `after.at`; an unreadable one counts by its stamp.
  const own = new Date(f.clock.now().getTime() - 5_000);
  for (let reset = 1; reset < webhookRecoveryLimit; reset++) {
    f.clock.advance(1_000);
    await audit(f.gymId, f.eventId, retried, f.clock.now(), { at: reset === webhookRecoveryLimit - 1 ? own.toISOString() : '2028-02-31T00:00:00Z' });
  }
  const stamp = f.clock.now();
  await catchUp(f.gymId);
  expect(await recovery(f.gymId)).toMatchObject([{ resets: webhookRecoveryLimit, lastResetAt: own, lastResetStamp: stamp, exhaustedAt: null, lastDispatchStamp: stamp }]);
  f.clock.advance(60_000);
  expect(await f.sweep()).toEqual({ recovered: 0, exhausted: 1 });

  f.clock.advance(60_000);
  await audit(f.gymId, f.eventId, retried, f.clock.now(), { at: '2028-02-31T00:00:00Z' });
  await catchUp(f.gymId);
  expect(await recovery(f.gymId)).toMatchObject([{ resets: 1, lastResetAt: f.clock.now(), lastResetStamp: f.clock.now() }]);
});

it('changes nothing from an audit older than the row, for an event that is gone, or in another gym', async () => {
  const f = await fixture(), other = await fixture();
  f.clock.advance(webhookRecoveryDelayMs);
  expect(await f.sweep()).toEqual({ recovered: 1, exhausted: 0 });
  const before = await recovery(f.gymId);
  await audit(f.gymId, f.eventId, exhausted, new Date('2028-02-01T00:00:00Z'));
  await audit(f.gymId, uuidv7(), exhausted, f.clock.now());
  // This gym's audit can't reach the other gym's event, and that gym's own audit waits for its own run.
  await audit(f.gymId, other.eventId, exhausted, f.clock.now());
  await audit(other.gymId, other.eventId, exhausted, other.clock.now());
  await catchUp(f.gymId);
  expect(await recovery(f.gymId)).toEqual(before);
  expect(await recovery(other.gymId)).toEqual([]);
});

it('waits for a reset that holds the event, then keeps it', async () => {
  const f = await fixture(), at = f.clock.now(), later = new Date(at.getTime() + 60_000);
  await audit(f.gymId, f.eventId, exhausted, at);
  const locked = Promise.withResolvers<number>(), waiting = Promise.withResolvers<void>();
  const reset = db.forGym(f.gymId, async tx => {
    // eslint-disable-next-line database/system-tables -- The holder's backend PID, for the lock-wait probe.
    const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
    await tx.select({ id: stripeEvents.id }).from(stripeEvents).where(eq(stripeEvents.id, f.eventId)).for('update');
    locked.resolve(pid);
    await waiting.promise;
    await tx.insert(auditEvents).values({ gymId: f.gymId, actorKind: 'system', action: retried, targetType: 'stripe_event', targetId: f.eventId,
      after: { at: later.toISOString() }, occurredAt: later });
    await tx.insert(stripeEventRecovery).values({ gymId: f.gymId, eventId: f.eventId, resets: 1, lastResetAt: later, lastResetStamp: later, lastDispatchStamp: later });
  });
  const pid = await locked.promise, running = catchUp(f.gymId);
  try {
    // eslint-disable-next-line database/system-tables -- The lock-wait probe.
    await expect.poll(async () => (await db.system.db.execute<{ n: number }>(
      sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`))[0]!.n, { timeout: 5_000 }).toBe(1);
  } finally {
    waiting.resolve();
    await Promise.allSettled([reset, running]);
  }
  await Promise.all([reset, running]);
  expect(await recovery(f.gymId)).toMatchObject([{ resets: 1, lastResetAt: later, lastDispatchStamp: later }]);
});
