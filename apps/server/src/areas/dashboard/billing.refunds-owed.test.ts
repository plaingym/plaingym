// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { payments as paymentRows } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { privateRefundJob } from '../privates/cancel.js';
import { cancelFixture, fixtureNow, type CancelFixture } from '../privates/cancel.test-helper.js';
import { createBillingDashboardService } from './billing.js';

const db = useTestDatabase();
const read = (f: CancelFixture) => createBillingDashboardService({ scope: db.forGym, settings: createGymSettingsAccessor({ scope: db.forGym }) })
  .get({ gymId: f.gymId, roles: ['owner'], clock: f.clock }).then(response => response.data);

/** A private lesson paid in cash, cancelled in time by its booker, so the gym owes the cash back. */
async function cashCancellation(f: CancelFixture) {
  const row = await f.invoiceBooking('open');
  await f.payments.manualPayment(f.context, row.invoiceId!, { amountCents: 8000, currency: 'USD', method: 'cash', reference: null, paidAt: fixtureNow.toISOString() });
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
    const { payment } = await cashCancellation(f);
    expect((await read(f)).refundsOwed).toEqual({ count: 1, totals: [{ amountCents: 8000, currency: 'USD' }] });

    // A part refund leaves the rest owed; the rest clears it.
    await f.payments.refund(f.context, payment.id, { amountCents: 3000, currency: 'USD', reason: null });
    expect((await read(f)).refundsOwed).toEqual({ count: 1, totals: [{ amountCents: 5000, currency: 'USD' }] });
    await f.payments.refund(f.context, payment.id, { amountCents: 5000, currency: 'USD', reason: null });
    expect((await read(f)).refundsOwed).toBeUndefined();
    // The other widgets are unchanged by it.
    expect((await read(f)).widgets.map(widget => widget.id)).toEqual(['mrr', 'past_due', 'upcoming_charges']);
  });

  it('sums several lessons and leaves out ones paid by card, kept, or still on the books', async () => {
    const f = await cancelFixture(db);
    await cashCancellation(f);
    await cashCancellation(f);
    // A card-paid lesson is refunded through the processor, so nothing is owed back in person.
    const card = await f.invoiceBooking('paid');
    await f.cancellation.cancel({ gymId: f.gymId }, { bookingId: card.id, by: 'booker', actor: { kind: 'link' } });
    await f.run(privateRefundJob);
    // A cash-paid lesson that wasn't cancelled owes nothing.
    const kept = await f.invoiceBooking('open');
    await f.payments.manualPayment(f.context, kept.invoiceId!, { amountCents: 8000, currency: 'USD', method: 'cash', reference: null, paidAt: fixtureNow.toISOString() });
    expect((await read(f)).refundsOwed).toEqual({ count: 2, totals: [{ amountCents: 16000, currency: 'USD' }] });
  });

  it('shows a gym only its own', async () => {
    const a = await cancelFixture(db), b = await cancelFixture(db);
    await cashCancellation(b); await cashCancellation(b);
    expect((await read(a)).refundsOwed).toBeUndefined();
    await cashCancellation(a);
    expect((await read(a)).refundsOwed).toEqual({ count: 1, totals: [{ amountCents: 8000, currency: 'USD' }] });
    expect((await read(b)).refundsOwed).toEqual({ count: 2, totals: [{ amountCents: 16000, currency: 'USD' }] });
  });
});
