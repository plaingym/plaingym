// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { HouseholdAccessError } from './household.js';
import { uuidv7 } from './id.js';
import { householdUsers, invoices, members, privateLessonPackSales } from './schema/index.js';
import { createFactories } from './testing/factories.js';
import { useTestDatabase } from './testing/database.js';

const db = useTestDatabase(), factory = createFactories(db);
const now = new Date('2027-03-01T12:00:00Z');
async function fixture() {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const home = await factory('households', gymId), other = await factory('households', gymId);
  const payer = await factory('authUser', gymId), adult = await factory('authUser', gymId), otherPayer = await factory('authUser', gymId);
  const member = await factory('members', gymId, { householdId: home.id, firstName: 'Alex', lastName: 'Ng' });
  const sibling = await factory('members', gymId, { householdId: home.id, firstName: 'Kim' });
  const outsider = await factory('members', gymId, { householdId: other.id, firstName: 'Out' });
  await factory('householdUsers', gymId, { householdId: home.id, userId: payer.id, scope: 'payer' });
  await factory('householdUsers', gymId, { householdId: home.id, userId: adult.id, scope: 'member', memberId: member.id });
  await factory('householdUsers', gymId, { householdId: other.id, userId: otherPayer.id, scope: 'payer' });
  const profile = await factory('staffProfiles', gymId, { displayName: 'Robin' });
  const instructor = await factory('privateInstructors', gymId, { staffProfileId: profile.id });
  const type = await factory('privateLessonTypes', gymId, { name: 'One-to-one' });
  const scope = { kind: 'user' as const, gymId, householdId: home.id, userId: payer.id };
  const book = (memberId: string, householdId: string, startsAt: string, extra: Record<string, unknown> = {}) => factory('privateBookings', gymId, {
    memberId, householdId, instructorId: instructor.id, lessonTypeId: type.id, startsAt: new Date(startsAt),
    endsAt: new Date(new Date(startsAt).getTime() + 3_600_000), ruleCutoffHours: 24, ...extra });
  async function credits(memberId: string, householdId: string, count: number, expiresAt: Date | null = null, lessonTypeId = type.id) {
    const sale = await factory('privateLessonPackSales', gymId, { memberId, householdId, lessonTypeId, lessons: count });
    return factory('privateCreditEntries', gymId, { memberId, lessonTypeId, kind: 'grant', credits: count, saleId: sale.id, expiresAt });
  }
  return { gymId, home, other, member, sibling, outsider, adult, otherPayer, scope, type, instructor, book, credits };
}
const page = { limit: 20, offset: 0 };

it('pages only the grant\'s members\' private lessons, latest first, showing the invoice only to the payer who paid', async () => {
  const f = await fixture();
  const invoice = await factory('invoices', f.gymId, { householdId: f.home.id });
  const own = await f.book(f.member.id, f.home.id, '2027-03-05T10:00:00Z', { payment: 'invoice', invoiceId: invoice.id });
  const earlier = await f.book(f.member.id, f.home.id, '2027-03-02T10:00:00Z', { status: 'cancelled', cancelledAt: now, cancelledByKind: 'booker' });
  const siblings = await f.book(f.sibling.id, f.home.id, '2027-03-04T10:00:00Z');
  const outsiders = await f.book(f.outsider.id, f.other.id, '2027-03-06T10:00:00Z');
  const read = (scope: typeof f.scope, memberIds: string[], filter: { from?: Date; status?: string } = {}) =>
    db.forHousehold(scope, queries => queries.privateBookingPage({ memberIds, ...filter }, page));
  const all = await read(f.scope, [f.member.id, f.sibling.id, f.outsider.id]);
  expect(all.total).toBe(3);
  expect(all.rows.map(row => row.id)).toEqual([own.id, siblings.id, earlier.id]);
  expect(all.rows[0]).toEqual({ id: own.id, memberId: f.member.id, memberFirstName: 'Alex', memberLastName: 'Ng', instructorId: f.instructor.id,
    instructorDisplayName: 'Robin', lessonTypeId: f.type.id, lessonTypeName: 'One-to-one', startsAt: own.startsAt, endsAt: own.endsAt,
    status: 'confirmed', payment: 'invoice', amountCents: own.amountCents, currency: own.currency, invoiceId: invoice.id, holdExpiresAt: null,
    ruleCutoffHours: 24, cutoffAt: new Date('2027-03-04T10:00:00Z'), cancelReturned: null, revision: 1, paidHere: true, cancelledAt: null,
    ruleLateCancelKeeps: own.ruleLateCancelKeeps, cancelledByKind: null, creditExpiresAt: null, creditReturnWithheld: false, creditSaleRefunded: false });
  expect((await read(f.scope, [f.member.id], { from: new Date('2027-03-03T00:00:00Z') })).rows.map(row => row.id)).toEqual([own.id]);
  expect((await read(f.scope, [f.member.id], { status: 'cancelled' })).rows.map(row => row.id)).toEqual([earlier.id]);
  expect(await read(f.scope, [f.outsider.id])).toEqual({ rows: [], total: 0 });
  expect(await read(f.scope, [])).toEqual({ rows: [], total: 0 });
  // The adult with a member login sees only their own lessons, and not the payer's invoice.
  const adult = await read({ ...f.scope, userId: f.adult.id }, [f.member.id, f.sibling.id]);
  expect(adult.rows.map(row => [row.id, row.invoiceId])).toEqual([[own.id, null], [earlier.id, null]]);
  expect((await read({ ...f.scope, householdId: f.other.id, userId: f.otherPayer.id }, [f.member.id, f.outsider.id])).rows.map(row => row.id))
    .toEqual([outsiders.id]);
  await expect(read({ ...f.scope, householdId: f.other.id }, [f.outsider.id])).rejects.toBeInstanceOf(HouseholdAccessError);
});

