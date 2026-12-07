// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, it } from 'vitest';
import { asc, eq } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, billingTransitionEffects, invoices, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- Each test owns this isolated database's queue rows.
import { jobs } from '@plaingym/db';
import { createAuditCatchup } from '../../../core/audit-catchup.js';
import { transitionEffectsCatchup } from './effects.catchup.js';
import { effectJob, effectRecoveryLimit } from './effects.js';
import { seedEffect } from './effects.test-helper.js';
import { useExhaustedFixture } from './exhausted.fixture.test-helper.js';
import type { TransitionEffect } from './store.js';

const { db, fixture: exhaustedFixture } = useExhaustedFixture();
beforeEach(async () => { await db.forSystem(tx => tx.delete(jobs)); });

type EffectAudit = 'created' | 'published' | 'completed' | 'retried' | 'recovery_exhausted' | 'staff_retried' | 'dismissed';
const hour = 3_600_000;
async function fixture() {
  const f = await exhaustedFixture();
  const work = (extra: Partial<TransitionEffect> = {}): TransitionEffect => ({ kind: 'receipt', invoiceId: f.bill.id, ...extra });
  /** An effect audit row as an earlier release wrote it, with no change to the effect's row: returns the audit's ID. */
  const older = async (name: EffectAudit, effectId: string, after: unknown = { invoiceId: f.bill.id }, at = f.clock.now()) => {
    const id = uuidv7();
    await db.forGym(f.gymId, tx => tx.insert(auditEvents).values({ id, gymId: f.gymId, actorKind: 'system',
      action: `billing.transition.effect.${name}`, targetType: 'invoice_effect', targetId: effectId, after, occurredAt: at }));
    return id;
  };
  const enqueue = (effectId: string) => f.queue.enqueue(effectJob, { effectId },
    { gymId: f.gymId, timezone: 'UTC', idempotencyKey: effectId, maxAttempts: 12 });
  /** Reads the gym's whole audit history, as a first run does. */
  const catchUp = async (pageSize = 500) => {
    await db.forGym(f.gymId, tx => tx.delete(auditCatchupMarks));
    await createAuditCatchup({ steps: () => [transitionEffectsCatchup], scope: db.forGym, pageSize }).run(f.gymId);
  };
  const stored = () => db.forGym(f.gymId, tx => tx.select().from(billingTransitionEffects).orderBy(asc(billingTransitionEffects.id)));
  const one = async (id: string) => (await stored()).find(row => row.id === id);
  return { ...f, work, older, enqueue, catchUp, stored, one };
}

it('leaves alone the failed job of an exhausted follow-up that an earlier release dismissed', async () => {
  const f = await fixture(), dismissed = await f.create('receipt', {}, false), open = await f.create('receipt', {}, false);
  for (let n = 0; n < effectRecoveryLimit; n++) await f.older('retried', dismissed);
  await f.older('recovery_exhausted', dismissed);
  f.clock.advance(1000);
  await f.older('dismissed', dismissed, { invoiceId: f.bill.id, kind: 'receipt', reason: 'handled_by_hand' });
  const dismissedAt = f.clock.now();
  const [failed] = await f.queue.failedJobs(effectJob, [dismissed], { gymId: f.gymId });
  await f.queue.acknowledgeFailed(failed!.jobId, { gymId: f.gymId, at: f.clock.now() });

  await f.catchUp();
  expect(await f.one(dismissed)).toMatchObject({ dismissedAt, exhaustedAt: null, recoveryResets: effectRecoveryLimit });
  f.clock.advance(24 * hour);
  // The follow-up nobody dismissed shows that the sweep does reset failed jobs at this time.
  expect(await f.effects.recoverFailed(f.gymId)).toEqual({ recovered: 1, exhausted: 0 });
  expect((await f.rows()).find(job => job.id === failed!.jobId)).toMatchObject({ status: 'failed' });
  await f.drain();
  await f.effects.run(dismissed, f.jobContext);
  expect(f.options.notifications.receipt).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ generation: open }));
});

