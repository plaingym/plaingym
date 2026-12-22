// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { classCreditEntries, households, invoiceDisputeRecords, invoicePaymentIntents, invoices, paymentMethods, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { staffRoles, type StaffRole } from '@plaingym/shared';
import { createApp } from '../../app.js';
import type { Principal } from '../../core/context.js';
import { authorize } from '../staff/auth.permissions.js';
import { createDisputeRefundWriter } from './disputes-refunds.js';
import { createPaymentService } from './payments.js';
import { createPaymentRoutes } from './payments.routes.js';
import { clearJobs, origin, workflowFixture } from './scenarios/workflow-fixture.js';

const db = useTestDatabase();
afterEach(() => clearJobs(db));

const mismatches = ['amount', 'currency', 'customer', 'invoice'] as const;
type Mismatch = typeof mismatches[number];
/** What Stripe took, in each case, for an invoice of 100.00 USD. */
const reported = { amount: { amountCents: 9000, currency: 'USD' }, currency: { amountCents: 9200, currency: 'EUR' },
  customer: { amountCents: 10000, currency: 'USD' }, invoice: { amountCents: 10000, currency: 'USD' } };
const refused = (reason: string, code = 'conflict') => ({ code, details: { reason: [reason] } });
const refundReason = { currency: 'USD', reason: null } as const;
/** An open one-off invoice for 100.00 USD whose pay link's Checkout Stripe completed as `mismatch` says. No event has arrived. */
async function stuck(mismatch: Mismatch | 'none') {
  const f = await workflowFixture(db, { empty: true });
  const issue = () => f.service.createOneOff(f.context, { source: 'custom', householdId: f.home.id, dueOn: '2028-03-01',
    description: 'Private lesson', amountCents: 10000, currency: 'USD' });
  const bill = await issue(), other = await issue(), pay = await f.payLink(bill.id);
  const intent = f.transport.completeCheckout(pay.session.id), session = f.transport.objects.get(pay.session.id)!;
  if (mismatch === 'amount') intent.amount = 9000;
  if (mismatch === 'currency') Object.assign(intent, { amount: 9200, currency: 'eur' });
  if (mismatch === 'customer') await db.forGym(f.gymId, tx =>
    tx.update(households).set({ stripeCustomerId: 'cus_replacement' }).where(eq(households.id, f.home.id)));
  if (mismatch === 'invoice') intent.metadata = { ...intent.metadata as object, invoice_id: other.id };
  const intentId = String(intent.id);
  const cash = () => f.service.manualPayment(f.context, bill.id,
    { method: 'cash', amountCents: 10000, currency: 'USD', paidAt: f.clock.now().toISOString() });
  const settle = (action: 'record' | 'release', service = f.service) =>
    service.settleCheckout(f.context, bill.id, { confirm: { paymentIntentId: intentId, action } });
  const review = async () => (await db.forGym(f.gymId, tx => tx.select().from(invoicePaymentIntents)
    .where(and(eq(invoicePaymentIntents.paymentIntentId, intentId), eq(invoicePaymentIntents.reviewReason, 'checkout_refused')))))[0];
  const invoice = async (id = bill.id) => (await f.read()).invoices.find(row => row.id === id)!;
  const report = async () => { const id = await f.deliver('checkout.session.completed', pay.session.id); await f.drain(); return id; };
  const notices = () => f.email.messages.filter(message => message.subject === `Check a payment for invoice ${bill.number}`);
  const audits = async (action: string) => (await f.read()).audits.filter(row => row.action === action);
  const refund = (id: string, amount: number) => { f.transport.objects.set(id, { id, object: 'refund', payment_intent: intentId, amount,
    currency: intent.currency!, status: 'succeeded', metadata: {}, created: f.transport.now }); };
  /** Makes a refund in the Stripe Dashboard, or changes its status there, and reports it. */
  const returns = async (id: string, amount: number, status: 'succeeded' | 'failed' = 'succeeded') => {
    refund(id, amount); f.transport.objects.get(id)!.status = status;
    await f.deliver(status === 'failed' ? 'refund.failed' : 'refund.updated', id); await f.drain();
  };
  /** What counts as refunded, by Stripe refund. */
  const refunded = async () => Object.fromEntries((await f.read()).refunds.filter(row => row.status === 'succeeded')
    .map(row => [row.processorId ?? '', row.amountCents] as const));
  const dispute = async (status: 'needs_response' | 'won' | 'lost', id = 'dp_stuck', amount = intent.amount!) => {
    f.transport.objects.set(id, { id, object: 'dispute', charge: intent.latest_charge!, amount, currency: intent.currency!,
      status, metadata: {}, created: f.transport.now });
    await f.deliver(status === 'needs_response' ? 'charge.dispute.created' : 'charge.dispute.closed', id); await f.drain();
  };
  const disputeNotices = () => f.email.messages.filter(message => message.subject === `Payment dispute for invoice ${bill.number}`);
  const lostNotices = () => f.email.messages.filter(message => message.subject === `Payment dispute lost for invoice ${bill.number}`);
  /** What its invoice's disputes reversed, by dispute. */
  const reversals = async () => Object.fromEntries((await db.forGym(f.gymId, tx => tx.select().from(invoiceDisputeRecords)))
    .map(row => [row.disputeId, row.reversedAmountCents]));
  /** Everything the app stores but its queue and its event inbox, which a replay always changes. */
  const books = async () => {
    const state = await f.read();
    // The database answers audits in no fixed order.
    return { ...state, audits: state.audits.sort((a, b) => a.id < b.id ? -1 : 1), jobs: [], events: [], review: await review(), sent: f.email.messages.length };
  };
  return { f, bill, other, pay, intent, session, intentId, cash, settle, review, invoice, report, notices, audits, refund, returns, refunded,
    dispute, disputeNotices, lostNotices, reversals, books };
}
type Stuck = Awaited<ReturnType<typeof stuck>>;
/** Delivers every report Stripe may still send of this payment, the first event again included, and expects no change. */
async function replays(s: Stuck, event: string) {
  const before = await s.books();
  await s.f.inbox.replay(s.f.gymId, event); await s.f.drain();
  await s.f.deliver('checkout.session.completed', s.pay.session.id); await s.f.deliver('payment_intent.succeeded', s.intentId); await s.f.drain();
  expect(await s.books()).toEqual(before);
}

