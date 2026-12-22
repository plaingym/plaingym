// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { invoiceDisputeRecords, invoicePaymentIntents, invoices, members, payments as paymentRows, refunds as refundRows, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- Test-only: stores and clears the gym's Stripe settings directly.
import { gyms } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { stripeTestPaymentReference } from '@plaingym/shared/contracts';
import { FakePayments, type Dispute } from '../../infra/payments/index.js';
import { createBillingAlerts, sendAlertJob } from '../billing/alerts/index.js';
import { createDisputeRefundWriter } from '../billing/disputes-refunds.js';
import { recordedByHandReference } from '../billing/paid-by-hand.js';
import { recordStripeSave } from '../billing/stripe-writes.js';
import { readEffectWork } from '../billing/transitions/effects.test-helper.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { markRefundSending, markRefundSent } from '../billing/transitions/lapsed-refunds.js';
import { createBillingDashboardService } from '../dashboard/billing.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { recordStripeDisconnect } from '../settings/stripe-disconnected.js';
import { privateCancelNoticeJob, privateRefundJob, privateRefundOwedAction } from './cancel.js';
import { createPrivateCancelJobs } from './cancel.jobs.js';
import { cancelFixture, fixtureNow, hours, type CancelFixture } from './cancel.test-helper.js';

const db = useTestDatabase();
const settings = createGymSettingsAccessor({ scope: db.forGym });
const flat = (text: string) => text.replace(/\s+/g, ' ');
const later = (f: CancelFixture, ms = 60_000) => f.clock.set(new Date(f.clock.now().getTime() + ms));
const cancel = (f: CancelFixture, bookingId: string) =>
  f.cancellation.cancel({ gymId: f.gymId }, { bookingId, by: 'booker', actor: { kind: 'link' } });
const owed = async (f: CancelFixture) => (await createBillingDashboardService({ scope: db.forGym, settings })
  .get({ gymId: f.gymId, roles: ['owner'], clock: f.clock })).data.refundsOwed;
const owedList = async (f: CancelFixture) =>
  (await f.payments.listInvoices(f.gymId, { refundOwed: 'cash', limit: 100, offset: 0 })).data.map(invoice => invoice.id);
const cardPayment = async (f: CancelFixture, invoiceId: string) =>
  (await db.forGym(f.gymId, tx => tx.select().from(paymentRows).where(eq(paymentRows.invoiceId, invoiceId)))).find(row => row.method === 'card')!;
/** Marks the invoice's card payment as made in Stripe test mode, as a switch to a live key does. */
const markTest = async (f: CancelFixture, invoiceId: string) => {
  const { id } = await cardPayment(f, invoiceId);
  await db.forGym(f.gymId, tx => tx.update(paymentRows).set({ reference: stripeTestPaymentReference }).where(eq(paymentRows.id, id)));
};
/** Records what Stripe reports about a refund or dispute, as its webhook does. */
const writer = (f: CancelFixture) => createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: createInvoiceTransitions({ scope: db.forGym, clock: f.clock }) });
const alertsQueued = (f:CancelFixture) => f.jobs.jobs.filter(job => job.name === sendAlertJob);
const texts = (f: CancelFixture, to: string) => f.email.messages.filter(message => message.to === to).map(message => flat(message.text));
/** A staff refund the lost dispute leaves no room for, refused with its own reason for the dialog. */
const lostRefusal = { code: 'conflict', message: 'Refund exceeds what a lost dispute left of the payment', details: { reason: ['refund_lost_to_dispute'] } };

/** Stores what a Stripe save (`live`) or the owner's disconnect (null) leaves behind but its audit row, and gives or takes the provider. */
async function saveStripe(f: CancelFixture, mode: 'live' | null) {
  await db.forGym(f.gymId, async tx => {
    await tx.update(gyms).set({ stripeConfig: mode && 'stored' }).where(eq(gyms.id, f.gymId));
    const audit = { id: uuidv7(), occurredAt: f.clock.now() };
    await recordStripeSave(tx, f.gymId, { auditId: audit.id, before: mode ? null : 'live', after: mode });
    if (!mode) await recordStripeDisconnect(tx, f.gymId, audit);
  });
  f.stripe.connected = mode !== null;
}
/** Sends every queued staff alert twice, as a retry would, and returns the messages staff got. */
async function sendAlerts(f: CancelFixture) {
  const alerts = createBillingAlerts({ scope: db.forGym, clock: f.clock, jobs: f.jobs, settings,
    accounts: { staffLogins: async () => [{ userId: 'desk', email: 'desk@example.invalid' }] },
    prepare: async () => ({ email: f.email, origin: 'https://gym.example.com', gymName: 'Test Gym' }) });
  for (const job of alertsQueued(f)) for (let attempt = 1; attempt <= 2; attempt++)
    await alerts.send(job.payload, { jobId: job.id, gymId: f.gymId, timezone: 'UTC', attempt, clock: f.clock });
  return f.email.messages.filter(message => message.to === 'desk@example.invalid');
}
/** A gym that had connected Stripe, with a lesson paid $80 by card, or $50 by card and $30 in cash. */
async function paidLesson(mixed = false) {
  const f = await cancelFixture(db);
  await saveStripe(f,'live');
  const row = await f.invoiceBooking('paid'), invoiceId = row.invoiceId!;
  if (mixed) {
    await db.forGym(f.gymId, tx => tx.update(paymentRows).set({ amountCents: 5000 }).where(eq(paymentRows.invoiceId, invoiceId)));
    await f.factory('payments', f.gymId, { invoiceId, method: 'cash', amountCents: 3000, currency: 'USD', paidAt: fixtureNow });
  }
  return { f, row, invoiceId, refund: vi.spyOn(f.provider, 'refund') };
}
const counted = (invoiceId: string, amountCents: number) => ({ count: 1, totals: [{ amountCents, currency: 'USD' }],
  invoices: [{ invoiceId, number: expect.any(Number), amountCents, currency: 'USD' }], invoiceCount: 1 });