// One audit row per page also proves that a row is inserted with state whose audit a later page holds.
it.each([500, 1])('publishes and runs what an earlier release left to do, once (pages of %i)', async pageSize => {
  const f = await fixture(), [waiting, published, completed] = [uuidv7(), uuidv7(), uuidv7()];
  for (const id of [waiting, published, completed]) await f.older('created', id, f.work());
  const createdAt = f.clock.now();
  f.clock.advance(1000);
  for (const id of [published, completed]) { await f.enqueue(id); await f.older('published', id); }
  await f.older('completed', completed);

  await f.catchUp(pageSize);
  const at = f.clock.now();
  expect(await f.stored()).toMatchObject([
    { id: waiting, invoiceId: f.bill.id, kind: 'receipt', work: f.work(), createdAt, publishedAt: null, completedAt: null },
    { id: published, createdAt, publishedAt: at, completedAt: null }, { id: completed, createdAt, publishedAt: at, completedAt: at }]);
  expect(await f.rows()).toHaveLength(2);
  expect(await f.effects.publish(f.gymId)).toBe(1);
  expect(await f.rows()).toHaveLength(3);
  await f.drain();
  expect(f.options.notifications.receipt.mock.calls.map(([data]: unknown[]) => (data as { generation: string }).generation).sort())
    .toEqual([waiting, published].sort());

  const before = await f.stored();
  await f.catchUp(pageSize);
  expect(await f.stored()).toEqual(before);
  expect(await f.effects.publish(f.gymId)).toBe(0);
  expect(await f.rows()).toHaveLength(3);
});

it('never inserts a published follow-up as unpublished, even from its created audit alone', async () => {
  const f = await fixture(), id = uuidv7();
  await f.older('created', id, f.work());
  await f.older('published', id);
  const [created] = await db.forGym(f.gymId, tx => tx.select().from(auditEvents)
    .where(eq(auditEvents.action, 'billing.transition.effect.created')));
  await db.forGym(f.gymId, tx => transitionEffectsCatchup.apply(tx, f.gymId, [created!]));
  expect(await f.one(id)).toMatchObject({ publishedAt: f.clock.now() });
});

it('keeps closed an exhaustion that this release\'s staff Retry closed, with the resets counted since', async () => {
  const f = await fixture(), id = await f.create('receipt', {}, false);
  for (let n = 0; n < effectRecoveryLimit; n++) await f.older('retried', id);
  await f.older('recovery_exhausted', id);
  await f.catchUp();
  expect(await f.one(id)).toMatchObject({ exhaustedAt: f.clock.now(), recoveryResets: effectRecoveryLimit });
  f.clock.advance(hour);
  // The real clock moves between the row's time and its audit's, so the audit can be the later one.
  const now = f.clock.now.bind(f.clock);
  f.clock.now = () => { f.clock.advance(1); return now(); };
  await f.effects.retryEffect(f.context, id);
  f.clock.now = now;
  await f.event('retried', id);
  const before = await f.stored();
  expect(before).toMatchObject([{ exhaustedAt: null, recoveryResets: 1 }]);
  expect((await f.events('staff_retried', id))[0]!.at!.getTime()).toBeGreaterThan(before[0]!.staffRetriedAt!.getTime());

  await f.catchUp();
  expect(await f.stored()).toEqual(before);
  expect(await f.effects.exhaustedEffects(f.gymId)).toEqual([]);
});

it('applies an earlier release\'s staff retry: it closes the exhaustion before it and restarts the reset count', async () => {
  const f = await fixture(), id = await f.create('receipt', {}, false);
  // This release's own resets, then its open exhaustion.
  for (let n = 0; n < 3; n++) await f.event('retried', id);
  await f.event('recovery_exhausted', id);
  f.clock.advance(hour);
  const closed = await f.older('recovery_exhausted', id);
  f.clock.advance(hour);
  await f.older('staff_retried', id, { invoiceId: f.bill.id, kind: 'receipt', exhaustedId: closed });
  const staffRetriedAt = f.clock.now();
  f.clock.advance(hour);
  await f.older('retried', id);
  await f.catchUp();
  expect(await f.one(id)).toMatchObject({ staffRetriedAt, exhaustedAt: null, recoveryResets: 1 });

  // Its next exhaustion is listed in Health.
  f.clock.advance(hour);
  await f.older('recovery_exhausted', id);
  await f.catchUp();
  const before = await f.stored();
  expect(before).toMatchObject([{ staffRetriedAt, exhaustedAt: f.clock.now(), recoveryResets: 1 }]);
  expect(await f.effects.exhaustedEffects(f.gymId)).toMatchObject([{ effectId: id }]);
  await f.catchUp();
  expect(await f.stored()).toEqual(before);
});

