// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it } from 'vitest';
// eslint-disable-next-line database/system-tables -- Fixtures age the catch-up's marks by the database's own time.
import { eq, sql } from 'drizzle-orm';
import { auditCatchupMarks, gyms, gymStripeStates, invoiceDisputeRecords, invoicePaymentIntents, invoices, payments, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { createAuditCatchup } from '../../core/audit-catchup.js';
import { TestClock } from '../../core/clock.js';
import { unalertedDisputes } from '../billing/alerts/disputes.query.js';
import { createCheckoutDebitReviewProvider } from '../billing/alerts/checkout-debits.js';
import { createDisputeRefundWriter } from '../billing/disputes-refunds.js';
import { checkoutReviewAction, createReconciliation } from '../billing/runner/reconciliation.js';
import { stripeAuditFactory, writeStripeAudit } from '../billing/stripe-state.test-helper.js';
import { latestTestSwitchId, stripeSwitchSnapshot, stripeWriteCurrent } from '../billing/stripe-writes.js';
import { invoiceLateProcessing } from '../billing/transitions/bank.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { paymentIntentsCatchup } from '../billing/transitions/intents.catchup.js';
import { stripeReference } from './integrations.query.js';
import { createGymSettingsAccessor } from './settings.js';
import { stripeStateCatchup } from './stripe-state.catchup.js';

const database = useTestDatabase(), factory = createFactories(database), newRelease = stripeAuditFactory(database.forGym);
const saved = 'integrations.stripe_saved', cleared = 'integrations.stripe_test_cleared', disputed = 'billing.invoice.disputed';
const catchup = createAuditCatchup({ steps: () => [stripeStateCatchup], scope: database.forGym });
const at = (day: number) => new Date(Date.UTC(2026, 10, day, 12));
let gymId: string, otherId: string;
const households = new Map<string, string>();

beforeEach(async () => {
  gymId = uuidv7(); otherId = uuidv7();
  for (const id of [gymId, otherId]) { await factory('gyms', id); households.set(id, (await factory('households', id)).id); }
});

/** An audit row as the older release wrote it: nothing beside it in the state tables. */
const older = (gym: string, action: string, targetType: string, targetId: string, day: number, after: unknown, before: unknown = null) =>
  factory('auditEvents', gym, { id: uuidv7(), action, targetType, targetId, before, after, occurredAt: at(day), createdAt: at(day) });
const state = (gym: string) => database.forGym(gym, tx => tx.select().from(gymStripeStates).where(eq(gymStripeStates.gymId, gym)));
const records = (gym: string) => database.forGym(gym, tx => tx.select().from(invoiceDisputeRecords)
  .where(eq(invoiceDisputeRecords.gymId, gym)).orderBy(invoiceDisputeRecords.disputeId));
const rerun = async (gym: string) => {
  await database.forGym(gym, tx => tx.update(auditCatchupMarks).set({ readCreatedAt: sql`now() - interval '1 hour'` }));
  await catchup.run(gym);
};
let numbers = 0;
const invoice = (gym: string, disputeId: string | null = null) => factory('invoices', gym, { householdId: households.get(gym)!,
  currency: 'USD', status: 'paid', number: ++numbers, disputeId, disputeStatus: disputeId ? 'open' : null });

describe('a switch to live the older release recorded', () => {
  it('moves the snapshot and the test switch to its audits, so a live key re-save and the late debit read as they should', async () => {
    // The newer release recorded the test save; the older one then cleared the test data and saved the live key.
    await newRelease(gymId, { action: saved, targetType: 'gym', targetId: gymId, before: { mode: null }, after: { mode: 'test' }, occurredAt: at(1), createdAt: at(1) });
    const clear = await older(gymId, cleared, 'gym', gymId, 2, { payments: 1 });
    const save = await older(gymId, saved, 'gym', gymId, 2, { mode: 'live', testDataCleared: true }, { mode: 'test' });
    const bill = await invoice(gymId);
    await factory('paymentAttempts', gymId, { invoiceId: bill.id, currency: 'USD', stripeCustomerId: 'cus_cleared_test' });
    await older(gymId, checkoutReviewAction, 'invoice', bill.id, 3, { reason: 'pending', paymentIntentId: 'pi_late' });
    await older(gymId, invoiceLateProcessing, 'invoice', bill.id, 3, { paymentIntentId: 'pi_late', stripeTestSwitchId: clear.id });
    const widget = createCheckoutDebitReviewProvider({ scope: database.forGym });
    const listed = () => widget.read({ gymId, roles: ['owner'], clock: new TestClock(at(20)) });
    // The debit's row, which another step adds. With no provider the sweep lists each debit it would read from Stripe.
    await database.forGym(gymId, tx => tx.insert(invoicePaymentIntents).values({ gymId, invoiceId: bill.id, paymentIntentId: 'pi_late', kind: 'late',
      stripeTestSwitchId: clear.id, recordedAt: at(3) }));
    const clock = new TestClock(at(20)), transitions = createInvoiceTransitions({ scope: database.forGym, clock });
    const sweep = createReconciliation({ scope: database.forGym, clock, transitions, settings: createGymSettingsAccessor({ scope: database.forGym, clock }),
      payments: () => Promise.reject(new Error('No provider in this test')) });
    const swept = async () => {
      const switched = await database.forGym(gymId, tx => stripeSwitchSnapshot(tx, gymId));
      return (await sweep.pending(gymId, { provider: null, switched })).issues.filter(issue => issue.kind === 'checkout_debit').map(issue => issue.id);
    };
    const read= () => database.forGym(gymId, async tx => ({ testSwitch: await latestTestSwitchId(tx, gymId), snapshot: await stripeSwitchSnapshot(tx, gymId),
      reference: await stripeReference(tx, gymId), stale: !await stripeWriteCurrent(tx, gymId, null) }));

    // Before the step: the cleared test attempt is still sampled, and the debit that names the switch is hidden.
    expect(await read()).toMatchObject({ testSwitch: null, snapshot: null, reference: { paths: ['/v1/customers/cus_cleared_test'] }, stale: false });
    expect(await listed()).toBeNull();
    expect(await swept()).toEqual([]);

    await catchup.run(gymId);
    expect(await read()).toEqual({ testSwitch: clear.id, snapshot: save.id, reference: null, stale: true });
    expect(await state(gymId)).toMatchObject([{ savedMode: 'live', lastSavedMode: 'live', switchSnapshotReason: 'stripe_test_cleared',
      testSwitchedAt: at(2) }]);
    expect(await listed()).toHaveProperty('count', 1);
    expect(await swept()).toEqual(['pi_late']);
    // A write that read the snapshot before the switch is refused; one that reads it now is not.
    expect(await database.forGym(gymId, tx => stripeWriteCurrent(tx, gymId, save.id))).toBe(true);
  });

  /** Late debits this release recorded on paid invoices, and the hourly check's and the dashboard's view of them. */
  function lateDebits() {
    const clock = new TestClock(at(1)), transitions = createInvoiceTransitions({ scope: database.forGym, clock });
    const sweep = createReconciliation({ scope: database.forGym, clock, transitions, settings: createGymSettingsAccessor({ scope: database.forGym, clock }),
      payments: () => Promise.reject(new Error('No provider in this test')) });
    const widget = createCheckoutDebitReviewProvider({ scope: database.forGym });
    return {
      async record(invoiceId: string, paymentIntentId: string, day: number) {
        clock.set(at(day));
        await transitions.paymentProcessing({ gymId, actor: { kind: 'system' } }, { invoiceId, paymentIntentId });
        await older(gymId, checkoutReviewAction, 'invoice', invoiceId, day, { reason: 'pending', paymentIntentId });
      },
      rows: () => database.forGym(gymId, tx => tx.select().from(invoicePaymentIntents).where(eq(invoicePaymentIntents.kind, 'late'))
        .orderBy(invoicePaymentIntents.recordedAt, invoicePaymentIntents.paymentIntentId)),
      async checked() {
        clock.set(at(25));
        const switched = await database.forGym(gymId, tx => stripeSwitchSnapshot(tx, gymId));
        return (await sweep.pending(gymId, { provider: null, switched })).issues.filter(issue => issue.kind === 'checkout_debit').map(issue => issue.id);
      },
      listed: async () => (await widget.read({ gymId, roles: ['owner'], clock }) as { count: number } | null)?.count ?? 0,
    };
  }
  const bothSteps = createAuditCatchup({ steps: () => [stripeStateCatchup, paymentIntentsCatchup], scope: database.forGym });
  /** Reads the gym's whole history again, as a first run does. */
  const readAll = async () => {
    await database.forGym(gymId, tx => tx.delete(auditCatchupMarks));
    await bothSteps.run(gymId);
  };

  it.each(['no switch', 'an earlier switch'])('gives a late debit recorded before the step under %s the new switch, once', async previous => {
    const debits = lateDebits(), first = previous === 'no switch' ? null
      : (await newRelease(gymId, { action: cleared, targetType: 'gym', targetId: gymId, after: {}, occurredAt: at(1), createdAt: at(1) })).id;
    const [test, live, failed] = [await invoice(gymId), await invoice(gymId), await invoice(gymId)];
    await debits.record(test.id, 'pi_test', 2);
    // The older release switched to live; this one records late debits before the step has run.
    const clear = await older(gymId, cleared, 'gym', gymId, 3, {});
    await debits.record(live.id, 'pi_live', 4);
    await debits.record(failed.id, 'pi_failed', 5);
    await database.forGym(gymId, tx => tx.update(invoicePaymentIntents).set({ resolvedAt: at(5) }).where(eq(invoicePaymentIntents.paymentIntentId, 'pi_failed')));
    expect((await debits.rows()).map(row => row.stripeTestSwitchId)).toEqual([first, first, first]);

    await readAll();
    const rows = await debits.rows();
    expect(rows.map(row => [row.paymentIntentId, row.stripeTestSwitchId])).toEqual([['pi_test', first], ['pi_live', clear.id], ['pi_failed', first]]);
    expect(await debits.checked()).toEqual(['pi_live']);
    expect(await debits.listed()).toBe(1);
    await readAll();
    expect(await debits.rows()).toEqual(rows);

    // A later switch hides the debit and still doesn't bring its old row back.
    await newRelease(gymId, { action: cleared, targetType: 'gym', targetId: gymId, after: {}, occurredAt: at(6), createdAt: at(6) });
    await readAll();
    expect(await debits.rows()).toEqual(rows);
    expect(await debits.checked()).toEqual([]);
    expect(await debits.listed()).toBe(0);
  });

  it('leaves a late debit that already has a row under the new switch', async () => {
    const debits = lateDebits(), bill = await invoice(gymId);
    const clear = await older(gymId, cleared, 'gym', gymId, 3, {});
    await debits.record(bill.id, 'pi_live', 5);
    await older(gymId, invoiceLateProcessing, 'invoice', bill.id, 4, { paymentIntentId: 'pi_live', stripeTestSwitchId: clear.id });
    await createAuditCatchup({ steps: () => [paymentIntentsCatchup], scope: database.forGym }).run(gymId);
    const rows = await debits.rows();
    expect(rows.map(row => row.stripeTestSwitchId)).toEqual([clear.id, null]);
    await readAll();
    expect(await debits.rows()).toEqual(rows);
    expect(await debits.checked()).toEqual(['pi_live']);
  });

  it('adds a late debit an older release recorded again after a later switch', async () => {
    const debits = lateDebits(), bill = await invoice(gymId);
    const first = await newRelease(gymId, { action: cleared, targetType: 'gym', targetId: gymId, after: {}, occurredAt: at(1), createdAt: at(1) });
    await debits.record(bill.id, 'pi_live', 2);
    const second = await older(gymId, cleared, 'gym', gymId, 3, {});
    await older(gymId, invoiceLateProcessing, 'invoice', bill.id, 4, { paymentIntentId: 'pi_live', stripeTestSwitchId: second.id });
    for (let run = 0; run < 2; run++) {
      await readAll();
      expect((await debits.rows()).map(row => [row.stripeTestSwitchId, row.recordedAt])).toEqual([[first.id, at(2)], [second.id, at(4)]]);
    }
    expect(await debits.checked()).toEqual(['pi_live']);
  });

  it.each(['the step', 'a switch to live'])('lists a late debit recorded while %s is about to commit', async writer => {
    const debits = lateDebits(), bill = await invoice(gymId), written = Promise.withResolvers<number>(), commit = Promise.withResolvers<void>();
    if (writer === 'the step') await older(gymId, cleared, 'gym', gymId, 3, {});
    const switching = database.forGym(gymId, async tx => {
      // eslint-disable-next-line database/system-tables -- The switch's backend PID, for the lock-wait probe.
      const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
      if (writer === 'the step') await stripeStateCatchup.apply(tx, gymId, []);
      else {
        await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, gymId)).for('update');
        await writeStripeAudit(tx, { gymId, actorKind: 'system', action: cleared, targetType: 'gym', targetId: gymId, after: {}, occurredAt: at(3), createdAt: at(3) });
      }
      written.resolve(pid);
      await commit.promise;
      // The waiting debit doesn't hold its invoice.
      expect.soft(await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, bill.id)).for('update', { skipLocked: true })).toHaveLength(1);
    });
    const pid = await Promise.race([written.promise, switching.then(() => 0)]), recording = debits.record(bill.id, 'pi_live', 4);
    try {
      // eslint-disable-next-line database/system-tables -- The lock-wait probe.
      await expect.poll(async () => (await database.system.db.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`))[0]!.n, { timeout: 5_000 }).toBe(1);
    } finally {
      commit.resolve();
      await Promise.allSettled([switching, recording]);
    }
    await Promise.all([switching, recording]);
    expect((await debits.rows()).map(row => row.stripeTestSwitchId)).toEqual([await database.forGym(gymId, tx => latestTestSwitchId(tx, gymId))]);
    expect(await debits.checked()).toEqual(['pi_live']);
    expect(await debits.listed()).toBe(1);
  });

  it('fails instead of waiting for a check that holds a late debit it would move, so the two can\'t deadlock', async () => {
    const debits = lateDebits(), bill = await invoice(gymId);
    const clear = await older(gymId, cleared, 'gym', gymId, 3, {});
    await debits.record(bill.id, 'pi_live', 4);
    const locked = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
    const check = database.forGym(gymId, async tx => {
      await tx.select({ id: invoicePaymentIntents.id }).from(invoicePaymentIntents).where(eq(invoicePaymentIntents.kind, 'late')).for('update');
      locked.resolve();
      await proceed.promise;
    });
    await Promise.race([locked.promise, check]);
    const running = catchup.run(gymId).then(() => 'done', () => 'failed');
    try {
      expect(await Promise.race([running, new Promise(resolve => { setTimeout(resolve, 5_000, 'waiting'); })])).toBe('failed');
    } finally {
      proceed.resolve();
      await Promise.allSettled([check, running]);
    }
    await check;
    expect(await state(gymId)).toEqual([]);
    await catchup.run(gymId);
    expect((await debits.rows()).map(row => row.stripeTestSwitchId)).toEqual([clear.id]);
  });

  it('changes nothing on a second run, in another gym, or in state the newer release wrote', async () => {
    await newRelease(otherId, { action: saved, targetType: 'gym', targetId: otherId, before: { mode: 'test' },
      after: { mode: 'live', testDataCleared: false }, occurredAt: at(1), createdAt: at(1) });
    await newRelease(otherId, { action: cleared, targetType: 'gym', targetId: otherId, after: {}, occurredAt: at(2), createdAt: at(2) });
    const before = await state(otherId);
    await older(gymId, saved, 'gym', gymId, 1, { mode: 'test' });
    await older(gymId, cleared, 'gym', gymId, 2, {});
    await catchup.run(gymId);
    const first = await state(gymId);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ savedMode: 'test', lastSavedMode: 'test', switchSnapshotReason: 'stripe_test_cleared' });
    await rerun(gymId);
    expect(await state(gymId)).toEqual(first);
    // The newer release's own rows are rebuilt to the same state.
    await rerun(otherId);
    expect(await state(otherId)).toEqual(before);
    expect(before).toHaveLength(1);
  });

  it('never moves the snapshot back to an earlier save, nor lets a Payments save without a mode change move it', async () => {
    const clear = await newRelease(gymId, { action: cleared, targetType: 'gym', targetId: gymId, after: {}, occurredAt: at(5), createdAt: at(5) });
    await older(gymId, saved, 'gym', gymId, 3, { mode: 'live' }, { mode: 'test' });
    await older(gymId, saved, 'gym', gymId, 6, { mode: 'live' }, { mode: 'live' });
    await catchup.run(gymId);
    expect(await state(gymId)).toMatchObject([{ switchSnapshotId: clear.id, testSwitchId: clear.id }]);
  });

  it('records a removal as one, and takes a setup skip as saving no mode', async () => {
    await older(gymId, 'setup.stripe_configured', 'gym', gymId, 1, { configured: true, mode: 'live' }, { mode: null });
    const skip = await older(gymId, 'setup.stripe_configured', 'gym', gymId, 2, { configured: false, mode: null }, { mode: 'live' });
    await catchup.run(gymId);
    expect(await state(gymId)).toMatchObject([{ savedMode: null, lastSavedMode: 'live', switchSnapshotId: skip.id, switchSnapshotReason: 'stripe_removed' }]);
  });

  it('keeps a disconnect when an earlier save is caught up after it', async () => {
    await older(gymId, saved, 'gym', gymId, 1, { mode: 'live' }, { mode: null });
    const disconnect = await older(gymId, 'integrations.stripe_removed', 'gym', gymId, 2, { mode: null }, { mode: 'live' });
    await catchup.run(gymId);
    expect(await state(gymId)).toMatchObject([{ savedMode: null, lastSavedMode: 'live', switchSnapshotId: disconnect.id, switchSnapshotReason: 'stripe_removed' }]);
  });
});

describe('disputes the older release recorded', () => {
  it('inserts the missing records, fills a missing payment or closing time, and never reopens or replaces', async () => {
    const fresh = await invoice(gymId, 'dp_fresh'), partial = await invoice(gymId, 'dp_partial'), closed = await invoice(gymId, 'dp_closed'),
      unknown = await invoice(gymId, 'dp_unknown'), foreign = await invoice(otherId, 'dp_foreign');
    const paymentOf = async (invoiceId: string) => (await factory('payments', gymId, { invoiceId, currency: 'USD', method: 'card', reference: stripeTestPaymentReference })).id;
    const freshPayment = await paymentOf(fresh.id), partialPayment = await paymentOf(partial.id), closedPayment = await paymentOf(closed.id);
    // A live payment beside each, so only the record can tell which payment the dispute was on.
    for (const bill of [fresh, partial]) await factory('payments', gymId, { invoiceId: bill.id, currency: 'USD', method: 'card' });
    await older(gymId, disputed, 'invoice', fresh.id, 1, { disputeId: 'dp_fresh', paymentId: freshPayment });
    await older(gymId, disputed, 'invoice', partial.id, 1, { disputeId: 'dp_partial', paymentId: partialPayment });
    await older(gymId, disputed, 'invoice', partial.id, 2, { disputeId: 'dp_partial', reason: 'stripe_test_cleared', status: 'closed' });
    await older(gymId, disputed, 'invoice', closed.id, 1, { disputeId: 'dp_closed', paymentId: closedPayment });
    await older(gymId, disputed, 'invoice', unknown.id, 1, { disputeId: 'dp_unknown', paymentId: uuidv7() });
    await older(otherId, disputed, 'invoice', foreign.id, 1, { disputeId: 'dp_foreign', paymentId: uuidv7() });
    // The newer release's records: one lacks what the audits give, one was closed already with another payment.
    await database.forGym(gymId, tx => tx.insert(invoiceDisputeRecords).values([
      { gymId, invoiceId: partial.id, disputeId: 'dp_partial' },
      { gymId, invoiceId: closed.id, disputeId: 'dp_closed', paymentId: freshPayment, testClosedAt: at(9) }]));
    expect(await unalertedDisputes_(gymId)).toEqual(['dp_fresh', 'dp_partial', 'dp_unknown']);

    await catchup.run(gymId);
    const byDispute = Object.fromEntries((await records(gymId)).map(row => [row.disputeId, row]));
    expect(byDispute.dp_fresh).toMatchObject({ invoiceId: fresh.id, paymentId: freshPayment, testClosedAt: null });
    expect(byDispute.dp_partial).toMatchObject({ paymentId: partialPayment, testClosedAt: at(2) });
    expect(byDispute.dp_closed).toMatchObject({ paymentId: freshPayment, testClosedAt: at(9) });
    expect(byDispute.dp_unknown).toMatchObject({ paymentId: null, testClosedAt: null });
    // A test-mode dispute recorded meanwhile isn't alerted as live; the unknown one still is.
    expect(await unalertedDisputes_(gymId)).toEqual(['dp_unknown']);
    expect(await records(otherId)).toEqual([]);

    const after = await records(gymId);
    await rerun(gymId);
    expect(await records(gymId)).toEqual(after);
  });

  it('gives each dispute the app recorded a payment of its own invoice, as the app did', async () => {
    const writer = createDisputeRefundWriter({ scope: database.forGym, clock: new TestClock(at(5)), transitions: { processorRefund: () => Promise.reject(new Error('No refund in this test')) } });
    // Two invoices of one household, each with two payments and a dispute on its first.
    const bills = [await invoice(gymId), await invoice(gymId)];
    for (const [index, bill] of bills.entries()) {
      const pay = (name: string) => factory('payments', gymId, { invoiceId: bill.id, currency: 'USD', method: 'card', paymentIntentId: 'pi_' + name + index });
      const payment = await pay('disputed');
      await pay('beside');
      expect(await writer.dispute(gymId, payment, { id: 'dp_' + index, chargeId: payment.paymentIntentId!, amount: 1000, status: 'open' })).toBe('recorded');
    }
    const stored = () => database.forGym(gymId, tx => tx.select({ disputeId: invoiceDisputeRecords.disputeId, invoiceId: invoiceDisputeRecords.invoiceId,
      paymentInvoiceId: payments.invoiceId, intent: payments.paymentIntentId }).from(invoiceDisputeRecords)
      .leftJoin(payments, eq(payments.id, invoiceDisputeRecords.paymentId)).orderBy(invoiceDisputeRecords.disputeId));
    const own = bills.map((bill, index) => ({ disputeId: 'dp_' + index, invoiceId: bill.id, paymentInvoiceId: bill.id, intent: 'pi_disputed' + index }));
    expect(await stored()).toEqual(own);
    // The older release wrote the same audits and no records.
    await database.forGym(gymId, tx => tx.delete(invoiceDisputeRecords));
    await catchup.run(gymId);
    expect(await stored()).toEqual(own);
  });

  it.each(['invoice', 'payment'] as const)("fails instead of waiting for a payment write that holds the %s, so the two can't deadlock", async held => {
    const bill = await invoice(gymId, 'dp_held');
    const payment = await factory('payments', gymId, { invoiceId: bill.id, currency: 'USD', method: 'card' });
    await older(gymId, disputed, 'invoice', bill.id, 1, { disputeId: 'dp_held', paymentId: payment.id });
    const locked = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
    const write = database.forGym(gymId, async tx => {
      if (held === 'invoice') await tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.id, bill.id)).for('update');
      else await tx.select({ id: payments.id }).from(payments).where(eq(payments.id, payment.id)).for('update');
      locked.resolve();
      await proceed.promise;
    });
    await Promise.race([locked.promise, write]);
    const running = catchup.run(gymId).then(() => 'done', () => 'failed');
    try {
      expect(await Promise.race([running, new Promise(resolve => { setTimeout(resolve, 5_000, 'waiting'); })])).toBe('failed');
    } finally {
      proceed.resolve();
      await Promise.allSettled([write, running]);
    }
    await write;
    expect(await records(gymId)).toEqual([]);
    await catchup.run(gymId);
    expect(await records(gymId)).toMatchObject([{ disputeId: 'dp_held', paymentId: payment.id }]);
  });
});

async function unalertedDisputes_(gym: string) {
  return (await database.forGym(gym, tx => unalertedDisputes(tx, gym))).map(row => row.disputeId).sort();
}
