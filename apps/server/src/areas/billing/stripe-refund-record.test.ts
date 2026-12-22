// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { auditEvents, billingTransitionEffects, invoicePaymentIntents, payments as paymentRows, refunds, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- Test-only: stores and clears the gym's Stripe settings directly.
import { gyms } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import type { StaffRole } from '@plaingym/shared';
import { refundedInStripeReason } from '@plaingym/shared/contracts';
import { createApp } from '../../app.js';
import type { Principal } from '../../core/context.js';
import type { Refund } from '../../infra/payments/index.js';
import { createBillingDashboardService } from '../dashboard/billing.js';
import { cancelFixture, fixtureNow, type CancelFixture } from '../privates/cancel.test-helper.js';
import { createRevenueReportService } from '../reports/revenue.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { recordStripeDisconnect } from '../settings/stripe-disconnected.js';
import { authorize } from '../staff/auth.permissions.js';
import { createDisputeRefundWriter } from './disputes-refunds.js';
import { createPaymentRoutes } from './payments.routes.js';
import { stripeRefundRecorded } from './stripe-refund-record.js';
import { recordStripeSave } from './stripe-writes.js';
import { createInvoiceTransitions } from './transitions/index.js';

const db = useTestDatabase(), origin = 'https://gym.example.test';
const settings = createGymSettingsAccessor({ scope: db.forGym });
const usd = (amountCents: number) => ({ amountCents, currency: 'USD' as const });
const refused = (reason: string) => ({ code: 'conflict', details: { reason: [reason] } });

/** Stores what a Stripe save (`live`) or the owner's disconnect (null) leaves behind but its audit row, and gives or takes the provider. */
async function saveStripe(f: CancelFixture, mode: 'live' | null) {
  await db.forGym(f.gymId, async tx => {
    await tx.update(gyms).set({ stripeConfig: mode && 'stored' }).where(eq(gyms.id, f.gymId));
    const audit = { id: uuidv7(), occurredAt: f.clock.now() };
    await recordStripeSave(tx, f.gymId, { auditId: audit.id, before: mode ? null : 'live', after: mode });
    if (!mode) await recordStripeDisconnect(tx, f.gymId, audit);
  });
  f.stripe.connected = mode !== null;
  f.clock.set(new Date(f.clock.now().getTime() + 60_000));
}
/**
 * A lesson paid $80 by card, or $50 by card and $30 in cash, and cancelled; with Stripe disconnected first unless `connected`.
 * `took`: what Stripe took for the card payment, which staff recorded from a Checkout that didn't match its invoice.
 */
async function cancelledLesson({ mixed = false, connected = false, took }: { mixed?: boolean; connected?: boolean;
  took?: { amountCents: number; currency: string } } = {}) {
  const f = await cancelFixture(db);
  await saveStripe(f, 'live');
  const row = await f.invoiceBooking('paid'), invoiceId = row.invoiceId!;
  if (mixed) {
    await db.forGym(f.gymId, tx => tx.update(paymentRows).set({ amountCents: 5000 }).where(eq(paymentRows.invoiceId, invoiceId)));
    await f.factory('payments', f.gymId, { invoiceId, method: 'cash', amountCents: 3000, currency: 'USD', paidAt: fixtureNow });
  }
  const payment = (await db.forGym(f.gymId, tx => tx.select().from(paymentRows).where(eq(paymentRows.invoiceId, invoiceId))))
    .find(paid => paid.method === 'card')!;
  if (took) await db.forGym(f.gymId, tx => tx.insert(invoicePaymentIntents).values({ id: uuidv7(), gymId: f.gymId, invoiceId, kind: 'review',
    reviewReason: 'checkout_refused', paymentIntentId: payment.paymentIntentId!, checkoutSessionId: 'cs_lesson',
    mismatch: took.currency === 'USD' ? 'amount' : 'currency', reportedAmountCents: took.amountCents, reportedCurrency: took.currency,
    recordedAt: f.clock.now(), resolvedAt: f.clock.now(), resolvedCode: 'recorded' }));
  if (!connected) await saveStripe(f, null);
  await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: { kind: 'link' } });
  const writer = createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: createInvoiceTransitions({ scope: db.forGym, clock: f.clock }) });
  // The refunds Stripe holds on the payment, reported or not: its list and its single reads answer from these.
  const atStripe = new Map<string, Refund>();
  const list = f.provider.listRefunds.bind(f.provider), read = f.provider.readPaymentObject.bind(f.provider);
  vi.spyOn(f.provider, 'listRefunds').mockImplementation(async chargeId => { await list(chargeId); return [...atStripe.values()]; });
  vi.spyOn(f.provider, 'readPaymentObject').mockImplementation(async reference => {
    const object = atStripe.get(reference.id);
    return object ? { status: 'found', value: { kind: 'refund', object } } : read(reference);
  });
  /** Makes a refund in Stripe, or changes its status there, without reporting it. */
  const inStripe = (id: string, amount: number, status: Refund['status'] = 'succeeded', reservationId?: string): Refund => {
    const refund = { id, chargeId: payment.paymentIntentId!, amount, currency: 'usd', status, metadata: { gymId: f.gymId },
      ...(reservationId ? { reservationId } : {}) };
    atStripe.set(id, refund);
    return refund;
  };
  return { f, invoiceId, payment, inStripe, atStripe,
    /** The same report of a payment Stripe took in another currency, which only its review answers (`reviewed`). */
    reportReviewed: async (...refund: Parameters<typeof inStripe>) => {
      inStripe(...refund);
      f.clock.set(new Date(f.clock.now().getTime() + 1000));
      expect(await writer.reviewed(f.gymId, payment.paymentIntentId!, f.provider)).toEqual({ status: 'done' });
    },
    review: async () => (await db.forGym(f.gymId, tx => tx.select().from(invoicePaymentIntents).where(eq(invoicePaymentIntents.reviewReason, 'checkout_refused'))))[0],
    send: vi.spyOn(f.provider, 'refund'),
    record: (amountCents = 8000) => f.payments.recordStripeRefund(f.context, invoiceId, usd(amountCents)),
    /** Stripe's report of a refund made in its Dashboard, as a webhook or the restore check passes it on. */
    report: (...refund: Parameters<typeof inStripe>) => writer.refund(f.gymId, payment, inStripe(...refund), f.provider),
    notices:async () => (await db.forGym(f.gymId, tx => tx.select().from(billingTransitionEffects)))
      .filter(effect => (effect.work as { notice?: string }).notice === 'refund_failed').length,
    refunds: async () => (await f.read.refunds(invoiceId)).map(({ amountCents, status, processorId }) => ({ amountCents, status, processorId }))
      .sort((a, b) => a.amountCents - b.amountCents || a.status.localeCompare(b.status) || (a.processorId ?? '').localeCompare(b.processorId ?? '')),
    status: async () => (await f.read.invoice(invoiceId)).status,
    left: async () => (await f.payments.getInvoice(f.gymId, invoiceId)).stripeRefundLeftCents,
    owed: async () => (await createBillingDashboardService({ scope: db.forGym, settings })
      .get({ gymId: f.gymId, roles: ['owner'], clock: f.clock })).data.refundsOwed?.totals,
    listed: async () => (await f.payments.listInvoices(f.gymId, { refundOwed: 'cash', limit: 100, offset: 0 })).data.map(invoice => invoice.id) };
}