it('keeps an exhaustion and a staff retry of this release that are later than the earlier release\'s', async () => {
  const f = await fixture(), exhausted = await f.create('receipt', {}, false), retried = await f.create('receipt', {}, false);
  for (const id of [exhausted, retried]) {
    const closed = await f.older('recovery_exhausted', id);
    await f.older('staff_retried', id, { invoiceId: f.bill.id, kind: 'receipt', exhaustedId: closed });
  }
  const earlier = f.clock.now();
  f.clock.advance(hour);
  const later = f.clock.now();
  for (const id of [exhausted, retried]) await f.event('recovery_exhausted', id);
  await f.event('staff_retried', retried);
  await f.event('retried', retried);
  await f.catchUp();
  expect(await f.one(exhausted)).toMatchObject({ staffRetriedAt: earlier, exhaustedAt: later });
  expect(await f.one(retried)).toMatchObject({ staffRetriedAt: later, exhaustedAt: null, recoveryResets: 1 });
});

it('never dismisses a completed follow-up or opens an exhaustion on a finished one', async () => {
  const f = await fixture(), at = f.clock.now();
  const completed = await seedEffect(db.forGym, f.gymId, f.work(), { at, publishedAt: at, completedAt: at });
  const dismissed = await seedEffect(db.forGym, f.gymId, f.work(), { at, publishedAt: at, dismissedAt: at });
  f.clock.advance(hour);
  for (const id of [completed, dismissed]) { await f.older('recovery_exhausted', id); await f.older('dismissed', id); }
  const before = await f.stored();
  await f.catchUp();
  expect(await f.stored()).toEqual(before);
});

it('leaves out an instruction that could never run, and every other gym\'s rows', async () => {
  const f = await fixture(), other = await fixture(), shared = uuidv7();
  await seedEffect(db.forGym, other.gymId, other.work(), { id: shared, at: other.clock.now() });
  const unread = uuidv7();
  await other.older('created', unread, other.work());
  await other.older('dismissed', shared);
  const before = await other.stored();
  // The other gym's invoice, its effect's ID, an unknown kind, and instructions that name no invoice.
  await f.older('created', uuidv7(), other.work());
  await f.older('created', shared, f.work());
  await f.older('dismissed', shared);
  await f.older('created', uuidv7(), { ...f.work(), kind: 'toString' });
  for (const after of [{ kind: 'receipt' }, { kind: 'receipt', invoiceId: 'none' }, [], null]) await f.older('created', uuidv7(), after);
  await f.catchUp();
  expect(await f.stored()).toEqual([]);
  expect(await other.stored()).toEqual(before);
});

it('waits for the invoice lock and then merges with what its holder wrote', async () => {
  const f = await fixture(), id = await f.create('receipt', {}, false);
  await f.older('dismissed', id);
  const completedAt = f.clock.now(), locked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const holder = db.forGym(f.gymId, async tx => {
    await tx.select().from(invoices).where(eq(invoices.id, f.bill.id)).for('update');
    locked.resolve();
    await release.promise;
    await tx.update(billingTransitionEffects).set({ completedAt }).where(eq(billingTransitionEffects.id, id));
  });
  await locked.promise;
  let done = false;
  const run = f.catchUp().then(() => { done = true; });
  await new Promise(resolve => setTimeout(resolve, 300));
  const waited = !done;
  release.resolve();
  await Promise.all([holder, run]);
  expect(waited).toBe(true);
  expect(await f.one(id)).toMatchObject({ completedAt, dismissedAt: null });
});