describe('a card-paid private lesson cancelled with Stripe disconnected', () => {
  it('is owed back by staff: audited, alerted and counted once, and never sent after a reconnect', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    await saveStripe(f,null);
    later(f);
    expect((await cancel(f, row.id)).outcome).toBe('refunded');
    await f.run(privateRefundJob, 2);
    expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
    expect(await f.read.audits(privateRefundOwedAction)).toMatchObject([{ targetId: row.id,
      after: { invoiceId, amountCents: 8000, currency: 'USD', stripeDisconnected: true } }]);
    expect(alertsQueued(f)).toHaveLength(1);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    expect(await owedList(f)).toEqual([invoiceId]);

    const sent = await sendAlerts(f);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.subject).toBe('Payment to refund for a cancelled private lesson');
    expect(flat(sent[0]!.text)).toContain('Refund $80.00 in your Stripe Dashboard');
    expect(flat(sent[0]!.text)).not.toContain('by cash, check');

    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('The gym will refund your payment itself.')]);
    expect(texts(f, 'robin@example.invalid')[0]).not.toContain('will be refunded');

    later(f);
    await saveStripe(f,'live');
    await f.run(privateRefundJob, 2);
    expect(refund).not.toHaveBeenCalled();
    expect(await f.read.refunds(invoiceId)).toEqual([]);
    // Once it's recorded as refunded, here by staff through the new connection, it drops out.
    await f.payments.refund(f.context, (await cardPayment(f, invoiceId)).id, { amountCents: 8000, currency: 'USD', reason: null });
    expect(await owed(f)).toBeUndefined();
    expect(await owedList(f)).toEqual([]);
  });

  it('paid partly by card: one alert and one count cover the card and the cash part', async () => {
    const { f, row, invoiceId, refund } = await paidLesson(true);
    await saveStripe(f,null);
    later(f);
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(await f.read.audits(privateRefundOwedAction)).toMatchObject([{ after: { amountCents: 8000, stripeDisconnected: true } }]);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    const sent = await sendAlerts(f);
    expect(sent).toHaveLength(1);
    expect(flat(sent[0]!.text)).toContain('Refund $50.00 in your Stripe Dashboard');
    expect(flat(sent[0]!.text)).toContain('Another $30.00 was paid by cash, check or another way');
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('The gym will refund your payment itself.')]);
    expect(refund).not.toHaveBeenCalled();
  });

  it('owes only what earlier refunds left, and says so', async () => {
    const { f, row, invoiceId } = await paidLesson();
    await f.payments.refund(f.context, (await cardPayment(f, invoiceId)).id, { amountCents: 3000, currency: 'USD', reason: null });
    later(f);
    await saveStripe(f,null);
    await cancel(f, row.id);
    expect(await owed(f)).toEqual(counted(invoiceId, 5000));
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('The gym will refund what\'s left of your payment itself.')]);
  });

  it('writes the booker\'s email in the student\'s Brazilian Portuguese', async () => {
    const { f, row } = await paidLesson(true);
    await db.forGym(f.gymId, tx => tx.update(members).set({ language: 'pt-BR' }).where(eq(members.id, f.member.id)));
    await saveStripe(f,null);
    await cancel(f, row.id);
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('A própria academia vai reembolsar seu pagamento.')]);
  });

  it('leaves out a payment made in Stripe test mode, which moved no money', async () => {
    const { f, row, invoiceId } = await paidLesson(true);
    await db.forGym(f.gymId, async tx => tx.update(paymentRows).set({ reference: stripeTestPaymentReference })
      .where(eq(paymentRows.id, (await tx.select().from(paymentRows).where(eq(paymentRows.method, 'card')))[0]!.id)));
    await saveStripe(f,null);
    await cancel(f, row.id);
    // Nothing of the card part is owed, so nothing is handed to staff as Stripe's.
    expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
    expect((await f.read.commands(row.id))[0]!.completedAt).toBeNull();
    expect(await owed(f)).toBeUndefined();
    expect(await f.read.refunds(invoiceId)).toEqual([]);
  });

  it.each([['disconnected', null], ['connected', 'live']] as const)(
    'hands back only what staff recorded by hand when Stripe later showed the same payment, with Stripe %s', async (_state, mode) => {
      const { f, row, invoiceId } = await paidLesson(true);
      const { id } = await cardPayment(f, invoiceId);
      await db.forGym(f.gymId, tx => tx.update(paymentRows).set({ accepted: false, reference: recordedByHandReference }).where(eq(paymentRows.id, id)));
      if (!mode) await saveStripe(f, null);
      await cancel(f, row.id);
      await f.run(privateRefundJob, 2);
      expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
      expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after)).toEqual([{ invoiceId, amountCents: 3000, currency: 'USD' }]);
      expect(await owed(f)).toEqual(counted(invoiceId, 3000));
      expect(await f.read.refunds(invoiceId)).toEqual([]);
    });

  it.each([['disconnected', null], ['connected', 'live']] as const)(
    'hands back the cash beside a Stripe test-mode payment, with Stripe %s', async (_state, mode) => {
      const { f, row, invoiceId, refund } = await paidLesson(true);
      await markTest(f, invoiceId);
      if (!mode) await saveStripe(f, null);
      await cancel(f, row.id);
      await f.run(privateRefundJob, 2);
      expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
      expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after)).toEqual([{ invoiceId, amountCents: 3000, currency: 'USD' }]);
      expect(await owed(f)).toEqual(counted(invoiceId, 3000));
      const sent = await sendAlerts(f);
      expect(sent.map(message => message.subject)).toEqual(['Cash or check owed back for a cancelled private lesson']);
      expect(refund).not.toHaveBeenCalled();
      expect(await f.read.refunds(invoiceId)).toEqual([]);
    });

  it.each([['disconnected', null], ['connected', 'live']] as const)(
    'promises no refund of a Stripe test-mode payment, with Stripe %s', async (_state, mode) => {
      const only = await paidLesson(), mixed = await paidLesson(true), portuguese = await paidLesson();
      await db.forGym(portuguese.f.gymId, tx => tx.update(members).set({ language: 'pt-BR' }).where(eq(members.id, portuguese.f.member.id)));
      for (const { f, row, invoiceId } of [only, mixed, portuguese]) {
        await markTest(f, invoiceId);
        if (!mode) await saveStripe(f, null);
        await cancel(f, row.id);
        await f.run(privateRefundJob);
        await f.run(privateCancelNoticeJob);
      }
      expect(await only.f.read.audits(privateRefundOwedAction)).toEqual([]);
      const [text] = texts(only.f, 'robin@example.invalid');
      expect(text).toContain('No money was taken for this lesson, so there is nothing to refund.');
      expect(text).not.toMatch(/will (be )?refund|already been refunded/);
      expect(texts(mixed.f, 'robin@example.invalid')).toEqual([expect.stringContaining('The gym will refund your payment in person.')]);
      expect(texts(portuguese.f, 'robin@example.invalid')).toEqual([
        expect.stringContaining('Nenhum valor foi cobrado por esta aula, então não há nada a reembolsar.')]);
    });

  it('keeps a cash-paid lesson as it was', async () => {
    const f = await cancelFixture(db);
    await saveStripe(f,'live');
    const row = await f.invoiceBooking('open');
    await f.payments.manualPayment(f.context, row.invoiceId!, { amountCents: 8000, currency: 'USD', method: 'cash', reference: null, paidAt: fixtureNow.toISOString() });
    await saveStripe(f,null);
    await cancel(f, row.id);
    await f.run(privateRefundJob);
    expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after)).toEqual([{ invoiceId: row.invoiceId, amountCents: 8000, currency: 'USD' }]);
    expect((await sendAlerts(f))[0]!.subject).toBe('Cash or check owed back for a cancelled private lesson');
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('The gym will refund your payment in person.')]);
  });

  it('shows a gym only its own', async () => {
    const a = await paidLesson(), b = await paidLesson();
    await saveStripe(a.f, null);
    await cancel(a.f, a.row.id);
    expect(await owed(a.f)).toEqual(counted(a.invoiceId, 8000));
    expect(await owed(b.f)).toBeUndefined();
    expect(await owedList(b.f)).toEqual([]);
  });
});