describe('a completed Checkout whose payment does not match its invoice', () => {
  it.each(mismatches)('finishes its event and waits for staff, who are told once (%s)', async mismatch => {
    const s = await stuck(mismatch), { f, bill } = s, event = await s.report();
    const stored = (await f.read()).events.find(row => row.eventId === event)!;
    expect(stored.processedAt).not.toBeNull(); expect(stored.error).toBeNull();
    expect((await f.read()).payments).toEqual([]);
    expect(await s.invoice()).toMatchObject({ status: 'open', needsReview: false, checkoutSessionId: s.pay.session.id });
    const { amountCents, currency } = reported[mismatch];
    expect(await s.review()).toMatchObject({ invoiceId: bill.id, kind: 'review', checkoutSessionId: s.pay.session.id, mismatch,
      reportedAmountCents: amountCents, reportedCurrency: currency, resolvedAt: null, refundReportedAt: null });
    expect((await f.service.getInvoice(f.gymId, bill.id)).checkoutReview).toEqual({ paymentIntentId: s.intentId, mismatch,
      reportedAmountCents: amountCents, reportedCurrency: currency, reportedAt: f.clock.now().toISOString() });
    expect((await f.service.getInvoice(f.gymId, s.other.id)).checkoutReview).toBeUndefined();
    // One notice, naming the invoice and the Stripe payment.
    expect(s.notices()).toHaveLength(1);
    expect(s.notices()[0]).toMatchObject({ to: 'owner@example.invalid' });
    expect(s.notices()[0]!.text).toContain(s.intentId);
    await replays(s, event);
    expect(s.notices()).toHaveLength(1);
    expect(await s.audits('billing.checkout.refused')).toHaveLength(1);
  });

  it.each(mismatches)('is recorded for the invoice’s own amount by staff, once (%s)', async mismatch => {
    const s = await stuck(mismatch), { f, bill } = s, event = await s.report(), before = await s.books();
    const check = await f.service.settleCheckout(f.context, bill.id, {});
    expect(check).toEqual({ invoice: null, payment: { paymentIntentId: s.intentId, mismatch, status: 'succeeded', ...reported[mismatch],
      stripeCustomerId: 'cus_fixture', householdCustomerId: mismatch === 'customer' ? 'cus_replacement' : 'cus_fixture',
      refunded: false, canRecord: true, canRelease: true } });
    expect(await s.books()).toEqual(before);

    expect((await s.settle('record')).invoice).toMatchObject({ id: bill.id, status: 'paid' });
    await f.drain();
    const state = await f.read();
    expect(state.payments).toHaveLength(1);
    expect(state.payments[0]).toMatchObject({ invoiceId: bill.id, amountCents: 10000, currency: 'USD', method: 'card', paymentIntentId: s.intentId });
    expect(state.refunds).toEqual([]);
    expect((await s.invoice(s.other.id)).status).toBe('open');
    expect(await s.review()).toMatchObject({ resolvedCode: 'recorded' });
    expect(await s.audits('billing.checkout.refused_recorded')).toMatchObject([{ targetId: bill.id }]);
    expect((await f.service.getInvoice(f.gymId, bill.id)).checkoutReview).toBeUndefined();
    // The payer who comes back from Stripe sees a paid invoice.
    expect(await f.checkout.complete(f.gymId, s.pay.link.id, s.pay.session.id)).toBe(true);
    await f.drain();
    await replays(s, event);
    // A repeated click answers like the first; the other way is too late.
    const settled = await s.books();
    expect(await s.settle('record')).toMatchObject({ payment: null, invoice: { status: 'paid' } });
    await expect(s.settle('release')).rejects.toMatchObject(refused('checkout_not_in_review'));
    expect(await s.books()).toEqual(settled);
  });

  it.each(mismatches)('is let go of by staff, and its late reports never attach it again (%s)', async mismatch => {
    const s = await stuck(mismatch), { f, bill } = s, event = await s.report();
    expect((await s.settle('release')).invoice).toMatchObject({ id: bill.id, status: 'open' });
    expect(await s.invoice()).toMatchObject({ status: 'open', checkoutSessionId: null, checkoutExpiresAt: null });
    expect(await s.review()).toMatchObject({ resolvedCode: 'released' });
    expect(await s.audits('billing.checkout.refused_released')).toHaveLength(1);
    await replays(s, event);
    expect(await s.settle('release')).toMatchObject({ payment: null, invoice: { status: 'open' } });
    await expect(s.settle('record')).rejects.toMatchObject(refused('checkout_not_in_review'));
    // Paid by hand: the payment staff refund in Stripe still changes nothing here.
    await s.cash();
    s.refund('re_released', Number(s.intent.amount));
    await f.deliver('charge.refunded', s.intentId); await f.deliver('refund.updated', 're_released'); await f.drain();
    await replays(s, event);
    const state = await f.read();
    expect(state.payments).toMatchObject([{ invoiceId: bill.id, method: 'cash' }]);
    expect(state.refunds).toEqual([]);
    expect(s.notices()).toHaveLength(1);
  });

  it.each([['amount', true], ['customer', false]] as const)(
    'recorded, saves the card the payer saved there only for the household’s own Stripe customer (%s)', async (mismatch, saved) => {
      const s = await stuck(mismatch), { f } = s;
      Object.assign(s.intent, { setup_future_usage: 'off_session', payment_method: 'pm_3155' });
      const cards = async () => (await f.read()).methods.map(row => row.processorId).sort();
      const event = await s.report();
      expect(await cards()).toEqual(['pm_4242']);
      await s.settle('record'); await f.drain();
      expect(await cards()).toEqual(saved ? ['pm_3155', 'pm_4242'] : ['pm_4242']);
      await replays(s, event);
      await s.settle('record');
      expect(await cards()).toHaveLength(saved ? 2 : 1);
    });
  describe('recorded, makes the card it collected the default only when the household has none it can charge', () => {
    /** A mismatched Checkout that saved pm_3155, newer than any other card. `defaults` answers the default card's Stripe ID. */
    async function saving() {
      const s = await stuck('amount');
      Object.assign(s.intent, { setup_future_usage: 'off_session', payment_method: 'pm_3155' });
      const methods = async () => (await s.f.read()).methods, defaults = async () => (await methods()).filter(row => row.isDefault).map(row => row.processorId);
      const record = async () => {
        await s.settle('record'); await s.f.drain();
        expect((await methods()).map(row => row.processorId)).toContain('pm_3155');
      };
      const update = (values: Partial<typeof paymentMethods.$inferInsert>) => db.forGym(s.f.gymId, tx =>
        tx.update(paymentMethods).set(values).where(eq(paymentMethods.processorId, 'pm_4242')));
      // Known to be older than the Checkout's card, as a card the app collected itself is.
      await update({ processorCreatedAt: new Date('2020-01-01T00:00:00Z') });
      return { ...s, defaults, record, update };
    }

    it.each(['before', 'after'] as const)('not over an older card chosen %s the Checkout was reported', async when => {
      const s = await saving();
      const choose = () => s.f.setCard('pm_older');
      if (when === 'before') await choose();
      await s.report();
      if (when === 'after') await choose();
      await db.forGym(s.f.gymId, tx => tx.update(paymentMethods).set({ processorCreatedAt: new Date('2019-01-01T00:00:00Z') })
        .where(eq(paymentMethods.processorId, 'pm_older')));
      await s.record();
      expect(await s.defaults()).toEqual(['pm_older']);
    });

    it.each<[string, (s: Awaited<ReturnType<typeof saving>>) => Promise<unknown>]>([
      ['its only card was removed', s => s.update({ isDefault: false, revokedAt: s.f.clock.now() })],
      ['its default card has expired', s => s.update({ expiryMonth: 1, expiryYear: 2020 })],
      ['its default is a bank account of another currency', s => s.update({ type: 'acss_debit', brand: null, expiryMonth: null, expiryYear: null, bankName: 'Bank' })],
    ])('so when %s', async (_name, change) => {
      const s = await saving();
      await s.report();
      await change(s);
      await s.record();
      expect(await s.defaults()).toEqual(['pm_3155']);
    });

    it('while a matching Checkout still makes the card it collected the default', async () => {
      const s = await stuck('none');
      Object.assign(s.intent, { setup_future_usage: 'off_session', payment_method: 'pm_3155' });
      await db.forGym(s.f.gymId, tx => tx.update(paymentMethods).set({ processorCreatedAt: new Date('2020-01-01T00:00:00Z') }));
      await s.report();
      expect((await s.f.read()).methods.filter(row => row.isDefault).map(row => row.processorId)).toEqual(['pm_3155']);
    });
  });
  it('is recorded although its card can’t be read, and saves none when staff let go of it', async () => {
    const s = await stuck('amount'), t = await stuck('amount');
    for (const { intent } of [s, t]) Object.assign(intent, { setup_future_usage: 'off_session', payment_method: 'pm_3155' });
    await s.report(); await t.report();
    vi.spyOn(s.f.provider, 'readPaymentObject').mockRejectedValue(new Error('Stripe is down'));
    expect((await s.settle('record')).invoice).toMatchObject({ status: 'paid' });
    await t.settle('release');
    for (const { f } of [s, t]) expect((await f.read()).methods).toHaveLength(1);
  });

  it('is not sent to staff when the payment matches', async () => {
    const s = await stuck('none'); await s.report();
    expect(await s.invoice()).toMatchObject({ status: 'paid' });
    expect(await s.review()).toBeUndefined();
    await expect(s.f.service.settleCheckout(s.f.context, s.bill.id, {})).rejects.toMatchObject(refused('checkout_not_in_review'));
  });

  it('settles two staff members’ opposite choices once', async () => {
    const s = await stuck('amount'); await s.report();
    const settled = await Promise.allSettled([s.settle('record'), s.settle('release')]);
    expect(settled.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const { payments } = await s.f.read(), { resolvedCode } = (await s.review())!;
    expect(payments).toHaveLength(resolvedCode === 'recorded' ? 1 : 0);
    expect((await s.invoice()).status).toBe(resolvedCode === 'recorded' ? 'paid' : 'open');
  });
});

describe('an invoice whose completed Checkout waits for staff', () => {
  it.each<[string, (s: Stuck) => Promise<unknown>]>([
    ['a charge', s => s.f.service.charge(s.f.context, s.bill.id)],
    ['a void', s => s.f.service.voidInvoice(s.f.context, s.bill.id, { reason: 'Billed twice' })],
    ['a cash payment', s => s.cash()],
    ['a pay link', s => s.f.payLink(s.bill.id)],
  ])('refuses %s with the reason, and takes it once staff let go', async (_name, act) => {
    const s = await stuck('amount'); await s.report();
    const before = await s.books(), create = vi.spyOn(s.f.provider, 'createCharge');
    await expect(act(s)).rejects.toMatchObject(refused('checkout_review'));
    expect(create).not.toHaveBeenCalled();
    // A pay link itself may be made, with its audit; nothing else changed.
    const after = await s.books();
    expect({ ...after, links: [], audits: [] }).toEqual({ ...before, links: [], audits: [] });
    await s.settle('release');
    // The next page's idempotency key comes from its time.
    s.f.clock.advance(1000);
    await act(s);
  });

  it('is skipped by the charge runner, then collected on its next retry day', async () => {
    const f = await workflowFixture(db, { card: 'pm_0341' }); await f.runJob('billing.runner.daily');
    const bill = (await f.read()).invoices[0]!, pay = await f.payLink(bill.id), intent = f.transport.completeCheckout(pay.session.id);
    intent.amount = 9000;
    await f.deliver('checkout.session.completed', pay.session.id); await f.drain();
    await f.setCard('pm_4242');
    f.clock.set('2028-03-04T17:00:00Z'); await f.drain();
    expect((await f.read()).attempts).toHaveLength(1);
    expect(await f.runner.charge(f.gymId, bill.id, { mode: 'retry' })).toEqual({ status: 'skipped', reason: 'checkout_review' });
    await f.service.settleCheckout(f.context, bill.id, { confirm: { paymentIntentId: String(intent.id), action: 'release' } });
    f.clock.set('2028-03-08T17:00:00Z'); await f.drain();
    expect((await f.read()).invoices.find(row => row.id === bill.id)!.status).toBe('paid');
    expect((await f.read()).payments).toMatchObject([{ amountCents: 10000, method: 'card' }]);
  });

  it('tells the returning payer that the gym is checking the payment', async () => {
    const s = await stuck('amount'), { f, pay } = s;
    expect(await f.checkout.waiting(f.gymId, pay.link.id)).toBe(false);
    // Back from Stripe before any event: opening the link again asks Stripe, and finds the payment.
    await expect(f.checkout.start(f.gymId, pay.link.id)).rejects.toMatchObject(refused('checkout_review'));
    expect(await f.checkout.waiting(f.gymId, pay.link.id)).toBe(true);
    await expect(f.checkout.complete(f.gymId, pay.link.id, pay.session.id)).rejects.toMatchObject(refused('checkout_review'));
    await s.report();
    expect(s.notices()).toHaveLength(1);
    await s.settle('release');
    expect(await f.checkout.waiting(f.gymId, pay.link.id)).toBe(false);
  });

  it('left stuck by an earlier release reaches staff when its event is retried', async () => {
    // That release kept the completed session on the invoice and stored nothing else.
    const s = await stuck('currency');
    expect(await s.invoice()).toMatchObject({ checkoutSessionId: s.pay.session.id });
    expect(await s.review()).toBeUndefined();
    await s.report();
    expect(await s.review()).toMatchObject({ mismatch: 'currency', resolvedAt: null });
  });

  it.each<[string, (s: Stuck) => Promise<unknown>]>([
    ['charge', s => s.f.service.charge(s.f.context, s.bill.id)],
    ['void', s => s.f.service.voidInvoice(s.f.context, s.bill.id, { reason: 'Billed twice' })],
    ['cash payment', s => s.cash()],
  ])('left stuck by an earlier release reaches staff when a %s reads its session again', async (_name, act) => {
    const s = await stuck('invoice');
    await expect(act(s)).rejects.toMatchObject(refused('checkout_review'));
    expect(await s.review()).toMatchObject({ mismatch: 'invoice', resolvedAt: null });
    await s.f.drain();
    expect(s.notices()).toHaveLength(1);
    const event = await s.report();
    expect(s.notices()).toHaveLength(1);
    await s.settle('release');
    await replays(s, event);
  });
});

describe('a completed Checkout Stripe has not finished', () => {
  it('waits for the payment, which is then recorded without staff', async () => {
    const s = await stuck('none'), { f, bill } = s;
    s.intent.status = 'requires_action'; s.session.payment_status = 'unpaid';
    await s.report();
    expect(await s.review()).toMatchObject({ mismatch: 'unresolved', resolvedAt: null });
    expect((await f.service.settleCheckout(f.context, bill.id, {})).payment).toMatchObject({ status: 'open', canRecord: false, canRelease: false });
    for (const action of ['record', 'release'] as const) await expect(s.settle(action)).rejects.toMatchObject(refused('checkout_unfinished'));
    s.intent.status = 'succeeded'; s.session.payment_status = 'paid';
    await f.deliver('payment_intent.succeeded', s.intentId); await f.drain();
    expect(await s.invoice()).toMatchObject({ status: 'paid' });
    expect(await s.review()).toMatchObject({ resolvedCode: 'matched' });
    expect((await f.read()).payments).toHaveLength(1);
  });

  it('is recorded with the dispute that is the first report of it once it succeeded', async () => {
    const s = await stuck('none'), { f } = s;
    s.intent.status = 'requires_action'; s.session.payment_status = 'unpaid';
    await s.report();
    s.intent.status = 'succeeded'; s.session.payment_status = 'paid';
    await s.dispute('needs_response');
    expect(await s.invoice()).toMatchObject({ status: 'paid', disputeId: 'dp_stuck', disputeStatus: 'open' });
    expect(await s.review()).toMatchObject({ resolvedCode: 'matched', disputeId: null });
    expect((await f.read()).payments).toHaveLength(1);
  });

  it.each([true, false])('is settled once a debit for another amount succeeds, and needs no staff once it fails (fails: %s)', async fails => {
    const s = await stuck('none'), { f, bill } = s;
    Object.assign(s.intent, { amount: 9000, status: 'processing' }); s.session.payment_status = 'unpaid';
    const event = await s.report();
    expect(await s.review()).toMatchObject({ mismatch: 'amount', resolvedAt: null });
    expect(await s.invoice()).toMatchObject({ status: 'open' });
    await expect(s.settle('release')).rejects.toMatchObject(refused('checkout_unfinished'));
    if (fails) Object.assign(s.intent, { status: 'requires_payment_method', last_payment_error: { code: 'insufficient_funds' } });
    else { s.intent.status = 'succeeded'; s.session.payment_status = 'paid'; }
    await f.deliver(fails ? 'payment_intent.payment_failed' : 'payment_intent.succeeded', s.intentId); await f.drain();
    expect((await f.read()).payments).toEqual([]);
    if (fails) {
      expect(await s.review()).toMatchObject({ resolvedCode: 'failed' });
      expect(await s.invoice()).toMatchObject({ status: 'open', checkoutSessionId: null });
      const before = await s.books();
      await f.inbox.replay(f.gymId, event); await f.drain();
      expect(await s.books()).toEqual(before);
      await s.cash();
    } else await s.settle('record');
    expect((await f.service.getInvoice(f.gymId, bill.id)).invoice.status).toBe('paid');
    expect(s.notices()).toHaveLength(1);
  });
});

describe('settling without a clear answer from Stripe', () => {
  it.each([
    ['during an outage', Object.assign(new Error('down'), { type: 'StripeConnectionError' }), refused('payments_unavailable', 'unavailable')],
    ['when Stripe refuses the key', Object.assign(new Error('bad key'), { type: 'StripeAuthenticationError', statusCode: 401 }), refused('checkout_unreadable')],
  ])('changes nothing %s', async (_name, error, expected) => {
    const s = await stuck('amount'); await s.report();
    const before = await s.books();
    for (const action of ['record', 'release'] as const) {
      vi.spyOn(s.f.provider, 'findCharge').mockRejectedValueOnce(error);
      await expect(s.settle(action)).rejects.toMatchObject(expected);
    }
    expect(await s.books()).toEqual(before);
  });

  it('can only be let go of without a Stripe key', async () => {
    const s = await stuck('amount'); await s.report();
    const service = createPaymentService({ ...s.f.common, transitions: s.f.billing.transitions, paymentsFor: async () => null });
    expect((await service.settleCheckout(s.f.context, s.bill.id, {})).payment)
      .toMatchObject({ status: 'unknown', ...reported.amount, canRecord: false, canRelease: true });
    await expect(s.settle('record', service)).rejects.toMatchObject(refused('checkout_not_paid'));
    await s.settle('release', service);
    expect(await s.invoice()).toMatchObject({ status: 'open', checkoutSessionId: null });
  });

  it('refuses a confirm that names another payment than the one waiting', async () => {
    const s = await stuck('amount'); await s.report();
    await expect(s.f.service.settleCheckout(s.f.context, s.bill.id, { confirm: { paymentIntentId: 'pi_other', action: 'release' } }))
      .rejects.toMatchObject(refused('checkout_review_changed'));
  });
});

describe('refunds of a payment that did not match', () => {
  it('keeps one refunded in Stripe from paying the invoice', async () => {
    const s = await stuck('amount'), { f } = s; await s.report();
    s.refund('re_before', 9000);
    await f.deliver('charge.refunded', s.intentId); await f.drain();
    expect(await s.review()).toMatchObject({ resolvedAt: null, refundReportedAt: f.clock.now() });
    expect((await f.service.settleCheckout(f.context, s.bill.id, {})).payment).toMatchObject({ refunded: true, canRecord: false, canRelease: true });
    await expect(s.settle('record')).rejects.toMatchObject(refused('checkout_refunded'));
    await s.settle('release');
    expect((await f.read()).refunds).toEqual([]);
  });

  it('refunds no more than Stripe took of a class pack, which then is refunded in full and takes its credits back', async () => {
    const s = await stuck('amount'), { f, bill } = s, pack = await f.factory('classPacks', f.gymId);
    await f.factory('classPackSales', f.gymId, { invoiceId: bill.id, householdId: f.home.id, memberId: f.member.id, packId: pack.id });
    const credits = async () => (await db.forGym(f.gymId, tx => tx.select().from(classCreditEntries))).map(({ kind, credits }) => ({ kind, credits }));
    await s.report(); await s.settle('record'); await f.drain();
    expect(await credits()).toEqual([{ kind: 'grant', credits: 10 }]);
    const { payments: [payment] } = await f.service.getInvoice(f.gymId, bill.id);
    expect(payment).toMatchObject({ amountCents: 10000, notChargedCents: 1000 });
    await expect(f.service.refund(f.context, payment!.id, { amountCents: 10000, ...refundReason })).rejects.toMatchObject(refused('refund_not_charged'));
    await f.service.refund(f.context, payment!.id, { amountCents: 4000, ...refundReason }); await f.drain();
    expect(await s.invoice()).toMatchObject({ status: 'partially_refunded' });
    expect(await credits()).toHaveLength(1);
    await f.service.refund(f.context, payment!.id, { amountCents: 5000, ...refundReason }); await f.drain();
    expect(Object.values(await s.refunded()).sort()).toEqual([4000, 5000]);
    expect(await s.invoice()).toMatchObject({ status: 'refunded' });
    expect(await credits()).toEqual([{ kind: 'grant', credits: 10 }, { kind: 'reverse', credits: -10 }]);
  });

  it('records a dashboard refund up to the invoice’s amount when Stripe took more', async () => {
    const s = await stuck('none'), { f } = s;
    s.intent.amount = 12000;
    await s.report(); await s.settle('record'); await f.drain();
    s.refund('re_dashboard', 12000);
    await f.deliver('refund.updated', 're_dashboard'); await f.drain();
    expect((await f.read()).refunds).toMatchObject([{ processorId: 're_dashboard', amountCents: 10000, status: 'succeeded' }]);
    expect(await s.invoice()).toMatchObject({ status: 'refunded' });
    const before = await s.books();
    await f.deliver('charge.refunded', s.intentId); await f.drain();
    expect(await s.books()).toEqual(before);
  });

  it('leaves the refund of another currency to Stripe', async () => {
    const s = await stuck('currency'), { f, bill } = s; await s.report(); await s.settle('record'); await f.drain();
    const { payments: [payment] } = await f.service.getInvoice(f.gymId, bill.id);
    expect(payment).toMatchObject({ amountCents: 10000, currency: 'USD', refundInStripeOnly: true });
    await expect(f.service.refund(f.context, payment!.id, { amountCents: 1000, ...refundReason })).rejects.toMatchObject(refused('refund_in_stripe_only'));
    // Refunded counts only once Stripe's succeeded refunds return all it took, and no longer when one of them fails.
    s.refund('re_part', 4000);
    await f.deliver('charge.refunded', s.intentId); await f.deliver('refund.updated', 're_part'); await f.drain();
    expect(await s.review()).toMatchObject({ resolvedCode: 'recorded', refundReportedAt: null });
    s.refund('re_rest', 5200);
    await f.deliver('charge.refunded', s.intentId); await f.deliver('refund.updated', 're_rest'); await f.drain();
    expect(await s.review()).toMatchObject({ resolvedCode: 'recorded', refundReportedAt: f.clock.now() });
    expect(await s.audits('billing.checkout.refused_refunded')).toHaveLength(1);
    f.transport.objects.get('re_rest')!.status = 'failed';
    await f.deliver('refund.failed', 're_rest'); await f.drain();
    expect(await s.review()).toMatchObject({ resolvedCode: 'recorded', refundReportedAt: null });
    expect((await f.read()).refunds).toEqual([]);
    expect(await s.invoice()).toMatchObject({ status: 'paid' });
  });

  it('tells staff once when a refund they recorded by hand fails, but not of one that failed before they recorded the payment', async () => {
    const s = await stuck('currency'), { f, bill } = s; await s.report();
    await s.returns('re_old', 9200, 'failed');
    await s.settle('record'); await f.drain();
    // The invoice paid for a private lesson, now cancelled: staff refund it in Stripe and record that.
    const profile = await f.factory('staffProfiles', f.gymId), instructor = await f.factory('privateInstructors', f.gymId, { staffProfileId: profile.id });
    const type = await f.factory('privateLessonTypes', f.gymId);
    await f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, instructorId: instructor.id, lessonTypeId: type.id,
      payment: 'invoice', invoiceId: bill.id, status: 'cancelled', cancelledAt: f.clock.now(), cancelledByKind: 'gym', cancelReturned: true });
    s.refund('re_lesson', 9200);
    await f.service.recordStripeRefund(f.context, bill.id, { amountCents: 10000, currency: 'USD' });
    const told = () => f.email.messages.filter(message => /refund/i.test(message.subject) && message.subject.includes(String(bill.number)));
    await s.returns('re_old', 9200, 'failed');
    await s.returns('re_lesson', 9200);
    expect(await s.invoice()).toMatchObject({ status: 'refunded' });
    expect(told()).toEqual([]);
    await s.returns('re_lesson', 9200, 'failed');
    expect(await s.invoice()).toMatchObject({ status: 'paid' });
    expect((await f.service.getInvoice(f.gymId, bill.id)).stripeRefundLeftCents).toBe(10000);
    expect(told()).toMatchObject([{ to: 'owner@example.invalid', text: expect.stringContaining('$100.00') }]);
    const before = await s.books();
    await f.deliver('charge.refunded', s.intentId); await s.returns('re_lesson', 9200, 'failed'); await s.returns('re_old', 9200, 'failed');
    expect(await s.books()).toEqual(before);
  });

  it('forgets a refund that failed before staff recorded the payment', async () => {
    const s = await stuck('currency'), { f } = s; await s.report();
    s.refund('re_failed', 9200); f.transport.objects.get('re_failed')!.status = 'failed';
    await f.deliver('refund.failed', 're_failed'); await f.drain();
    expect(await s.review()).toMatchObject({ resolvedAt: null, refundReportedAt: f.clock.now() });
    await s.settle('record');
    expect(await s.review()).toMatchObject({ resolvedCode: 'recorded', refundReportedAt: null });
  });
});