describe('recording a refund already made in Stripe', () => {
  it.each(['disconnected', 'connected again'])('clears the lesson with Stripe %s, sending nothing', async state => {
    const l = await cancelledLesson();
    if (state === 'connected again') await saveStripe(l.f, 'live');
    expect(await l.owed()).toEqual([usd(8000)]);
    expect(await l.listed()).toEqual([l.invoiceId]);
    expect(await l.left()).toBe(8000);
    const jobs = l.f.jobs.jobs.length;

    expect(await l.record()).toMatchObject({ id: l.invoiceId, status: 'refunded' });
    expect(await l.owed()).toBeUndefined();
    expect(await l.listed()).toEqual([]);
    expect(await l.left()).toBeUndefined();
    const [refund] = await l.f.read.refunds(l.invoiceId);
    expect(refund).toMatchObject({ ...usd(8000), status: 'succeeded', processorId: null, reason: refundedInStripeReason });
    expect(await l.f.read.audits(stripeRefundRecorded)).toMatchObject([{ actorKind: 'user', actorUserId: l.f.staffUser.id,
      targetType: 'invoice', targetId: l.invoiceId, after: { ...usd(8000), refundIds: [refund!.id] } }]);
    expect(l.send).not.toHaveBeenCalled();
    // No job and no follow-up work: the booker gets no email about it.
    expect(l.f.jobs.jobs).toHaveLength(jobs);
    expect((await db.forGym(l.f.gymId, tx => tx.select().from(billingTransitionEffects)))
      .filter(effect => (effect.work as { refundId?: string }).refundId === refund!.id)).toEqual([]);
  });

  it('leaves a cash part owed', async () => {
    const l = await cancelledLesson({ mixed: true });
    expect(await l.left()).toBe(5000);
    expect((await l.record(5000)).status).toBe('partially_refunded');
    expect(await l.owed()).toEqual([usd(3000)]);
    expect(await l.listed()).toEqual([l.invoiceId]);
    expect(await l.left()).toBeUndefined();
  });

  it('records once when run twice, one after the other or together', async () => {
    const l = await cancelledLesson(), together = await cancelledLesson();
    await l.record();
    await expect(l.record()).rejects.toMatchObject(refused('stripe_refund_not_left'));
    const results = await Promise.allSettled([together.record(), together.record()]);
    expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    for (const lesson of [l, together]) {
      expect(await lesson.refunds()).toEqual([{ amountCents: 8000, status: 'succeeded', processorId: null }]);
      expect(await lesson.f.read.audits(stripeRefundRecorded)).toHaveLength(1);
    }
  });

  it('refuses a lesson no disconnect left to staff, another amount, and a payment with a pending refund', async () => {
    const connected = await cancelledLesson({ connected: true });
    expect(await connected.left()).toBeUndefined();
    await expect(connected.record()).rejects.toMatchObject(refused('stripe_refund_not_left'));
    expect(await connected.refunds()).toEqual([]);

    const l = await cancelledLesson();
    for (const amount of [7999, 8001]) await expect(l.record(amount)).rejects.toMatchObject(refused('stripe_refund_changed'));
    await l.report('re_pending', 3000, 'pending');
    expect(await l.left()).toBeUndefined();
    await expect(l.record(5000)).rejects.toMatchObject(refused('pending_refund'));
    await l.report('re_pending', 3000);
    expect((await l.record(5000)).status).toBe('refunded');
  });
});

