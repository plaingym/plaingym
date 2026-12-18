// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { invoiceDisputeRecords, payments } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { createDisputeRefundWriter } from './disputes-refunds.js';
import { chargedMembership, type ChargedMembership } from './lost-dispute.test-helper.js';
import { clearJobs } from './scenarios/workflow-fixture.js';
import { disputeReversed } from './transitions/disputes.js';

const db = useTestDatabase();
beforeEach(() => clearJobs(db));
const writer = ({ f }: ChargedMembership) => createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: f.billing.transitions });
const refused = (reason: string) => ({ code: 'conflict', details: { reason: [reason] } });

describe('a lost dispute takes its money out of the books', () => {
  it.each([['the whole payment', 10000, 10000], ['part of it', 3000, 3000],
    // Exchange rates can make Stripe report a dispute over the whole payment as slightly less.
    ['99% of it, which counts as the whole payment', 9900, 10000]])('for %s, and everything that shows the money agrees', async (_case, amount, taken) => {
    const s = await chargedMembership(db), { f, bill } = s;
    await s.dispute('dp_one', 'needs_response', amount);
    // An open dispute takes nothing yet.
    expect(await s.takenBack()).toEqual(s.everywhere(0));
    expect(await s.tile()).toBeUndefined();
    await s.dispute('dp_one', 'lost', amount);

    expect(await s.takenBack()).toEqual(s.everywhere(taken));
    expect((await s.month())[0]!.totals).toMatchObject({ payments: 10000, refunds: 0, reversals: taken, net: 10000 - taken });
    expect(await s.tile()).toMatchObject({ status: 'ready', money: { amountCents: taken, currency: 'USD' }, count: 1 });
    expect(await s.detail()).toMatchObject({ reversals: [{ paymentId: s.paid.id, amountCents: taken, currency: 'USD' }],
      collectAgain: { leftCents: taken, invoices: [] } });
    // The invoice stays paid and the membership stays as it was; staff hear of it once.
    expect(await s.invoice()).toMatchObject({ status: 'paid', disputeId: 'dp_one', disputeStatus: 'lost', reversedCents: taken });
    expect((await f.read()).memberships).toMatchObject([{ status: 'active' }]);
    expect(s.notices()).toMatchObject([{ to: 'owner@example.invalid', subject: `Payment dispute lost for invoice ${bill.number}` }]);
    expect(s.notices()[0]!.text).toContain(taken === 10000 ? '$100.00' : '$30.00');
  });

  it('never charges, retries or chases the invoice again', async () => {
    const s = await chargedMembership(db), { f } = s;
    await s.dispute('dp_one', 'lost');
    const before = await f.read();
    for (let day = 0; day < 14; day++) {
      f.clock.advance(86_400_000);
      for (const job of ['billing.runner.daily', 'billing.runner.reconcile', 'billing.transitions.publish']) await f.runJob(job);
    }
    const after = await f.read();
    expect(after.attempts).toEqual(before.attempts);
    expect(after.payments).toEqual(before.payments);
    expect(after.invoices).toEqual(before.invoices);
    expect(after.memberships).toMatchObject([{ status: 'active' }]);
    expect((await s.effects()).filter(effect => ['dunning', 'retry'].includes((effect.work as { kind: string }).kind))).toEqual([]);
    expect(s.notices()).toHaveLength(1);
  });

  it('for a returned bank debit that was already lost when first reported', async () => {
    const s = await chargedMembership(db);
    await db.forGym(s.f.gymId, tx => tx.update(payments).set({ method: 'bank_debit' }).where(eq(payments.id, s.paid.id)));
    await s.dispute('dp_return', 'lost');
    expect(await s.takenBack()).toEqual(s.everywhere(10000));
    expect(await s.invoice()).toMatchObject({ status: 'paid', disputeId: 'dp_return', disputeStatus: 'lost' });
    expect(s.notices()).toHaveLength(1);
  });

  it('on the day the app records the loss, leaving the month of the payment as it was', async () => {
    const s = await chargedMembership(db), march = (await s.month())[0];
    s.f.clock.set(new Date('2028-04-20T17:00:00Z'));
    await s.dispute('dp_late', 'lost', 4000);
    const [first, second] = await s.month('2028-03', '2028-04');
    // Only the month being over differs.
    expect(first).toEqual({ ...march, inProgress: false });
    expect(second!.totals).toMatchObject({ payments: 0, refunds: 0, reversals: 4000, net: -4000 });
    // A month later the dashboard's 30 days are over; the report and the invoice keep it.
    s.f.clock.set(new Date('2028-05-20T06:59:00Z'));
    expect(await s.tile()).toMatchObject({ money: { amountCents: 4000 } });
    s.f.clock.set(new Date('2028-05-20T07:00:00Z'));
    expect(await s.tile()).toBeUndefined();
    expect(await s.lostInvoices()).toEqual([s.bill.id]);
  });
});