it('hides the price, payment and invoice of a lesson another household paid for, after the member moved in', async () => {
  const f = await fixture();
  const before = { kind: 'user' as const, gymId: f.gymId, householdId: f.other.id, userId: f.otherPayer.id };
  const read = (scope: typeof f.scope, memberIds: string[]) => db.forHousehold(scope, queries => queries.privateBookingPage({ memberIds }, page));
  // The member starts in the other household, which books and pays.
  const mover = await factory('members', f.gymId, { householdId: f.other.id, firstName: 'Mo' });
  const invoice = await factory('invoices', f.gymId, { householdId: f.other.id });
  const paid = await f.book(mover.id, f.other.id, '2027-03-05T10:00:00Z', { payment: 'invoice', invoiceId: invoice.id, amountCents: 6500, currency: 'USD' });
  const outsiders = await f.book(f.outsider.id, f.other.id, '2027-03-06T10:00:00Z', { amountCents: 4000, currency: 'USD' });
  expect((await read(before, [mover.id])).rows).toMatchObject([{ id: paid.id, payment: 'invoice', amountCents: 6500, currency: 'USD', invoiceId: invoice.id }]);
  // Then moves to the payer's household: its payer sees the lesson, but not what was paid for it or how.
  await db.forGym(f.gymId, tx => tx.update(members).set({ householdId: f.home.id }).where(eq(members.id, mover.id)));
  const ownInvoice = await factory('invoices', f.gymId, { householdId: f.home.id });
  const own = await f.book(mover.id, f.home.id, '2027-03-08T10:00:00Z', { payment: 'invoice', invoiceId: ownInvoice.id, amountCents: 7000, currency: 'USD' });
  expect((await read(f.scope, [mover.id])).rows.map(row => [row.id, row.payment, row.amountCents, row.currency, row.invoiceId, row.paidHere])).toEqual([
    [own.id, 'invoice', 7000, 'USD', ownInvoice.id, true], [paid.id, null, null, null, null, false]]);
  // The one-booking read shows it the same way.
  expect(await db.forHousehold(f.scope, queries => queries.privateBooking(paid.id, [mover.id])))
    .toMatchObject({ id: paid.id, payment: null, amountCents: null, currency: null, invoiceId: null, paidHere: false });
  // The mover's own member login reads the same blanks, and their new household's own price and payment.
  const moverLogin = await factory('authUser', f.gymId);
  await factory('householdUsers', f.gymId, { householdId: f.home.id, userId: moverLogin.id, scope: 'member', memberId: mover.id });
  expect((await read({ ...f.scope, userId: moverLogin.id }, [mover.id])).rows.map(row => [row.id, row.payment, row.amountCents, row.invoiceId])).toEqual([
    [own.id, 'invoice', 7000, null], [paid.id, null, null, null]]);
  // The household that paid no longer reads the member who left.
  expect(await read(before, [mover.id])).toEqual({ rows: [], total: 0 });
  // The household that paid still sees its own members' lessons in full.
  expect((await read(before, [f.outsider.id])).rows).toMatchObject([{ id: outsiders.id, payment: outsiders.payment, amountCents: 4000, currency: 'USD' }]);
});

