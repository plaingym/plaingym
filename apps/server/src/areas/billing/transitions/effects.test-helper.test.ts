// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { readEffectEvents, readEffects, readEffectWork, seedEffect, seedEffectEvent, seedEffects, type EffectRecord } from './effects.test-helper.js';

const db = useTestDatabase(), factory = createFactories(db);
const at = (minute: number) => new Date(Date.UTC(2028, 2, 1, 17, minute));
const ids = (effects: EffectRecord[]) => effects.map(effect => effect.id);
async function gym() {
  const gymId = uuidv7();
  await factory('gyms', gymId);
  const household = await factory('households', gymId);
  const first = await factory('invoices', gymId, { householdId: household.id });
  const second = await factory('invoices', gymId, { householdId: household.id });
  return { gymId, first: first.id, second: second.id };
}
const fresh = { publishedAt: null, completedAt: null, dismissedAt: null, resets: 0, exhaustedAt: null, staffRetriedAt: null };

it('finds seeded effects in creation order and filters them by gym, invoice, kind, notice and ID', async () => {
  const a = await gym(), b = await gym(), refundId = uuidv7();
  const receipt = await seedEffect(db.forGym, a.gymId, { kind: 'receipt', invoiceId: a.first }, { at: at(0) });
  const dunning = await seedEffect(db.forGym, a.gymId, { kind: 'dunning', invoiceId: a.second }, { at: at(1) });
  const notice = await seedEffect(db.forGym, a.gymId, { kind: 'staff_notice', notice: 'refund_failed', invoiceId: a.first, refundId },
    { at: at(2) });
  const foreign = await seedEffect(db.forGym, b.gymId, { kind: 'receipt', invoiceId: b.first }, { at: at(0) });

  expect(await readEffects(db.forGym, a.gymId)).toEqual([
    { id: receipt, work: { kind: 'receipt', invoiceId: a.first }, createdAt: at(0), ...fresh },
    { id: dunning, work: { kind: 'dunning', invoiceId: a.second }, createdAt: at(1), ...fresh },
    { id: notice, work: { kind: 'staff_notice', notice: 'refund_failed', invoiceId: a.first, refundId }, createdAt: at(2), ...fresh },
  ]);
  expect(ids(await readEffects(db.forGym, a.gymId, { invoiceId: a.first }))).toEqual([receipt, notice]);
  expect(ids(await readEffects(db.forGym, a.gymId, { invoiceId: a.second }))).toEqual([dunning]);
  expect(ids(await readEffects(db.forGym, a.gymId, { kind: 'dunning' }))).toEqual([dunning]);
  expect(ids(await readEffects(db.forGym, a.gymId, { kind: 'staff_notice', invoiceId: a.first }))).toEqual([notice]);
  expect(ids(await readEffects(db.forGym, a.gymId, { kind: 'receipt', invoiceId: a.second }))).toEqual([]);
  expect(ids(await readEffects(db.forGym, a.gymId, { notice: 'refund_failed' }))).toEqual([notice]);
  expect(ids(await readEffects(db.forGym, a.gymId, { notice: 'refund_missing' }))).toEqual([]);
  expect(ids(await readEffects(db.forGym, a.gymId, { id: dunning }))).toEqual([dunning]);
  expect(await readEffectWork(db.forGym, a.gymId, { kind: 'dunning' })).toEqual([{ kind: 'dunning', invoiceId: a.second }]);

  // Each gym reads only its own effects, whatever the filter names.
  expect(ids(await readEffects(db.forGym, b.gymId))).toEqual([foreign]);
  expect(await readEffects(db.forGym, a.gymId, { id: foreign })).toEqual([]);
  expect(await readEffects(db.forGym, b.gymId, { invoiceId: a.first })).toEqual([]);
  expect(await readEffects(db.forGym, b.gymId, { kind: 'dunning' })).toEqual([]);
});