describe("Stripe's own report of the refund", () => {
  it('that came first leaves nothing to record', async () => {
    const l = await cancelledLesson();
    await l.report('re_1', 8000);
    expect(await l.owed()).toBeUndefined();
    expect(await l.left()).toBeUndefined();
    await expect(l.record()).rejects.toMatchObject(refused('stripe_refund_not_left'));
    expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'succeeded', processorId: 're_1' }]);
    // A payment with no record costs no list read.
    expect(l.f.provider.listRefunds).not.toHaveBeenCalled();
  });

  it('that comes later is matched, not counted again, also when replayed', async () => {
    const l = await cancelledLesson();
    await l.record();
    await l.report('re_1', 8000, 'pending');
    expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'succeeded', processorId: null }]);
    for (let delivery = 0; delivery < 2; delivery++) await l.report('re_1', 8000);
    expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'succeeded', processorId: 're_1' }]);
    expect(await l.f.read.audits('billing.refund.matched')).toHaveLength(1);
    expect(await l.status()).toBe('refunded');
    expect(await l.owed()).toBeUndefined();
  });

  it('in parts splits the record, each part keeping its time', async () => {
    const l = await cancelledLesson();
    await l.record();
    const [recorded] = await l.f.read.refunds(l.invoiceId);
    await saveStripe(l.f, 'live');
    await l.report('re_1', 3000);
    expect(await l.refunds()).toEqual([{ amountCents: 3000, status: 'succeeded', processorId: 're_1' },
      { amountCents: 5000, status: 'succeeded', processorId: null }]);
    await l.report('re_2', 5000);
    expect(await l.refunds()).toEqual([{ amountCents: 3000, status: 'succeeded', processorId: 're_1' },
      { amountCents: 5000, status: 'succeeded', processorId: 're_2' }]);
    expect((await l.f.read.refunds(l.invoiceId)).map(row => row.resolvedAt)).toEqual([recorded!.resolvedAt, recorded!.resolvedAt]);
    expect(await l.status()).toBe('refunded');
  });

  it.each(['failed', 'canceled'] as const)('as %s makes the lesson owed again and tells staff', async status => {
    const l = await cancelledLesson();
    await l.record();
    for (let delivery = 0; delivery < 2; delivery++) await l.report('re_1', 8000, status);
    expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'failed', processorId: 're_1' }]);
    expect(await l.status()).toBe('paid');
    expect(await l.owed()).toEqual([usd(8000)]);
    expect((await db.forGym(l.f.gymId, tx => tx.select().from(billingTransitionEffects)))
      .filter(effect => (effect.work as { notice?: string }).notice === 'refund_failed')).toHaveLength(1);
    await l.record();
    await l.report('re_2', 8000);
    expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'failed', processorId: 're_1' },
      { amountCents: 8000, status: 'succeeded', processorId: 're_2' }]);
    expect(await l.status()).toBe('refunded');
  });

  it("of the app's own failed refund leaves the record alone", async () => {
    const l = await cancelledLesson();
    await l.record();
    await l.report('re_app', 8000, 'failed', '019a0000-0000-7000-8000-000000000001');
    expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'failed', processorId: 're_app' },
      { amountCents: 8000, status: 'succeeded', processorId: null }]);
    expect(await l.status()).toBe('refunded');
  });

  it('larger than what is left of the record replaces it', async () => {
    const l = await cancelledLesson();
    await l.record();
    await l.report('re_1', 3000, 'failed');
    expect(await l.status()).toBe('partially_refunded');
    await l.report('re_2', 8000);
    expect(await l.refunds()).toEqual([{ amountCents: 3000, status: 'failed', processorId: 're_1' },
      { amountCents: 5000, status: 'canceled', processorId: null }, { amountCents: 8000, status: 'succeeded', processorId: 're_2' }]);
    expect(await l.status()).toBe('refunded');
    expect(await l.owed()).toBeUndefined();
  });
});