describe('refunds and lost disputes of one payment', () => {
  it('together return at most the payment: a loss takes only what refunds left', async () => {
    const s = await chargedMembership(db), { f, paid } = s;
    await f.service.refund(f.context, paid.id, { amountCents: 2500, currency: 'USD', reason: null }); await f.drain();
    await s.dispute('dp_one', 'lost');
    expect(await s.takenBack()).toEqual(s.everywhere(7500));
    const [bucket] = await s.month();
    expect(bucket!.totals).toMatchObject({ payments: 10000, refunds: 2500, reversals: 7500, net: 0 });
    for (const group of bucket!.groups) expect(group.net).toBe(0);
    expect(await s.invoice()).toMatchObject({ status: 'partially_refunded', reversedCents: 7500 });
    await expect(f.service.refund(f.context, paid.id, { amountCents: 100, currency: 'USD', reason: null })).rejects.toMatchObject(refused('refund_lost_to_dispute'));
    expect(await s.takenBack()).toEqual(s.everywhere(7500));
  });

  it('follow a Stripe refund reported after the loss, and one that fails again', async () => {
    const s = await chargedMembership(db);
    await s.dispute('dp_one', 'lost');
    await s.returned('re_late', 4000);
    expect(await s.takenBack()).toEqual(s.everywhere(6000));
    expect((await s.month())[0]!.totals).toMatchObject({ refunds: 4000, reversals: 6000, net: 0 });
    await s.returned('re_late', 4000, 'failed');
    expect(await s.takenBack()).toEqual(s.everywhere(10000));
    expect((await s.month())[0]!.totals).toMatchObject({ refunds: 0, reversals: 10000, net: 0 });
    // Staff were told of the loss once, when it was first recorded.
    expect(s.notices()).toHaveLength(1);
  });

  it.each([['succeeded', 6000], ['failed', 10000]] as const)('count a refund still pending at the loss, which then %s', async (status, taken) => {
    const s = await chargedMembership(db);
    await s.returned('re_pending', 4000, 'pending');
    await s.dispute('dp_one', 'lost');
    expect(await s.takenBack()).toEqual(s.everywhere(6000));
    await s.returned('re_pending', 4000, status);
    expect(await s.takenBack()).toEqual(s.everywhere(taken));
    expect((await s.month())[0]!.totals.net).toBe(0);
  });

  it('never return more when they arrive at the same time', async () => {
    const s = await chargedMembership(db), { f, paid } = s;
    const [, loss] = await Promise.allSettled([
      f.service.refund(f.context, paid.id, { amountCents: 6000, currency: 'USD', reason: null }),
      writer(s).dispute(f.gymId, paid, { id: 'dp_one', chargeId: paid.paymentIntentId!, amount: 10000, status: 'lost' })]);
    expect(loss).toMatchObject({ status: 'fulfilled', value: 'recorded' });
    const refunded = (await f.read()).refunds.filter(row => row.status === 'succeeded').reduce((sum, row) => sum + row.amountCents, 0);
    expect(refunded + (await s.invoice()).reversedCents).toBe(10000);
    expect((await s.month())[0]!.totals.net).toBe(0);
  });
});

