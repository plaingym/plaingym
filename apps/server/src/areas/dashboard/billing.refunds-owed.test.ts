// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { payments as paymentRows, refunds as refundRows } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { billingDashboardResponseSchema } from '@plaingym/shared/contracts';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { manualPaymentsOwed } from '../billing/alerts/refund-owed.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { privateRefundJob } from '../privates/cancel.js';
import { cancelFixture, fixtureNow, hours, lessonStart, type CancelFixture } from '../privates/cancel.test-helper.js';
import { createBillingDashboardService } from './billing.js';

const db = useTestDatabase();
const gymSettings = createGymSettingsAccessor({ scope: db.forGym });
const response = (f: CancelFixture, settings: GymSettingsAccessor = gymSettings) => createBillingDashboardService({ scope: db.forGym, settings })
  .get({ gymId: f.gymId, roles: ['owner'], clock: f.clock });
const read = (f: CancelFixture) => response(f).then(result => result.data);
type Method = 'cash' | 'check' | 'other';
const pay = (f: CancelFixture, invoiceId: string, method: Method = 'cash') =>
  f.payments.manualPayment(f.context, invoiceId, { amountCents: 8000, currency: 'USD', method, reference: null, paidAt: fixtureNow.toISOString() });
/** The gym's invoice list filtered to the invoices owed back in cash. */
const owedList = (f: CancelFixture) => f.payments.listInvoices(f.gymId, { refundOwed: 'cash', limit: 100, offset: 0 });
/** Sets a refund's status in the database, as a settled failure or cancellation would leave it. */
const settle = (f: CancelFixture, refundId: string, status: 'failed' | 'canceled') =>
  db.forGym(f.gymId, tx => tx.update(refundRows).set({ status }).where(eq(refundRows.id, refundId)));

/** A private lesson paid in cash (or by check or another way), cancelled in time by its booker, so the gym owes it back. */
async function cashCancellation(f: CancelFixture, method: Method = 'cash', beforeCancel?: (invoiceId: string) => Promise<void>) {
  const row = await f.invoiceBooking('open');
  await pay(f, row.invoiceId!, method);
  await beforeCancel?.(row.invoiceId!);
  const result = await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: { kind: 'link' } });
  expect(result.outcome).toBe('refunded');
  await f.run(privateRefundJob);
  const [payment] = await db.forGym(f.gymId, tx => tx.select().from(paymentRows).where(eq(paymentRows.invoiceId, row.invoiceId!)));
  return { row, payment: payment! };
}