async function overpaid(record = true) {
  const s = await stuck('none');
  s.intent.amount = 15000;
  await s.report();
  if (record) { await s.settle('record'); await s.f.drain(); }
  return s;
}
const recordedDisputes = (s: Stuck) => db.forGym(s.f.gymId, tx => tx.select().from(invoiceDisputeRecords));

describe('refunds made in Stripe of a payment it took 150.00 for, recorded for the invoice’s 100.00', () => {
  it('count only once they give back more than the extra 50.00', async () => {
    const s = await overpaid(), { f } = s;
    await s.returns('re_excess', 5000);
    expect((await f.read()).refunds).toEqual([]);
    expect(await s.invoice()).toMatchObject({ status: 'paid' });
    await s.returns('re_more', 3000);
    expect(await s.refunded()).toEqual({ re_more: 3000 });
    expect(await s.invoice()).toMatchObject({ status: 'partially_refunded' });
    await s.returns('re_rest', 7000);
    expect(await s.refunded()).toEqual({ re_more: 3000, re_rest: 7000 });
    expect(await s.invoice()).toMatchObject({ status: 'refunded' });
    const before = await s.books();
    await f.deliver('charge.refunded', s.intentId);
    for (const id of ['re_excess', 're_more', 're_rest']) await f.deliver('refund.updated', id);
    await f.drain();
    expect(await s.books()).toEqual(before);
  });

  it.each([['one by one', false], ['both made before the first report', true]])('in two parts refund the invoice in full, %s', async (_name, together) => {
    const s = await overpaid();
    if (together) { s.refund('re_a', 6000); s.refund('re_b', 9000); }
    await s.returns('re_a', 6000); await s.returns('re_b', 9000);
    expect(await s.refunded()).toEqual(together ? { re_a: 6000, re_b: 4000 } : { re_a: 1000, re_b: 9000 });
    expect(await s.invoice()).toMatchObject({ status: 'refunded' });
  });

  it.each([[6000, 5000], [5000, 4000]])('count right after the first of two fails (%i, then %i)', async (first, second) => {
    const s = await overpaid(), { f, bill } = s;
    const failures = () => f.email.messages.filter(message => /refund/i.test(message.subject) && message.subject.includes(String(bill.number))).length;
    await s.returns('re_first', first); await s.returns('re_second', second);
    expect(Object.values(await s.refunded()).reduce((sum, cents) => sum + cents, 0)).toBe(first + second - 5000);
    // The second one alone is within the extra 50.00, so the invoice is paid in full again.
    await s.returns('re_first', first, 'failed');
    expect(await s.refunded()).toEqual({});
    expect(await s.invoice()).toMatchObject({ status: 'paid' });
    expect(failures()).toBe(1);
    const before = await s.books();
    await f.deliver('charge.refunded', s.intentId); await f.deliver('refund.updated', 're_second'); await f.deliver('refund.failed', 're_first'); await f.drain();
    expect(await s.books()).toEqual(before);
    await s.returns('re_again', 10000);
    expect(await s.refunded()).toEqual({ re_again: second + 5000 });
    // Failing too, the second one takes back what only it covered.
    await s.returns('re_second', second, 'failed');
    expect(await s.refunded()).toEqual({ re_again: 5000 });
    expect(await s.invoice()).toMatchObject({ status: 'partially_refunded' });
    expect(failures()).toBe(2);
  });

  it('count beside one the app sent, which is all the invoice’s', async () => {
    const s = await overpaid(), { f, bill } = s, { payments: [payment] } = await f.service.getInvoice(f.gymId, bill.id);
    await f.service.refund(f.context, payment!.id, { amountCents: 4000, ...refundReason }); await f.drain();
    expect(await s.invoice()).toMatchObject({ status: 'partially_refunded' });
    await s.returns('re_dashboard', 11000);
    expect(await s.refunded()).toMatchObject({ re_dashboard: 6000 });
    expect(Object.values(await s.refunded()).sort()).toEqual([4000, 6000]);
    expect(await s.invoice()).toMatchObject({ status: 'refunded' });
  });

  it('let staff record the payment after giving back the extra 50.00, and not after more', async () => {
    const s = await overpaid(false), { f, bill } = s;
    await s.returns('re_before', 5000);
    expect((await f.service.settleCheckout(f.context, bill.id, {})).payment).toMatchObject({ refunded: false, canRecord: true });
    s.refund('re_more', 1);
    expect((await f.service.settleCheckout(f.context, bill.id, {})).payment).toMatchObject({ refunded: true, canRecord: false });
    await expect(s.settle('record')).rejects.toMatchObject(refused('checkout_refunded'));
    f.transport.objects.get('re_more')!.status = 'failed';
    await s.settle('record'); await f.drain();
    expect((await f.read()).refunds).toEqual([]);
    expect(await s.invoice()).toMatchObject({ status: 'paid' });
    await s.returns('re_after', 2000);
    expect(await s.refunded()).toEqual({ re_after: 2000 });
  });
});