it('reads each state an effect moves through, and never another gym\'s events for the same ID', async () => {
  const a = await gym(), b = await gym();
  const id = await seedEffect(db.forGym, a.gymId, { kind: 'receipt', invoiceId: a.first }, { at: at(0), publishedAt: at(1) });
  for (let n = 0; n < 2; n++) await seedEffectEvent(db.forGym, a.gymId, id, 'retried');
  const exhaustedId = await seedEffectEvent(db.forGym, a.gymId, id, 'recovery_exhausted', { at: at(4) });
  const read = async () => (await readEffects(db.forGym, a.gymId, { id }))[0];
  expect(await read()).toMatchObject({ publishedAt: at(1), resets: 2, exhaustedAt: at(4), staffRetriedAt: null, completedAt: null });

  await seedEffectEvent(db.forGym, b.gymId, id, 'staff_retried', { at: at(5), after: { exhaustedId }, refused: true });
  await seedEffectEvent(db.forGym, b.gymId, id, 'completed', { at: at(5), refused: true });
  await seedEffectEvent(db.forGym, b.gymId, id, 'dismissed', { at: at(5), refused: true });
  expect(await read()).toMatchObject({ resets: 2, exhaustedAt: at(4), staffRetriedAt: null, completedAt: null, dismissedAt: null });
  expect(await readEffects(db.forGym, b.gymId)).toEqual([]);

  // A staff retry closes the exhaustion it names and starts the reset count again.
  await seedEffectEvent(db.forGym, a.gymId, id, 'staff_retried', { at: at(6), after: { exhaustedId } });
  await seedEffectEvent(db.forGym, a.gymId, id, 'retried');
  expect(await read()).toMatchObject({ resets: 1, exhaustedAt: null, staffRetriedAt: at(6) });
  // One event per counted reset, of the closed budget and the current one, without a time; the effect has no job yet.
  const reset = [null, { invoiceId: a.first, jobId: null }];
  expect((await readEffectEvents(db.forGym, a.gymId, 'retried', id)).map(event => [event.at, event.after]))
    .toEqual([reset, reset, reset]);
  expect(await readEffectEvents(db.forGym, a.gymId, 'staff_retried')).toMatchObject([{ effectId: id, actorKind: 'system',
    after: { exhaustedId, exhaustedAt: at(4).toISOString(), resets: 2 } }]);
  expect(await readEffectEvents(db.forGym, a.gymId, 'recovery_exhausted', id)).toMatchObject([{ effectId: id, at: at(4),
    after: { invoiceId: a.first, kind: 'receipt', jobId: null, resets: 2 } }]);
  expect(await readEffectEvents(db.forGym, b.gymId, 'retried', id)).toEqual([]);

  await seedEffectEvent(db.forGym, a.gymId, id, 'completed', { at: at(8) });
  expect(await read()).toMatchObject({ completedAt: at(8), dismissedAt: null });
});

it('changes nothing and leaves no history for an event the app would refuse', async () => {
  const a = await gym();
  const work = { kind: 'receipt' as const, invoiceId: a.first };
  const completed = await seedEffect(db.forGym, a.gymId, work, { at: at(0), publishedAt: at(0), completedAt: at(1) });
  const dismissed = await seedEffect(db.forGym, a.gymId, work, { at: at(0), publishedAt: at(0), dismissedAt: at(1) });
  const exhausted = await seedEffect(db.forGym, a.gymId, work, { at: at(0), publishedAt: at(0), exhausted: { at: at(1) } });
  const open = await seedEffect(db.forGym, a.gymId, work, { at: at(0), publishedAt: at(0) });
  const before = await readEffects(db.forGym, a.gymId);
  const dismissals = await readEffectEvents(db.forGym, a.gymId, 'dismissed');
  for (const id of [completed, dismissed])
    for (const event of ['retried', 'recovery_exhausted', 'staff_retried', 'dismissed'] as const)
      expect(await seedEffectEvent(db.forGym, a.gymId, id, event, { at: at(2), refused: true })).toBe(id);
  await seedEffectEvent(db.forGym, a.gymId, exhausted, 'retried', { refused: true });
  await seedEffectEvent(db.forGym, a.gymId, open, 'staff_retried', { at: at(2), refused: true });
  expect(await readEffects(db.forGym, a.gymId)).toEqual(before);
  // `readEffects` hides a finished effect's exhaustion; the history shows any that was written.
  expect(await readEffectEvents(db.forGym, a.gymId, 'recovery_exhausted')).toMatchObject([{ effectId: exhausted, at: at(1) }]);
  expect(await readEffectEvents(db.forGym, a.gymId, 'dismissed')).toEqual(dismissals);
  expect(await readEffectEvents(db.forGym, a.gymId, 'staff_retried')).toEqual([]);
});

