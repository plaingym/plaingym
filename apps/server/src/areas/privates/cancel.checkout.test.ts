// SPDX-License-Identifier: AGPL-3.0-only
// A cancelled lesson whose invoice had a completed Checkout waiting for staff: its void finishes once that ended, however long it took.
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { invoicePaymentIntents, invoices, payments, privateBookingRefunds, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import type { ChargeOutcome } from '../../infra/payments/index.js';
import { createDisputeRefundWriter } from '../billing/disputes-refunds.js';
import { createPaymentService } from '../billing/payments.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { clearTestReviews } from '../billing/transitions/refused-checkout.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { privateCancelNoticeJob, privateRefundJob, privateVoidJob, queueReviewedVoids } from './cancel.js';
import { cancelFixture, hours } from './cancel.test-helper.js';

const db = useTestDatabase();

/**
 * An $80 lesson whose payment page Stripe completed for $90, cancelled, with the void's attempts used up on that. With
 * `collected`, the page was of the invoice staff made after a lost dispute took the lesson's payment back, which its refund job voids.
 * With `attempts`, only so many of the 25 have run.
 */
async function usedUp(collected = false, attempts?: number) {
  const f = await cancelFixture(db), row = await f.invoiceBooking(collected ? 'paid' : 'open'), job = collected ? privateRefundJob : privateVoidJob;
  let invoiceId = row.invoiceId!;
  if (collected) {
    const [payment] = await db.forGym(f.gymId, tx => tx.select().from(payments).where(eq(payments.invoiceId, invoiceId)));
    await createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: createInvoiceTransitions({ scope: db.forGym, clock: f.clock }) })
      .dispute(f.gymId, payment!, { id: 'dp_lost', chargeId: payment!.paymentIntentId!, amount: 8000, status: 'lost' });
    invoiceId = (await f.payments.collectAgain(f.context, invoiceId, { amountCents: 8000, currency: 'USD' })).id;
  }
  const page = await f.provider.createCheckout({ mode: 'payment', customerId: 'cus_fixture', amount: 9000, currency: 'usd', invoiceId,
    successUrl: 'https://gym.example.test/ok', cancelUrl: 'https://gym.example.test/no', saveForOffSession: false, idempotencyKey: 'lesson-page' });
  const paymentIntentId = f.provider.completeCheckout(page.id).chargeId!;
  await db.forGym(f.gymId, tx => tx.update(invoices).set({ checkoutSessionId: page.id,
    checkoutExpiresAt: new Date(f.clock.now().getTime() + hours(1)) }).where(eq(invoices.id, invoiceId)));
  const transitions = createInvoiceTransitions({ scope: db.forGym, clock: f.clock }), context = { gymId: f.gymId, actor: { kind: 'system' as const } };
  const service = createPaymentService({ scope: db.forGym, clock: f.clock, settings: createGymSettingsAccessor({ scope: db.forGym }), jobs: f.jobs,
    recovery: f.jobs, paymentsFor: async () => f.provider, transitions });
  f.jobs.handle(privateVoidJob, () => f.cancellation.settleVoid(f.gymId, row.id));
  f.jobs.handle(privateRefundJob, () => f.cancellation.settleRefund(f.gymId, row.id));
  f.jobs.handle(privateCancelNoticeJob, async () => {});
  /** Runs the queue until nothing is due, moving on past the in-memory queue's longest retry delay before each run. */
  const drain = async () => {
    do f.clock.set(new Date(f.clock.now().getTime() + hours(24 * 365))); while (await f.jobs.runNext());
  };
  const status = () => f.jobs.jobs.filter(({ name }) => name === job).map(({ status: now }) => now);
  const review = async () => (await db.forGym(f.gymId, tx => tx.select().from(invoicePaymentIntents)))[0]!;
  expect((await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: { kind: 'link' } })).outcome).toBe(collected ? 'refunded' : 'voided');
  // The void or refund job was queued first, so it runs before the notice each time.
  if (attempts) for (let attempt = 1; attempt <= attempts; attempt++) {
    f.clock.set(new Date(f.clock.now().getTime() + hours(24 * 365)));
    await f.jobs.runNext();
  } else await drain();
  expect(f.jobs.jobs.find(({ name }) => name === job)).toMatchObject(attempts ? { status: 'queued', attempt: attempts } : { status: 'failed' });
  expect(await review()).toMatchObject({ reviewReason: 'checkout_refused', mismatch: 'amount', resolvedAt: null });
  return { f, row, invoiceId, paymentIntentId, transitions, context, service, drain, status, review,
    refund: vi.spyOn(f.provider, 'refund'),
    settle: (action: 'record' | 'release') => service.settleCheckout(f.context, invoiceId, { confirm: { paymentIntentId, action } }) };
}
type Lesson = Awaited<ReturnType<typeof usedUp>>;