describe('lost disputes of a payment Stripe took 150.00 for, recorded for the invoice’s 100.00', () => {
  const excessRefunds = async (s: Stuck) => (await s.review())!.excessRefunds;

  it.each([['less than the extra 50.00', 3000, 0], ['all of it', 5000, 0], ['more than it', 12000, 7000], ['everything', 15000, 10000],
    ['99% of everything, which counts as all', 14900, 10000]])('over %s take only the invoice’s part out of the books', async (_name, amount, taken) => {
    const s = await overpaid(), { f, bill } = s;
    await s.dispute('lost', 'dp_stuck', amount);
    expect(await s.invoice()).toMatchObject({ status: 'paid', disputeStatus: 'lost', reversedCents: taken });
    // The record keeps what the dispute is really over.
    expect(await recordedDisputes(s)).toMatchObject([{ disputedAmountCents: amount, reversedAmountCents: taken }]);
    const detail = await f.service.getInvoice(f.gymId, bill.id);
    expect(detail.payments[0]!.lostToDisputeCents ?? 0).toBe(taken);
    expect(detail.collectAgain?.leftCents ?? 0).toBe(taken);
    expect(s.lostNotices()).toHaveLength(taken ? 1 : 0);
    const before = await s.books();
    await s.dispute('lost', 'dp_stuck', amount);
    expect(await s.books()).toEqual(before);
    // The app can still send back all that is left of the invoice's amount.
    if (taken < 10000) await f.service.refund(f.context, detail.payments[0]!.id, { amountCents: 10000 - taken, ...refundReason });
    else await expect(f.service.refund(f.context, detail.payments[0]!.id, { amountCents: 100, ...refundReason })).rejects.toMatchObject(refused('refund_lost_to_dispute'));
    expect(await s.invoice()).toMatchObject({ reversedCents: taken });
  });

  it.each([['before', true], ['after', false]])('take what a refund within the extra 50.00 left of it, reported %s the loss', async (_when, first) => {
    const s = await overpaid();
    if (first) await s.returns('re_excess', 3000);
    await s.dispute('lost', 'dp_stuck', 12000);
    expect(await s.invoice()).toMatchObject({ reversedCents: first ? 10000 : 7000 });
    if (!first) await s.returns('re_excess', 3000);
    // Stripe gave back 150.00 in all: the extra 50.00 and the invoice's 100.00. The refund itself records nothing.
    expect(await s.invoice()).toMatchObject({ status: 'paid', reversedCents: 10000 });
    expect(await s.refunded()).toEqual({});
    expect(await excessRefunds(s)).toEqual([{ id: 're_excess', amountCents: 3000 }]);
    const before = await s.books();
    await s.returns('re_excess', 3000); await s.dispute('lost', 'dp_stuck', 12000);
    expect(await s.books()).toEqual(before);
    // It fails, so the dispute took that part of the extra 50.00 after all.
    await s.returns('re_excess', 3000, 'failed');
    expect(await s.invoice()).toMatchObject({ status: 'paid', reversedCents: 7000 });
    expect(await excessRefunds(s)).toBeNull();
  });

  it.each([['before', true], ['after', false]])('count beside a refund of more than the extra 50.00, reported %s the loss', async (_when, first) => {
    const s = await overpaid();
    if (first) await s.returns('re_more', 8000);
    await s.dispute('lost', 'dp_stuck', 4000);
    expect(await s.invoice()).toMatchObject({ reversedCents: first ? 4000 : 0 });
    if (!first) await s.returns('re_more', 8000);
    // 120.00 went back in all, so 70.00 of the invoice's: 30.00 refunded and 40.00 lost.
    expect(await s.refunded()).toEqual({ re_more: 3000 });
    expect(await s.invoice()).toMatchObject({ status: 'partially_refunded', reversedCents: 4000 });
  });

  it.each([['before', true], ['after', false]])('take the invoice’s part when the extra 50.00 went back before staff recorded the payment, lost %s that', async (_when, first) => {
    const s = await overpaid(false);
    await s.returns('re_before', 5000);
    if (first) await s.dispute('lost', 'dp_stuck', 4000);
    await s.settle('record'); await s.f.drain();
    expect(await excessRefunds(s)).toEqual([{ id: 're_before', amountCents: 5000 }]);
    if (!first) await s.dispute('lost', 'dp_stuck', 4000);
    expect(await s.invoice()).toMatchObject({ status: 'paid', reversedCents: 4000 });
    expect(s.lostNotices()).toHaveLength(1);
  });

  it('share the extra 50.00 between them once', async () => {
    const s = await overpaid();
    await s.dispute('lost', 'dp_first', 3000);
    expect(await s.reversals()).toEqual({ dp_first: 0 });
    s.f.clock.advance(60_000);
    await s.dispute('lost', 'dp_second', 4000);
    expect(await s.reversals()).toEqual({ dp_first: 0, dp_second: 2000 });
    s.f.clock.advance(60_000);
    await s.dispute('lost', 'dp_third', 8000);
    expect(await s.reversals()).toEqual({ dp_first: 0, dp_second: 2000, dp_third: 8000 });
    expect(await s.invoice()).toMatchObject({ status: 'paid', reversedCents: 10000 });
    expect(s.lostNotices()).toHaveLength(2);
  });

  it('never forget a refund the review keeps when a report’s list was read before it', async () => {
    const s = await overpaid(), { f } = s;
    await s.returns('re_excess', 3000);
    const [payment] = (await f.read()).payments, kept = await s.books();
    s.refund('re_stale', 1000);
    const read = await f.provider.readPaymentObject({ kind: 'refund', id: 're_stale' });
    if (read.status !== 'found' || read.value.kind !== 'refund') throw new Error('The refund was not found');
    vi.spyOn(f.provider, 'listRefunds').mockResolvedValueOnce([read.value.object]);
    const writer = createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: f.billing.transitions });
    await expect(writer.refund(f.gymId, payment!, read.value.object, f.provider)).rejects.toMatchObject({ code: 'conflict' });
    expect(await s.books()).toEqual(kept);
    await s.returns('re_stale', 1000);
    expect(await excessRefunds(s)).toEqual([{ id: 're_excess', amountCents: 3000 }, { id: 're_stale', amountCents: 1000 }]);
  });
});