it('reads the expiry of the lot a booking\'s credit came from, only for the household that paid', async () => {
  const f = await fixture(), expiresAt = new Date('2027-03-03T00:00:00Z');
  const lot = await f.credits(f.member.id, f.home.id, 1, expiresAt);
  const spent = await f.book(f.member.id, f.home.id, '2027-03-05T10:00:00Z', { payment: 'credit' });
  await factory('privateCreditEntries', f.gymId, { memberId: f.member.id, lessonTypeId: f.type.id, kind: 'use', credits: -1, lotId: lot.id, bookingId: spent.id });
  // Booked for the member by the other household, from its own lot.
  const otherLot = await f.credits(f.member.id, f.other.id, 1, expiresAt);
  const elsewhere = await f.book(f.member.id, f.other.id, '2027-03-06T10:00:00Z', { payment: 'credit' });
  await factory('privateCreditEntries', f.gymId, { memberId: f.member.id, lessonTypeId: f.type.id, kind: 'use', credits: -1, lotId: otherLot.id, bookingId: elsewhere.id });
  const invoiced = await f.book(f.member.id, f.home.id, '2027-03-07T10:00:00Z');
  const rows = (await db.forHousehold(f.scope, queries => queries.privateBookingPage({ memberIds: [f.member.id] }, page))).rows;
  expect(rows.map(row => [row.id, row.creditExpiresAt])).toEqual([[invoiced.id, null], [elsewhere.id, null], [spent.id, expiresAt]]);
  expect(await db.forHousehold(f.scope, queries => queries.privateBooking(spent.id, [f.member.id]))).toMatchObject({ creditExpiresAt: expiresAt });
});

it('reads whether a cancellation withheld a credit, only for the household that paid', async () => {
  const f = await fixture();
  const before = { kind: 'user' as const, gymId: f.gymId, householdId: f.other.id, userId: f.otherPayer.id };
  const mover = await factory('members', f.gymId, { householdId: f.other.id, firstName: 'Mo' });
  const lot = await f.credits(mover.id, f.other.id, 1);
  const kept = await f.book(mover.id, f.other.id, '2027-03-05T10:00:00Z', { payment: 'credit', status: 'cancelled', cancelReturned: false,
    cancelledAt: now, cancelledByKind: 'booker' });
  await factory('privateCreditEntries', f.gymId, { memberId: mover.id, lessonTypeId: f.type.id, kind: 'use', credits: -1, lotId: lot.id, bookingId: kept.id });
  // A cancellation that withheld nothing, beside it.
  const late = await f.book(mover.id, f.other.id, '2027-03-06T10:00:00Z', { payment: 'credit', status: 'cancelled', cancelReturned: false,
    cancelledAt: now, cancelledByKind: 'booker' });
  await factory('auditEvents', f.gymId, { action: 'privates.credits.return_withheld', targetType: 'private_booking', targetId: kept.id });
  const read = (scope: typeof f.scope) => db.forHousehold(scope, queries => queries.privateBookingPage({ memberIds: [mover.id] }, page));
  expect((await read(before)).rows.map(row => [row.id, row.creditReturnWithheld, row.cancelledByKind]))
    .toEqual([[late.id, false, 'booker'], [kept.id, true, 'booker']]);
  expect(await db.forHousehold(before, queries => queries.privateBooking(kept.id, [mover.id]))).toMatchObject({ creditReturnWithheld: true });
  // The member moves to the other household: it reads the same booking, but not what its cancellation did to the credit.
  await db.forGym(f.gymId, tx => tx.update(members).set({ householdId: f.home.id }).where(eq(members.id, mover.id)));
  expect((await read(f.scope)).rows.map(row => [row.id, row.paidHere, row.creditReturnWithheld])).toEqual([[late.id, false, false], [kept.id, false, false]]);
});