describe('staff hear once of a dispute whose loss stands', () => {
  /** Records the loss; its notice is queued, and goes out once the queue runs. */
  const loseUnsent = async (s: ChargedMembership) => {
    expect(await writer(s).dispute(s.f.gymId, s.paid, { id: 'dp_one', chargeId: s.paid.paymentIntentId!, amount: 10000, status: 'lost' })).toBe('recorded');
    expect(s.notices()).toEqual([]);
  };
  /** Records a full refund made in Stripe, or its failure, before the queue runs. */
  const refundUnsent = async (s: ChargedMembership, status: 'succeeded' | 'failed') => {
    const { f, paid } = s;
    f.transport.objects.set('re_full', { id: 're_full', object: 'refund', charge: paid.chargeId, amount: 10000, currency: 'usd', status, metadata: {}, created: f.transport.now });
    const read = await f.provider.readPaymentObject({ kind: 'refund', id: 're_full' });
    if (read.status !== 'found' || read.value.kind !== 'refund') throw new Error('The refund was not found');
    expect(await writer(s).refund(f.gymId, paid, read.value.object, f.provider)).toBe(true);
  };
  const queued = async (s: ChargedMembership) => (await s.effects()).filter(effect => (effect.work as { notice?: string }).notice === 'dispute_lost')
    .map(effect => effect.completedAt !== null);

  it('also when a refund took all of it before the notice went out, and then failed', async () => {
    const s = await chargedMembership(db);
    await loseUnsent(s); await refundUnsent(s, 'succeeded');
    await s.f.drain();
    expect(await s.takenBack()).toEqual(s.everywhere(0));
    // The refund stands, so nothing is missing and the notice ends unsent.
    expect(await queued(s)).toEqual([true]);
    expect(s.notices()).toEqual([]);
    await s.returned('re_full', 10000, 'failed');
    expect(await s.takenBack()).toEqual(s.everywhere(10000));
    expect(s.notices()).toHaveLength(1);
    expect(s.notices()[0]!.text).toContain('$100.00');
    // Another refund does the same again: the reversal follows it, and nobody is told twice.
    await s.returned('re_again', 10000); await s.returned('re_again', 10000, 'failed');
    expect(await s.takenBack()).toEqual(s.everywhere(10000));
    expect(await queued(s)).toEqual([true, true, true]);
    expect(s.notices()).toHaveLength(1);
  });

  it('with one notice for a reversal that went and came back before it was sent', async () => {
    const s = await chargedMembership(db);
    await loseUnsent(s); await refundUnsent(s, 'succeeded'); await refundUnsent(s, 'failed');
    expect(await queued(s)).toEqual([false]);
    await s.f.drain();
    expect(await queued(s)).toEqual([true]);
    expect(s.notices()).toHaveLength(1);
  });

  it('and not of a test payment’s once the gym switched to live before the notice went out', async () => {
    const s = await chargedMembership(db);
    await loseUnsent(s);
    await db.forGym(s.f.gymId, tx => tx.update(payments).set({ reference: stripeTestPaymentReference }).where(eq(payments.id, s.paid.id)));
    await s.f.drain();
    expect(await queued(s)).toEqual([true]);
    expect(s.notices()).toEqual([]);
  });
});

describe('several disputes on one invoice', () => {
  it('each have their own record, reversal and notice, and their events all finish', async () => {
    const s = await chargedMembership(db), { f } = s;
    await s.dispute('dp_one', 'needs_response', 3000);
    await s.dispute('dp_two', 'needs_response', 4000);
    expect(await s.reversed()).toEqual({ dp_one: null, dp_two: null });
    await s.dispute('dp_two', 'lost', 4000);
    // The invoice names the dispute that is still open.
    expect(await s.invoice()).toMatchObject({ disputeId: 'dp_one', disputeStatus: 'open', reversedCents: 4000 });
    await s.dispute('dp_one', 'lost', 3000);
    expect(await s.invoice()).toMatchObject({ disputeId: 'dp_one', disputeStatus: 'lost', reversedCents: 7000 });
    // Together they take at most the payment.
    await s.dispute('dp_three', 'lost', 9000);
    expect(await s.reversed()).toEqual({ dp_one: 3000, dp_two: 4000, dp_three: 3000 });
    expect(await s.takenBack()).toEqual(s.everywhere(10000));
    expect(await s.tile()).toMatchObject({ count: 3 });
    expect(s.notices()).toHaveLength(3);
    expect((await f.read()).events.every(event => event.processedAt !== null && event.error === null)).toBe(true);
  });

  it('keep the first one’s outcome when a later one opens and is won', async () => {
    const s = await chargedMembership(db);
    await s.dispute('dp_one', 'lost', 3000);
    await s.dispute('dp_two', 'needs_response', 4000);
    expect(await s.invoice()).toMatchObject({ disputeId: 'dp_two', disputeStatus: 'open', reversedCents: 3000 });
    await s.dispute('dp_two', 'won', 4000);
    expect((await s.records()).map(row => [row.disputeId, row.status])).toEqual([['dp_one', 'lost'], ['dp_two', 'won']]);
    // A late event of the first one finds it lost already, whatever the invoice names now.
    const before = await s.books();
    await s.dispute('dp_one', 'lost', 3000); await s.dispute('dp_one', 'needs_response', 3000);
    expect(await s.books()).toEqual(before);
    expect(await s.takenBack()).toEqual(s.everywhere(3000));
  });
});