describe('a dispute of a payment that did not match', () => {
  it.each(['needs_response', 'lost'] as const)('goes on the invoice when staff record it, however long after its event (%s)', async status => {
    const s = await stuck('amount'), { f, bill } = s; await s.report();
    await s.dispute('needs_response');
    // Its event is finished, so nothing retries it; the review keeps it, and staff are told once.
    expect((await f.read()).events.every(event => event.processedAt !== null && event.error === null)).toBe(true);
    expect(await s.review()).toMatchObject({ resolvedAt: null, disputeId: 'dp_stuck', disputeStatus: 'open' });
    expect(await s.invoice()).toMatchObject({ status: 'open', disputeId: null });
    expect(s.disputeNotices()).toHaveLength(1);
    expect(s.disputeNotices()[0]!.text).toContain(s.intentId);
    f.clock.advance(30 * 86_400_000);
    if (status === 'lost') await s.dispute('lost');
    await s.settle('record'); await f.drain();
    const expected = { status: 'paid', disputeId: 'dp_stuck', disputeStatus: status === 'lost' ? 'lost' : 'open' };
    expect(await s.invoice()).toMatchObject(expected);
    const [payment] = (await f.read()).payments;
    expect(await recordedDisputes(s)).toMatchObject([{ invoiceId: bill.id, disputeId: 'dp_stuck', paymentId: payment!.id, disputedAmountCents: 9000 }]);
    const before = await s.books();
    await s.dispute(status);
    expect(await s.books()).toEqual(before);
    // From here it is a dispute like any other; a final one stays as it is.
    await s.dispute('won');
    expect(await s.invoice()).toMatchObject({ ...expected, disputeStatus: status === 'lost' ? 'lost' : 'won' });
    expect(s.disputeNotices()).toHaveLength(1);
  });

  it('is kept beside another one, and both go on the invoice with what losing them took', async () => {
    const s = await stuck('amount'), { f } = s; await s.report();
    await s.dispute('needs_response', 'dp_first', 5000); await s.dispute('needs_response', 'dp_second', 6000);
    expect(await s.review()).toMatchObject({ disputeId: 'dp_first', disputeStatus: 'open', otherDisputes: [{ id: 'dp_second', status: 'open' }] });
    expect(s.disputeNotices()).toHaveLength(2);
    await s.dispute('lost', 'dp_first', 5000);
    // Losing the second one while staff record the payment makes them check again too.
    vi.spyOn(f.provider, 'listRefunds').mockImplementationOnce(async () => { await s.dispute('lost', 'dp_second', 6000); return []; });
    await expect(s.settle('record')).rejects.toMatchObject(refused('checkout_review_changed'));
    expect(await s.review()).toMatchObject({ disputeId: 'dp_first', disputeStatus: 'lost', otherDisputes: [{ id: 'dp_second', status: 'lost' }] });
    expect((await f.read()).events.every(event => event.processedAt !== null && event.error === null)).toBe(true);
    await s.settle('record'); await f.drain();
    // Stripe took 90.00 of the invoice's 100.00, so both together reverse no more than that.
    expect(await s.invoice()).toMatchObject({ status: 'paid', disputeId: 'dp_second', disputeStatus: 'lost', reversedCents: 9000 });
    expect(Object.values(await s.reversals()).sort()).toEqual([4000, 5000]);
    expect(s.disputeNotices()).toHaveLength(2); expect(s.lostNotices()).toHaveLength(2);
    const before = await s.books();
    await s.dispute('needs_response', 'dp_second', 6000); await s.dispute('lost', 'dp_second', 6000); await s.dispute('lost', 'dp_first', 5000);
    expect(await s.books()).toEqual(before);
  });

  it('takes nothing once lost while Stripe has refunded all of a payment in another currency', async () => {
    const s = await stuck('currency'); await s.report(); await s.settle('record'); await s.f.drain();
    await s.returns('re_full', 9200);
    await s.dispute('lost');
    expect(await s.invoice()).toMatchObject({ status: 'paid', disputeStatus: 'lost', reversedCents: 0 });
    expect(s.lostNotices()).toEqual([]);
    // That refund fails, so the dispute took the whole payment after all.
    await s.returns('re_full', 9200, 'failed');
    expect(await s.invoice()).toMatchObject({ status: 'paid', reversedCents: 10000 });
    expect(await s.reversals()).toEqual({ dp_stuck: 10000 });
    // Its refunds record nothing on the invoice, so the hourly sweep sends the notice.
    await s.f.runJob('billing.transitions.publish');
    expect(s.lostNotices()).toHaveLength(1);
    await s.returns('re_again', 9200);
    expect(await s.invoice()).toMatchObject({ status: 'paid', reversedCents: 0 });
    expect(s.lostNotices()).toHaveLength(1);
  });

  it('that arrives while staff record it makes them check again', async () => {
    const s = await stuck('amount'); await s.report();
    vi.spyOn(s.f.provider, 'listRefunds').mockImplementationOnce(async () => { await s.dispute('needs_response'); return []; });
    await expect(s.settle('record')).rejects.toMatchObject(refused('checkout_review_changed'));
    expect((await s.f.read()).payments).toEqual([]);
    await s.settle('record');
    expect(await s.invoice()).toMatchObject({ status: 'paid', disputeId: 'dp_stuck' });
  });

  it('is never recorded without Stripe’s answer about it, but the payment can be let go of', async () => {
    const s = await stuck('amount'); await s.report(); await s.dispute('needs_response');
    s.f.transport.objects.delete('dp_stuck');
    await expect(s.settle('record')).rejects.toMatchObject(refused('payments_unavailable', 'unavailable'));
    await s.settle('release');
    expect(await s.review()).toMatchObject({ resolvedCode: 'released' });
  });

  it.each([true, false])('never reaches the invoice once staff let go, who are still told of it (reported first: %s)', async first => {
    const s = await stuck('amount'), { f } = s; await s.report();
    if (first) await s.dispute('needs_response');
    await s.settle('release');
    if (!first) await s.dispute('needs_response');
    expect(s.disputeNotices()).toHaveLength(1);
    await s.dispute('needs_response'); await s.dispute('lost');
    expect(await s.review()).toMatchObject({ resolvedCode: 'released', disputeId: 'dp_stuck', disputeStatus: 'lost' });
    expect(await s.invoice()).toMatchObject({ status: 'open', disputeId: null });
    expect(await recordedDisputes(s)).toEqual([]);
    expect((await f.read()).payments).toEqual([]);
    expect(s.disputeNotices()).toHaveLength(1);
  });
});