describe('a Stripe refund beside the record', () => {
  /** Staff refunded $50 and $30 in Stripe and recorded $80; Stripe then reports that the $30 failed. */
  async function partFailed(other: Refund['status'] = 'succeeded') {
    const l = await cancelledLesson();
    l.inStripe('re_50', 5000, other);
    await l.record();
    await l.report('re_30', 3000, 'failed');
    expect(await l.owed()).toEqual([usd(3000)]);
    return l;
  }

  it('that succeeds, the other part covering the record, counts as new money', async () => {
    const l = await partFailed();
    for (let delivery = 0; delivery < 2; delivery++) await l.report('re_retry', 3000);
    expect(await l.refunds()).toEqual([{ amountCents: 3000, status: 'failed', processorId: 're_30' },
      { amountCents: 3000, status: 'succeeded', processorId: 're_retry' }, { amountCents: 5000, status: 'succeeded', processorId: null }]);
    expect(await l.status()).toBe('refunded');
    expect(await l.owed()).toBeUndefined();
    // The part that was good all along still takes its own record.
    await l.report('re_50', 5000);
    expect(await l.refunds()).toEqual([{ amountCents: 3000, status: 'failed', processorId: 're_30' },
      { amountCents: 3000, status: 'succeeded', processorId: 're_retry' }, { amountCents: 5000, status: 'succeeded', processorId: 're_50' }]);
  });

  it('that fails, the other part covering the record, leaves only its own part owed', async () => {
    const l = await partFailed();
    for (let delivery = 0; delivery < 2; delivery++) await l.report('re_retry', 3000, 'failed');
    expect(await l.refunds()).toEqual([{ amountCents: 3000, status: 'failed', processorId: 're_30' },
      { amountCents: 3000, status: 'failed', processorId: 're_retry' }, { amountCents: 5000, status: 'succeeded', processorId: null }]);
    expect(await l.status()).toBe('partially_refunded');
    expect(await l.owed()).toEqual([usd(3000)]);
    expect(await l.notices()).toBe(2);
  });

  it('that is pending holds its room until it ends', async () => {
    const l = await partFailed();
    await l.report('re_retry', 3000, 'pending');
    expect(await l.refunds()).toContainEqual({ amountCents: 3000, status: 'pending', processorId: 're_retry' });
    expect(await l.left()).toBeUndefined();
    await l.report('re_retry', 3000);
    expect(await l.status()).toBe('refunded');
    expect(await l.owed()).toBeUndefined();
  });

  it("takes its room from the app's own refund that never reached Stripe", async () => {
    const l = await partFailed(), refundId = '019a0000-0000-7000-8000-000000000002';
    await createInvoiceTransitions({ scope: db.forGym, clock: l.f.clock }).refund(l.f.context,
      { invoiceId: l.invoiceId, paymentId: l.payment.id, refundId, ...usd(3000), status: 'pending', tagged: true });
    await l.report('re_retry', 3000);
    const rows = await l.refunds();
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(expect.arrayContaining([{ amountCents: 3000, status: 'failed', processorId: null },
      { amountCents: 3000, status: 'failed', processorId: 're_30' },
      { amountCents: 3000, status: 'succeeded', processorId: 're_retry' }, { amountCents: 5000, status: 'succeeded', processorId: null }]));
    expect(await l.owed()).toBeUndefined();
  });

  it('that succeeds after another retry failed unreported counts too', async () => {
    const l = await partFailed();
    await l.report('re_a', 3000, 'pending');
    l.inStripe('re_a', 3000, 'failed');
    await l.report('re_b', 3000);
    expect(await l.owed()).toBeUndefined();
    await l.report('re_a', 3000, 'failed');
    expect(await l.owed()).toBeUndefined();
  });

  // Nothing orders the reports, and a retry may be made before the first failure has been reported.
  it.each([
    { retry: 'succeeded', order: ['re_30', 're_retry'], owed: undefined },
    { retry: 'succeeded', order: ['re_retry', 're_30'], owed: undefined },
    { retry: 'failed', order: ['re_30', 're_retry'], owed: [usd(3000)] },
    { retry: 'failed', order: ['re_retry', 're_30'], owed: [usd(3000)] },
  ] as const)('made before any report and $retry gives the same total, reported as $order', async ({ retry, order, owed }) => {
    const l = await cancelledLesson();
    l.inStripe('re_50', 5000);
    l.inStripe('re_30', 3000, 'failed');
    l.inStripe('re_retry', 3000, retry);
    await l.record();
    for (const id of order) await l.report(id, 3000, id === 're_30' ? 'failed' : retry);
    expect(await l.owed()).toEqual(owed);
  });

  // A bank refund stays pending for days, so one part's failure can be reported before another's success.
  it('that was made before a failure was reported is the money staff recorded ahead of making it', async () => {
    const l = await cancelledLesson();
    await l.record();
    l.inStripe('re_50', 5000, 'failed');
    l.inStripe('re_30', 3000);
    await l.report('re_50', 5000, 'failed');
    await l.report('re_30', 3000);
    expect(await l.refunds()).toEqual([{ amountCents: 3000, status: 'succeeded', processorId: 're_30' },
      { amountCents: 5000, status: 'failed', processorId: 're_50' }]);
    expect(await l.owed()).toEqual([usd(5000)]);
  });

  it.each([[4000, 4000], [5000, 3000]])('made only after a first part of %i failed is still the recorded money', async (first, second) => {
    const l = await cancelledLesson();
    await l.record();
    await l.report('re_first', first, 'failed');
    await l.report('re_second', second);
    const rows = await l.refunds();
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([{ amountCents: first, status: 'failed', processorId: 're_first' },
      { amountCents: second, status: 'succeeded', processorId: 're_second' }]));
    expect(await l.status()).toBe('partially_refunded');
    expect(await l.owed()).toEqual([usd(first)]);
  });

  // A larger one replaces the records once it succeeds, so it covers none of them before that.
  it('is matched while only a refund larger than the record could cover it', async () => {
    const l = await cancelledLesson();
    await l.record();
    await l.report('re_30', 3000, 'failed');
    l.inStripe('re_60', 6000, 'pending');
    await l.report('re_20', 2000);
    expect(await l.refunds()).toEqual([{ amountCents: 2000, status: 'succeeded', processorId: 're_20' },
      { amountCents: 3000, status: 'failed', processorId: 're_30' }, { amountCents: 3000, status: 'succeeded', processorId: null }]);
    await l.report('re_60', 6000);
    expect(await l.owed()).toBeUndefined();
  });

  it('and recorded again is that new record, even once another part has failed', async () => {
    const l = await partFailed();
    l.inStripe('re_retry', 3000);
    await l.record(3000);
    await l.report('re_50', 5000, 'failed');
    await l.report('re_retry', 3000);
    expect(await l.refunds()).toEqual([{ amountCents: 3000, status: 'failed', processorId: 're_30' },
      { amountCents: 3000, status: 'succeeded', processorId: 're_retry' }, { amountCents: 5000, status: 'failed', processorId: 're_50' }]);
    expect(await l.owed()).toEqual([usd(5000)]);
  });

  it('counted while the other part was pending, leaves that part owed if it then fails', async () => {
    const l = await partFailed('pending');
    await l.report('re_retry', 3000);
    expect(await l.owed()).toBeUndefined();
    await l.report('re_50', 5000, 'failed');
    expect(await l.owed()).toEqual([usd(5000)]);
  });

  it("that doesn't fit beside it is matched to it, counting the money once", async () => {
    const l = await cancelledLesson();
    await l.record();
    await l.report('re_1', 5000, 'pending');
    expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'succeeded', processorId: null }]);
    await l.report('re_1', 5000);
    await l.report('re_2', 3000);
    expect(await l.refunds()).toEqual([{ amountCents: 3000, status: 'succeeded', processorId: 're_2' },
      { amountCents: 5000, status: 'succeeded', processorId: 're_1' }]);
    expect(await l.status()).toBe('refunded');
  });

  it('with no room beside a part not yet reported failed is matched, keeping the total', async () => {
    const l = await cancelledLesson();
    l.inStripe('re_50', 5000);
    await l.record();
    await l.report('re_30', 3000);
    l.inStripe('re_30', 3000, 'failed');
    await l.report('re_retry', 3000);
    expect(await l.refunds()).toEqual([{ amountCents: 2000, status: 'succeeded', processorId: null },
      { amountCents: 3000, status: 'succeeded', processorId: 're_30' }, { amountCents: 3000, status: 'succeeded', processorId: 're_retry' }]);
    expect(await l.status()).toBe('refunded');
    await l.report('re_30', 3000, 'failed');
    await l.report('re_50', 5000);
    expect(await l.status()).toBe('refunded');
    expect(await l.owed()).toBeUndefined();
  });
});