describe('cash owed back for cancelled private lessons on the billing dashboard', () => {
  it('counts a cash-paid cancellation with its amount, and drops it once staff record its refund', async () => {
    const f = await cancelFixture(db);
    expect((await read(f)).refundsOwed).toBeUndefined();
    const { row, payment } = await cashCancellation(f);
    expect((await read(f)).refundsOwed).toEqual({ count: 1, totals: [{ amountCents: 8000, currency: 'USD' }],
      invoices: [{ invoiceId: row.invoiceId, number: expect.any(Number), amountCents: 8000, currency: 'USD' }], invoiceCount: 1 });

    // A part refund leaves the rest owed; the rest clears it.
    await f.payments.refund(f.context, payment.id, { amountCents: 3000, currency: 'USD', reason: null });
    expect((await read(f)).refundsOwed).toEqual({ count: 1, totals: [{ amountCents: 5000, currency: 'USD' }],
      invoices: [{ invoiceId: row.invoiceId, number: expect.any(Number), amountCents: 5000, currency: 'USD' }], invoiceCount: 1 });
    await f.payments.refund(f.context, payment.id, { amountCents: 5000, currency: 'USD', reason: null });
    expect((await read(f)).refundsOwed).toBeUndefined();
    // The other widgets are unchanged by it.
    expect((await read(f)).widgets.map(widget => widget.id)).toEqual(['mrr', 'past_due', 'upcoming_charges']);
  });

  it('sums several lessons and leaves out ones paid by card, kept, or still on the books', async () => {
    const f = await cancelFixture(db);
    const first = await cashCancellation(f), second = await cashCancellation(f);
    // A card-paid lesson is refunded through the processor, so nothing is owed back in person.
    const card = await f.invoiceBooking('paid');
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: card.id, by: 'booker', actor: { kind: 'link' } });
    await f.run(privateRefundJob);
    // A cash-paid lesson that wasn't cancelled owes nothing.
    const kept = await f.invoiceBooking('open');
    await pay(f, kept.invoiceId!);
    const owed = (await read(f)).refundsOwed;
    expect(owed).toMatchObject({ count: 2, totals: [{ amountCents: 16000, currency: 'USD' }] });
    // Each owed invoice is named once, in invoice number order.
    const numbers = await Promise.all([first, second].map(({ row }) => f.read.invoice(row.invoiceId!).then(invoice => invoice.number)));
    expect(numbers[0]).toBeLessThan(numbers[1]!);
    expect(owed?.invoices).toEqual([first, second].map(({ row }, index) =>
      ({ invoiceId: row.invoiceId, number: numbers[index], amountCents: 8000, currency: 'USD' })));
    expect(owed?.invoiceCount).toBe(2);
  });

  it('names the 20 lowest-numbered owed invoices while counting every owed lesson', async () => {
    const f = await cancelFixture(db);
    const owedInvoices: string[] = [];
    for (let index = 0; index < 21; index++) {
      const row = await f.invoiceBooking('open');
      await pay(f, row.invoiceId!);
      const result = await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: { kind: 'link' } });
      expect(result.outcome).toBe('refunded');
      owedInvoices.push(row.invoiceId!);
    }
    await f.run(privateRefundJob);
    const numbered = await Promise.all(owedInvoices.map(id => f.read.invoice(id)));
    const lowest = numbered.sort((a, b) => a.number! - b.number!).slice(0, 20);
    const result = await response(f);
    expect(billingDashboardResponseSchema.safeParse(result).success).toBe(true);
    expect(result.data.refundsOwed).toMatchObject({ count: 21, invoiceCount: 21,
      totals: [{ amountCents: 21 * 8000, currency: 'USD' }] });
    expect(result.data.refundsOwed?.invoices).toEqual(lowest.map(invoice =>
      ({ invoiceId: invoice.id, number: invoice.number, amountCents: 8000, currency: 'USD' })));
  });

  it('shows a gym only its own', async () => {
    const a = await cancelFixture(db), b = await cancelFixture(db);
    const bOwed = [await cashCancellation(b), await cashCancellation(b)].map(({ row }) => row.invoiceId);
    expect((await read(a)).refundsOwed).toBeUndefined();
    const { row } = await cashCancellation(a);
    const ownA = (await read(a)).refundsOwed, ownB = (await read(b)).refundsOwed;
    expect(ownA).toMatchObject({ count: 1, invoiceCount: 1, totals: [{ amountCents: 8000, currency: 'USD' }] });
    expect(ownB).toMatchObject({ count: 2, invoiceCount: bOwed.length, totals: [{ amountCents: 16000, currency: 'USD' }] });
    expect(ownA?.invoices.map(invoice => invoice.invoiceId)).toEqual([row.invoiceId]);
    expect(ownB?.invoices.map(invoice => invoice.invoiceId).sort()).toEqual([...bOwed].sort());
    const listA = await owedList(a), listB = await owedList(b);
    expect(listA.data.map(invoice => invoice.id)).toEqual([row.invoiceId]);
    expect(listA.pagination.total).toBe(1);
    expect(listB.data.map(invoice => invoice.id).sort()).toEqual([...bOwed].sort());
    expect(listB.pagination.total).toBe(2);
  });

  it('lists every invoice owed back, as many as the dashboard counts', async () => {
    const f = await cancelFixture(db);
    const owedInvoices: string[] = [];
    for (let index = 0; index < 21; index++) {
      const row = await f.invoiceBooking('open');
      await pay(f, row.invoiceId!);
      const result = await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: row.id, by: 'booker', actor: { kind: 'link' } });
      expect(result.outcome).toBe('refunded');
      owedInvoices.push(row.invoiceId!);
    }
    // A card-paid lesson is refunded through the processor; a cash-paid one not cancelled owes nothing.
    const card = await f.invoiceBooking('paid');
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: card.id, by: 'booker', actor: { kind: 'link' } });
    const kept = await f.invoiceBooking('open');
    await pay(f, kept.invoiceId!);
    await f.run(privateRefundJob);
    const list = await owedList(f);
    expect(list.pagination.total).toBe(21);
    expect(list.pagination.total).toBe((await read(f)).refundsOwed?.invoiceCount);
    const ids = list.data.map(invoice => invoice.id);
    expect([...ids].sort()).toEqual([...owedInvoices].sort());
    expect(ids).not.toContain(card.invoiceId);
    expect(ids).not.toContain(kept.invoiceId);
    const last = await f.payments.listInvoices(f.gymId, { refundOwed: 'cash', limit: 20, offset: 20 });
    expect(last.data).toHaveLength(1);
    expect(last.pagination.total).toBe(21);
    const all = (await f.payments.listInvoices(f.gymId, { limit: 100, offset: 0 })).data.map(invoice => invoice.id);
    expect(all).toContain(card.invoiceId);
    expect(all).toContain(kept.invoiceId);
  });

  it('drops an invoice from the list once its refund is recorded, and lists it again when that refund failed', async () => {
    const f = await cancelFixture(db);
    const { row, payment } = await cashCancellation(f);
    const ids = async () => (await owedList(f)).data.map(invoice => invoice.id);
    expect(await ids()).toEqual([row.invoiceId]);
    await f.payments.refund(f.context, payment.id, { amountCents: 3000, currency: 'USD', reason: null });
    expect(await ids()).toEqual([row.invoiceId]);
    await f.payments.refund(f.context, payment.id, { amountCents: 5000, currency: 'USD', reason: null });
    expect((await owedList(f)).pagination.total).toBe(0);

    const second = await cashCancellation(f);
    await f.payments.refund(f.context, second.payment.id, { amountCents: 8000, currency: 'USD', reason: null });
    expect((await owedList(f)).pagination.total).toBe(0);
    const [refund] = await db.forGym(f.gymId, tx => tx.select().from(refundRows).where(eq(refundRows.paymentId, second.payment.id)));
    await settle(f, refund!.id, 'failed');
    const list = await owedList(f);
    expect(list.data.map(invoice => invoice.id)).toEqual([second.row.invoiceId]);
    expect(list.pagination.total).toBe(1);
  });

  it('still shows the cash owed back while a currency mismatch makes the other widgets unavailable', async () => {
    const f = await cancelFixture(db);
    await cashCancellation(f);
    await f.invoiceBooking('open'); // An open USD invoice due today.
    const changed: GymSettingsAccessor = { ...gymSettings, async get(gymId) { return { ...await gymSettings.get(gymId), currency: 'CAD' }; } };
    const result = await response(f, changed);
    expect(billingDashboardResponseSchema.safeParse(result).success).toBe(true);
    expect(result.data.currency).toBe('CAD');
    expect(result.data.refundsOwed).toMatchObject({ count: 1, totals: [{ amountCents: 8000, currency: 'USD' }] });
    expect(result.data.widgets.map(widget => [widget.id, widget.status])).toEqual(
      [['mrr', 'unavailable'], ['past_due', 'unavailable'], ['upcoming_charges', 'unavailable']]);
  });

  it('owes the lesson again when its refund failed or was canceled', async () => {
    const f = await cancelFixture(db);
    const { payment } = await cashCancellation(f);
    await f.payments.refund(f.context, payment.id, { amountCents: 3000, currency: 'USD', reason: null });
    expect((await read(f)).refundsOwed?.totals).toEqual([{ amountCents: 5000, currency: 'USD' }]);
    const [refund] = await db.forGym(f.gymId, tx => tx.select().from(refundRows).where(eq(refundRows.paymentId, payment.id)));
    for (const status of ['failed', 'canceled'] as const) {
      await settle(f, refund!.id, status);
      expect((await read(f)).refundsOwed).toMatchObject({ count: 1, totals: [{ amountCents: 8000, currency: 'USD' }] });
    }
  });

  it('counts lessons paid by check and by another way', async () => {
    const f = await cancelFixture(db);
    await cashCancellation(f, 'check');
    await cashCancellation(f, 'other');
    expect((await read(f)).refundsOwed).toMatchObject({ count: 2, totals: [{ amountCents: 16000, currency: 'USD' }] });
  });

  it('leaves out a cancellation that kept the payment and one with no owed-back record', async () => {
    const f = await cancelFixture(db);
    // Cancelled by staff 10 hours before the lesson, past the 24-hour cutoff: the gym keeps the payment.
    const late = await f.invoiceBooking('open');
    await pay(f, late.invoiceId!);
    f.clock.set(new Date(lessonStart.getTime() - hours(10)));
    const result = await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: late.id, by: 'staff', actor: { kind: 'staff', userId: f.staffUser.id } });
    expect(result.outcome).toBe('kept');
    // Cancelled and returned, paid in cash, but its cancellation never recorded the money as owed back.
    const unrecorded = await f.invoiceBooking('open', { status: 'cancelled', cancelReturned: true, cancelledAt: fixtureNow, cancelledByKind: 'booker' });
    await pay(f, unrecorded.invoiceId!);
    expect((await read(f)).refundsOwed).toBeUndefined();
  });

  it('agrees with the owed-back alert on an invoice with several manual payments and refunds', async () => {
    const f = await cancelFixture(db);
    const { row } = await cashCancellation(f, 'cash', async invoiceId => {
      // The lesson was paid 5000 in cash and 3000 by check.
      await db.forGym(f.gymId, tx => tx.update(paymentRows).set({ amountCents: 5000 }).where(eq(paymentRows.invoiceId, invoiceId)));
      await f.factory('payments', f.gymId, { invoiceId, method: 'check', amountCents: 3000, currency: 'USD', paidAt: fixtureNow });
    });
    const byMethod = (method: Method) => db.forGym(f.gymId, tx => tx.select().from(paymentRows).where(eq(paymentRows.method, method))).then(rows => rows[0]!);
    const cash = await byMethod('cash'), check = await byMethod('check');
    await f.payments.refund(f.context, cash.id, { amountCents: 1000, currency: 'USD', reason: null });
    await f.payments.refund(f.context, check.id, { amountCents: 2000, currency: 'USD', reason: null });
    const [checkRefund] = await db.forGym(f.gymId, tx => tx.select().from(refundRows).where(eq(refundRows.paymentId, check.id)));
    await settle(f, checkRefund!.id, 'failed');
    const owed = await db.forGym(f.gymId, tx => manualPaymentsOwed(tx, row.invoiceId!));
    const dashboard = (await read(f)).refundsOwed;
    expect(owed.amountCents).toBe(7000);
    expect(dashboard).toEqual({ count: 1, totals: [{ amountCents: owed.amountCents, currency: 'USD' }],
      invoices: [{ invoiceId: row.invoiceId, number: expect.any(Number), amountCents: owed.amountCents, currency: 'USD' }],
      invoiceCount: 1 });
  });
});