describe('a payment recorded on the invoice it names before its page’s own report', () => {
  it.each(['before', 'after'])('keeps its refunds and disputes there %s staff let go of the page', async when => {
    const s = await stuck('invoice'), { f, other } = s;
    await f.deliver('payment_intent.succeeded', s.intentId); await f.drain();
    expect((await f.read()).payments).toMatchObject([{ invoiceId: other.id, paymentIntentId: s.intentId }]);
    await s.report();
    expect(await s.review()).toMatchObject({ invoiceId: s.bill.id, mismatch: 'invoice', resolvedAt: null });
    await expect(s.settle('record')).rejects.toMatchObject(refused('checkout_recorded_elsewhere'));
    if (when === 'after') await s.settle('release');
    await s.returns('re_named', 4000);
    expect(await s.refunded()).toEqual({ re_named: 4000 });
    await s.dispute('needs_response');
    expect(await s.invoice(other.id)).toMatchObject({ status: 'partially_refunded', disputeId: 'dp_stuck', disputeStatus: 'open' });
    expect(await s.invoice()).toMatchObject({ status: 'open', disputeId: null });
    expect(await s.review()).toMatchObject({ refundReportedAt: null, disputeId: null });
    await s.returns('re_named', 4000, 'failed');
    expect(await s.refunded()).toEqual({});
    expect(await s.invoice(other.id)).toMatchObject({ status: 'paid' });
    expect(s.disputeNotices()).toEqual([]);
  });
});