describe('a disputed card payment of a lesson cancelled with Stripe disconnected', () => {
  const warning = 'is disputed. Check the dispute in your Stripe Dashboard before you pay anything back';
  /** The lesson's card payment is disputed, with Stripe's latest word on it, before the disconnect and the cancellation. */
  async function disputedLesson(status: Dispute['status'], mixed = false, amount?: number) {
    const lesson = await paidLesson(mixed), { f, row, invoiceId } = lesson;
    const dispute = async (value: Dispute['status']) => {
      const payment = await cardPayment(f, invoiceId);
      return writer(f).dispute(f.gymId, payment, { id: 'dp_lesson', chargeId: payment.paymentIntentId!, amount: amount ?? payment.amountCents, status: value });
    };
    expect(await dispute(status)).toBe('recorded');
    await saveStripe(f, null);
    later(f);
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
    expect(lesson.refund).not.toHaveBeenCalled();
    return { ...lesson, dispute };
  }

  it('still open: owed in full, and the alert says to check the dispute first', async () => {
    const { f, invoiceId, dispute } = await disputedLesson('open', true);
    expect(await f.read.audits(privateRefundOwedAction)).toMatchObject([{ after: { amountCents: 8000, stripeDisconnected: true } }]);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    const sent = await sendAlerts(f);
    expect(sent).toHaveLength(1);
    expect(flat(sent[0]!.text)).toContain(warning);
    expect(flat(sent[0]!.text)).toContain('Refund $50.00 in your Stripe Dashboard');
    // Connected again, Stripe reports that the bank repaid the payer: only the cash is left.
    await saveStripe(f, 'live');
    await dispute('lost');
    expect(await owed(f)).toEqual(counted(invoiceId, 3000));
  });
  it('won: owed as any other payment, without the warning', async () => {
    const { f, invoiceId } = await disputedLesson('won');
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    const sent = await sendAlerts(f);
    expect(flat(sent[0]!.text)).toContain('Refund $80.00 in your Stripe Dashboard');
    expect(flat(sent[0]!.text)).not.toContain('disputed');
  });
  it('lost: the bank repaid the payer, so nothing is owed or promised', async () => {
    const { f, row, invoiceId } = await disputedLesson('lost');
    expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
    expect(alertsQueued(f)).toEqual([]);
    expect(await owed(f)).toBeUndefined();
    expect(await owedList(f)).toEqual([]);
    expect(await f.read.refunds(invoiceId)).toEqual([]);
    expect((await f.read.booking(row.id)).status).toBe('cancelled');
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('Your payment has already been refunded.')]);
  });
  it('lost, with a cash part: only the cash is owed', async () => {
    const { f, invoiceId } = await disputedLesson('lost', true);
    expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after)).toEqual([{ invoiceId, amountCents: 3000, currency: 'USD' }]);
    expect(await owed(f)).toEqual(counted(invoiceId, 3000));
    const sent = await sendAlerts(f);
    expect(sent.map(message => message.subject)).toEqual(['Cash or check owed back for a cancelled private lesson']);
    expect(flat(sent[0]!.text)).toContain('$30.00');
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('The gym will refund your payment in person.')]);
  });
  it('lost over part of it: staff are asked once for the rest, which they can record as refunded in Stripe', async () => {
    const { f, invoiceId } = await disputedLesson('lost', false, 3000);
    expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after))
      .toEqual([{ invoiceId, amountCents: 5000, currency: 'USD', stripeDisconnected: true }]);
    expect(await owed(f)).toEqual(counted(invoiceId, 5000));
    expect(await owedList(f)).toEqual([invoiceId]);
    const sent = await sendAlerts(f);
    expect(sent).toHaveLength(1);
    expect(flat(sent[0]!.text)).toContain('Refund $50.00 in your Stripe Dashboard');
    expect(flat(sent[0]!.text)).not.toContain('disputed');
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('The gym will refund what\'s left of your payment itself.')]);
    await f.payments.recordStripeRefund(f.context, invoiceId, { amountCents: 5000, currency: 'USD' });
    expect(await owed(f)).toBeUndefined();
    expect(await owedList(f)).toEqual([]);
  });
  it('lost over part of it after the cancellation: only the rest is still owed', async () => {
    const { f, invoiceId, dispute } = await disputedLesson('open', false, 3000);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    await saveStripe(f, 'live');
    await dispute('lost');
    expect(await owed(f)).toEqual(counted(invoiceId, 5000));
  });
  // Exchange rates can make Stripe report a dispute over the whole payment as slightly less.
  it('lost over 99% of it after the cancellation: counts as the whole payment, so nothing is still owed', async () => {
    const { f, invoiceId, dispute } = await disputedLesson('open', false, 7993);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    await saveStripe(f, 'live');
    await dispute('lost');
    expect(await owed(f)).toBeUndefined();
    expect(await owedList(f)).toEqual([]);
  });
  it('lost over just under 99% of it after the cancellation: the rest is still owed', async () => {
    const { f, invoiceId, dispute } = await disputedLesson('open', false, 7900);
    await saveStripe(f, 'live');
    await dispute('lost');
    expect(await owed(f)).toEqual(counted(invoiceId, 100));
  });
  it('lost over 99% of it: nothing is owed, alerted or promised', async () => {
    const { f, row, invoiceId } = await disputedLesson('lost', false, 7993);
    expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
    expect(alertsQueued(f)).toEqual([]);
    expect(await owed(f)).toBeUndefined();
    expect(await f.read.refunds(invoiceId)).toEqual([]);
    expect((await f.read.booking(row.id)).status).toBe('cancelled');
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('Your payment has already been refunded.')]);
  });
  it('lost over part of it, with the rest refunded before: nothing is owed or promised', async () => {
    const { f, row, invoiceId, refund } = await paidLesson(), payment = await cardPayment(f, invoiceId);
    await f.payments.refund(f.context, payment.id, { amountCents: 5000, currency: 'USD', reason: null });
    await writer(f).dispute(f.gymId, payment, { id: 'dp_lesson', chargeId: payment.paymentIntentId!, amount: 3000, status: 'lost' });
    later(f);
    await saveStripe(f, null);
    later(f);
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
    expect(await owed(f)).toBeUndefined();
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('Your payment has already been refunded.')]);
  });
  it('lost over part of it, with an unanswered refund of it all: the rest is owed, and may already have been refunded', async () => {
    const { f, row, invoiceId } = await paidLesson(), payment = await cardPayment(f, invoiceId);
    await f.factory('refunds', f.gymId, { paymentId: payment.id, amountCents: payment.amountCents, currency: 'USD', status: 'pending', processorId: null });
    await writer(f).dispute(f.gymId, payment, { id: 'dp_lesson', chargeId: payment.paymentIntentId!, amount: 3000, status: 'lost' });
    await saveStripe(f, null);
    later(f);
    await cancel(f, row.id);
    expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after))
      .toEqual([{ invoiceId, amountCents: 5000, currency: 'USD', stripeDisconnected: true, unansweredCents: 5000 }]);
  });
  it('lost, recorded without an amount by an older release: counts as the whole payment', async () => {
    const { f, row, invoiceId } = await paidLesson(true), payment = await cardPayment(f, invoiceId);
    await writer(f).dispute(f.gymId, payment, { id: 'dp_lesson', chargeId: payment.paymentIntentId!, amount: 2000, status: 'lost' });
    await db.forGym(f.gymId, tx => tx.update(invoiceDisputeRecords).set({ disputedAmountCents: null }));
    await saveStripe(f, null);
    later(f);
    await cancel(f, row.id);
    expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after)).toEqual([{ invoiceId, amountCents: 3000, currency: 'USD' }]);
    expect(await owed(f)).toEqual(counted(invoiceId, 3000));
  });
  it('lost, and Stripe connected again before the jobs run: still nothing sent or promised', async () => {
    const { f, row, invoiceId, refund } = await paidLesson(true), payment = await cardPayment(f, invoiceId);
    await writer(f).dispute(f.gymId, payment, { id: 'dp_lesson', chargeId: payment.paymentIntentId!, amount: payment.amountCents, status: 'lost' });
    await saveStripe(f, null);
    later(f);
    await cancel(f, row.id);
    later(f);
    await saveStripe(f, 'live');
    await f.run(privateRefundJob, 2);
    expect(refund).not.toHaveBeenCalled();
    expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after)).toEqual([{ invoiceId, amountCents: 3000, currency: 'USD' }]);
    expect(alertsQueued(f)).toHaveLength(1);
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('The gym will refund your payment in person.')]);
  });
  it('lost, with an unanswered refund, beside another card payment: no refund of the other one was asked for', async () => {
    const { f, row, invoiceId } = await paidLesson(), payment = await cardPayment(f, invoiceId);
    await f.factory('refunds', f.gymId, { paymentId: payment.id, amountCents: payment.amountCents, currency: 'USD', status: 'pending', processorId: null });
    await writer(f).dispute(f.gymId, payment, { id: 'dp_lesson', chargeId: payment.paymentIntentId!, amount: payment.amountCents, status: 'lost' });
    await f.factory('payments', f.gymId, { invoiceId, method: 'card', amountCents: 2000, currency: 'USD', paidAt: fixtureNow });
    await saveStripe(f, null);
    later(f);
    await cancel(f, row.id);
    expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after))
      .toEqual([{ invoiceId, amountCents: 2000, currency: 'USD', stripeDisconnected: true }]);
  });
  it('lost, recorded without its payment: still owed, with the warning', async () => {
    const { f, row, invoiceId } = await paidLesson();
    // As an older release recorded it: nothing says which payment the bank repaid.
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ disputeId: 'dp_old', disputeStatus: 'lost' }).where(eq(invoices.id, invoiceId)));
    await saveStripe(f, null);
    await cancel(f, row.id);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    expect(flat((await sendAlerts(f))[0]!.text)).toContain(warning);
  });
});