describe('a Stripe refund larger than every record', () => {
  it.each(['failed', 'canceled'] as const)('that %s takes back what a smaller retry, reported first, left of the record', async status => {
    const l = await cancelledLesson();
    await l.record();
    const [recorded] = await l.f.read.refunds(l.invoiceId);
    l.inStripe('re_80', 8000, status);
    await saveStripe(l.f, 'live');
    await l.report('re_50', 5000);
    expect(await l.owed()).toBeUndefined();
    for (let delivery = 0; delivery < 2; delivery++) await l.report('re_80', 8000, status);
    expect(await l.owed()).toEqual([usd(3000)]);
    expect(await l.left()).toBe(3000);
    expect(await l.status()).toBe('partially_refunded');
    expect(await l.notices()).toBe(1);
    expect(await l.refunds()).toEqual([{ amountCents: 3000, status: 'failed', processorId: null },
      { amountCents: 5000, status: 'succeeded', processorId: 're_50' }, { amountCents: 8000, status: 'failed', processorId: 're_80' }]);
    expect(await l.f.read.audits('billing.refund.reversed')).toMatchObject([{ targetId: recorded!.id,
      before: { status: 'succeeded', resolvedAt: recorded!.resolvedAt!.toISOString() },
      after: { amountCents: 3000, processorId: null, status: 'failed', takenBackBy: 're_80' } }]);
    expect(await l.f.read.audits('billing.invoice.refund_reversed')).toHaveLength(1);
  });

  it('that failed takes back the rest once every smaller part has failed too', async () => {
    const l = await cancelledLesson();
    await l.record();
    l.inStripe('re_50', 5000, 'failed');
    l.inStripe('re_80', 8000, 'pending');
    await l.report('re_30', 3000, 'failed');
    l.inStripe('re_80', 8000, 'failed');
    await l.report('re_50', 5000, 'failed');
    await l.report('re_80', 8000, 'failed');
    expect(await l.owed()).toEqual([usd(8000)]);
    expect(await l.status()).toBe('paid');
  });

  it('that failed takes back a record a good part was counted beside while it was pending', async () => {
    const l = await cancelledLesson();
    l.inStripe('re_40', 4000);
    l.inStripe('re_10', 1000);
    await l.record();
    await l.report('re_30', 3000, 'failed');
    l.inStripe('re_retry', 3000, 'pending');
    await l.report('re_10', 1000);
    await l.report('re_40', 4000);
    await l.report('re_retry', 3000, 'failed');
    expect(await l.owed()).toEqual([usd(3000)]);
  });

  it("that failed leaves the part Stripe's other refunds cover", async () => {
    const l = await cancelledLesson();
    await l.record();
    await l.report('re_30', 3000, 'failed');
    l.inStripe('re_20', 2000);
    await l.report('re_60', 6000, 'failed');
    const rows = await l.refunds();
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(expect.arrayContaining([{ amountCents: 2000, status: 'succeeded', processorId: null },
      { amountCents: 3000, status: 'failed', processorId: 're_30' }, { amountCents: 3000, status: 'failed', processorId: null },
      { amountCents: 6000, status: 'failed', processorId: 're_60' }]));
    expect(await l.owed()).toEqual([usd(6000)]);
    await l.report('re_20', 2000);
    expect(await l.owed()).toEqual([usd(6000)]);
  });

  it('that failed takes back nothing while a larger retry is pending, until that fails too', async () => {
    const l = await cancelledLesson();
    await l.record();
    await l.report('re_30', 3000, 'failed');
    l.inStripe('re_80', 8000, 'pending');
    await l.report('re_60', 6000, 'failed');
    expect(await l.owed()).toEqual([usd(3000)]);
    await l.report('re_80', 8000, 'failed');
    expect(await l.owed()).toEqual([usd(8000)]);
  });

  it('that succeeded replaces records of two months without changing what either month refunded', async () => {
    const l = await cancelledLesson();
    /** What the revenue report counts as refunded from March, when the lesson was paid, to this month. */
    const months = async (to: string) => (await createRevenueReportService(db.forGym).get({ gymId: l.f.gymId, timezone: 'UTC', clock: l.f.clock },
      { from: '2027-03', to })).data.currencies[0]!.buckets.map(bucket => bucket.totals.refunds);
    await l.record();
    expect(await months('2027-03')).toEqual([8000]);
    l.f.clock.set(new Date('2027-04-08T12:00:00Z'));
    await l.report('re_30', 3000, 'failed');
    expect(await months('2027-04')).toEqual([8000, -3000]);
    await l.record(3000);
    expect(await months('2027-04')).toEqual([8000, 0]);
    l.f.clock.set(new Date('2027-05-08T12:00:00Z'));
    for (let delivery = 0; delivery < 2; delivery++) await l.report('re_80', 8000);
    expect(await l.refunds()).toEqual([{ amountCents: 3000, status: 'canceled', processorId: null },
      { amountCents: 3000, status: 'failed', processorId: 're_30' }, { amountCents: 5000, status: 'canceled', processorId: null },
      { amountCents: 8000, status: 'succeeded', processorId: 're_80' }]);
    expect(await l.owed()).toBeUndefined();
    expect(await months('2027-05')).toEqual([8000, 0, 0]);
    // Were it to fail after all, only the month of that failure changes.
    l.f.clock.set(new Date('2027-06-08T12:00:00Z'));
    await l.report('re_80', 8000, 'failed');
    expect(await l.owed()).toEqual([usd(8000)]);
    expect(await months('2027-06')).toEqual([8000, 0, 0, -8000]);
  });
});