describe('a payment page a disconnect left open, paid after a reconnect', () => {
  /** The invoice dropped its first page, as a disconnect does, and stores a second one. The payer completes the first. */
  async function twoPages(amount?: number) {
    const f = await workflowFixture(db, { empty: true });
    const bill = await f.service.createOneOff(f.context, { source: 'custom', householdId: f.home.id, dueOn: '2028-03-01',
      description: 'Private lesson', amountCents: 10000, currency: 'USD' });
    const first = await f.payLink(bill.id);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: null, checkoutExpiresAt: null }).where(eq(invoices.id, bill.id)));
    f.clock.advance(60_000);
    const second = await f.payLink(bill.id), intent = f.transport.completeCheckout(first.session.id);
    expect(second.session.id).not.toBe(first.session.id);
    if (amount) intent.amount = amount;
    const invoice = async () => (await f.read()).invoices.find(row => row.id === bill.id)!;
    return { f, bill, first, second, intentId: String(intent.id), invoice };
  }
  it('is recorded, and the second page is closed', async () => {
    const { f, first, second, invoice } = await twoPages();
    await f.deliver('checkout.session.completed', first.session.id); await f.drain();
    expect(await invoice()).toMatchObject({ status: 'paid' });
    expect((await f.read()).payments).toHaveLength(1);
    expect(f.transport.objects.get(second.session.id)!.status).toBe('expired');
    expect(await f.checkout.complete(f.gymId, first.link.id, first.session.id)).toBe(true);
  });
  it('saves its card and completes its link although the second page can’t be closed yet, which is tried again', async () => {
    const { f, first, second, intentId, invoice } = await twoPages();
    Object.assign(f.transport.objects.get(intentId)!, { setup_future_usage: 'off_session', payment_method: 'pm_3155' });
    const expire = vi.spyOn(f.provider, 'expireCheckout').mockResolvedValue({ status: 'uncertain' });
    const event = await f.deliver('checkout.session.completed', first.session.id);
    while (await f.queue.runNext());
    const stored = async () => (await f.read()).events.find(row => row.eventId === event)!;
    const done = async () => {
      const state = await f.read();
      return { cards: state.methods.map(row => row.processorId).sort(), link: state.links.find(row => row.id === first.link.id)!.usedAt, payments: state.payments.length };
    };
    expect((await stored()).processedAt).toBeNull();
    expect((await stored()).error).toBe('handler_failed');
    expect(await invoice()).toMatchObject({ status: 'paid' });
    const before = await done();
    expect(before).toEqual({ cards: ['pm_3155', 'pm_4242'], link: expect.any(Date), payments: 1 });
    expect(f.transport.objects.get(second.session.id)!.status).toBe('open');
    expire.mockRestore();
    f.clock.advance(3_600_000);
    while (await f.queue.runNext());
    expect((await stored()).processedAt).not.toBeNull();
    expect(f.transport.objects.get(second.session.id)!.status).toBe('expired');
    expect(await done()).toEqual(before);
  });
  it('waits for staff when it doesn’t match, and the second page is closed', async () => {
    const { f, bill, first, second, intentId, invoice } = await twoPages(9000);
    await f.deliver('checkout.session.completed', first.session.id); await f.drain();
    expect(f.transport.objects.get(second.session.id)!.status).toBe('expired');
    expect((await f.service.getInvoice(f.gymId, bill.id)).checkoutReview).toMatchObject({ paymentIntentId: intentId, mismatch: 'amount' });
    await expect(f.service.charge(f.context, bill.id)).rejects.toMatchObject(refused('checkout_review'));
    await f.service.settleCheckout(f.context, bill.id, { confirm: { paymentIntentId: intentId, action: 'record' } });
    expect(await invoice()).toMatchObject({ status: 'paid' });
    expect((await f.read()).payments).toHaveLength(1);
  });
});