describe('a card payment lost in a dispute, with Stripe connected', () => {
  const lose = async (f: CancelFixture, invoiceId: string, amount?: number) => {
    const payment = await cardPayment(f, invoiceId);
    expect(await writer(f).dispute(f.gymId, payment, { id: 'dp_lesson', chargeId: payment.paymentIntentId!, amount: amount ?? payment.amountCents,
      status: 'lost' })).toBe('recorded');
  };
  it('in part: the rest is refunded once, and the email promises only that', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    await lose(f, invoiceId, 3000);
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(refund.mock.calls.map(([request]) => request.amount)).toEqual([5000]);
    expect(await f.read.refunds(invoiceId)).toMatchObject([{ amountCents: 5000, status: 'succeeded' }]);
    expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
    expect(alertsQueued(f)).toEqual([]);
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('What\'s left of your payment will be refunded.')]);
  });
  it('in part, with a lost answer: the refund of the rest is sent again under its own key', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    await lose(f, invoiceId, 3000);
    await cancel(f, row.id);
    refund.mockRejectedValueOnce(new Error('connection reset'));
    await expect(f.run(privateRefundJob)).rejects.toThrow('connection reset');
    await f.run(privateRefundJob);
    expect(refund.mock.calls.map(([request]) => request.amount)).toEqual([5000, 5000]);
    expect(new Set(refund.mock.calls.map(([request]) => request.idempotencyKey)).size).toBe(1);
    expect(await f.read.refunds(invoiceId)).toMatchObject([{ amountCents: 5000, status: 'succeeded' }]);
  });
  it('in full: no refund is sent or promised, and the job finishes', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    await lose(f, invoiceId);
    await cancel(f, row.id);
    // Sent before the refund job runs: it promises nothing either.
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('Your payment has already been refunded.')]);
    await f.run(privateRefundJob, 2);
    expect(refund).not.toHaveBeenCalled();
    expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
    expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
  });
  it('in full, with a cash part: staff are asked once for the cash', async () => {
    const { f, row, invoiceId, refund } = await paidLesson(true);
    await lose(f, invoiceId);
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(refund).not.toHaveBeenCalled();
    expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after)).toEqual([{ invoiceId, amountCents: 3000, currency: 'USD' }]);
    expect(alertsQueued(f)).toHaveLength(1);
    expect(await owed(f)).toEqual(counted(invoiceId, 3000));
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('The gym will refund your payment in person.')]);
  });
  /** Stripe refused the cancellation's refund, whose reservation stays pending; then the dispute is lost. */
  async function refusedFirst(mixed: boolean, amount?: number) {
    const lesson = await paidLesson(mixed), { f, row, invoiceId, refund } = lesson;
    await cancel(f, row.id);
    refund.mockRejectedValueOnce(new Error('The charge is disputed'));
    await expect(f.run(privateRefundJob)).rejects.toThrow('The charge is disputed');
    await lose(f, invoiceId, amount);
    refund.mockClear();
    return lesson;
  }
  it('in full after Stripe refused the refund: it isn’t sent again, and the cash is reported', async () => {
    const { f, invoiceId, refund } = await refusedFirst(true);
    await f.run(privateRefundJob, 2);
    expect(refund).not.toHaveBeenCalled();
    expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after)).toEqual([{ invoiceId, amountCents: 3000, currency: 'USD' }]);
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('The gym will refund your payment in person.')]);
  });
  it('in part after Stripe refused the refund of it all: the rest is sent once that refund is settled', async () => {
    const { f, row, refund } = await refusedFirst(false, 3000);
    await expect(f.run(privateRefundJob)).rejects.toThrow('waiting to be settled');
    expect(refund).not.toHaveBeenCalled();
    expect((await f.read.commands(row.id))[0]!.completedAt).toBeNull();
    // As the hourly check does once Stripe says it made none.
    await db.forGym(f.gymId, tx => tx.update(refundRows).set({ status: 'failed' }));
    await f.run(privateRefundJob, 2);
    expect(refund.mock.calls.map(([request]) => request.amount)).toEqual([5000]);
    expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
  });
  it('in part, after Stripe took the whole refund: the email promises no less than the refund', async () => {
    const { f, row, invoiceId } = await paidLesson();
    await cancel(f, row.id);
    await f.run(privateRefundJob);
    expect(await f.read.refunds(invoiceId)).toMatchObject([{ amountCents: 8000, status: 'succeeded' }]);
    await lose(f, invoiceId, 3000);
    await f.run(privateCancelNoticeJob);
    const [email] = texts(f, 'robin@example.invalid');
    expect(email).toContain('Your payment will be refunded in full.');
    expect(email).not.toContain('What\'s left');
  });
  it('in part, with staff refunding part of it: a new refund over what the dispute and refunds left is refused', async () => {
    const { f, invoiceId } = await paidLesson();
    await lose(f, invoiceId, 3000);
    const payment = await cardPayment(f, invoiceId);
    const refundOf = (amountCents: number) => f.payments.refund(f.context, payment.id, { amountCents, currency: 'USD', reason: null });
    // Of the 8000 payment, 3000 are lost and 4000 refunded: 1000 are left.
    expect(await refundOf(4000)).toMatchObject({ status: 'succeeded' });
    await expect(refundOf(2000)).rejects.toMatchObject(lostRefusal);
    expect(await refundOf(1000)).toMatchObject({ status: 'succeeded' });
    expect((await f.read.refunds(invoiceId)).map(refund => refund.amountCents)).toEqual([4000, 1000]);
  });
  it('in part: the invoice shows what it took, and a staff refund over the rest is refused with its own reason', async () => {
    const { f, invoiceId, refund } = await paidLesson();
    await lose(f, invoiceId, 3000);
    const payment = await cardPayment(f, invoiceId);
    expect((await f.payments.getInvoice(f.gymId, invoiceId)).payments).toEqual([expect.objectContaining({ id: payment.id,
      amountCents: 8000, lostToDisputeCents: 3000 })]);
    const refundOf = (amountCents: number) => f.payments.refund(f.context, payment.id, { amountCents, currency: 'USD', reason: null });
    await expect(refundOf(6000)).rejects.toMatchObject(lostRefusal);
    expect(await f.read.refunds(invoiceId)).toEqual([]);
    expect(await refundOf(5000)).toMatchObject({ status: 'succeeded' });
    expect(refund.mock.calls.map(([request]) => request.amount)).toEqual([5000]);
  });
  it('recorded without an amount: the invoice shows it took the whole payment, and a staff refund is refused with its own reason', async () => {
    const { f, invoiceId, refund } = await paidLesson();
    await lose(f, invoiceId, 3000);
    await db.forGym(f.gymId, tx => tx.update(invoiceDisputeRecords).set({ disputedAmountCents: null }));
    const payment = await cardPayment(f, invoiceId);
    expect((await f.payments.getInvoice(f.gymId, invoiceId)).payments).toEqual([expect.objectContaining({ lostToDisputeCents: 8000 })]);
    await expect(f.payments.refund(f.context, payment.id, { amountCents: 1000, currency: 'USD', reason: null })).rejects.toMatchObject(lostRefusal);
    expect(refund).not.toHaveBeenCalled();
  });
  it('over 99% of it: counts as the whole payment, so nothing is refunded, asked for or promised', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    await lose(f, invoiceId, 7993);
    await cancel(f, row.id);
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('Your payment has already been refunded.')]);
    await f.run(privateRefundJob, 2);
    expect(refund).not.toHaveBeenCalled();
    expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
    expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
    expect(alertsQueued(f)).toEqual([]);
    expect((await f.payments.getInvoice(f.gymId, invoiceId)).payments).toEqual([expect.objectContaining({ lostToDisputeCents: 8000 })]);
  });
  it('over just under 99% of it: the rest is refunded', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    await lose(f, invoiceId, 7900);
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(refund.mock.calls.map(([request]) => request.amount)).toEqual([100]);
    expect((await f.payments.getInvoice(f.gymId, invoiceId)).payments).toEqual([expect.objectContaining({ lostToDisputeCents: 7900 })]);
  });
});

