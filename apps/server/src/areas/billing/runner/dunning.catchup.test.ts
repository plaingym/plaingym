// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- Fixtures age a gym's catch-up marks by the database's own time.
import { eq, sql } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, invoices, paymentAttempts, uuidv7 } from '@plaingym/db';
import { createAuditCatchup } from '../../../core/audit-catchup.js';
import { dunningCatchup } from './dunning.catchup.js';
import { useRunnerFixture, type Fixture } from './runner.fixture.test-helper.js';

const { db, factory, fixture, invoice } = useRunnerFixture();
const catchup = createAuditCatchup({ steps: () => [dunningCatchup], scope: db.forGym });
const hourAgo = () => new Date(Date.now() - 3600_000);

/** An audit row an earlier release wrote, whose transaction began an hour ago. */
const written = (gymId: string, action: string, targetType: string, targetId: string, after: unknown, occurredAt: Date) =>
  db.forGym(gymId, tx => tx.insert(auditEvents).values({ id: uuidv7(), gymId, actorKind: 'system', action, targetType, targetId, after,
    occurredAt, createdAt: hourAgo() }));
/** Makes the step's mark old enough that the next run reads again. */
const age = (gymId: string) => db.forGym(gymId, tx => tx.update(auditCatchupMarks)
  .set({ readCreatedAt: sql`now() - make_interval(mins => 2)` }).where(eq(auditCatchupMarks.step, dunningCatchup.key)));
const invoiceRow = (gymId: string, id: string) => db.forGym(gymId, async tx => (await tx.select().from(invoices).where(eq(invoices.id, id)))[0]!);
const attemptRow = (gymId: string, id: string) => db.forGym(gymId, async tx => (await tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, id)))[0]!);
/** What the previous release left: the audit rows its failure wrote, and none of the fields. */
async function olderRelease(f: Fixture, invoiceId: string, startedAt: Date, retryDays: number[], stopped = false) {
  await db.forGym(f.gymId, tx => tx.update(invoices).set({ dunningStartedAt: null, dunningRetryDays: null, retriesStoppedAt: null })
    .where(eq(invoices.id, invoiceId)));
  await written(f.gymId, 'billing.invoice.dunning_started', 'invoice', invoiceId, { retryDays }, startedAt);
  if (stopped) await written(f.gymId, 'billing.invoice.retries_stopped', 'invoice', invoiceId, { bankCode: 'insufficient_funds' }, startedAt);
}

