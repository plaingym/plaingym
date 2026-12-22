// SPDX-License-Identifier: AGPL-3.0-only
// Both kinds of pack after a lost dispute: staff are told to review the credits, which only a full refund takes back,
// also one of the invoice that collected the lost payment again.
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { classCreditEntries, invoicePaymentIntents, invoices, payments, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { lockMemberPrivateCredits, spendPrivateCredit } from '../../privates/credits.js';
import { packsFixture, type PacksFixture } from '../../privates/packs.fixture.test-helper.js';
import { createPrivatePackReversal } from '../../privates/packs.jobs.js';
import { createCollectAgain } from '../collect-again.js';
import { createDisputeRefundWriter } from '../disputes-refunds.js';
import { refundedInFull } from '../sale-invoices.js';
import { createPackCredits } from './credits.js';
import { returnCredit } from './ledger.js';
import { paidPack } from './lost-payment.js';
import { createPackSalesService } from './sales.js';

const db = useTestDatabase();
const price = 35000;
const usd = (amountCents: number) => ({ amountCents, currency: 'USD' as const });
type Invoice = { id: string; amountCents: number };
type Kind = 'class' | 'private';

const entries = async (f: PacksFixture, kind: Kind) => kind === 'class' ? f.classLedger() : f.ledger();
/** What the pack's lot has left: every entry on it, summed. */
const left = async (f: PacksFixture, kind: Kind) => (await entries(f, kind)).reduce((sum, row) => sum + row.credits, 0);
const reversals = async (f: PacksFixture, kind: Kind) => (await entries(f, kind)).filter(row => row.kind === 'reverse').map(row => row.credits);
const invoice = async (f: PacksFixture, id: string) => (await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, id))))[0]!;
const paymentOf = async (f: PacksFixture, invoiceId: string) =>
  (await db.forGym(f.gymId, tx => tx.select().from(payments).where(eq(payments.invoiceId, invoiceId))))[0]!;
/** The fixture with a pack of 10 classes beside its pack of 10 private lessons, both for the same price. */
async function fixture(expiryDays: number | null = null) {
  const f = await packsFixture(db, { amountCents: price, lessons: 10, expiryDays });
  return { ...f, classPack: await f.factory('classPacks', f.gymId, { amountCents: price, credits: 10, expiryDays, name: 'Ten classes' }) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function payByCard(f: Fixture, sold: Invoice) {
  const paymentId = uuidv7();
  await f.transitions.cardSucceeded(f.context, { invoiceId: sold.id, paymentId, ...usd(sold.amountCents), paidAt: f.clock.now().toISOString(),
    method: 'card', paymentIntentId: 'pi_' + paymentId, chargeId: 'ch_' + paymentId });
}
/** Sells the pack, takes a card payment and, unless told not to, grants its credits. */
async function bought(f: Fixture, kind: Kind, grant = true): Promise<Invoice> {
  const sold = kind === 'private' ? await f.sell()
    : await createPackSalesService({ ...f.base, transitions: f.transitions }).sell(f.context, f.classPack.id, { memberId: f.member.id, dueOn: '2027-03-01' });
  await payByCard(f, sold);
  if (grant) await f.run('activate_memberships');
  return sold;
}
/** Uses `count` of the pack's credits and answers what each was used for. */
async function use(f: Fixture, kind: Kind, count: number) {
  const used: string[] = [];
  for (let n = 0; n < count; n++) {
    if (kind === 'class') {
      const [grant] = (await f.classLedger()).filter(row => row.kind === 'grant'), attendanceId = uuidv7();
      await db.forGym(f.gymId, tx => tx.insert(classCreditEntries).values({ id: uuidv7(), gymId: f.gymId, memberId: f.member.id, kind: 'use',
        credits: -1, lotId: grant!.id, attendanceId }));
      used.push(attendanceId);
    } else {
      const booking = await f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId: f.type.id });
      await db.forGym(f.gymId, async tx => {
        await lockMemberPrivateCredits(tx, f.member.id);
        await spendPrivateCredit(tx, { gymId: f.gymId, memberId: f.member.id, lessonTypeId: f.type.id, bookingId: booking.id, now: f.clock.now() });
      });
      used.push(booking.id);
    }
  }
  return used;
}
/** The bank takes this much of the invoice's payment back through a lost dispute, and the notices go out. */
async function lose(f: Fixture, of: Invoice, amount = of.amountCents) {
  const payment = await paymentOf(f, of.id);
  await createDisputeRefundWriter({ scope: db.forGym, clock: f.clock, transitions: f.transitions })
    .dispute(f.gymId, payment, { id: 'dp_' + of.id, chargeId: payment.chargeId!, amount, status: 'lost' });
  await f.run('staff_notice');
}
const collectAgain = (f: Fixture, of: Invoice, amount = of.amountCents) =>
  createCollectAgain({ scope: db.forGym, clock: f.clock, settings: f.settings })(f.context, of.id, usd(amount));