it('reads whether the pack sale of a booking\'s credit stands refunded, only while the booking stands', async () => {
  const f = await fixture();
  const spend = async (startsAt: string) => {
    const lot = await f.credits(f.member.id, f.home.id, 1);
    const booking = await f.book(f.member.id, f.home.id, startsAt, { payment: 'credit' });
    await factory('privateCreditEntries', f.gymId, { memberId: f.member.id, lessonTypeId: f.type.id, kind: 'use', credits: -1, lotId: lot.id, bookingId: booking.id });
    return { booking, saleId: lot.saleId!, lotId: lot.id };
  };
  const entry = (spent: { saleId: string; lotId: string }, kind: 'reverse' | 'reinstate') => factory('privateCreditEntries', f.gymId,
    { memberId: f.member.id, lessonTypeId: f.type.id, kind, credits: kind === 'reverse' ? -1 : 1, saleId: spent.saleId, lotId: spent.lotId });
  const reversed = await spend('2027-03-05T10:00:00Z');
  await entry(reversed, 'reverse');
  const reinstated = await spend('2027-03-06T10:00:00Z');
  await entry(reinstated, 'reverse'); await entry(reinstated, 'reinstate');
  const refunded = await spend('2027-03-07T10:00:00Z');
  const [sale] = await db.forGym(f.gymId, tx => tx.select().from(privateLessonPackSales).where(eq(privateLessonPackSales.id, refunded.saleId)));
  await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'refunded', number: 101 }).where(eq(invoices.id, sale!.invoiceId)));
  const standing = await spend('2027-03-08T10:00:00Z');
  const invoice = await factory('invoices', f.gymId, { householdId: f.home.id, status: 'refunded', number: 102 });
  const invoiced = await f.book(f.member.id, f.home.id, '2027-03-09T10:00:00Z', { payment: 'invoice', invoiceId: invoice.id });
  const rows = (await db.forHousehold(f.scope, queries => queries.privateBookingPage({ memberIds: [f.member.id] }, page))).rows;
  expect(rows.map(row => [row.id, row.creditSaleRefunded, row.creditReturnWithheld])).toEqual([[invoiced.id, false, false],
    [standing.booking.id, false, false], [refunded.booking.id, true, false], [reinstated.booking.id, false, false], [reversed.booking.id, true, false]]);
});

/** How a $100 pack sale was paid for, lost in a dispute and collected again on another invoice. */
interface Collected {
  /** What a lost dispute took of the sale's own payment. */
  readonly lost: number;
  /** The collecting invoice: what it asks, and whether it was paid or voided. */
  readonly again: number; readonly voided?: boolean;
  /** The status the sale's own invoice reads. */
  readonly sold?: 'paid' | 'refunded';
  /** Succeeded refunds of the sale's own payment and of the collecting one. */
  readonly refundedSold?: number; readonly refundedAgain?: number;
  /** Staff recorded the collecting payment from a Checkout that didn't match: what Stripe reported. */
  readonly checkout?: { amount: number; currency: string; refundReported?: boolean };
}

