// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { HouseholdAccessError } from './household.js';
import { uuidv7 } from './id.js';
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
    ruleCutoffHours: 24, cutoffAt: new Date('2027-03-04T10:00:00Z'), cancelReturned: null, revision: 1 });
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

it('hides the invoice of a lesson another household paid for, after the member moved in', async () => {
  const f = await fixture();
  const invoice = await factory('invoices', f.gymId, { householdId: f.other.id });
  await f.book(f.member.id, f.other.id, '2027-03-05T10:00:00Z', { payment: 'invoice', invoiceId: invoice.id });
  const [row] = (await db.forHousehold(f.scope, queries => queries.privateBookingPage({ memberIds: [f.member.id] }, page))).rows;
  expect(row).toMatchObject({ memberId: f.member.id, invoiceId: null });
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