/** A refund of the invoice's payment that Stripe reported with this status. */
async function refund(f: Fixture, of: Invoice, amountCents: number) {
  const request = { invoiceId: of.id, paymentId: (await paymentOf(f, of.id)).id, refundId: uuidv7(), ...usd(amountCents), processorId: 're_' + uuidv7() };
  await f.transitions.refund(f.context, { ...request, status: 'succeeded' });
  return { fail: () => f.transitions.refund(f.context, { ...request, status: 'failed' }) };
}
/** Everything that may take credits back or put them back by itself, twice. */
async function settle(f: Fixture) {
  for (let run = 1; run <= 2; run++) {
    await f.run('reverse_credits');
    await createPrivatePackReversal(f.base).run(f.gymId);
    await f.run('activate_memberships');
  }
}
const notices = (f: Fixture, reason: string) => f.notifications.staffNotice.mock.calls
  .map(([notice]) => notice as unknown as Record<string, unknown>).filter(notice => notice.reason === reason);

describe.each(['class', 'private'] as const)('a %s pack whose payment was lost in a dispute', kind => {
  const name = (f: Fixture) => kind === 'class' ? 'Ten classes' : f.pack.name;

  it('keeps its credits, and staff are told once which pack it was and what is used and left of it', async () => {
    const f = await fixture(), sold = await bought(f, kind);
    await use(f, kind, 3);
    await lose(f, sold);
    expect(notices(f, 'dispute_lost')).toMatchObject([{ reversedCents: price, pack: { kind, name: name(f), used: 3, unused: 7 } }]);
    await settle(f);
    expect(await left(f, kind)).toBe(7);
    expect(await reversals(f, kind)).toEqual([]);
    expect(await invoice(f, sold.id)).toMatchObject({ status: 'paid', reversedCents: price });
    await f.run('staff_notice');
    expect(notices(f, 'dispute_lost')).toHaveLength(1);
    // Collecting it again changes none of that, paid or not.
    const again = await collectAgain(f, sold);
    await settle(f);
    await payByCard(f, again);
    await settle(f);
    expect(await left(f, kind)).toBe(7);
  });

  it('gives up its unused credits, once, when the invoice that collected it again is refunded in full', async () => {
    const f = await fixture(), sold = await bought(f, kind);
    await use(f, kind, 2);
    await lose(f, sold);
    const again = await collectAgain(f, sold);
    await payByCard(f, again);
    await refund(f, again, 15000);
    await settle(f);
    expect(await left(f, kind)).toBe(8);
    await refund(f, again, 20000);
    await settle(f);
    // The two used credits stay used.
    expect(await reversals(f, kind)).toEqual([-8]);
    expect(await left(f, kind)).toBe(0);
  });

  it('gives them up when that invoice\'s payment was recorded from a Checkout that took less, and all of that is refunded', async () => {
    const f = await fixture(), sold = await bought(f, kind);
    await lose(f, sold);
    const again = await collectAgain(f, sold);
    await payByCard(f, again);
    const { paymentIntentId } = await paymentOf(f, again.id), at = f.clock.now();
    await db.forGym(f.gymId, tx => tx.insert(invoicePaymentIntents).values({ id: uuidv7(), gymId: f.gymId, invoiceId: again.id, kind: 'review',
      reviewReason: 'checkout_refused', paymentIntentId: paymentIntentId!, checkoutSessionId: 'cs_again', mismatch: 'amount',
      reportedAmountCents: 30000, reportedCurrency: 'USD', recordedAt: at, resolvedAt: at, resolvedCode: 'recorded' }));
    await refund(f, again, 20000);
    await settle(f);
    expect(await left(f, kind)).toBe(10);
    await refund(f, again, 10000);
    await settle(f);
    expect(await invoice(f, again.id)).toMatchObject({ status: 'refunded' });
    expect(await reversals(f, kind)).toEqual([-10]);
  });

  it('never goes below zero when every credit was used', async () => {
    const f = await fixture(), sold = await bought(f, kind);
    await use(f, kind, 10);
    await lose(f, sold);
    expect(notices(f, 'dispute_lost')).toMatchObject([{ pack: { used: 10, unused: 0 } }]);
    const again = await collectAgain(f, sold);
    await payByCard(f, again);
    await refund(f, again, price);
    await settle(f);
    expect(await reversals(f, kind)).toEqual([]);
    expect(await left(f, kind)).toBe(0);
  });

  it('keeps them while the gym still holds the part the bank didn\'t take, until that is refunded too', async () => {
    const f = await fixture(), sold = await bought(f, kind);
    await lose(f, sold, 10000);
    const again = await collectAgain(f, sold, 10000);
    await payByCard(f, again);
    await refund(f, again, 10000);
    await settle(f);
    expect(await left(f, kind)).toBe(10);
    await refund(f, sold, 25000);
    await settle(f);
    expect(await reversals(f, kind)).toEqual([-10]);
  });

  it('gives them up when both invoices are refunded at the same time', async () => {
    const f = await fixture(), sold = await bought(f, kind);
    await lose(f, sold, 10000);
    const again = await collectAgain(f, sold, 10000);
    await payByCard(f, again);
    await Promise.all([refund(f, again, 10000), refund(f, sold, 25000)]);
    await settle(f);
    expect(await reversals(f, kind)).toEqual([-10]);
  });

  it('keeps them when the rest is refunded while the lost part is still being collected', async () => {
    const f = await fixture(), sold = await bought(f, kind);
    await lose(f, sold, 10000);
    const again = await collectAgain(f, sold, 10000);
    await refund(f, sold, 25000);
    await settle(f);
    expect(await left(f, kind)).toBe(10);
    await payByCard(f, again);
    await settle(f);
    expect(await left(f, kind)).toBe(10);
  });

  it('is named again when the payment that collected it is lost too, and still keeps them', async () => {
    const f = await fixture(), sold = await bought(f, kind);
    await lose(f, sold);
    const again = await collectAgain(f, sold);
    await payByCard(f, again);
    await use(f, kind, 1);
    await lose(f, again);
    expect(notices(f, 'dispute_lost').map(notice => notice.pack)).toEqual([{ kind, name: name(f), used: 0, unused: 10 },
      { kind, name: name(f), used: 1, unused: 9 }]);
    await settle(f);
    expect(await left(f, kind)).toBe(9);
  });

  it('isn\'t named when its credits were never granted, nor for another invoice', async () => {
    const f = await fixture(), sold = await bought(f, kind, false);
    await lose(f, sold);
    const other = await f.factory('invoices', f.gymId, { householdId: f.home.id, amountCents: 4000, status: 'open', number: 70 });
    await payByCard(f, other);
    await lose(f, other);
    expect(notices(f, 'dispute_lost')).toHaveLength(2);
    for (const notice of notices(f, 'dispute_lost')) expect(notice).not.toHaveProperty('pack');
  });

  it('has none left once they expired', async () => {
    const f = await fixture(30), sold = await bought(f, kind);
    await use(f, kind, 4);
    f.clock.advance(60 * 86_400_000);
    await lose(f, sold);
    expect(notices(f, 'dispute_lost')).toMatchObject([{ pack: { used: 4, unused: 0 } }]);
  });

  it('stays in its own gym', async () => {
    const a = await fixture(), b = await fixture(), sold = await bought(a, kind);
    await lose(a, sold);
    const again = await collectAgain(a, sold), row = await invoice(a, sold.id);
    await payByCard(a, again);
    await refund(a, again, price);
    expect((await db.forGym(a.gymId, tx => refundedInFull(tx, [row]))).has(sold.id)).toBe(true);
    expect((await db.forGym(b.gymId, tx => refundedInFull(tx, [row]))).size).toBe(0);
    expect(await db.forGym(b.gymId, tx => paidPack(tx, sold.id, b.clock.now()))).toBeUndefined();
    await expect(createPackCredits(b.base).reverse(b.gymId, again.id, true)).rejects.toMatchObject({ code: 'not_found' });
    await settle(b);
    expect(await reversals(a, kind)).toEqual([]);
    await settle(a);
    expect(await reversals(a, kind)).toEqual([-10]);
  });
});