describe('retry schedules and stops an older release recorded only as audit rows', () => {
  it('lets the due retry charge the first invoice, but not the stopped one', async () => {
    const f = await fixture();
    const first = await invoice(f), second = await factory('invoices', f.gymId, { householdId: f.home.id, kind: 'cycle', status: 'open',
      number: 2, dueOn: '2028-02-01', periodStartsOn: '2028-02-01', periodEndsOn: '2028-03-01' });
    for (const bill of [first, second]) {
      f.provider.respondNextConfirmation('declined');
      expect(await f.runner.charge(f.gymId, bill.id)).toEqual({ status: 'failed' });
    }
    const failed = (await f.read()).invoices;
    expect(failed.map(row => row.status)).toEqual(['past_due', 'past_due']);
    const startedAt = failed[0]!.dunningStartedAt!;
    await olderRelease(f, first.id, startedAt, [3, 7]);
    await olderRelease(f, second.id, startedAt, [3, 7], true);
    f.clock.set('2028-03-04T17:00:00Z');
    await f.runner.retry(first.id, f.context);
    expect((await f.read()).attempts.filter(row => row.invoiceId === first.id)).toHaveLength(1);

    await catchup.run(f.gymId);
    expect(await invoiceRow(f.gymId, first.id)).toMatchObject({ dunningStartedAt: startedAt, dunningRetryDays: [3, 7], retriesStoppedAt: null });
    expect((await invoiceRow(f.gymId, second.id)).retriesStoppedAt).toEqual(startedAt);
    await f.runner.retry(first.id, f.context);
    await f.runner.retry(second.id, f.context);
    const rows = await f.read();
    expect(rows.invoices.find(row => row.id === first.id)!.status).toBe('paid');
    expect(rows.attempts.filter(row => row.invoiceId === first.id)).toHaveLength(2);
    expect(rows.invoices.find(row => row.id === second.id)!.status).toBe('past_due');
    expect(rows.attempts.filter(row => row.invoiceId === second.id)).toHaveLength(1);
  });

  it('does not fill an attempt\'s reservation: the app role cannot update it', async () => {
    const f = await fixture(), bill = await invoice(f);
    const attempt = await factory('paymentAttempts', f.gymId, { invoiceId: bill.id, status: 'failed', declineCode: 'card_declined', resolvedAt: f.clock.now() });
    await written(f.gymId, 'billing.runner.reserved', 'payment_attempt', attempt.id, { invoiceId: bill.id, attemptNumber: 1, mode: 'staff' }, new Date());
    const before = await attemptRow(f.gymId, attempt.id);
    expect(before.reservedMode).toBeNull();
    await catchup.run(f.gymId);
    expect(await attemptRow(f.gymId, attempt.id)).toEqual(before);
  });

  describe('the fields', () => {
    async function seeded() {
      const f = await fixture(), other = await fixture();
      const early = new Date('2028-02-01T12:00:00Z'), late = new Date('2028-02-02T12:00:00Z');
      const make = async (gymId: string, householdId: string, number: number, patch: Partial<typeof invoices.$inferInsert> = {}) =>
        factory('invoices', gymId, { householdId, kind: 'cycle', status: 'past_due', number, dueOn: `20${10 + number}-01-01`,
          periodStartsOn: `20${10 + number}-01-01`, periodEndsOn: `20${10 + number}-02-01`, ...patch });
      const fresh = await make(f.gymId, f.home.id, 1), kept = await make(f.gymId, f.home.id, 2,
        { dunningStartedAt: new Date('2028-02-10T12:00:00Z'), dunningRetryDays: [2], retriesStoppedAt: new Date('2028-02-11T12:00:00Z') });
      const bare = await make(f.gymId, f.home.id, 3), foreign = await make(other.gymId, other.home.id, 1);
      // The first of two starts wins, whichever way they were written; a start without saved days keeps none.
      await written(f.gymId, 'billing.invoice.dunning_started', 'invoice', fresh.id, { retryDays: [1, 4] }, early);
      await written(f.gymId, 'billing.invoice.dunning_started', 'invoice', fresh.id, { retryDays: [5] }, late);
      await written(f.gymId, 'billing.invoice.retries_stopped', 'invoice', fresh.id, {}, late);
      await written(f.gymId, 'billing.invoice.retries_stopped', 'invoice', fresh.id, {}, early);
      await written(f.gymId, 'billing.invoice.dunning_started', 'invoice', bare.id, { attemptId: uuidv7() }, early);
      await written(f.gymId, 'billing.invoice.dunning_started', 'invoice', kept.id, { retryDays: [1, 4] }, early);
      await written(f.gymId, 'billing.invoice.retries_stopped', 'invoice', kept.id, {}, early);
      await written(other.gymId, 'billing.invoice.dunning_started', 'invoice', foreign.id, { retryDays: [1] }, early);
      return { f, other, early, fresh, kept, bare, foreign };
    }
    it('fill only while empty, from the first row, and leave another gym\'s invoices alone', async () => {
      const { f, early, fresh, kept, bare, foreign } = await seeded();
      await catchup.run(f.gymId);
      expect(await invoiceRow(f.gymId, fresh.id)).toMatchObject({ dunningStartedAt: early, dunningRetryDays: [1, 4], retriesStoppedAt: early });
      expect(await invoiceRow(f.gymId, bare.id)).toMatchObject({ dunningStartedAt: early, dunningRetryDays: null, retriesStoppedAt: null });
      // The schedule and stop the running release saved keep their own start and days.
      expect(await invoiceRow(f.gymId, kept.id)).toMatchObject({ dunningStartedAt: new Date('2028-02-10T12:00:00Z'), dunningRetryDays: [2],
        retriesStoppedAt: new Date('2028-02-11T12:00:00Z') });
      expect(await invoiceRow(foreign.gymId, foreign.id)).toMatchObject({ dunningStartedAt: null, dunningRetryDays: null, retriesStoppedAt: null });
    });
    it('are filled without waiting for a payment on an invoice that has them already', async () => {
      const { f, early, fresh, kept } = await seeded();
      const locked = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
      const payment = db.forGym(f.gymId, async tx => {
        await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, kept.id)).for('update');
        locked.resolve();
        await proceed.promise;
      });
      await Promise.race([locked.promise, payment]);
      const run = catchup.run(f.gymId);
      let timer: NodeJS.Timeout | undefined;
      try {
        const waited = new Promise<string>(resolve => { timer = setTimeout(() => resolve('waited'), 5000); });
        expect(await Promise.race([run.then(() => 'done'), waited])).toBe('done');
      } finally {
        clearTimeout(timer);
        proceed.resolve();
        await Promise.allSettled([payment, run]);
      }
      expect((await invoiceRow(f.gymId, fresh.id)).dunningStartedAt).toEqual(early);
    });
    it('change nothing on a second run, whatever has changed meanwhile', async () => {
      const { f, fresh, bare } = await seeded();
      await catchup.run(f.gymId);
      const before = [await invoiceRow(f.gymId, fresh.id), await invoiceRow(f.gymId, bare.id)];
      // The running release now saves a new schedule on the invoice, and a row older than it is read again.
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ dunningStartedAt: new Date('2028-03-01T12:00:00Z'), dunningRetryDays: [2] })
        .where(eq(invoices.id, fresh.id)));
      await written(f.gymId, 'billing.invoice.dunning_started', 'invoice', fresh.id, { retryDays: [9] }, new Date('2028-01-01T00:00:00Z'));
      await age(f.gymId);
      await catchup.run(f.gymId);
      expect(await invoiceRow(f.gymId, bare.id)).toEqual(before[1]);
      expect(await invoiceRow(f.gymId, fresh.id)).toMatchObject({ dunningStartedAt: new Date('2028-03-01T12:00:00Z'), dunningRetryDays: [2],
        retriesStoppedAt: before[0]!.retriesStoppedAt });
    });
  });
});
