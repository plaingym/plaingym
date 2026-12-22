// SPDX-License-Identifier: AGPL-3.0-only
// A cancelled private lesson whose payment a lost dispute took back, and which staff collected again on another invoice.
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- Test-only: stores and clears the gym's Stripe settings directly.
import { gyms, invoicePaymentIntents, invoices, payments as paymentRows, privateBookingRefunds, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { AppError } from '@plaingym/shared';
import { createBillingAlerts, sendAlertJob } from '../billing/alerts/index.js';
import { privateRefundOwed } from '../billing/alerts/refund-owed.js';
import { createDisputeRefundWriter } from '../billing/disputes-refunds.js';
import { collectingInvoices, saleInvoices } from '../billing/sale-invoices.js';
import { recordStripeSave } from '../billing/stripe-writes.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { createBillingDashboardService } from '../dashboard/billing.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { recordStripeDisconnect } from '../settings/stripe-disconnected.js';
import { privateCancelNoticeJob, privateRefundJob, privateRefundOwedAction } from './cancel.js';
import { cancelFixture, type CancelFixture } from './cancel.test-helper.js';

const db = useTestDatabase();
const settings = createGymSettingsAccessor({ scope: db.forGym });
const usd = (amountCents: number) => ({ amountCents, currency: 'USD' as const });
const later = (f: CancelFixture, ms = 60_000) => f.clock.set(new Date(f.clock.now().getTime() + ms));
const transitions = (f: CancelFixture) => createInvoiceTransitions({ scope: db.forGym, clock: f.clock });
const cancel = (f: CancelFixture, bookingId: string) =>
  f.cancellation.cancel({ gymId: f.gymId }, { bookingId, by: 'booker', actor: { kind: 'link' } });
const paymentOf = async (f: CancelFixture, invoiceId: string) =>
  (await db.forGym(f.gymId, tx => tx.select().from(paymentRows).where(eq(paymentRows.invoiceId, invoiceId))))[0]!;
const owed = async (f: CancelFixture) => (await createBillingDashboardService({ scope: db.forGym, settings })
  .get({ gymId: f.gymId, roles: ['owner'], clock: f.clock })).data.refundsOwed;
const owedList = async (f: CancelFixture) =>
  (await f.payments.listInvoices(f.gymId, { refundOwed: 'cash', limit: 100, offset: 0 })).data.map(invoice => invoice.id);
const studentTexts = (f: CancelFixture) => f.email.messages.filter(message => message.to === 'robin@example.invalid')
  .map(message => message.text.replace(/\s+/g, ' '));
const completed = async (f: CancelFixture, bookingId: string) => (await f.read.commands(bookingId))[0]!.completedAt !== null;
/** Every refund made on these invoices, as `[invoice, amount]`. */
const refunded = async (f: CancelFixture, ...invoiceIds: string[]) => (await Promise.all(invoiceIds.map(async id =>
  (await f.read.refunds(id)).filter(refund => refund.status === 'succeeded').map(refund => [id, refund.amountCents] as const)))).flat();

/** The bank takes this much of the invoice's payment back through a lost dispute. */
async function lose(f: CancelFixture, invoiceId: string, amount: number) {
  const payment = await paymentOf(f, invoiceId);
  await createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: transitions(f) })
    .dispute(f.gymId, payment, { id: 'dp_' + invoiceId, chargeId: payment.paymentIntentId!, amount, status: 'lost' });
}
/** Stores what a Stripe save (`live`) or the owner's disconnect (null) leaves behind, and gives or takes the provider. */
async function saveStripe(f: CancelFixture, mode: 'live' | null) {
  await db.forGym(f.gymId, async tx => {
    await tx.update(gyms).set({ stripeConfig: mode && 'stored' }).where(eq(gyms.id, f.gymId));
    const audit = { id: uuidv7(), occurredAt: f.clock.now() };
    await recordStripeSave(tx, f.gymId, { auditId: audit.id, before: mode ? null : 'live', after: mode });
    if (!mode) await recordStripeDisconnect(tx, f.gymId, audit);
  });
  f.stripe.connected = mode !== null;
}
/** A lesson paid $80 by card, `lost` of which the bank took back, and the invoice staff then made to collect that again. */
async function lostLesson(lost = 8000) {
  const f = await cancelFixture(db);
  await saveStripe(f, 'live');
  const row = await f.invoiceBooking('paid'), invoiceId = row.invoiceId!;
  await lose(f, invoiceId, lost);
  const again = await f.payments.collectAgain(f.context, invoiceId, usd(lost));
  return { f, row, invoiceId, again, refund: vi.spyOn(f.provider, 'refund') };
}
type Way = 'card' | 'pay link' | 'cash';
async function pay(f: CancelFixture, invoice: { id: string; amountCents: number }, way: Way) {
  if (way === 'card') expect(await f.payments.charge(f.context, invoice.id)).toMatchObject({ status: 'succeeded' });
  if (way === 'cash')
    await f.payments.manualPayment(f.context, invoice.id, { ...usd(invoice.amountCents), method: 'cash', reference: null, paidAt: f.clock.now().toISOString() });
  if (way === 'pay link') {
    // A completed Checkout pays with a PaymentIntent that no attempt of the app's made.
    const { id } = await f.provider.createCharge({ amount: invoice.amountCents, currency: 'usd', customerId: 'cus_fixture', paymentMethodId: 'pm_payer',
      invoiceId: invoice.id, attemptId: uuidv7(), idempotencyKey: invoice.id + ':link' });
    const outcome = await f.provider.confirmCharge(id, { idempotencyKey: invoice.id + ':paid' });
    if (outcome.status !== 'succeeded') throw new Error('The Checkout payment did not succeed');
    await transitions(f).cardSucceeded(f.context, { invoiceId: invoice.id, paymentId: uuidv7(), ...usd(invoice.amountCents), method: 'card',
      paidAt: f.clock.now().toISOString(), paymentIntentId: id, chargeId: outcome.latestChargeId! });
  }
  expect((await f.read.invoice(invoice.id)).status).toBe('paid');
}