describe('the void of a cancelled lesson that waited for staff to settle its Checkout until its attempts ran out', () => {
  it('stays failed while the Checkout still waits', async () => {
    const l = await usedUp();
    await l.f.cancellation.resumeRefunds(l.f.gymId);
    expect(l.status()).toEqual(['failed']);
  });

  it.each([['let go of it', 'release', 'void', []], ['recorded it', 'record', 'refunded', [8000]]] as const)(
    'runs again at once when staff %s', async (_name, action, ended, refunded) => {
      const l = await usedUp();
      await l.settle(action);
      expect(l.status()).toEqual(['queued']);
      // A repeated click and the hourly run leave the queued job alone.
      await l.settle(action);
      await l.f.cancellation.resumeRefunds(l.f.gymId);
      expect(l.status()).toEqual(['queued']);
      await l.drain();
      expect(l.status()).toEqual(['completed']);
      expect((await l.f.read.invoice(l.invoiceId)).status).toBe(ended);
      expect(l.refund.mock.calls.map(([request]) => request.amount)).toEqual(refunded);
      const jobs = l.f.jobs.jobs.length;
      await l.f.cancellation.resumeRefunds(l.f.gymId);
      await l.drain();
      expect(l.f.jobs.jobs).toHaveLength(jobs);
      expect(l.refund).toHaveBeenCalledTimes(refunded.length);
    });

  it.each<[string, string, (l: Lesson) => Promise<unknown>, string, number[]]>([
    ['Stripe reported that the payment failed', 'failed', async l => l.transitions.refuseCheckout(l.context, { outcome: {
      ...await l.f.provider.findCharge({ kind: 'charge', id: l.paymentIntentId }), status: 'failed', code: 'declined' } as Exclude<ChargeOutcome, { status: 'unknown' }> }), 'void', []],
    ['the payment came to match', 'matched', async l => {
      await db.forGym(l.f.gymId, tx => tx.update(invoicePaymentIntents).set({ mismatch: 'unresolved' }));
      await l.transitions.cardSucceeded(l.context, { invoiceId: l.invoiceId, paymentId: uuidv7(), paymentIntentId: l.paymentIntentId, chargeId: 'ch_matched',
        paidAt: l.f.clock.now().toISOString(), amountCents: 8000, currency: 'USD', method: 'card' });
    }, 'refunded', [8000]],
    ['a switch to a live key cleared it', 'test_cleared', l => db.forGym(l.f.gymId, async tx => {
      await clearTestReviews(tx, l.context, l.f.clock);
      await tx.update(invoices).set({ checkoutSessionId: null, checkoutExpiresAt: null });
    }), 'void', []],
  ])('runs again within the hour when %s', async (_name, resolvedCode, end, ended, refunded) => {
    const l = await usedUp();
    await end(l);
    expect(await l.review()).toMatchObject({ resolvedCode });
    expect(l.status()).toEqual(['failed']);
    await l.f.cancellation.resumeRefunds(l.f.gymId);
    expect(l.status()).toEqual(['queued']);
    await l.drain();
    expect(l.status()).toEqual(['completed']);
    expect((await l.f.read.invoice(l.invoiceId)).status).toBe(ended);
    expect(l.refund.mock.calls.map(([request]) => request.amount)).toEqual(refunded);
  });

  it.each([['let go of it', 'release', 'void', []], ['recorded it', 'record', 'refunded', [8000]]] as const)(
    'as does the refund job, when the Checkout paid an invoice that collects a lost payment again and staff %s', async (_name, action, ended, refunded) => {
      const l = await usedUp(true);
      await l.f.cancellation.resumeRefunds(l.f.gymId);
      expect(l.status()).toEqual(['failed']);
      await l.settle(action);
      expect(l.status()).toEqual(['queued']);
      await l.drain();
      expect(l.status()).toEqual(['completed']);
      expect((await l.f.read.invoice(l.invoiceId)).status).toBe(ended);
      expect((await l.f.read.invoice(l.row.invoiceId!)).status).toBe('paid');
      expect(l.refund.mock.calls.map(([request]) => request.amount)).toEqual(refunded);
      await l.f.cancellation.resumeRefunds(l.f.gymId);
      expect(l.status()).toEqual(['completed']);
    });

  it('also when the refund itself had already been left to staff', async () => {
    const l = await usedUp(true);
    await db.forGym(l.f.gymId, tx => tx.update(privateBookingRefunds).set({ completedAt: l.f.clock.now() }));
    await l.settle('release');
    await l.drain();
    expect(l.status()).toEqual(['completed']);
    expect((await l.f.read.invoice(l.invoiceId)).status).toBe('void');
    expect(l.refund).not.toHaveBeenCalled();
  });

  it('is written again when the queue has deleted the failed job', async () => {
    const l = await usedUp();
    await l.settle('release');
    const enqueue = vi.fn(async () => ({ jobId: uuidv7() }));
    await queueReviewedVoids({ scope: db.forGym, clock: l.f.clock, jobs: { enqueue }, recovery: { failedJobs: async () => [] } }, l.f.gymId);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(privateVoidJob, { bookingId: l.row.id }, expect.objectContaining({ gymId: l.f.gymId }), expect.anything());
  });

  describe('whose review had ended before the last attempt failed', () => {
    /** The payer's bank debit of the lesson's own price starts settling, which ends its review; the job's last attempts then fail on it. */
    async function outlasted(collected: boolean) {
      const l = await usedUp(collected, 20), { invoiceId, paymentIntentId } = l;
      await db.forGym(l.f.gymId, tx => tx.update(invoicePaymentIntents).set({ mismatch: 'unresolved' }).where(eq(invoicePaymentIntents.reviewReason, 'checkout_refused')));
      await l.transitions.paymentProcessing(l.context, { invoiceId, paymentIntentId });
      const [review] = await db.forGym(l.f.gymId, tx => tx.select().from(invoicePaymentIntents).where(eq(invoicePaymentIntents.reviewReason, 'checkout_refused')));
      expect(review).toMatchObject({ resolvedCode: 'matched' });
      await l.drain();
      expect(l.status()).toEqual(['failed']);
      expect((await l.f.read.invoice(invoiceId)).status).toBe('processing');
      const resume = () => l.f.cancellation.resumeRefunds(l.f.gymId);
      // Nothing to do while the debit is under way.
      await resume();
      expect(l.status()).toEqual(['failed']);
      const succeed = () => l.transitions.cardSucceeded(l.context, { invoiceId, paymentId: uuidv7(), paymentIntentId, chargeId: 'ch_debit',
        paidAt: l.f.clock.now().toISOString(), amountCents: 8000, currency: 'USD', method: 'bank_debit' });
      return { ...l, resume, succeed };
    }

    it.each([['the lesson\'s own invoice', false], ['an invoice that collects its lost payment again', true]])(
      'runs once more when the bank debit of %s succeeds, and refunds it once', async (_name, collected) => {
        const l = await outlasted(collected), other = await cancelFixture(db);
        await l.succeed();
        await l.f.cancellation.resumeRefunds(other.gymId);
        expect(l.status()).toEqual(['failed']);
        await l.resume();
        expect(l.status()).toEqual(['queued']);
        await l.drain();
        expect(l.status()).toEqual(['completed']);
        expect((await l.f.read.invoice(l.invoiceId)).status).toBe('refunded');
        await l.resume();
        await l.drain();
        expect(l.refund.mock.calls.map(([request]) => request.amount)).toEqual([8000]);
      });

    it('runs once more when the bank debit fails, and voids the invoice', async () => {
      const l = await outlasted(false);
      await db.forGym(l.f.gymId, tx => tx.update(invoices).set({ status: 'open', checkoutSessionId: null, checkoutExpiresAt: null }).where(eq(invoices.id, l.invoiceId)));
      await l.resume();
      await l.drain();
      expect(l.status()).toEqual(['completed']);
      expect((await l.f.read.invoice(l.invoiceId)).status).toBe('void');
      expect(l.refund).not.toHaveBeenCalled();
    });

    it('never asks Stripe again for a refund it refused, whose acknowledged failure stays so', async () => {
      const l = await outlasted(true);
      await l.succeed();
      l.refund.mockRejectedValue(new Error('Refused'));
      await l.resume();
      await l.drain();
      const [failed] = l.f.jobs.jobs.filter(job => job.name === privateRefundJob), asked = l.refund.mock.calls.length;
      expect(failed).toMatchObject({ status: 'failed' });
      await l.f.jobs.acknowledgeFailed(failed!.id, { gymId: l.f.gymId, at: l.f.clock.now() });
      await l.resume();
      await l.drain();
      expect(l.f.jobs.jobs.find(job => job.id === failed!.id)).toMatchObject({ status: 'failed', acknowledgedAt: expect.any(Date) });
      expect(l.refund).toHaveBeenCalledTimes(asked);
    });

    it('waits while another of the lesson\'s invoices is being paid by a bank debit', async () => {
      const l = await outlasted(true);
      await l.succeed();
      const second = await l.f.payments.createOneOff(l.f.context, { source: 'custom', householdId: l.f.home.id, dueOn: '2027-03-08',
        description: 'Collected again', amountCents: 8000, currency: 'USD' });
      const set = (status: string) => db.forGym(l.f.gymId, tx => tx.update(invoices).set({ status, collectsInvoiceId: l.row.invoiceId! }).where(eq(invoices.id, second.id)));
      await set('processing');
      await l.resume();
      expect(l.status()).toEqual(['failed']);
      await set('open');
      await l.resume();
      expect(l.status()).toEqual(['queued']);
    });

    it('runs once more when the last attempt had still found the Checkout waiting', async () => {
      const l = await usedUp(false, 24), voidInvoice = l.f.payments.voidInvoice.bind(l.f.payments);
      vi.spyOn(l.f.payments, 'voidInvoice').mockImplementationOnce(async (...args) => {
        try { return await voidInvoice(...args); }
        finally {
          // Staff let go of it right after this attempt read it, while the job still runs.
          await l.settle('release');
          l.f.clock.set(new Date(l.f.clock.now().getTime() + 1000));
        }
      });
      await l.drain();
      expect(l.status()).toEqual(['failed']);
      await l.f.cancellation.resumeRefunds(l.f.gymId);
      expect(l.status()).toEqual(['queued']);
      await l.drain();
      expect(l.status()).toEqual(['completed']);
      expect((await l.f.read.invoice(l.invoiceId)).status).toBe('void');
    });
  });

  it('is left failed when its attempts run out again for another reason, and in another gym', async () => {
    const l = await usedUp(), other = await cancelFixture(db);
    await l.f.cancellation.resumeRefunds(other.gymId);
    const voided = vi.spyOn(l.f.payments, 'voidInvoice').mockRejectedValue(new Error('Stripe is down'));
    await l.settle('release');
    await l.drain();
    expect(l.status()).toEqual(['failed']);
    await l.f.cancellation.resumeRefunds(l.f.gymId);
    expect(l.status()).toEqual(['failed']);
    expect(voided).toHaveBeenCalledTimes(25);
  });
});