describe('one reversal per dispute', () => {
  it('however often and in whatever order its events arrive', async () => {
    const s = await chargedMembership(db), { f } = s;
    const opened = await s.dispute('dp_one', 'needs_response'), closed = await s.dispute('dp_one', 'lost');
    const before = await s.books();
    for (const event of [opened, closed, opened]) { await f.inbox.replay(f.gymId, event); await f.drain(); }
    for (const status of ['lost', 'needs_response', 'won'] as const) await s.dispute('dp_one', status);
    await f.runJob('billing.transitions.publish');
    expect(await s.books()).toEqual(before);
    expect(await s.takenBack()).toEqual(s.everywhere(10000));
  });

  it('also when two reports of the loss are recorded at the same time', async () => {
    const s = await chargedMembership(db), { f, paid } = s;
    const lose = () => writer(s).dispute(f.gymId, paid, { id: 'dp_one', chargeId: paid.paymentIntentId!, amount: 10000, status: 'lost' });
    expect((await Promise.all([lose(), lose()])).sort()).toEqual(['recorded', 'unchanged']);
    await f.drain();
    expect((await f.read()).audits.filter(row => row.action === disputeReversed)).toMatchObject([{ targetId: s.bill.id,
      after: { disputeId: 'dp_one', paymentId: paid.id, amountCents: 10000, currency: 'USD' } }]);
    expect(await s.takenBack()).toEqual(s.everywhere(10000));
    expect(s.notices()).toHaveLength(1);
  });

  it('but none for a dispute already lost before reversals were recorded', async () => {
    const s = await chargedMembership(db), { f, bill, paid } = s;
    await s.setInvoice({ disputeId: 'dp_old', disputeStatus: 'lost' });
    await f.factory('invoiceDisputeRecords', f.gymId, { invoiceId: bill.id, disputeId: 'dp_old', paymentId: paid.id, disputedAmountCents: 10000 });
    const before = await s.books();
    await s.dispute('dp_old', 'lost');
    expect(await s.books()).toEqual(before);
    expect(await s.takenBack()).toEqual(s.everywhere(0));
    expect((await s.detail()).collectAgain).toBeUndefined();
    expect(s.notices()).toEqual([]);
  });

  it('and one for a dispute that was open before reversals were recorded and is lost since', async () => {
    const s = await chargedMembership(db), { f, bill, paid } = s;
    await s.setInvoice({ disputeId: 'dp_old', disputeStatus: 'open' });
    await f.factory('invoiceDisputeRecords', f.gymId, { invoiceId: bill.id, disputeId: 'dp_old', paymentId: paid.id, disputedAmountCents: 3000 });
    await s.dispute('dp_old', 'lost', 3000);
    expect(await s.takenBack()).toEqual(s.everywhere(3000));
  });

  it('kept apart for a duplicate payment, which never settled the invoice', async () => {
    const s = await chargedMembership(db), { f, bill } = s;
    const duplicate = await f.factory('payments', f.gymId, { invoiceId: bill.id, method: 'card', amountCents: 10000, currency: 'USD', accepted: false,
      paymentIntentId: 'pi_duplicate', chargeId: 'ch_duplicate', paidAt: f.clock.now() });
    expect(await writer(s).dispute(f.gymId, duplicate, { id: 'dp_duplicate', chargeId: 'pi_duplicate', amount: 10000, status: 'lost' })).toBe('recorded');
    await f.drain();
    expect(await s.reversed()).toEqual({ dp_duplicate: 10000 });
    // Its money is gone too, so the report and the dashboard say so; the invoice itself is still paid.
    expect(await s.takenBack()).toEqual({ ...s.everywhere(10000), invoice: 0 });
    const [bucket] = await s.month();
    expect(bucket!.groups.find(group => group.kind === 'unapplied')).toMatchObject({ payments: 10000, reversals: 10000, net: 0 });
    expect(bucket!.totals.net).toBe(10000);
    expect((await s.detail()).collectAgain).toBeUndefined();
    expect(s.notices()).toEqual([]);
  });
});

it('keeps each gym’s reversals to itself', async () => {
  const one = await chargedMembership(db), other = await chargedMembership(db);
  await one.dispute('dp_one', 'lost');
  expect(await other.takenBack()).toEqual(other.everywhere(0));
  expect(await other.lostInvoices()).toEqual([]);
  expect(await db.forGym(other.f.gymId, tx => tx.select().from(invoiceDisputeRecords))).toEqual([]);
});