describe('a card payment staff recorded from a Checkout that didn’t match its invoice', () => {
  /** What Stripe took for the lesson's $80 payment, as the review staff settled keeps it. */
  const took = async (f: CancelFixture, invoiceId: string, reportedAmountCents: number, reportedCurrency = 'USD',
    excessRefunds: { id: string; amountCents: number }[] | null = null) => {
    const { paymentIntentId } = await cardPayment(f, invoiceId);
    await db.forGym(f.gymId, tx => tx.insert(invoicePaymentIntents).values({ id: uuidv7(), gymId: f.gymId, invoiceId, kind: 'review',
      reviewReason: 'checkout_refused', paymentIntentId: paymentIntentId!, checkoutSessionId: 'cs_lesson',
      mismatch: reportedCurrency === 'USD' ? 'amount' : 'currency', reportedAmountCents, reportedCurrency, excessRefunds, recordedAt: f.clock.now(),
      resolvedAt: f.clock.now(), resolvedCode: 'recorded' }));
  };
  const refundedInStripe = (f: CancelFixture) => db.forGym(f.gymId, tx => tx.update(invoicePaymentIntents)
    .set({ refundReportedAt: f.clock.now() }).where(eq(invoicePaymentIntents.reviewReason, 'checkout_refused')));

  it('for less: only what Stripe took is refunded', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    await took(f, invoiceId, 6000);
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(refund.mock.calls.map(([request]) => request.amount)).toEqual([6000]);
    expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
    expect(alertsQueued(f)).toEqual([]);
  });
  it('for less, with part of that lost in a dispute: only the rest is refunded', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    await took(f, invoiceId, 6000);
    const payment = await cardPayment(f, invoiceId);
    await writer(f).dispute(f.gymId, payment, { id: 'dp_lesson', chargeId: payment.paymentIntentId!, amount: 2500, status: 'lost' });
    expect((await f.payments.getInvoice(f.gymId, invoiceId)).payments)
      .toEqual([expect.objectContaining({ lostToDisputeCents: 2500, notChargedCents: 2000 })]);
    await expect(f.payments.refund(f.context, payment.id, { amountCents: 3501, currency: 'USD', reason: null })).rejects.toMatchObject(lostRefusal);
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(refund.mock.calls.map(([request]) => request.amount)).toEqual([3500]);
  });
  it('for less, with Stripe disconnected: staff are asked for what Stripe took', async () => {
    const { f, row, invoiceId } = await paidLesson();
    await took(f, invoiceId, 6000);
    await saveStripe(f, null);
    later(f);
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(await owed(f)).toEqual(counted(invoiceId, 6000));
    expect((await f.payments.getInvoice(f.gymId, invoiceId)).stripeRefundLeftCents).toBe(6000);
    await f.payments.recordStripeRefund(f.context, invoiceId, { amountCents: 6000, currency: 'USD' });
    expect(await owed(f)).toBeUndefined();
    expect(await owedList(f)).toEqual([]);
  });
  it.each([['within that', [1500], 0, 0], ['over that', [3000], 0, 1000], ['over what a refund left of that', [3000], 1500, 2500],
    ['over that together', [1500, 1500], 0, 1000], ['for 99% of all of it', [9900], 0, 8000], ['for an unknown amount', [null], 0, 8000]])(
    'for more, with disputes lost %s: staff are asked for what those left of the lesson’s amount', async (_name, disputes, refunded, lost) => {
      const { f, row, invoiceId } = await paidLesson();
      // Stripe took $100.00 for the lesson's $80.00.
      await took(f, invoiceId, 10000, 'USD', refunded ? [{ id: 're_excess', amountCents: refunded }] : null);
      const payment = await cardPayment(f, invoiceId);
      for (const [index, amount] of disputes.entries()) {
        await writer(f).dispute(f.gymId, payment, { id: 'dp_lesson_' + index, chargeId: payment.paymentIntentId!, amount: amount ?? 10000, status: 'lost' });
        if (amount === null) await db.forGym(f.gymId, tx => tx.update(invoiceDisputeRecords).set({ disputedAmountCents: null }));
        later(f);
      }
      const shown = async () => (await f.payments.getInvoice(f.gymId, invoiceId)), left = 8000 - lost;
      expect((await shown()).payments[0]!.lostToDisputeCents ?? 0).toBe(lost);
      expect((await shown()).invoice.reversedCents ?? 0).toBe(lost);
      await saveStripe(f, null);
      later(f);
      await cancel(f, row.id);
      await f.run(privateRefundJob, 2);
      expect(await owed(f)).toEqual(left ? counted(invoiceId, left) : undefined);
      expect((await shown()).stripeRefundLeftCents ?? 0).toBe(left);
    });
  it.each([['nothing went back', null, 0, 8000, 2000], ['part of that went back', 1500, 0, 8000, 500], ['all of that went back', 2000, 0, 8000, 0],
    ['a lost dispute took part of that', null, 500, 8000, 1500], ['a lost dispute took more than that', null, 3000, 7000, 0]])(
    'for more, with Stripe disconnected after %s: the alert asks for the lesson’s money and what is left of the extra, and names it',
    async (_name, refunded, disputed, lesson, extra) => {
      const { f, row, invoiceId } = await paidLesson();
      // Stripe took $100.00 for the lesson's $80.00.
      await took(f, invoiceId, 10000, 'USD', refunded ? [{ id: 're_excess', amountCents: refunded }] : null);
      const payment = await cardPayment(f, invoiceId);
      if (disputed) await writer(f).dispute(f.gymId, payment, { id: 'dp_lesson', chargeId: payment.paymentIntentId!, amount: disputed, status: 'lost' });
      await saveStripe(f, null);
      later(f);
      await cancel(f, row.id);
      await f.run(privateRefundJob, 2);
      const sent = await sendAlerts(f), usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
      expect(sent).toHaveLength(1);
      expect(flat(sent[0]!.text)).toContain(`Refund ${usd(lesson + extra)} in your Stripe Dashboard`);
      if (extra) expect(flat(sent[0]!.text)).toContain(`The ${usd(lesson + extra)} includes ${usd(extra)} that Stripe took on top of what was invoiced`);
      else expect(flat(sent[0]!.text)).not.toContain('on top of');
      expect(flat(sent[0]!.text)).not.toContain('by cash, check');
      // What the lesson owes, and what staff record once it's refunded, stays its own amount.
      expect(await owed(f)).toEqual(counted(invoiceId, lesson));
      expect((await f.payments.getInvoice(f.gymId, invoiceId)).stripeRefundLeftCents).toBe(lesson);
    });
  it.each([['Stripe reports it', false], ['staff record it', true]])(
    'in another currency: staff are told at once to refund it in Stripe, and it is owed until %s', async (_until, byHand) => {
      const { f, row, invoiceId, refund } = await paidLesson();
      await took(f, invoiceId, 7400, 'EUR');
      expect(await owed(f)).toBeUndefined();
      await cancel(f, row.id);
      await f.run(privateRefundJob, 2);
      expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
      expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after)).toEqual([{ invoiceId, amountCents: 8000, currency: 'USD' }]);
      expect(await owed(f)).toEqual(counted(invoiceId, 8000));
      const sent = await sendAlerts(f);
      expect(sent.map(message => message.subject)).toEqual(['Payment to refund for a cancelled private lesson']);
      expect(flat(sent[0]!.text)).toContain('Stripe took it in another currency than invoice');
      expect(flat(sent[0]!.text)).toContain('recorded here as $80.00');
      expect(flat(sent[0]!.text)).not.toContain('Stripe was disconnected');
      // The invoice offers the choice only until Stripe reports the refund, so the email doesn't promise it.
      expect(flat(sent[0]!.text)).toContain('If the invoice still offers Already refunded in Stripe after that');
      await f.run(privateCancelNoticeJob);
      expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('The gym will refund your payment itself.')]);
      expect(refund).not.toHaveBeenCalled();

      expect((await f.payments.getInvoice(f.gymId, invoiceId)).stripeRefundLeftCents).toBe(8000);
      if (byHand) await f.payments.recordStripeRefund(f.context, invoiceId, { amountCents: 8000, currency: 'USD' });
      else await refundedInStripe(f);
      expect(await owed(f)).toBeUndefined();
      expect(await owedList(f)).toEqual([]);
      expect((await f.payments.getInvoice(f.gymId, invoiceId)).stripeRefundLeftCents).toBeUndefined();
    });
  it('in another currency, beside cash: one alert covers both', async () => {
    const { f, row, invoiceId, refund } = await paidLesson(true);
    await took(f, invoiceId, 4600, 'EUR');
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    const sent = await sendAlerts(f);
    expect(sent).toHaveLength(1);
    expect(flat(sent[0]!.text)).toContain('recorded here as $50.00');
    expect(flat(sent[0]!.text)).toContain('Another $30.00 was paid by cash, check or another way');
    await f.run(privateCancelNoticeJob);
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('The gym will refund your payment itself.')]);
    expect(refund).not.toHaveBeenCalled();
  });
  it('in another currency, refunded in Stripe before the lesson was cancelled: nobody is asked for it again', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    await took(f, invoiceId, 7400, 'EUR');
    await refundedInStripe(f);
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    await f.run(privateCancelNoticeJob);
    expect((await f.read.commands(row.id))[0]!.completedAt).not.toBeNull();
    expect(texts(f, 'robin@example.invalid')).toEqual([expect.stringContaining('Your payment has already been refunded.')]);
    expect(refund).not.toHaveBeenCalled();
    expect(alertsQueued(f)).toEqual([]);
  });
  it('in another currency, with Stripe disconnected: is owed until Stripe refunded all of it', async () => {
    const { f, row, invoiceId } = await paidLesson();
    await took(f, invoiceId, 7400, 'EUR');
    await saveStripe(f, null);
    later(f);
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    await refundedInStripe(f);
    expect(await owed(f)).toBeUndefined();
    expect((await f.payments.getInvoice(f.gymId, invoiceId)).stripeRefundLeftCents).toBeUndefined();
  });
});