it('throws on a seed the app would refuse, and on an accepted one the test expected refused', async () => {
  const a = await gym();
  const work = { kind: 'receipt' as const, invoiceId: a.first };
  const completed = await seedEffect(db.forGym, a.gymId, work, { at: at(0), completedAt: at(1) });
  const open = await seedEffect(db.forGym, a.gymId, work, { at: at(0) });
  for (const [id, event] of [[completed, 'completed'], [completed, 'retried'], [completed, 'dismissed'], [open, 'staff_retried']] as const)
    await expect(seedEffectEvent(db.forGym, a.gymId, id, event, { at: at(2) })).rejects.toThrow(`refused '${event}'`);
  await expect(seedEffect(db.forGym, a.gymId, work, { at: at(0), completedAt: at(1), exhausted: { at: at(2) } }))
    .rejects.toThrow("refused 'recovery_exhausted'");
  const before = await readEffects(db.forGym, a.gymId, { id: open });
  await expect(seedEffectEvent(db.forGym, a.gymId, open, 'dismissed', { at: at(2), refused: true })).rejects.toThrow("accepted 'dismissed'");
  expect(await readEffects(db.forGym, a.gymId, { id: open })).toEqual(before);
  expect(await readEffectEvents(db.forGym, a.gymId, 'dismissed')).toEqual([]);
});

it('seeds dismissed and exhausted effects in one call, and many effects at once', async () => {
  const a = await gym();
  const dismissed = await seedEffect(db.forGym, a.gymId, { kind: 'staff_notice', invoiceId: a.first },
    { at: at(0), publishedAt: at(0), exhausted: { at: at(1) }, dismissedAt: at(2) });
  const open = await seedEffect(db.forGym, a.gymId, { kind: 'retry', invoiceId: a.second, retryDay: 3 },
    { at: at(0), publishedAt: at(0), exhausted: { at: at(1) } });
  expect(await readEffects(db.forGym, a.gymId)).toMatchObject([
    { id: dismissed, dismissedAt: at(2), exhaustedAt: null },
    { id: open, work: { retryDay: 3 }, dismissedAt: null, exhaustedAt: at(1) },
  ]);
  await seedEffects(db.forGym, a.gymId, Array.from({ length: 3 }, () => ({ kind: 'receipt' as const, invoiceId: a.first })), at(3));
  const receipts = await readEffects(db.forGym, a.gymId, { kind: 'receipt' });
  expect(receipts).toHaveLength(3);
  expect(new Set(ids(receipts)).size).toBe(3);
  expect(receipts.every(effect => effect.createdAt.getTime() === at(3).getTime() && effect.publishedAt === null)).toBe(true);
  await seedEffects(db.forGym, a.gymId, []);
  expect(await readEffects(db.forGym, a.gymId)).toHaveLength(5);

  // A second exhaustion is refused, so the open one stays the oldest: the one Retry closes and Health shows.
  await seedEffectEvent(db.forGym, a.gymId, open, 'recovery_exhausted', { at: at(4), refused: true });
  expect(await readEffects(db.forGym, a.gymId, { id: open })).toMatchObject([{ exhaustedAt: at(1) }]);
});
