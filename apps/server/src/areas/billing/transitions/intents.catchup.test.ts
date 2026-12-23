// SPDX-License-Identifier: AGPL-3.0-only
import { asc, eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { auditCatchupMarks, auditEvents, households, invoicePaymentIntents, invoices, uuidv7 } from '@plaingym/db';
import { createAuditCatchup } from '../../../core/audit-catchup.js';
import { checkoutReviewAction, lateProcessingResolved } from '../runner/reconciliation.js';
import { useRunnerFixture, type Fixture } from '../runner/runner.fixture.test-helper.js';
import { invoiceLateProcessing, invoiceProcessing } from './bank.js';
import { paymentIntentsCatchup } from './intents.catchup.js';

const { db, factory, fixture, invoice } = useRunnerFixture();
const minute = 60_000, day = 86400_000;
const actor = (f: Fixture) => ({ gymId: f.gymId, actor: { kind: 'system' as const } });
type Bill = Awaited<ReturnType<typeof invoice>>;

/** A gym whose clock is in the past, since a catch-up reads audit rows only up to the database's own time. */
const pastFixture = () => fixture({ currency: 'USD', now: '2026-03-01T17:00:00Z' });
/** Reads the gym's whole history, as a first run does. */
async function catchUp(gymId: string) {
  await db.forGym(gymId, tx => tx.delete(auditCatchupMarks));
  await createAuditCatchup({ steps: () => [paymentIntentsCatchup], scope: db.forGym }).run(gymId);
}
const table = (gymId: string) => db.forGym(gymId, tx => tx.select().from(invoicePaymentIntents)
  .orderBy(asc(invoicePaymentIntents.recordedAt), asc(invoicePaymentIntents.id)));
const processingRows = async (f: Fixture) => (await table(f.gymId)).filter(row => row.kind === 'processing')
  .map(row => [row.paymentIntentId, row.sequence]);

/** What the older release recorded: the audit row only. */
const olderAudit = (f: Fixture, action: string, targetId: string, after: unknown, at = f.clock.now(), id = uuidv7()) =>
  factory('auditEvents', f.gymId, { id, action, targetType: 'invoice', targetId, after, occurredAt: at, createdAt: at });
const setStatus = (f: Fixture, bill: Bill, status: string) =>
  db.forGym(f.gymId, tx => tx.update(invoices).set({ status }).where(eq(invoices.id, bill.id)));
/** A bank debit completed in Checkout that no release has recorded yet. */
async function debit(f: Fixture, bill: Bill, key: string) {
  const session = await f.provider.createCheckout({ mode: 'payment', customerId: 'cus_test', invoiceId: bill.id,
    amount: bill.amountCents, currency: 'usd', bankDebit: { type: 'us_bank_account' },
    successUrl: 'https://gym.example.invalid/success', cancelUrl: 'https://gym.example.invalid/cancel',
    saveForOffSession: true, idempotencyKey: key });
  return f.provider.completeCheckout(session.id, { method: 'us_bank_account' }).chargeId!;
}
async function start(f: Fixture, bill: Bill, key: string) {
  const paymentIntentId = await debit(f, bill, key);
  expect((await f.transitions.paymentProcessing(actor(f), { invoiceId: bill.id, paymentIntentId })).outcome).toBe('applied');
  return paymentIntentId;
}
async function startOnOlder(f: Fixture, bill: Bill, key: string, sequence: number) {
  const paymentIntentId = await debit(f, bill, key);
  await setStatus(f, bill, 'processing');
  await olderAudit(f, invoiceProcessing, bill.id, { status: 'processing', paymentIntentId, sequence });
  return paymentIntentId;
}
async function fail(f: Fixture, bill: Bill, paymentIntentId: string) {
  f.provider.settleCharge(paymentIntentId, 'insufficient_funds');
  return (await f.transitions.processingFailed(actor(f), { invoiceId: bill.id, paymentIntentId, code: 'insufficient_funds' })).outcome;
}
async function paidByCash(f: Fixture) {
  const bill = await invoice(f);
  await f.transitions.manualPayment(actor(f), { invoiceId: bill.id, paymentId: uuidv7(), amountCents: bill.amountCents,
    currency: bill.currency, paidAt: f.clock.now().toISOString(), method: 'cash' });
  // A debit started from here on is a duplicate, not one staff may have recorded.
  f.clock.advance(1000);
  return bill;
}

it('keeps an invoice waiting for the debit the older release started after one failed', async () => {
  const f = await pastFixture(), bill = await invoice(f);
  const first = await start(f, bill, 'first');
  expect(await fail(f, bill, first)).toBe('applied');
  f.clock.advance(day);
  const second = await startOnOlder(f, bill, 'second', 2);
  await catchUp(f.gymId);
  expect(await processingRows(f)).toEqual([[first, 1], [second, 2]]);
  // The added row says when its debit began, not when the catch-up ran.
  expect((await table(f.gymId)).find(row => row.paymentIntentId === second)).toMatchObject({ createdAt: f.clock.now(), recordedAt: f.clock.now() });

  f.clock.advance(11 * day);
  const find = vi.spyOn(f.provider, 'findCharge');
  expect(await f.runner.reconcile(f.gymId)).toEqual({ inspected: 1, issues: [] });
  expect(find.mock.calls.map(([reference]) => reference.id)).toEqual([second]);
  // A repeated report of the first failure moves nothing.
  expect((await f.transitions.processingFailed(actor(f), { invoiceId: bill.id, paymentIntentId: first, code: 'insufficient_funds' })).outcome)
    .toBe('ignored');
  expect((await f.read()).invoices[0]?.status).toBe('processing');

  expect(await fail(f, bill, second)).toBe('applied');
  const third = await start(f, bill, 'third');
  expect(await processingRows(f)).toEqual([[first, 1], [second, 2], [third, 3]]);
});

/** The intents as the older release orders them: by the numbers in their audits. */
const auditedOrder = async (f: Fixture) => (await f.read()).audits.filter(event => event.action === invoiceProcessing)
  .map(event => event.after as { paymentIntentId: string; sequence: number }).sort((a, b) => a.sequence - b.sequence)
  .map(event => [event.paymentIntentId, event.sequence]);

it('puts a debit the older release recorded before one this release started, in the table and for the older release', async () => {
  const f = await pastFixture(), bill = await invoice(f);
  const first = await start(f, bill, 'first');
  await fail(f, bill, first);
  f.clock.advance(minute);
  const second = await startOnOlder(f, bill, 'second', 2);
  f.clock.advance(minute);
  const third = await startOnOlder(f, bill, 'third', 3);
  await setStatus(f, bill, 'past_due');
  f.clock.advance(minute);
  // The upgraded release numbers its table's rows by what the table holds, and the audit above every earlier audit.
  const fourth = await start(f, bill, 'fourth');
  expect(await processingRows(f)).toEqual([[first, 1], [fourth, 2]]);
  const numbered = [[first, 1], [second, 2], [third, 3], [fourth, 4]];
  expect(await auditedOrder(f)).toEqual(numbered);

  for (let run = 0; run < 2; run++) {
    await catchUp(f.gymId);
    expect(await processingRows(f)).toEqual(numbered);
    expect(await auditedOrder(f)).toEqual(numbered);
  }
  expect(await fail(f, bill, third)).toBe('ignored');
  expect(await fail(f, bill, fourth)).toBe('applied');
});

it('keeps the order of debits recorded at the same instant', async () => {
  const f = await pastFixture(), bill = await invoice(f), [low, high] = [uuidv7(), uuidv7()].sort();
  await olderAudit(f, invoiceProcessing, bill.id, { paymentIntentId: 'pi_second', sequence: 2 }, f.clock.now(), low);
  await olderAudit(f, invoiceProcessing, bill.id, { paymentIntentId: 'pi_first', sequence: 1 }, f.clock.now(), high);
  for (let run = 0; run < 2; run++) {
    await catchUp(f.gymId);
    expect(new Map((await table(f.gymId)).map(row => [row.paymentIntentId, row.sequence]))).toEqual(new Map([['pi_first', 1], ['pi_second', 2]]));
  }
});

it('keeps the running release\'s order when the clock was set back between two debits', async () => {
  const f = await pastFixture(), bill = await invoice(f);
  const first = await start(f, bill, 'first');
  await fail(f, bill, first);
  f.clock.advance(-day);
  const second = await start(f, bill, 'second');
  await catchUp(f.gymId);
  // Listed by time, so the second comes first.
  expect(await processingRows(f)).toEqual([[second, 2], [first, 1]]);
  expect((await f.transitions.processingFailed(actor(f), { invoiceId: bill.id, paymentIntentId: first, code: 'insufficient_funds' })).outcome)
    .toBe('ignored');
  expect(await fail(f, bill, second)).toBe('applied');
});

it('finds a late debit the older release recorded and refunds it once', async () => {
  const f = await pastFixture(), bill = await paidByCash(f), paymentIntentId = await debit(f, bill, 'late');
  await olderAudit(f, invoiceLateProcessing, bill.id, { paymentIntentId, stripeTestSwitchId: null });
  f.provider.settleCharge(paymentIntentId, 'succeeded');
  f.clock.advance(11 * day);
  expect(await f.runner.reconcile(f.gymId)).toEqual({ inspected: 0, issues: [] });

  await catchUp(f.gymId);
  expect(await f.runner.reconcile(f.gymId)).toEqual({ inspected: 1, issues: [] });
  await catchUp(f.gymId);
  expect(await f.runner.reconcile(f.gymId)).toEqual({ inspected: 0, issues: [] });
  const rows = await f.read();
  expect(rows.invoices[0]?.status).toBe('paid');
  expect(rows.refunds).toMatchObject([{ reason: 'duplicate_payment' }]);
});

it.each(['the running', 'the older'])('leaves a late debit recorded by %s release alone once the older one resolved it', async release => {
  const f = await pastFixture(), bill = await paidByCash(f), paymentIntentId = await debit(f, bill, 'late');
  if (release === 'the running') await f.transitions.paymentProcessing(actor(f), { invoiceId: bill.id, paymentIntentId });
  else await olderAudit(f, invoiceLateProcessing, bill.id, { paymentIntentId, stripeTestSwitchId: null });
  f.provider.settleCharge(paymentIntentId, 'insufficient_funds');
  f.clock.advance(11 * day);
  const resolvedAt = f.clock.now();
  await olderAudit(f, lateProcessingResolved, bill.id, { paymentIntentId, code: 'insufficient_funds' });
  f.clock.advance(minute);
  await olderAudit(f, lateProcessingResolved, bill.id, { paymentIntentId, code: 'canceled' });
  await catchUp(f.gymId);

  expect(await table(f.gymId)).toMatchObject([{ kind: 'late', paymentIntentId, resolvedAt, resolvedCode: 'insufficient_funds' }]);
  expect(await f.runner.reconcile(f.gymId)).toEqual({ inspected: 0, issues: [] });
  expect((await f.read()).audits.filter(event => event.action === lateProcessingResolved)).toHaveLength(2);
});

it('doesn\'t record a review again that the older release made', async () => {
  const f = await pastFixture(), bill = await invoice(f), paymentIntentId = await start(f, bill, 'flagged');
  await db.forGym(f.gymId, tx => tx.update(households).set({ stripeCustomerId: 'cus_other' }).where(eq(households.id, f.home.id)));
  f.provider.settleCharge(paymentIntentId, 'succeeded');
  f.clock.advance(11 * day);
  await olderAudit(f, checkoutReviewAction, bill.id, { reason: 'customer_mismatch', paymentIntentId });
  await catchUp(f.gymId);
  expect(await f.runner.reconcile(f.gymId)).toEqual({ inspected: 1, issues: [{ kind: 'checkout_debit', id: paymentIntentId, reason: 'customer_mismatch' }] });
  expect((await f.read()).audits.filter(event => event.action === checkoutReviewAction)).toHaveLength(1);
});

it('follows the first fill\'s rules, keeps what the running release wrote and changes nothing the second time', async () => {
  const f = await pastFixture(), foreign = await pastFixture();
  const bill = await invoice(f), other = await invoice(foreign), switchId = uuidv7();
  const started = await start(f, bill, 'started'), [own] = await table(f.gymId);
  const at = (minutes: number) => new Date(f.clock.now().getTime() + minutes * minute);
  // An older audit of a debit the running release recorded changes nothing about its row.
  await olderAudit(f, invoiceProcessing, bill.id, { paymentIntentId: started, sequence: 7 }, at(-60));
  // Written out of order: the first audit by time gives the row its ID and time.
  await olderAudit(f, invoiceLateProcessing, bill.id, { paymentIntentId: 'pi_late' }, at(2));
  const late = await olderAudit(f, invoiceLateProcessing, bill.id, { paymentIntentId: 'pi_late', stripeTestSwitchId: null }, at(1));
  const switched = await olderAudit(f, invoiceLateProcessing, bill.id, { paymentIntentId: 'pi_late', stripeTestSwitchId: switchId }, at(3));
  const review = await olderAudit(f, checkoutReviewAction, bill.id, { paymentIntentId: started, reason: 'pending' }, at(4));
  await olderAudit(f, checkoutReviewAction, bill.id, { paymentIntentId: started, reason: 'pending' }, at(5));
  // Skipped: an unknown reason, a bad number, no intent, an invoice that doesn't exist and another gym's invoice.
  await olderAudit(f, checkoutReviewAction, bill.id, { paymentIntentId: started, reason: 'other' }, at(6));
  await olderAudit(f, invoiceProcessing, bill.id, { paymentIntentId: 'pi_skip', sequence: 0 }, at(6));
  for (const action of paymentIntentsCatchup.actions) {
    await olderAudit(f, action, bill.id, { paymentIntentId: null, sequence: 2, reason: 'pending' }, at(6));
    for (const id of [uuidv7(), other.id]) await olderAudit(f, action, id, { paymentIntentId: 'pi_skip', sequence: 2, reason: 'pending' }, at(6));
  }
  // The other gym's own audits wait for its own run.
  await olderAudit(foreign, invoiceProcessing, other.id, { paymentIntentId: 'pi_foreign', sequence: 3 });
  const before = await f.read();

  await catchUp(f.gymId);
  const rows = await table(f.gymId);
  expect(rows).toHaveLength(4);
  expect(rows[0]).toEqual(own);
  expect(rows.slice(1)).toMatchObject([
    { id: late.id, kind: 'late', paymentIntentId: 'pi_late', stripeTestSwitchId: null, resolvedAt: null, recordedAt: at(1) },
    { id: switched.id, kind: 'late', paymentIntentId: 'pi_late', stripeTestSwitchId: switchId, resolvedAt: null, recordedAt: at(3) },
    { id: review.id, kind: 'review', paymentIntentId: started, reviewReason: 'pending', recordedAt: at(4) },
  ]);
  const versions = () => db.forGym(f.gymId, async tx => ({ intents: await tx.select().from(invoicePaymentIntents).orderBy(asc(invoicePaymentIntents.id)),
    audits: (await tx.select({ id: auditEvents.id }).from(auditEvents)).length }));
  const first = await versions();
  await catchUp(f.gymId);
  expect(await versions()).toEqual(first);
  expect(await f.read()).toEqual(before);
  expect(await table(foreign.gymId)).toEqual([]);
  await catchUp(foreign.gymId);
  expect(await table(foreign.gymId)).toMatchObject([{ invoiceId: other.id, paymentIntentId: 'pi_foreign', sequence: 1 }]);
});