describe('a lesson refund queued before the disconnect', () => {
  it('is handed to staff at its next run', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    await cancel(f, row.id);
    later(f, hours(25));
    await saveStripe(f,null);
    expect(await owed(f)).toBeUndefined();
    await f.run(privateRefundJob, 2);
    expect(await f.read.audits(privateRefundOwedAction)).toHaveLength(1);
    expect(alertsQueued(f)).toHaveLength(1);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    expect(refund).not.toHaveBeenCalled();
  });

  it('is handed to staff, not sent, when Stripe was connected again before that run', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    await cancel(f, row.id);
    later(f, hours(25));
    await saveStripe(f,null);
    later(f);
    await saveStripe(f,'live');
    await f.run(privateRefundJob, 2);
    expect(refund).not.toHaveBeenCalled();
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
  });

  it('that already reached Stripe is not owed by staff as well', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    await cancel(f, row.id);
    await f.run(privateRefundJob);
    await saveStripe(f,null);
    await f.run(privateRefundJob);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(await f.read.refunds(invoiceId)).toHaveLength(1);
    expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
    expect(await owed(f)).toBeUndefined();
  });
});

describe('a lesson refund whose job used up its attempts', () => {
  /** Cancels the lesson while Stripe refuses every refund, until the queue gives its job up. */
  async function usedUp(mixed = false) {
    const lesson = await paidLesson(mixed), { f, row, refund } = lesson;
    refund.mockRejectedValue(new Error('Stripe is down'));
    f.jobs.handle(privateRefundJob, (_payload, context) => f.cancellation.settleRefund(context.gymId, row.id));
    f.jobs.handle(privateCancelNoticeJob, async () => {});
    await cancel(f, row.id);
    /** Runs the queue until nothing is due, moving on past the in-memory queue's longest retry delay before each run. */
    const drain = async () => { do later(f, hours(24 * 365)); while (await f.jobs.runNext()); };
    const status = () => f.jobs.jobs.filter(job => job.name === privateRefundJob).map(job => job.status);
    await drain();
    expect(status()).toEqual(['failed']);
    return { ...lesson, drain, status };
  }

  it.each(['disconnected', 'connected again'])('is handed to staff once, with Stripe %s', async state => {
    const { f, row, invoiceId, refund, drain, status } = await usedUp(true);
    // Any reservation Stripe never answered for has been released, as the hourly check does once Stripe says it made none.
    await db.forGym(f.gymId, tx => tx.update(refundRows).set({ status: 'failed' }));
    await saveStripe(f, null);
    if (state === 'connected again') { later(f); await saveStripe(f, 'live'); }
    refund.mockClear();
    await f.cancellation.resumeRefunds(f.gymId);
    await f.cancellation.resumeRefunds(f.gymId);
    expect(status()).toEqual(['queued']);
    f.jobs.handle(sendAlertJob, async () => {});
    await drain();
    await f.cancellation.resumeRefunds(f.gymId);
    expect(status()).toEqual(['completed']);
    expect(await f.read.audits(privateRefundOwedAction)).toMatchObject([{ targetId: row.id,
      after: { invoiceId, amountCents: 8000, stripeDisconnected: true } }]);
    expect(alertsQueued(f)).toHaveLength(1);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    expect(refund).not.toHaveBeenCalled();
  });
  it('stays failed while Stripe was never disconnected', async () => {
    const { f, status } = await usedUp();
    await f.cancellation.resumeRefunds(f.gymId);
    expect(status()).toEqual(['failed']);
    expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
  });
  it('is finished for the cash beside a Stripe test-mode payment, with Stripe connected all along', async () => {
    const { f, invoiceId, refund, drain, status } = await usedUp(true);
    // Marked after its job gave up, which leaves what an older release left: there the mark itself failed the job.
    await db.forGym(f.gymId, tx => tx.update(refundRows).set({ status: 'failed' }));
    await markTest(f, invoiceId);
    refund.mockClear();
    f.jobs.handle(sendAlertJob, async () => {});
    for (let run = 1; run <= 2; run++) { await f.cancellation.resumeRefunds(f.gymId); await drain(); }
    expect(status()).toEqual(['completed']);
    expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after)).toEqual([{ invoiceId, amountCents: 3000, currency: 'USD' }]);
    expect(await owed(f)).toEqual(counted(invoiceId, 3000));
    expect(alertsQueued(f)).toHaveLength(1);
    expect(refund).not.toHaveBeenCalled();
  });
  it.each([['all', 5000, 'completed'], ['part', 2000, 'failed']] as const)(
    'with Stripe connected all along and a dispute then lost over %s of the card payment: %i lost, %s', async (_name, amount, ended) => {
      const { f, invoiceId, refund, drain, status } = await usedUp(true), payment = await cardPayment(f, invoiceId);
      await writer(f).dispute(f.gymId, payment, { id: 'dp_lesson', chargeId: payment.paymentIntentId!, amount, status: 'lost' });
      refund.mockClear();
      f.jobs.handle(sendAlertJob, async () => {});
      for (let run = 1; run <= 2; run++) { await f.cancellation.resumeRefunds(f.gymId); await drain(); }
      expect(status()).toEqual([ended]);
      // With part of it left, finishing the job would send a refund staff may have made another way since.
      expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after))
        .toEqual(ended === 'completed' ? [{ invoiceId, amountCents: 3000, currency: 'USD' }] : []);
      expect(refund).not.toHaveBeenCalled();
    });
  describe('with Stripe connected all along, a dispute lost over part of the card payment and staff refunding the rest', () => {
    /** Staff refund the 3000 the dispute left of the 5000 card payment; `released` also releases the job's own unanswered reservation. */
    async function restRefunded(released: boolean) {
      const lesson = await usedUp(true), { f, invoiceId, refund } = lesson, payment = await cardPayment(f, invoiceId);
      await writer(f).dispute(f.gymId, payment, { id: 'dp_lesson', chargeId: payment.paymentIntentId!, amount: 2000, status: 'lost' });
      if (released) await db.forGym(f.gymId, tx => tx.update(refundRows).set({ status: 'failed' }));
      await f.factory('refunds', f.gymId, { paymentId: payment.id, processorId: 're_staff', amountCents: 3000, currency: 'USD', status: 'succeeded' });
      refund.mockClear();
      f.jobs.handle(sendAlertJob, async () => {});
      return lesson;
    }
    it('is finished, and the cash beside it is reported', async () => {
      const { f, invoiceId, refund, drain, status } = await restRefunded(true);
      for (let run = 1; run <= 2; run++) { await f.cancellation.resumeRefunds(f.gymId); await drain(); }
      expect(status()).toEqual(['completed']);
      expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after)).toEqual([{ invoiceId, amountCents: 3000, currency: 'USD' }]);
      expect(refund).not.toHaveBeenCalled();
    });
    it('stays failed while a refund of the payment is pending', async () => {
      const { f, status, drain } = await restRefunded(false);
      for (let run = 1; run <= 2; run++) { await f.cancellation.resumeRefunds(f.gymId); await drain(); }
      expect(status()).toEqual(['failed']);
      expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
    });
  });
  it('is not handed over once Stripe answered for its refund', async () => {
    const { f, invoiceId, drain, status } = await usedUp();
    const reserved = (await f.read.refunds(invoiceId)).at(-1)!;
    await db.forGym(f.gymId, async tx => {
      await tx.update(refundRows).set({ status: 'failed' });
      await tx.update(refundRows).set({ status: 'succeeded', processorId: 're_answered' }).where(eq(refundRows.id, reserved.id));
    });
    await saveStripe(f, null);
    await f.cancellation.resumeRefunds(f.gymId);
    await drain();
    expect(status()).toEqual(['completed']);
    expect((await f.read.refunds(invoiceId)).filter(row => row.status !== 'failed')).toMatchObject([{ id: reserved.id, status: 'succeeded' }]);
    expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
    expect(await owed(f)).toBeUndefined();
  });
  it('is left alone while its invoice waits for a bank debit, and handed over after that', async () => {
    const { f, invoiceId, drain, status } = await usedUp();
    const setStatus = (value: string) => db.forGym(f.gymId, tx => tx.update(invoices).set({ status: value }).where(eq(invoices.id, invoiceId)));
    await setStatus('processing');
    await saveStripe(f, null);
    for (let hour = 1; hour <= 48; hour++) { later(f, hours(1)); await f.cancellation.resumeRefunds(f.gymId); }
    expect(status()).toEqual(['failed']);
    await setStatus('paid');
    await f.cancellation.resumeRefunds(f.gymId);
    f.jobs.handle(sendAlertJob, async () => {});
    await drain();
    expect(status()).toEqual(['completed']);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
  });
  it('that fails again after the disconnect is queued again at most once a day, and keeps an acknowledgement until then', async () => {
    const { f, invoiceId, drain, status } = await usedUp();
    later(f);
    await saveStripe(f, null);
    later(f);
    const { id } = (await f.read.refunds(invoiceId)).find(refund => refund.status === 'pending')!;
    const job = () => f.jobs.jobs.find(item => item.name === privateRefundJob)!;
    /** Runs the job until the queue gives it up: each time, a request that may still be sending holds the hand-over back. */
    const giveUp = async () => {
      while (job().status === 'queued') {
        if (job().runAt > f.clock.now()) f.clock.set(job().runAt);
        await db.forGym(f.gymId, tx => markRefundSending(tx, f.context, f.clock, id));
        await f.jobs.runNext();
      }
      expect(status()).toEqual(['failed']);
    };
    // Failed before the disconnect, so it is queued at once.
    await f.cancellation.resumeRefunds(f.gymId);
    expect(status()).toEqual(['queued']);
    for (let day = 1; day <= 2; day++) {
      await giveUp();
      await f.jobs.acknowledgeFailed(job().id, { gymId: f.gymId, at: f.clock.now() });
      for (let hour = 1; hour <= 23; hour++) { later(f, hours(1)); await f.cancellation.resumeRefunds(f.gymId); }
      expect(job()).toMatchObject({ status: 'failed', acknowledgedAt: expect.any(Date) });
      later(f, hours(1));
      await f.cancellation.resumeRefunds(f.gymId);
      expect(status()).toEqual(['queued']);
    }
    // The request's hold has run out by the next run.
    f.jobs.handle(sendAlertJob, async () => {});
    await drain();
    expect(status()).toEqual(['completed']);
    expect(alertsQueued(f)).toHaveLength(1);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
  });
  it('is looked for every hour, whether or not private lessons are on, in its own gym only', async () => {
    const a = await usedUp(), b = await usedUp();
    for (const { f } of [a, b]) await saveStripe(f, null);
    const sweep = createPrivateCancelJobs({ cancellation: () => a.f.cancellation }).find(job => job.cron)!;
    expect(sweep).toMatchObject({ id: 'privates.booking.refund_resume', cron: '37 * * * *' });
    expect(sweep.moduleId).toBeUndefined();
    await sweep.handler({}, { jobId: 'sweep', gymId: a.f.gymId, timezone: 'UTC', attempt: 1, clock: a.f.clock });
    expect([a.status(), b.status()]).toEqual([['queued'], ['failed']]);
  });
});

