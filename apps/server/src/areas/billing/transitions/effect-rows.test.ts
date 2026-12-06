// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { billingTransitionEffects, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { findEffect, insertEffect, listOpenExhaustions, listUnpublished, markCompleted, markDismissed, markPublished, readEffect,
  recordExhausted, recordReset, recordStaffRetry } from './effect-rows.js';
import type { TransitionEffect } from './store.js';

const db = useTestDatabase(), factory = createFactories(db);
const at = (time: string) => new Date(`2028-03-01T${time}Z`);
async function gym() {
  const gymId = uuidv7();
  await factory('gyms', gymId);
  const invoice = await factory('invoices', gymId, { status: 'open', number: 1 });
  return { gymId, invoiceId: invoice.id };
}

describe('billing follow-up rows', () => {
  it('stores an instruction under its effect ID and reads it back', async () => {
    const { gymId, invoiceId } = await gym(), id = uuidv7();
    const work: TransitionEffect = { kind: 'retry', invoiceId, retryDay: 3 };
    await db.forGym(gymId, async tx => {
      expect(await insertEffect(tx, gymId, work, at('10:00:00'), id)).toBe(id);
      expect(await readEffect(tx, id)).toEqual({ id, gymId, invoiceId, kind: 'retry', work, createdAt: at('10:00:00'),
        publishedAt: null, completedAt: null, dismissedAt: null, exhaustedAt: null, staffRetriedAt: null, recoveryResets: 0 });
      const generated = await insertEffect(tx, gymId, { kind: 'receipt', invoiceId }, at('10:00:01'));
      expect((await readEffect(tx, generated))?.kind).toBe('receipt');
      expect(await readEffect(tx, uuidv7())).toBeUndefined();
    });
  });

  it('lists unpublished rows in the window, oldest first, and publishes each once', async () => {
    const { gymId, invoiceId } = await gym();
    await db.forGym(gymId, async tx => {
      const old = await insertEffect(tx, gymId, { kind: 'receipt', invoiceId }, at('08:00:00'));
      const [first, second, third] = [uuidv7(), uuidv7(), uuidv7()].sort();
      await insertEffect(tx, gymId, { kind: 'dunning', invoiceId }, at('10:00:00'), second);
      await insertEffect(tx, gymId, { kind: 'receipt', invoiceId }, at('10:00:00'), first);
      await insertEffect(tx, gymId, { kind: 'activate_memberships', invoiceId }, at('11:00:00'), third);
      expect((await listUnpublished(tx, gymId, at('09:00:00'))).map(row => row.id)).toEqual([first, second, third]);
      expect((await listUnpublished(tx, gymId, at('09:00:00'), 1)).map(row => row.id)).toEqual([first]);
      expect(await markPublished(tx, first!, at('12:00:00'))).toBe(true);
      expect(await markPublished(tx, first!, at('13:00:00'))).toBe(false);
      expect((await readEffect(tx, first!))?.publishedAt).toEqual(at('12:00:00'));
      expect((await listUnpublished(tx, gymId, at('00:00:00'))).map(row => row.id)).toEqual([old, second, third]);
    });
  });

  it('marks completion and dismissal once each', async () => {
    const { gymId, invoiceId } = await gym();
    await db.forGym(gymId, async tx => {
      const done = await insertEffect(tx, gymId, { kind: 'receipt', invoiceId }, at('10:00:00'));
      const dropped = await insertEffect(tx, gymId, { kind: 'retry', invoiceId, retryDay: 3 }, at('10:00:00'));
      expect(await markCompleted(tx, done, at('11:00:00'))).toBe(true);
      expect(await markCompleted(tx, done, at('12:00:00'))).toBe(false);
      expect(await markDismissed(tx, dropped, at('11:00:00'))).toBe(true);
      expect(await markDismissed(tx, dropped, at('12:00:00'))).toBe(false);
      expect(await readEffect(tx, done)).toMatchObject({ completedAt: at('11:00:00'), dismissedAt: null });
      expect(await readEffect(tx, dropped)).toMatchObject({ completedAt: null, dismissedAt: at('11:00:00') });
      expect(await markCompleted(tx, uuidv7(), at('12:00:00'))).toBe(false);
      // A completed effect is never dismissed afterwards.
      expect(await markDismissed(tx, done, at('13:00:00'))).toBe(false);
      expect((await readEffect(tx, done))?.dismissedAt).toBeNull();
    });
  });

  it('counts resets, opens one exhaustion, and lets a staff retry close it with a fresh budget', async () => {
    const { gymId, invoiceId } = await gym();
    await db.forGym(gymId, async tx => {
      const id = await insertEffect(tx, gymId, { kind: 'dunning', invoiceId }, at('10:00:00'));
      const later = await insertEffect(tx, gymId, { kind: 'receipt', invoiceId }, at('10:00:00'));
      expect(await recordReset(tx, id)).toBe(1);
      expect(await recordReset(tx, id)).toBe(2);
      expect(await recordReset(tx, uuidv7())).toBeUndefined();
      expect(await recordStaffRetry(tx, id, at('10:30:00'))).toBe(false);
      expect(await recordExhausted(tx, id, at('11:00:00'))).toBe(true);
      expect(await recordExhausted(tx, id, at('11:30:00'))).toBe(false);
      // No reset is counted while the exhaustion is open.
      expect(await recordReset(tx, id)).toBeUndefined();
      expect(await recordExhausted(tx, later, at('10:45:00'))).toBe(true);
      expect((await listOpenExhaustions(tx, gymId)).map(row => [row.id, row.exhaustedAt])).toEqual([[later, at('10:45:00')], [id, at('11:00:00')]]);
      expect(await recordStaffRetry(tx, id, at('12:00:00'))).toBe(true);
      expect(await recordStaffRetry(tx, id, at('12:30:00'))).toBe(false);
      expect(await readEffect(tx, id)).toMatchObject({ exhaustedAt: null, staffRetriedAt: at('12:00:00'), recoveryResets: 0 });
      expect(await recordReset(tx, id)).toBe(1);
      expect(await recordExhausted(tx, id, at('13:00:00'))).toBe(true);
      // A finished effect's exhaustion is no longer open, and it can be neither exhausted again nor retried.
      expect(await markDismissed(tx, id, at('14:00:00'))).toBe(true);
      expect(await markCompleted(tx, later, at('14:00:00'))).toBe(true);
      expect(await listOpenExhaustions(tx, gymId)).toEqual([]);
      expect(await recordStaffRetry(tx, id, at('15:00:00'))).toBe(false);
      expect(await recordReset(tx, later)).toBeUndefined();
      const fresh = await insertEffect(tx, gymId, { kind: 'retry', invoiceId, retryDay: 7 }, at('10:00:00'));
      await markCompleted(tx, fresh, at('11:00:00'));
      expect(await recordExhausted(tx, fresh, at('12:00:00'))).toBe(false);
    });
  });

  it('finds an invoice effect by its exact instruction and time', async () => {
    const { gymId, invoiceId } = await gym();
    const other = await factory('invoices', gymId, { status: 'open', number: 2 });
    const notice: TransitionEffect = { kind: 'staff_notice', notice: 'refund_failed', invoiceId, paymentId: uuidv7(), refundId: uuidv7() };
    await db.forGym(gymId, async tx => {
      const first = await insertEffect(tx, gymId, notice, at('10:00:00'));
      const second = await insertEffect(tx, gymId, { ...notice }, at('11:00:00'));
      await insertEffect(tx, gymId, { ...notice, invoiceId: other.id }, at('09:00:00'));
      expect((await findEffect(tx, gymId, notice))?.id).toBe(first);
      expect((await findEffect(tx, gymId, notice, at('10:30:00')))?.id).toBe(second);
      expect(await findEffect(tx, gymId, notice, at('12:00:00'))).toBeUndefined();
      expect(await findEffect(tx, gymId, { ...notice, notice: 'refund_canceled' })).toBeUndefined();
      expect(await findEffect(tx, gymId, { kind: 'reverse_credits', invoiceId })).toBeUndefined();
    });
  });

  it("never reads or changes another gym's rows, and refuses a row naming another gym's invoice", async () => {
    const a = await gym(), b = await gym();
    const work: TransitionEffect = { kind: 'dunning', invoiceId: b.invoiceId };
    const theirs = await db.forGym(b.gymId, async tx => {
      const id = await insertEffect(tx, b.gymId, work, at('10:00:00'));
      await markPublished(tx, id, at('10:00:00'));
      await recordExhausted(tx, id, at('10:30:00'));
      return id;
    });
    await db.forGym(a.gymId, async tx => {
      expect(await readEffect(tx, theirs)).toBeUndefined();
      expect(await listUnpublished(tx, b.gymId, at('00:00:00'))).toEqual([]);
      expect(await listOpenExhaustions(tx, b.gymId)).toEqual([]);
      expect(await findEffect(tx, b.gymId, work)).toBeUndefined();
      expect(await markCompleted(tx, theirs, at('11:00:00'))).toBe(false);
      expect(await markDismissed(tx, theirs, at('11:00:00'))).toBe(false);
      expect(await recordReset(tx, theirs)).toBeUndefined();
      expect(await recordStaffRetry(tx, theirs, at('11:00:00'))).toBe(false);
      expect(await tx.select().from(billingTransitionEffects)).toEqual([]);
    });
    // Gym A naming gym B's invoice fails its own-gym invoice reference; naming gym B fails row-level security.
    await expect(db.forGym(a.gymId, tx => insertEffect(tx, a.gymId, work, at('11:00:00'))))
      .rejects.toMatchObject({ cause: { code: '23503' } });
    await expect(db.forGym(a.gymId, tx => insertEffect(tx, b.gymId, work, at('11:00:00'))))
      .rejects.toMatchObject({ cause: { code: '42501' } });
    expect(await db.forGym(b.gymId, tx => readEffect(tx, theirs))).toMatchObject({ publishedAt: at('10:00:00'), completedAt: null,
      dismissedAt: null, exhaustedAt: at('10:30:00'), staffRetriedAt: null, recoveryResets: 0 });
  });
});