describe('a full refund of the invoice that collected a pack\'s lost payment, when that refund later fails', () => {
  async function failed(kind: Kind) {
    const f = await fixture(), sold = await bought(f, kind);
    await use(f, kind, 2);
    await lose(f, sold);
    const again = await collectAgain(f, sold);
    await payByCard(f, again);
    const { fail } = await refund(f, again, price);
    await settle(f);
    expect(await left(f, kind)).toBe(0);
    await fail();
    return { f, again };
  }

  it('puts a private lesson pack\'s credits back, and the notice says so', async () => {
    const { f, again } = await failed('private');
    await f.run('staff_notice');
    expect(notices(f, 'refund_failed')).toMatchObject([{ invoice: { id: again.id }, privateCredits: { credits: 8, reinstated: true } }]);
    await settle(f);
    expect(await left(f, 'private')).toBe(8);
    // Refunded in full again, they go again.
    await refund(f, again, price);
    await settle(f);
    expect(await reversals(f, 'private')).toEqual([-8, -8]);
    expect(await left(f, 'private')).toBe(0);
  });

  it('puts them back in the sweep when that notice never ran', async () => {
    const { f } = await failed('private');
    await settle(f);
    expect(await left(f, 'private')).toBe(8);
  });

  it('leaves a class pack\'s credits reversed, and the notice names them', async () => {
    const { f } = await failed('class');
    await f.run('staff_notice');
    expect(notices(f, 'refund_failed')).toMatchObject([{ reversedCredits: 8 }]);
    await settle(f);
    expect(await left(f, 'class')).toBe(0);
  });
});

it.each([['comes back', true], ['was kept', false]])('tells staff of a cancelled lesson\'s lost payment that %s', async (_name, cancelReturned) => {
  const f = await fixture(), sold = await f.sell();
  await payByCard(f, sold);
  await f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId: f.type.id, payment: 'invoice',
    invoiceId: sold.id, status: 'cancelled', cancelledAt: f.clock.now(), cancelledByKind: 'booker', cancelReturned });
  await lose(f, sold);
  const [notice] = notices(f, 'dispute_lost');
  expect(notice!.lessonCancelled).toBe(cancelReturned || undefined);
});

it('counts the credit of a class visit undone before the dispute as left, not used', async () => {
  const f = await fixture(), sold = await bought(f, 'class'), [attendanceId] = await use(f, 'class', 2);
  await db.forGym(f.gymId, tx => returnCredit(tx, { gymId: f.gymId, memberId: f.member.id, attendanceId: attendanceId!, now: f.clock.now() }));
  await lose(f, sold);
  expect(notices(f, 'dispute_lost')).toMatchObject([{ pack: { used: 1, unused: 9 } }]);
});