describe('a lesson refund Stripe never answered for', () => {
  /** The refund job asked Stripe, which made the refund or not, and got no answer before the disconnect. */
  async function unanswered(made: boolean, mixed = false) {
    const lesson = await paidLesson(mixed), { f, row, invoiceId, refund } = lesson;
    // Past the spy, which counts only the app's own requests.
    const send = FakePayments.prototype.refund.bind(f.provider);
    let answer: Awaited<ReturnType<typeof send>> | undefined;
    refund.mockImplementationOnce(async request => { if (made) answer = await send(request); throw new Error('No answer'); });
    await cancel(f, row.id);
    await expect(f.run(privateRefundJob)).rejects.toThrow('No answer');
    const [reservation] = await f.read.refunds(invoiceId);
    expect(reservation).toMatchObject({ status: 'pending', processorId: null });
    later(f, hours(30));
    await saveStripe(f, null);
    return { ...lesson, answer, reservation: reservation! };
  }

  it.each([true, false])('is handed to staff in full with one alert, and never sent again (Stripe made it: %s)', async (made) => {
    const { f, row, invoiceId, refund, answer, reservation } = await unanswered(made);
    await f.run(privateRefundJob, 2);
    expect(await f.read.refunds(invoiceId)).toMatchObject([{ id: reservation.id, status: 'failed', processorId: null, releasedMissing: true }]);
    expect(await f.read.audits(privateRefundOwedAction)).toMatchObject([{ targetId: row.id,
      after: { invoiceId, amountCents: 8000, stripeDisconnected: true, unansweredCents: 8000 } }]);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    expect(alertsQueued(f)).toHaveLength(1);
    // No release notice beside the alert, although the reservation is past its retry window.
    expect(await readEffectWork(db.forGym, f.gymId, { kind: 'staff_notice' })).toEqual([]);
    const sent = await sendAlerts(f);
    expect(sent).toHaveLength(1);
    expect(flat(sent[0]!.text)).toContain('Look in your Stripe Dashboard before you pay anything back');
    expect(flat(sent[0]!.text)).toContain('$80.00');
    expect(flat(sent[0]!.text)).not.toContain('didn\'t send this refund');

    later(f);
    await saveStripe(f, 'live');
    await f.run(privateRefundJob, 2);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    if (!answer) return;
    // Stripe reports the refund it made after all, twice: it is recorded once, and nothing is owed any more.
    const payment = await cardPayment(f, invoiceId);
    for (let report = 1; report <= 2; report++) expect(await writer(f).refund(f.gymId, payment, answer, f.provider)).toBe(true);
    expect((await f.read.refunds(invoiceId)).filter(item => item.status === 'succeeded')).toMatchObject([{ processorId: answer.id, amountCents: 8000 }]);
    expect((await f.read.invoice(invoiceId)).status).toBe('refunded');
    expect(await owed(f)).toBeUndefined();
  });

  it('is counted once when staff recorded it as refunded before Stripe reports it', async () => {
    const { f, invoiceId, answer } = await unanswered(true);
    await f.run(privateRefundJob);
    await f.payments.recordStripeRefund(f.context, invoiceId, { amountCents: 8000, currency: 'USD' });
    await saveStripe(f, 'live');
    await writer(f).refund(f.gymId, await cardPayment(f, invoiceId), answer!, f.provider);
    expect((await f.read.refunds(invoiceId)).filter(item => item.status === 'succeeded')).toMatchObject([{ processorId: answer!.id, amountCents: 8000 }]);
  });

  it('is handed over with a cash part, also after a reconnect, in the one alert', async () => {
    const { f, invoiceId, refund } = await unanswered(false, true);
    later(f);
    await saveStripe(f, 'live');
    await f.run(privateRefundJob, 2);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
    const sent = await sendAlerts(f);
    expect(sent).toHaveLength(1);
    expect(flat(sent[0]!.text)).toContain('$50.00');
    expect(flat(sent[0]!.text)).toContain('Another $30.00 was paid by cash, check or another way');
  });

  it('waits while a request may still be sending it', async () => {
    const { f, row, invoiceId, reservation } = await unanswered(false);
    const sendId = await db.forGym(f.gymId, tx => markRefundSending(tx, f.context, f.clock, reservation.id));
    await expect(f.run(privateRefundJob)).rejects.toThrow('still being sent');
    expect(await f.read.refunds(invoiceId)).toMatchObject([{ status: 'pending' }]);
    expect((await f.read.commands(row.id))[0]!.completedAt).toBeNull();
    await markRefundSent(db.forGym, f.context, f.clock, reservation.id, sendId);
    await f.run(privateRefundJob);
    expect(await owed(f)).toEqual(counted(invoiceId, 8000));
  });

  it('leaves one Stripe answered for alone, though it is still pending there', async () => {
    const { f, row, invoiceId } = await paidLesson();
    f.provider.respondNextRefund('pending');
    const { id } = await cardPayment(f, invoiceId);
    await f.payments.refund(f.context, id, { amountCents: 8000, currency: 'USD', reason: null });
    await cancel(f, row.id);
    await saveStripe(f, null);
    await f.run(privateRefundJob);
    expect(await f.read.refunds(invoiceId)).toMatchObject([{ status: 'pending', processorId: expect.any(String) }]);
    expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
    expect(alertsQueued(f)).toEqual([]);
  });
});

describe('a Stripe failure that is no disconnect', () => {
  it('leaves the refund to its retries', async () => {
    const { f, row, invoiceId, refund } = await paidLesson();
    refund.mockRejectedValueOnce(new Error('Stripe is down'));
    await cancel(f, row.id);
    await expect(f.run(privateRefundJob)).rejects.toThrow('Stripe is down');
    expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
    expect((await f.read.commands(row.id))[0]!.completedAt).toBeNull();
    await f.run(privateRefundJob);
    expect(await f.read.refunds(invoiceId)).toMatchObject([{ amountCents: 8000, status: 'succeeded' }]);
    expect(await owed(f)).toBeUndefined();
  });
});