describe('settle-checkout route', () => {
  const staff = (s: Stuck, role: StaffRole): Principal => ({ kind: 'staff', gymId: s.f.gymId, userId: s.f.user.id, roles: [role] });
  const post = (s: Stuck, principal: Principal, invoiceId = s.bill.id, body: unknown = { confirm: { paymentIntentId: s.intentId, action: 'release' } }) =>
    createApp({ clock: s.f.clock, origin, authorize, contributions: { routes: createPaymentRoutes(s.f.service) },
      resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: s.f.gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
      session: async (c, next) => { c.set('context', { ...c.get('context'), principal }); await next(); },
    }).request(`${origin}/api/billing/invoices/${invoiceId}/settle-checkout`,
      { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });

  it.each(staffRoles)('lets only owners and admins check and settle (%s)', async role => {
    const s = await stuck('amount'); await s.report();
    const allowed = role === 'owner' || role === 'admin', check = await post(s, staff(s, role), s.bill.id, {});
    expect(check.status, await check.clone().text()).toBe(allowed ? 200 : 403);
    if (allowed) expect(await check.json()).toMatchObject({ data: { invoice: null, payment: { paymentIntentId: s.intentId, canRecord: true } } });
    expect((await post(s, staff(s, role))).status).toBe(allowed ? 200 : 403);
    expect(await s.review()).toMatchObject({ resolvedCode: allowed ? 'released' : null });
  });

  it('denies anonymous, kiosk, member and signed-link principals', async () => {
    const s = await stuck('amount'), { f } = s; await s.report();
    const principals: Principal[] = [{ kind: 'anonymous' }, { kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() },
      { kind: 'member', userId: f.user.id, scope: { gymId: f.gymId, householdId: f.home.id, role: 'payer' } },
      { kind: 'signed_link', gymId: f.gymId, linkId: s.pay.link.id, householdId: f.home.id, link: { purpose: 'pay_invoice', invoiceId: s.bill.id } }];
    for (const principal of principals) expect((await post(s, principal)).status).toBe(principal.kind === 'anonymous' ? 401 : 403);
    expect(await s.review()).toMatchObject({ resolvedAt: null });
  });

  it("answers 404 for another gym's invoice and leaves it waiting", async () => {
    const own = await stuck('amount'), other = await stuck('amount'); await own.report(); await other.report();
    for (const body of [{}, { confirm: { paymentIntentId: other.intentId, action: 'release' } }])
      expect((await post(own, staff(own, 'owner'), other.bill.id, body)).status).toBe(404);
    expect(await other.review()).toMatchObject({ resolvedAt: null });
  });

  it('answers a refusal with its reason', async () => {
    const s = await stuck('none'), response = await post(s, staff(s, 'owner'), s.bill.id, {});
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { details: { reason: ['checkout_not_in_review'] } } });
  });
});