describe('a cancelled lesson whose lost payment was collected again', () => {
  it.each(['card', 'pay link'] as const)('by %s: that payment is refunded once, and nothing of the lost one', async way => {
    const { f, row, invoiceId, again, refund } = await lostLesson();
    await pay(f, again, way);
    expect((await cancel(f, row.id)).outcome).toBe('refunded');
    await f.run(privateRefundJob, 2);
    expect(await refunded(f, invoiceId, again.id)).toEqual([[again.id, 8000]]);
    expect((await f.read.invoice(again.id)).status).toBe('refunded');
    expect(await completed(f, row.id)).toBe(true);
    // A crash before the command was completed: the retry refunds nothing more.
    await db.forGym(f.gymId, tx => tx.update(privateBookingRefunds).set({ completedAt: null }).where(eq(privateBookingRefunds.bookingId, row.id)));
    await f.run(privateRefundJob, 2);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(await f.read.audits(privateRefundOwedAction)).toEqual([]);
    expect(await owed(f)).toBeUndefined();
    await f.run(privateCancelNoticeJob);
    expect(studentTexts(f)).toEqual([expect.stringContaining('What\'s left of your payment will be refunded.')]);
  });

  it('in cash: staff owe it back on the invoice that holds it, until they record its refund', async () => {
    const { f, row, again, refund } = await lostLesson();
    await pay(f, again, 'cash');
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(refund).not.toHaveBeenCalled();
    expect(await completed(f, row.id)).toBe(true);
    expect(await owed(f)).toEqual({ count: 1, totals: [usd(8000)], invoices: [{ invoiceId: again.id, number: again.number, ...usd(8000) }], invoiceCount: 1 });
    expect(await owedList(f)).toEqual([again.id]);

    const alerts = createBillingAlerts({ scope: db.forGym, clock: f.clock, jobs: f.jobs, settings,
      accounts: { staffLogins: async () => [{ userId: 'desk', email: 'desk@example.invalid' }] },
      prepare: async () => ({ email: f.email, origin: 'https://gym.example.com', gymName: 'Test Gym' }) });
    const queued = f.jobs.jobs.filter(job => job.name === sendAlertJob);
    expect(queued).toHaveLength(1);
    await alerts.send(queued[0]!.payload, { jobId: queued[0]!.id, gymId: f.gymId, timezone: 'UTC', attempt: 1, clock: f.clock });
    const [sent] = f.email.messages.filter(message => message.to === 'desk@example.invalid');
    expect(sent!.subject).toBe('Cash or check owed back for a cancelled private lesson');
    expect(sent!.text).toContain('$80.00');
    expect(sent!.text).toContain(again.id);

    await f.payments.refund(f.context, (await paymentOf(f, again.id)).id, { ...usd(8000), reason: null });
    expect(await owed(f)).toBeUndefined();
    expect(await owedList(f)).toEqual([]);
  });

  it('and still unpaid: that invoice is voided, and nothing is refunded', async () => {
    const { f, row, invoiceId, again, refund } = await lostLesson();
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect((await f.read.invoice(again.id)).status).toBe('void');
    expect((await f.read.invoice(invoiceId)).status).toBe('paid');
    expect(await completed(f, row.id)).toBe(true);
    expect(refund).not.toHaveBeenCalled();
    expect(await owed(f)).toBeUndefined();
    await f.run(privateCancelNoticeJob);
    expect(studentTexts(f)).toEqual([expect.stringContaining('Your payment has already been refunded.')]);
  });

  it('on an invoice that can\'t be voided yet: the job fails, and its next run voids it', async () => {
    const { f, row, again } = await lostLesson();
    vi.spyOn(f.payments, 'voidInvoice').mockRejectedValueOnce(new AppError('unavailable', 'Stripe is unavailable'));
    await cancel(f, row.id);
    await expect(f.run(privateRefundJob)).rejects.toThrow('Stripe is unavailable');
    expect(await completed(f, row.id)).toBe(false);
    await f.run(privateRefundJob);
    expect((await f.read.invoice(again.id)).status).toBe('void');
    expect(await completed(f, row.id)).toBe(true);
  });

  it('by a bank debit still under way: the refund waits for it', async () => {
    const { f, row, again } = await lostLesson();
    const setStatus = (status: string) => db.forGym(f.gymId, tx => tx.update(invoices).set({ status }).where(eq(invoices.id, again.id)));
    await setStatus('processing');
    await cancel(f, row.id);
    await expect(f.run(privateRefundJob)).rejects.toThrow('waiting for a bank debit');
    await f.cancellation.resumeRefunds(f.gymId);
    expect(await completed(f, row.id)).toBe(false);
    await f.run(privateCancelNoticeJob);
    expect(studentTexts(f)).toEqual([expect.stringContaining('What\'s left of your payment will be refunded.')]);
    await setStatus('open');
    await pay(f, again, 'pay link');
    await f.run(privateRefundJob, 2);
    expect(await refunded(f, again.id)).toEqual([[again.id, 8000]]);
    expect(await completed(f, row.id)).toBe(true);
  });

  it('after a dispute over part of it: what each invoice still holds is refunded, together the lesson\'s price', async () => {
    const { f, row, invoiceId, again } = await lostLesson(3000);
    await pay(f, again, 'card');
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(await refunded(f, invoiceId, again.id)).toEqual([[invoiceId, 5000], [again.id, 3000]]);
    expect(await completed(f, row.id)).toBe(true);
  });

  it('while Stripe refuses the refund of the first payment: the other is refunded, and the job tries the first again', async () => {
    const { f, row, invoiceId, again } = await lostLesson(3000);
    await pay(f, again, 'card');
    await cancel(f, row.id);
    const first = (await paymentOf(f, invoiceId)).id, refund = f.payments.refund.bind(f.payments);
    const refused = vi.spyOn(f.payments, 'refund').mockImplementation(async (context, paymentId, input) => {
      if (paymentId === first) throw new AppError('conflict', 'Stripe refused this refund');
      return refund(context, paymentId, input);
    });
    await expect(f.run(privateRefundJob)).rejects.toThrow('Stripe refused this refund');
    expect(await refunded(f, invoiceId, again.id)).toEqual([[again.id, 3000]]);
    expect(await completed(f, row.id)).toBe(false);
    refused.mockRestore();
    await f.run(privateRefundJob, 2);
    expect(await refunded(f, invoiceId, again.id)).toEqual([[invoiceId, 5000], [again.id, 3000]]);
    expect(await completed(f, row.id)).toBe(true);
  });

  it('less what staff refunded of it before the cancellation', async () => {
    const { f, row, again } = await lostLesson();
    await pay(f, again, 'card');
    await f.payments.refund(f.context, (await paymentOf(f, again.id)).id, { ...usd(3000), reason: null });
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(await refunded(f, again.id)).toEqual([[again.id, 3000], [again.id, 5000]]);
  });

  it('and lost a second time: only the last invoice\'s money comes back', async () => {
    const { f, row, invoiceId, again } = await lostLesson();
    await pay(f, again, 'card');
    await lose(f, again.id, 8000);
    const last = await f.payments.collectAgain(f.context, again.id, usd(8000));
    await pay(f, last, 'card');
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect(await refunded(f, invoiceId, again.id, last.id)).toEqual([[last.id, 8000]]);
    expect(await completed(f, row.id)).toBe(true);
  });

  it.each([['the student in time', 'booker', 2, true], ['the gym', 'gym', 47, true], ['staff too late, which keeps the payment', 'staff', 47, false]] as const)(
    'can\'t be collected again once the lesson was cancelled by %s', async (_name, by, after, returned) => {
      const f = await cancelFixture(db), other = await cancelFixture(db);
      const row = await f.invoiceBooking('paid'), invoiceId = row.invoiceId!, elsewhere = await other.invoiceBooking('paid');
      await lose(f, invoiceId, 8000);
      await lose(other, elsewhere.invoiceId!, 8000);
      const left = async (of: CancelFixture, id: string) => (await of.payments.getInvoice(of.gymId, id)).collectAgain?.leftCents;
      expect(await left(f, invoiceId)).toBe(8000);
      later(f, after * 3_600_000);
      const actor = by === 'booker' ? { kind: 'link' as const } : { kind: 'staff' as const, userId: f.staffUser.id };
      await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by, actor });
      expect((await f.read.booking(row.id)).cancelReturned).toBe(returned);
      expect(await left(f, invoiceId)).toBe(returned ? 0 : 8000);
      const collect = () => f.payments.collectAgain(f.context, invoiceId, usd(8000));
      const refused = { code: 'conflict', details: { reason: ['lesson_cancelled'] } };
      if (returned) {
        await expect(collect()).rejects.toMatchObject(refused);
        // Nor once its refund has finished.
        await f.run(privateRefundJob, 2);
        expect(await completed(f, row.id)).toBe(true);
        await expect(collect()).rejects.toMatchObject(refused);
        expect(await db.forGym(f.gymId, tx => saleInvoices(tx, invoiceId))).toHaveLength(1);
      } else expect(await collect()).toMatchObject({ status: 'open', amountCents: 8000 });
      // Another gym's lesson, not cancelled, still can.
      expect(await left(other, elsewhere.invoiceId!)).toBe(8000);
      expect(await other.payments.collectAgain(other.context, elsewhere.invoiceId!, usd(8000))).toMatchObject({ status: 'open' });
    });

  it('nor when the invoice that had collected it is lost or voided after the cancellation', async () => {
    const { f, row, invoiceId, again } = await lostLesson();
    await cancel(f, row.id);
    await f.run(privateRefundJob, 2);
    expect((await f.read.invoice(again.id)).status).toBe('void');
    for (const id of [invoiceId, again.id]) {
      expect((await f.payments.getInvoice(f.gymId, id)).collectAgain).toMatchObject({ leftCents: 0 });
      await expect(f.payments.collectAgain(f.context, id, usd(8000))).rejects.toMatchObject({ details: { reason: ['lesson_cancelled'] } });
    }
  });

  /** An invoice that collects the lost payment of a lesson already cancelled, as an older release still let staff make. */
  async function collectCancelled(f: CancelFixture, invoiceId: string, amountCents: number) {
    const made = await f.payments.createOneOff(f.context, { source: 'custom', householdId: f.home.id, dueOn: '2027-03-08', description: 'Collected again', ...usd(amountCents) });
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ collectsInvoiceId: invoiceId }).where(eq(invoices.id, made.id)));
    return made;
  }

  it('on an invoice made after the cancellation, before its refund ran: voided too', async () => {
    const f = await cancelFixture(db), row = await f.invoiceBooking('paid');
    await lose(f, row.invoiceId!, 8000);
    await cancel(f, row.id);
    const again = await collectCancelled(f, row.invoiceId!, 8000);
    await f.run(privateRefundJob, 2);
    expect((await f.read.invoice(again.id)).status).toBe('void');
    expect(await completed(f, row.id)).toBe(true);
  });

  it('while the refund ran: the command stays open, and the next run settles the new invoice', async () => {
    const { f, row, invoiceId, again } = await lostLesson(3000);
    await pay(f, again, 'card');
    await cancel(f, row.id);
    const refund = f.payments.refund.bind(f.payments);
    let made: { id: string } | undefined;
    vi.spyOn(f.payments, 'refund').mockImplementation(async (...args) => {
      const result = await refund(...args);
      if (!made) { made = again; await lose(f, again.id, 3000); made = await collectCancelled(f, invoiceId, 3000); }
      return result;
    });
    await expect(f.run(privateRefundJob)).rejects.toThrow('collected again on a new invoice');
    expect(await completed(f, row.id)).toBe(false);
    await f.run(privateRefundJob);
    expect((await f.read.invoice(made!.id)).status).toBe('void');
    expect(await completed(f, row.id)).toBe(true);
    // The payment the bank took back meanwhile isn't refunded as well.
    expect(await refunded(f, invoiceId, again.id)).toEqual([[invoiceId, 5000]]);
  });

  describe('with Stripe disconnected', () => {
    it('is left to staff on the invoice that holds it, until they mark it refunded in Stripe', async () => {
      const { f, row, again, refund } = await lostLesson();
      await pay(f, again, 'card');
      await saveStripe(f, null);
      later(f);
      await cancel(f, row.id);
      await f.run(privateRefundJob, 2);
      expect(refund).not.toHaveBeenCalled();
      expect(await completed(f, row.id)).toBe(true);
      expect(await owed(f)).toMatchObject({ count: 1, totals: [usd(8000)], invoices: [{ invoiceId: again.id, ...usd(8000) }] });
      expect(await owedList(f)).toEqual([again.id]);
      await f.run(privateCancelNoticeJob);
      expect(studentTexts(f)).toEqual([expect.stringContaining('The gym will refund what\'s left of your payment itself.')]);
      expect((await f.payments.getInvoice(f.gymId, again.id)).stripeRefundLeftCents).toBe(8000);
      await f.payments.recordStripeRefund(f.context, again.id, usd(8000));
      expect(await owed(f)).toBeUndefined();
    });

    it('counts one lesson whose money is on two invoices once, and names both', async () => {
      const { f, row, invoiceId, again } = await lostLesson(3000);
      await pay(f, again, 'card');
      await saveStripe(f, null);
      later(f);
      await cancel(f, row.id);
      await f.run(privateRefundJob, 2);
      expect((await f.read.audits(privateRefundOwedAction)).map(event => event.after)).toMatchObject([{ ...usd(8000), stripeDisconnected: true }]);
      const now = await owed(f);
      expect(now).toMatchObject({ count: 1, totals: [usd(8000)], invoiceCount: 2 });
      expect(now!.invoices).toMatchObject([{ invoiceId, ...usd(5000) }, { invoiceId: again.id, ...usd(3000) }]);
      expect((await owedList(f)).sort()).toEqual([invoiceId, again.id].sort());
    });

    /** Sends the lesson's one staff alert, to a reader of English and one of Portuguese, and answers each one's text and HTML. */
    async function alertOf(f: CancelFixture) {
      const alerts = createBillingAlerts({ scope: db.forGym, clock: f.clock, jobs: f.jobs, settings,
        accounts: { staffLogins: async () => [{ userId: 'en', email: 'en@example.invalid' }, { userId: 'pt', email: 'pt@example.invalid' }] },
        prepare: async () => ({ email: f.email, origin: 'https://gym.example.com', gymName: 'Test Gym' }) });
      const queued = f.jobs.jobs.filter(job => job.name === sendAlertJob);
      expect(queued).toHaveLength(1);
      const payload = { ...queued[0]!.payload as object, languages: { gym: 'en', staff: { pt: 'pt-BR' } } };
      for (let attempt = 1; attempt <= 2; attempt++)
        await alerts.send(payload, { jobId: queued[0]!.id, gymId: f.gymId, timezone: 'UTC', attempt, clock: f.clock });
      const sent = (to: string) => {
        const messages = f.email.messages.filter(message => message.to === to);
        expect(messages).toHaveLength(1);
        return { text: messages[0]!.text.replace(/\s+/g, ' '), html: messages[0]!.html };
      };
      return { en: sent('en@example.invalid'), pt: sent('pt@example.invalid') };
    }
    const links = (html: string) => [...html.matchAll(/\/admin\/billing\/invoices\/([0-9a-f-]+)/g)].map(match => match[1]);

    it('names the card invoice and the cash invoice, each with its own amount', async () => {
      const { f, row, invoiceId, again } = await lostLesson(3000);
      await pay(f, again, 'cash');
      await saveStripe(f, null);
      later(f);
      await cancel(f, row.id);
      const { en, pt } = await alertOf(f), { number } = await f.read.invoice(invoiceId);
      expect(en.text).toContain(`Refund $50.00 in your Stripe Dashboard (invoice ${number}).`);
      expect(en.text).toContain(`Another $30.00 was paid by cash, check or another way: hand it back, then record the refund on invoice ${again.number}.`);
      expect(pt.text).toContain(`Reembolse US$ 50,00 no painel da Stripe (fatura ${number}).`);
      expect(pt.text).toContain(`Outros US$ 30,00 foram pagos em dinheiro, cheque ou outra forma: devolva o valor e depois registre o reembolso na fatura ${again.number}.`);
      for (const { html } of [en, pt]) expect(links(html)).toEqual([invoiceId, again.id]);
      expect(en.text).toContain(`Open invoice ${number}`);
      expect(pt.text).toContain(`Abrir a fatura ${again.number}`);
    });

    it('names both card invoices, each with its own amount, and the one with a dispute to check', async () => {
      const { f, row, invoiceId, again } = await lostLesson(3000);
      await pay(f, again, 'card');
      const payment = await paymentOf(f, again.id);
      await createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: transitions(f) })
        .dispute(f.gymId, payment, { id: 'dp_open', chargeId: payment.paymentIntentId!, amount: 3000, status: 'open' });
      await saveStripe(f, null);
      later(f);
      await cancel(f, row.id);
      const { en, pt } = await alertOf(f), { number } = await f.read.invoice(invoiceId);
      expect(en.text).toContain('Refund $80.00 in your Stripe Dashboard: ');
      expect(en.text).toContain(`$50.00 on invoice ${number} and $30.00 on invoice ${again.number}.`);
      expect(en.text).toContain(`A card or bank payment on invoice ${again.number} is disputed.`);
      expect(en.text).not.toContain(`A card or bank payment on invoice ${number} is disputed.`);
      expect(pt.text).toContain('Reembolse US$ 80,00 no painel da Stripe: ');
      expect(pt.text).toContain(`US$ 50,00 na fatura ${number} e US$ 30,00 na fatura ${again.number}.`);
      expect(pt.text).toContain(`Um pagamento com cartão ou débito bancário da fatura ${again.number} está em contestação.`);
      for (const { html } of [en, pt]) expect(links(html)).toEqual([invoiceId, again.id]);
    });

    it('asks for what Stripe took beyond the invoice that collected it again too', async () => {
      const { f, row, again } = await lostLesson(3000);
      await pay(f, again, 'pay link');
      // Stripe took $45.00 for the second invoice's $30.00.
      const { paymentIntentId } = await paymentOf(f, again.id);
      await db.forGym(f.gymId, tx => tx.insert(invoicePaymentIntents).values({ id: uuidv7(), gymId: f.gymId, invoiceId: again.id, kind: 'review',
        reviewReason: 'checkout_refused', paymentIntentId: paymentIntentId!, checkoutSessionId: 'cs_again', mismatch: 'amount', reportedAmountCents: 4500,
        reportedCurrency: 'USD', recordedAt: f.clock.now(), resolvedAt: f.clock.now(), resolvedCode: 'recorded' }));
      await saveStripe(f, null);
      later(f);
      await cancel(f, row.id);
      await f.run(privateRefundJob, 2);
      expect(await owed(f)).toMatchObject({ count: 1, totals: [usd(8000)], invoiceCount: 2 });
      expect(await db.forGym(f.gymId, tx => privateRefundOwed(tx, row.id))).toMatchObject({ processorCents: 8000, excessCents: 1500 });
    });

    it('voids the unpaid one also when the rest was already left to staff', async () => {
      const { f, row, invoiceId, again } = await lostLesson(3000);
      await saveStripe(f, null);
      later(f);
      await cancel(f, row.id);
      expect(await completed(f, row.id)).toBe(true);
      await f.run(privateRefundJob, 2);
      expect((await f.read.invoice(again.id)).status).toBe('void');
      expect(await owed(f)).toMatchObject({ count: 1, invoices: [{ invoiceId, ...usd(5000) }] });
    });

    it.each([[3000, true], [8000, false]])('while a bank debit collects the %i lost, a used-up job is queued again only when something is held: %s',
      async (lost, held) => {
        const { f, row, invoiceId, again, refund } = await lostLesson(lost);
        await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'processing' }).where(eq(invoices.id, again.id)));
        refund.mockRejectedValue(new Error('Stripe refused the key'));
        f.jobs.handle(privateRefundJob, (_payload, context) => f.cancellation.settleRefund(context.gymId, row.id));
        for (const name of [privateCancelNoticeJob, sendAlertJob]) f.jobs.handle(name, async () => {});
        await cancel(f, row.id);
        /** Runs the queue until nothing is due, moving on past its longest retry delay before each run. */
        const drain = async () => { do later(f, 365 * 86_400_000); while (await f.jobs.runNext()); };
        const status = () => f.jobs.jobs.filter(job => job.name === privateRefundJob).map(job => job.status);
        await drain();
        expect(status()).toEqual(['failed']);
        await saveStripe(f, null);
        await f.cancellation.resumeRefunds(f.gymId);
        expect(status()).toEqual([held ? 'queued' : 'failed']);
        await drain();
        // What the first invoice holds is left to staff at once; the job itself still waits for the debit.
        expect(await completed(f, row.id)).toBe(held);
        const now = await owed(f);
        if (held) expect(now).toMatchObject({ count: 1, invoices: [{ invoiceId, ...usd(5000) }] });
        else expect(now).toBeUndefined();
      });

    it('voids the unpaid one when the bank took everything back', async () => {
      const { f, row, again } = await lostLesson();
      await saveStripe(f, null);
      later(f);
      await cancel(f, row.id);
      await f.run(privateRefundJob, 2);
      expect((await f.read.invoice(again.id)).status).toBe('void');
      expect(await completed(f, row.id)).toBe(true);
      expect(await owed(f)).toBeUndefined();
    });
  });

  it('keeps gyms apart', async () => {
    const a = await lostLesson(), b = await lostLesson();
    await pay(a.f, a.again, 'cash');
    await cancel(a.f, a.row.id);
    // Gym B reaches neither the lesson nor its invoices.
    await expect(cancel(b.f, a.row.id)).rejects.toMatchObject({ code: 'not_found' });
    await b.f.cancellation.settleRefund(b.f.gymId, a.row.id);
    expect(await completed(a.f, a.row.id)).toBe(false);
    expect(await db.forGym(b.f.gymId, tx => saleInvoices(tx, a.invoiceId))).toEqual([]);
    expect(await db.forGym(b.f.gymId, tx => collectingInvoices(tx, [a.invoiceId]))).toEqual([]);
    await a.f.run(privateRefundJob);
    expect(await owed(a.f)).toMatchObject({ count: 1, invoices: [{ invoiceId: a.again.id }] });
    expect(await owed(b.f)).toBeUndefined();
    expect((await b.f.read.invoice(b.again.id)).status).toBe('open');
  });
});