describe('a record for a payment Stripe took more for than staff recorded', () => {
  /** Staff recorded the lesson's $80 from a Checkout that took $120, and the refund of all of it by hand. */
  async function overpaidLesson() {
    const l = await cancelledLesson();
    await db.forGym(l.f.gymId, tx => tx.insert(invoicePaymentIntents).values({ id: uuidv7(), gymId: l.f.gymId, invoiceId: l.invoiceId, kind: 'review',
      reviewReason: 'checkout_refused', paymentIntentId: l.payment.paymentIntentId!, checkoutSessionId: 'cs_lesson', mismatch: 'amount',
      reportedAmountCents: 12000, reportedCurrency: 'USD', recordedAt: l.f.clock.now(), resolvedAt: l.f.clock.now(), resolvedCode: 'recorded' }));
    expect((await l.record()).status).toBe('refunded');
    return l;
  }

  it('stands for the refund of all Stripe took, and ends when that fails', async () => {
    const l = await overpaidLesson(), recorded = await l.refunds();
    for (let delivery = 0; delivery < 2; delivery++) await l.report('re_all', 12000);
    expect(await l.refunds()).toEqual(recorded);
    expect(await l.status()).toBe('refunded');
    for (let delivery = 0; delivery < 2; delivery++) await l.report('re_all', 12000, 'failed');
    expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'failed', processorId: null },
      { amountCents: 12000, status: 'failed', processorId: 're_all' }]);
    expect(await l.status()).toBe('paid');
    expect(await l.owed()).toEqual([usd(8000)]);
    expect(await l.notices()).toBe(1);
    // Staff refund and record it again, this time only the lesson's own amount.
    await l.record();
    await l.report('re_again', 8000);
    expect((await l.refunds()).filter(refund => refund.status === 'succeeded')).toEqual([{ amountCents: 8000, status: 'succeeded', processorId: 're_again' }]);
    expect(await l.status()).toBe('refunded');
    expect(await l.owed()).toBeUndefined();
  });

  it('stands for the refund of its own amount, and ends when that fails', async () => {
    const l = await overpaidLesson();
    await l.report('re_own', 8000);
    expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'succeeded', processorId: 're_own' }]);
    // The other $40 was never the lesson's.
    await l.report('re_excess', 4000);
    expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'succeeded', processorId: 're_own' }]);
    for (let delivery = 0; delivery < 2; delivery++) await l.report('re_own', 8000, 'failed');
    expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'failed', processorId: 're_own' }]);
    expect(await l.status()).toBe('paid');
    expect(await l.owed()).toEqual([usd(8000)]);
    expect(await l.notices()).toBe(1);
  });

  it.each([['re_first', 're_second'], ['re_second', 're_first']])('keeps the part the other of two refunds still returns (%s reported failed, beside %s)', async (failing, kept) => {
    const l = await overpaidLesson();
    l.inStripe(failing, 6000); l.inStripe(kept, 6000);
    await l.report(failing, 6000); await l.report(kept, 6000);
    expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'succeeded', processorId: null }]);
    // Stripe returned 60.00 now, 40.00 of it the extra.
    await l.report(failing, 6000, 'failed');
    expect((await l.refunds()).filter(refund => refund.status === 'succeeded')).toEqual([{ amountCents: 2000, status: 'succeeded', processorId: null }]);
    expect(await l.status()).toBe('partially_refunded');
    expect(await l.owed()).toEqual([usd(6000)]);
  });
});