it('reads a pack sale whose lost payment was collected again as refunded by what all its invoices hold', async () => {
  const f = await fixture();
  let number = 200, day = 1;
  async function refunds(paymentId: string, amountCents: number, status = 'succeeded') {
    if (amountCents) await factory('refunds', f.gymId, { paymentId, amountCents, status });
  }
  async function spend(of: Collected) {
    const sold = await factory('invoices', f.gymId, { householdId: f.home.id, status: of.sold ?? 'paid', number: ++number, reversedCents: of.lost });
    const sale = await factory('privateLessonPackSales', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId: f.type.id,
      lessons: 1, invoiceId: sold.id });
    const lot = await factory('privateCreditEntries', f.gymId, { memberId: f.member.id, lessonTypeId: f.type.id, kind: 'grant', credits: 1, saleId: sale.id });
    const booking = await f.book(f.member.id, f.home.id, `2027-04-${String(++day).padStart(2, '0')}T10:00:00Z`, { payment: 'credit' });
    await factory('privateCreditEntries', f.gymId, { memberId: f.member.id, lessonTypeId: f.type.id, kind: 'use', credits: -1, lotId: lot.id, bookingId: booking.id });
    const first = await factory('payments', f.gymId, { invoiceId: sold.id, method: 'card', paymentIntentId: 'pi_first_' + day });
    await refunds(first.id, of.refundedSold ?? 0);
    const again = await factory('invoices', f.gymId, { householdId: f.home.id, collectsInvoiceId: sold.id, amountCents: of.again,
      status: of.voided ? 'void' : 'paid', number: ++number });
    if (!of.voided) {
      const second = await factory('payments', f.gymId, { invoiceId: again.id, method: 'card', amountCents: of.again, paymentIntentId: 'pi_again_' + day });
      await refunds(second.id, of.refundedAgain ?? 0);
      // A refund still waiting returns nothing, and a payment beside the settled one (refunded as a duplicate) counts for nothing.
      await refunds(second.id, of.again - (of.refundedAgain ?? 0), 'pending');
      await factory('payments', f.gymId, { invoiceId: again.id, amountCents: of.again, accepted: false });
      if (of.checkout) await factory('invoicePaymentIntents', f.gymId, { invoiceId: again.id, paymentIntentId: 'pi_again_' + day, kind: 'review',
        sequence: null, reviewReason: 'checkout_refused', resolvedAt: now, resolvedCode: 'recorded', checkoutSessionId: 'cs_' + day, mismatch: 'amount',
        reportedAmountCents: of.checkout.amount, reportedCurrency: of.checkout.currency, refundReportedAt: of.checkout.refundReported ? now : null });
    }
    return booking.id;
  }
  const cases: [string, Collected, boolean][] = [
    ['refunded in full through the collecting invoice', { lost: 10000, again: 10000, refundedAgain: 10000 }, true],
    ['refunded in part', { lost: 10000, again: 10000, refundedAgain: 4000 }, false],
    ['refunded on both, the price once', { lost: 6000, again: 6000, refundedSold: 4000, refundedAgain: 6000 }, true],
    ['the price returned, money still held', { lost: 5000, again: 8000, refundedSold: 10000 }, false],
    ['nothing returned of the collected money, though the sale\'s invoice reads refunded', { lost: 10000, again: 10000, sold: 'refunded' }, false],
    ['a voided collecting invoice', { lost: 10000, again: 10000, voided: true }, false],
    ['a voided collecting invoice beside a refunded sale', { lost: 0, again: 10000, voided: true, sold: 'refunded' }, true],
    // Stripe took $90 of the $100 staff recorded, so $90 back is the whole price.
    ['a recorded Checkout Stripe took less on', { lost: 10000, again: 10000, refundedAgain: 9000, checkout: { amount: 9000, currency: 'USD' } }, true],
    ['another currency, not yet reported refunded', { lost: 0, again: 5000, refundedSold: 10000, checkout: { amount: 4000, currency: 'EUR' } }, false],
    ['another currency, refunded in Stripe', { lost: 0, again: 5000, refundedSold: 10000, checkout: { amount: 4000, currency: 'EUR', refundReported: true } }, true],
  ];
  const expected: [string, string, boolean][] = [];
  for (const [name, collected, refunded] of cases) expected.push([name, await spend(collected), refunded]);
  const read = async (scope: typeof f.scope) => (await db.forHousehold(scope, queries => queries.privateBookingPage({ memberIds: [f.member.id] }, page))).rows;
  const answers = new Map((await read(f.scope)).map(row => [row.id, row.creditSaleRefunded]));
  expect(expected.map(([name, id]) => [name, answers.get(id)])).toEqual(expected.map(([name, , refunded]) => [name, refunded]));
  const [, full] = expected[0]!;
  expect(await db.forHousehold(f.scope, queries => queries.privateBooking(full, [f.member.id]))).toMatchObject({ creditSaleRefunded: true });
  // Another household, and another gym, read nothing of it.
  const other = { ...f.scope, householdId: f.other.id, userId: f.otherPayer.id };
  expect(await read(other)).toEqual([]);
  expect(await db.forHousehold(other, queries => queries.privateBooking(full, [f.member.id]))).toBeNull();
  expect(await read((await fixture()).scope)).toEqual([]);
  // Once the member moves, their new household's payer reads the lesson but nothing about the sale the other one paid for.
  await db.forGym(f.gymId, async tx => {
    await tx.delete(householdUsers).where(eq(householdUsers.userId, f.adult.id));
    await tx.update(members).set({ householdId: f.other.id }).where(eq(members.id, f.member.id));
  });
  expect((await read(other)).map(row => [row.paidHere, row.creditSaleRefunded])).toEqual(cases.map(() => [false, false]));
});