describe('a failed Stripe refund reported out of step with good ones', () => {
  it("reported while staff record the money runs again with Stripe's list, taking nothing back", async () => {
    const l = await cancelledLesson();
    await l.report('re_30', 3000);
    l.inStripe('re_50', 5000);
    const transitions = createInvoiceTransitions({ scope: db.forGym, clock: l.f.clock });
    const list = vi.mocked(l.f.provider.listRefunds), before = list.mock.calls.length;
    // Staff press the button between the writer's read of the payment's refunds and its lock.
    let pressed = false;
    const writer = createDisputeRefundWriter({ scope: db.forGym, clock: l.f.clock, transitions: {
      async processorRefund(context, request) {
        if (!pressed) { pressed = true; await l.record(5000); }
        return transitions.processorRefund(context, request);
      } } });
    const failed = l.inStripe('re_60', 6000, 'failed'), deliver = () => writer.refund(l.f.gymId, l.payment, failed, l.f.provider);
    await expect(deliver()).rejects.toMatchObject({ code: 'conflict' });
    expect(list.mock.calls).toHaveLength(before);
    const recorded = [{ amountCents: 3000, status: 'succeeded', processorId: 're_30' }, { amountCents: 5000, status: 'succeeded', processorId: null }];
    expect(await l.refunds()).toEqual(recorded);
    for (let delivery = 0; delivery < 2; delivery++) await deliver();
    expect(await l.refunds()).toEqual([...recorded, { amountCents: 6000, status: 'failed', processorId: 're_60' }]);
    expect(await l.owed()).toBeUndefined();
    await l.report('re_50', 5000);
    expect(await l.owed()).toBeUndefined();
  });

  it("reported while staff record more money beside an older record runs again with Stripe's new list", async () => {
    const l = await cancelledLesson();
    await l.record();
    await l.report('re_30', 3000, 'failed');
    l.inStripe('re_50', 5000);
    expect(await l.owed()).toEqual([usd(3000)]);
    const transitions = createInvoiceTransitions({ scope: db.forGym, clock: l.f.clock });
    const list = vi.mocked(l.f.provider.listRefunds), before = list.mock.calls.length;
    // After the writer listed Stripe's refunds for the older record, staff make another one and record it.
    let pressed = false;
    const writer = createDisputeRefundWriter({ scope: db.forGym, clock: l.f.clock, transitions: {
      async processorRefund(context, request) {
        if (!pressed) {
          pressed = true;
          l.inStripe('re_30_good', 3000);
          await l.record(3000);
        }
        return transitions.processorRefund(context, request);
      } } });
    const failed = l.inStripe('re_30_retry', 3000, 'failed'), deliver = () => writer.refund(l.f.gymId, l.payment, failed, l.f.provider);
    await expect(deliver()).rejects.toMatchObject({ code: 'conflict' });
    expect(list.mock.calls).toHaveLength(before + 1);
    const first = { amountCents: 3000, status: 'failed', processorId: 're_30' }, older = { amountCents: 5000, status: 'succeeded', processorId: null };
    const newer = { amountCents: 3000, status: 'succeeded', processorId: null };
    expect(await l.refunds()).toEqual([first, newer, older]);
    expect(await l.notices()).toBe(1);
    for (let delivery = 0; delivery < 2; delivery++) await deliver();
    expect(await l.refunds()).toEqual([first, { ...first, processorId: 're_30_retry' }, newer, older]);
    expect(await l.owed()).toBeUndefined();
    await l.report('re_30_good', 3000);
    await l.report('re_50', 5000);
    expect(await l.refunds()).toEqual([first, { ...first, processorId: 're_30_retry' }, { ...newer, processorId: 're_30_good' },
      { ...older, processorId: 're_50' }]);
    expect(await l.owed()).toBeUndefined();
  });

  it('takes nothing from a record that a larger good refund covers', async () => {
    const l = await cancelledLesson();
    await l.record();
    await l.report('re_30', 3000, 'failed');
    l.inStripe('re_60', 6000);
    for (let delivery = 0; delivery < 2; delivery++) await l.report('re_20', 2000, 'failed');
    expect(await l.refunds()).toEqual([{ amountCents: 2000, status: 'failed', processorId: 're_20' },
      { amountCents: 3000, status: 'failed', processorId: 're_30' }, { amountCents: 5000, status: 'succeeded', processorId: null }]);
    expect(await l.owed()).toEqual([usd(3000)]);
    await l.report('re_60', 6000);
    expect(await l.owed()).toEqual([usd(2000)]);
    // Were the larger one to fail after all, all of it is owed.
    await l.report('re_60', 6000, 'failed');
    expect(await l.owed()).toEqual([usd(8000)]);
  });

  it('leaves the part of the record another good refund covers when a larger one replaces the rest', async () => {
    const l = await cancelledLesson();
    await l.record();
    await l.report('re_40', 4000, 'failed');
    l.inStripe('re_30', 3000);
    for (let delivery = 0; delivery < 2; delivery++) await l.report('re_50', 5000);
    expect(await l.refunds()).toEqual([{ amountCents: 1000, status: 'canceled', processorId: null },
      { amountCents: 3000, status: 'succeeded', processorId: null }, { amountCents: 4000, status: 'failed', processorId: 're_40' },
      { amountCents: 5000, status: 'succeeded', processorId: 're_50' }]);
    expect(await l.owed()).toBeUndefined();
    expect(await l.status()).toBe('refunded');
    await l.report('re_30', 3000);
    expect(await l.owed()).toBeUndefined();
    expect(await l.status()).toBe('refunded');
  });

  // A pending refund may still fail, and its own pending report adds nothing beside a record.
  it('leaves nothing for another refund that is only pending when a larger one replaces the record', async () => {
    const l = await cancelledLesson();
    await l.record();
    await l.report('re_70', 7000, 'failed');
    l.inStripe('re_a', 2000, 'pending');
    await l.report('re_b', 2000);
    await l.report('re_a', 2000, 'pending');
    expect(await l.refunds()).toEqual([{ amountCents: 1000, status: 'canceled', processorId: null },
      { amountCents: 2000, status: 'pending', processorId: 're_a' }, { amountCents: 2000, status: 'succeeded', processorId: 're_b' },
      { amountCents: 7000, status: 'failed', processorId: 're_70' }]);
    await l.report('re_a', 2000);
    expect(await l.owed()).toEqual([usd(4000)]);
  });
});

describe('a record of a payment staff recorded from a Checkout in another currency', () => {
  /** €74.00 Stripe took for the $80.00 lesson. */
  const euros = { amountCents: 7400, currency: 'EUR' };
  type Lesson = Awaited<ReturnType<typeof cancelledLesson>>;
  const state = async (l: Lesson) => ({ review: await l.review(), refunds: await l.refunds(), status: await l.status(), notices: await l.notices(),
    owed: await l.owed(), left: await l.left(), audits: (await db.forGym(l.f.gymId, tx => tx.select().from(auditEvents))).length });
  const standing = { amountCents: 8000, status: 'succeeded', processorId: null }, ended = { ...standing, status: 'failed' };

  it.each([['before', true], ['after', false]])('ends once the refund fails, recorded %s Stripe reported it as made', async (_when, first) => {
    const l = await cancelledLesson({ connected: true, took: euros });
    l.inStripe('re_all', 7400);
    if (!first) {
      await l.reportReviewed('re_all', 7400);
      expect(await l.left()).toBeUndefined();
      // Reported as failed first, so the lesson is owed again and staff record it.
      await l.reportReviewed('re_all', 7400, 'failed');
      expect(await l.notices()).toBe(0);
      l.inStripe('re_next', 7400);
    }
    const id = first ? 're_all' : 're_next';
    expect(await l.left()).toBe(8000);
    await l.record();
    expect(await l.owed()).toBeUndefined();
    await l.reportReviewed(id, 7400);
    expect(await l.refunds()).toEqual([standing]);
    expect(await l.status()).toBe('refunded');

    await l.reportReviewed(id, 7400, 'failed');
    expect(await l.refunds()).toEqual([ended]);
    expect(await l.status()).toBe('paid');
    expect(await l.owed()).toEqual([usd(8000)]);
    expect(await l.left()).toBe(8000);
    expect(await l.notices()).toBe(1);
    expect(await l.review()).toMatchObject({ refundReportedAt: null });
    const before = await state(l);
    await l.reportReviewed(id, 7400, 'failed');
    expect(await state(l)).toEqual(before);

    // Staff refund it again: the old failure says nothing about the new record.
    l.inStripe('re_again', 7400);
    await l.record();
    l.atStripe.delete('re_again');
    await l.reportReviewed(id, 7400, 'failed');
    expect(await l.status()).toBe('refunded');
    expect(await l.notices()).toBe(1);
    expect(l.send).not.toHaveBeenCalled();
  });

  it('ends when the failure is the first report of the refund', async () => {
    const l = await cancelledLesson({ connected: true, took: euros });
    await l.record();
    await l.reportReviewed('re_all', 7400, 'canceled');
    expect(await l.refunds()).toEqual([ended]);
    expect(await l.owed()).toEqual([usd(8000)]);
    expect(await l.notices()).toBe(1);
  });

  it('stands while the other refunds, a pending one too, return all Stripe took', async () => {
    const l = await cancelledLesson({ connected: true, took: euros });
    await l.record();
    l.inStripe('re_a', 4000); l.inStripe('re_b', 3400);
    await l.reportReviewed('re_a', 4000); await l.reportReviewed('re_b', 3400);
    l.inStripe('re_c', 4000, 'pending');
    await l.reportReviewed('re_a', 4000, 'failed');
    expect(await l.refunds()).toEqual([standing]);
    expect(await l.notices()).toBe(0);
    expect(await l.owed()).toBeUndefined();
    await l.reportReviewed('re_c', 4000, 'failed');
    expect(await l.refunds()).toEqual([ended]);
    expect(await l.owed()).toEqual([usd(8000)]);
    expect(await l.notices()).toBe(1);
  });

  it('made while Stripe’s list is being read has the failure reported again', async () => {
    const l = await cancelledLesson({ connected: true, took: euros });
    const failed = l.inStripe('re_all', 7400, 'failed');
    vi.mocked(l.f.provider.listRefunds).mockImplementationOnce(async () => { await l.record(); return [failed]; });
    await expect(l.reportReviewed('re_all', 7400, 'failed')).rejects.toMatchObject({ code: 'conflict' });
    expect(await l.refunds()).toEqual([standing]);
    await l.reportReviewed('re_all', 7400, 'failed');
    expect(await l.refunds()).toEqual([ended]);
  });
});

describe('a record of a payment staff recorded from a Checkout that took as much again as the lesson', () => {
  const twice = { amountCents: 16000, currency: 'USD' }, standing = { amountCents: 8000, status: 'succeeded', processorId: null };

  it.each([['first', 're_extra', 're_lesson'], ['last', 're_lesson', 're_extra']])(
    'isn’t linked to a refund that gives back only the extra, reported %s, and ends when either refund fails', async (_when, one, two) => {
      const l = await cancelledLesson({ took: twice });
      await l.record();
      await l.report(one, 8000);
      expect(await l.refunds()).toEqual([standing]);
      await l.report(two, 8000);
      expect(await l.refunds()).toEqual([standing]);
      expect(await l.owed()).toBeUndefined();
      expect(await l.review()).toMatchObject({ excessRefunds: [{ id: 're_extra', amountCents: 8000 }, { id: 're_lesson', amountCents: 8000 }] });

      // Only the extra is back now, so the lesson is owed again.
      await l.report('re_lesson', 8000, 'failed');
      expect(await l.refunds()).toEqual([{ amountCents: 8000, status: 'failed', processorId: 're_lesson' }, { ...standing, status: 'failed' }]
        .sort((a, b) => (a.processorId ?? '').localeCompare(b.processorId ?? '')));
      expect(await l.status()).toBe('paid');
      expect(await l.owed()).toEqual([usd(8000)]);
      expect(await l.notices()).toBe(1);
      await l.report('re_lesson', 8000, 'failed'); await l.report('re_extra', 8000);
      expect(await l.owed()).toEqual([usd(8000)]);
      expect(await l.notices()).toBe(1);
    });

  it('is linked to one of its amount that gives back more than the extra', async () => {
    const l = await cancelledLesson({ took: { amountCents: 10000, currency: 'USD' } });
    await l.record();
    await l.report('re_lesson', 8000);
    expect(await l.refunds()).toEqual([{ ...standing, processorId: 're_lesson' }]);
  });
});

describe('record-stripe-refund route', () => {
  type Lesson = Awaited<ReturnType<typeof cancelledLesson>>;
  const post = ({ f }: Lesson, role: StaffRole, invoiceId: string, body: unknown = usd(8000)) => {
    const principal: Principal = { kind: 'staff', gymId: f.gymId, userId: f.staffUser.id, roles: [role] };
    return createApp({ clock: f.clock, origin, authorize, contributions: { routes: createPaymentRoutes(f.payments) },
      resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
      session: async (c, next) => { c.set('context', { ...c.get('context'), principal }); await next(); },
    }).request(`${origin}/api/billing/invoices/${invoiceId}/record-stripe-refund`,
      { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
  };

  it.each(['owner', 'admin'] as const)('lets an %s record it', async role => {
    const l = await cancelledLesson(), response = await post(l, role, l.invoiceId);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ data: { id: l.invoiceId, status: 'refunded' } });
  });

  it.each(['coach', 'front_desk'] as const)('refuses a %s', async role => {
    const l = await cancelledLesson();
    expect((await post(l, role, l.invoiceId)).status).toBe(403);
    expect(await l.refunds()).toEqual([]);
  });

  it("answers 404 for another gym's invoice and records nothing on it", async () => {
    const l = await cancelledLesson(), other = await cancelledLesson();
    expect((await post(l, 'owner', other.invoiceId)).status).toBe(404);
    expect(await db.forGym(other.f.gymId, tx => tx.select().from(refunds))).toEqual([]);
    expect(await other.owed()).toEqual([usd(8000)]);
  });

  it('answers a refusal with its reason, and refuses a request without an amount', async () => {
    const l = await cancelledLesson(), response = await post(l, 'owner', l.invoiceId, usd(100));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { details: { reason: ['stripe_refund_changed'] } } });
    expect((await post(l, 'owner', l.invoiceId, {})).status).toBe(400);
  });
});