it('reads one of the grant\'s members\' private lessons by its ID, and nothing outside the grant', async () => {
  const f = await fixture();
  const invoice = await factory('invoices', f.gymId, { householdId: f.home.id });
  const own = await f.book(f.member.id, f.home.id, '2027-03-05T10:00:00Z', { payment: 'invoice', invoiceId: invoice.id });
  const siblings = await f.book(f.sibling.id, f.home.id, '2027-03-04T10:00:00Z');
  const outsiders = await f.book(f.outsider.id, f.other.id, '2027-03-06T10:00:00Z');
  const read = (scope: typeof f.scope, id: string, memberIds: string[]) => db.forHousehold(scope, queries => queries.privateBooking(id, memberIds));
  const [listed] = (await db.forHousehold(f.scope, queries => queries.privateBookingPage({ memberIds: [f.member.id] }, page))).rows;
  expect(await read(f.scope, own.id, [f.member.id, f.sibling.id])).toEqual(listed);
  // Only the requested members: a sibling's lesson isn't found under the member's ID alone.
  expect(await read(f.scope, siblings.id, [f.member.id])).toBeNull();
  expect(await read(f.scope, outsiders.id, [f.member.id, f.outsider.id])).toBeNull();
  expect(await read(f.scope, own.id, [])).toBeNull();
  expect(await read(f.scope, uuidv7(), [f.member.id])).toBeNull();
  // The adult member login reads their own lesson without the payer's invoice, and not the sibling's.
  expect(await read({ ...f.scope, userId: f.adult.id }, own.id, [f.member.id])).toMatchObject({ id: own.id, invoiceId: null, paidHere: true });
  expect(await read({ ...f.scope, userId: f.adult.id }, siblings.id, [f.sibling.id])).toBeNull();
  expect(await read({ ...f.scope, householdId: f.other.id, userId: f.otherPayer.id }, own.id, [f.member.id])).toBeNull();
  await expect(read({ ...f.scope, householdId: f.other.id }, own.id, [f.member.id])).rejects.toBeInstanceOf(HouseholdAccessError);
});

it('sums each lesson type\'s usable private credits for one granted member only', async () => {
  const f = await fixture();
  const soonest = new Date('2027-03-10T00:00:00Z');
  await f.credits(f.member.id, f.home.id, 3);
  await f.credits(f.member.id, f.home.id, 2, soonest);
  await f.credits(f.member.id, f.home.id, 4, now);
  const used = await f.credits(f.member.id, f.home.id, 1);
  const booking = await f.book(f.member.id, f.home.id, '2027-03-05T10:00:00Z');
  await factory('privateCreditEntries', f.gymId, { memberId: f.member.id, lessonTypeId: f.type.id, kind: 'use', credits: -1, lotId: used.id, bookingId: booking.id });
  const group = await factory('privateLessonTypes', f.gymId, { name: 'Group of two' });
  await f.credits(f.member.id, f.home.id, 1, null, group.id);
  await f.credits(f.sibling.id, f.home.id, 5);
  await f.credits(f.outsider.id, f.other.id, 6);
  const classSale = await factory('classPackSales', f.gymId, { householdId: f.home.id, memberId: f.member.id });
  await factory('classCreditEntries', f.gymId, { memberId: f.member.id, kind: 'grant', credits: 9, saleId: classSale.id, adjustmentId: null, reason: null });
  const read = (scope: typeof f.scope, memberId: string) => db.forHousehold(scope, queries => queries.privateCreditLots(memberId, now));
  expect(await read(f.scope, f.member.id)).toEqual([
    { lessonTypeId: group.id, lessonTypeName: 'Group of two', balance: 1, soonestExpiry: null },
    { lessonTypeId: f.type.id, lessonTypeName: 'One-to-one', balance: 5, soonestExpiry: soonest }]);
  expect(await read(f.scope, f.outsider.id)).toEqual([]);
  expect(await read({ ...f.scope, userId: f.adult.id }, f.sibling.id)).toEqual([]);
  expect((await read({ ...f.scope, userId: f.adult.id }, f.member.id)).map(row => row.balance)).toEqual([1, 5]);
  expect((await read({ ...f.scope, householdId: f.other.id, userId: f.otherPayer.id }, f.outsider.id)).map(row => row.balance)).toEqual([6]);
  await expect(read({ ...f.scope, householdId: f.other.id }, f.outsider.id)).rejects.toBeInstanceOf(HouseholdAccessError);
});
