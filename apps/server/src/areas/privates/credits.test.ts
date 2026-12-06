// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { privateBookings, privateCreditEntries, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { drawCredits, lacksClassEligibility, lockMemberCredits, usableLots } from '../billing/packs/ledger.js';
import {
  lockMemberPrivateCredits, returnPrivateCredit, spendPrivateCredit, usablePrivateLots, type PrivateCreditReturnBy,
} from './credits.js';
import { backendPid, privatesFixture, waitForWaiter } from './fixture.test-helper.js';

const database = useTestDatabase();
const now = new Date('2027-03-01T12:00:00Z');
type Fixture = Awaited<ReturnType<typeof privatesFixture>>;

async function lot(f: Fixture, credits: number, options: { expiresAt?: Date | null; createdAt?: Date; lessonTypeId?: string } = {}) {
  const lessonTypeId = options.lessonTypeId ?? f.type.id;
  const sale = await f.factory('privateLessonPackSales', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId, lessons: credits });
  const grant = await f.factory('privateCreditEntries', f.gymId, { memberId: f.member.id, lessonTypeId, kind: 'grant', credits, saleId: sale.id,
    expiresAt: options.expiresAt ?? null, createdAt: options.createdAt ?? new Date('2027-02-01T00:00:00Z') });
  return { sale, grant };
}
const booking = (f: Fixture, lessonTypeId = f.type.id) => f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId });
const ledger = (f: Fixture) => database.forGym(f.gymId, tx => tx.select().from(privateCreditEntries).where(eq(privateCreditEntries.memberId, f.member.id)));
function spend(f: Fixture, bookingId: string, lessonTypeId = f.type.id) {
  return database.forGym(f.gymId, async tx => {
    await lockMemberPrivateCredits(tx, f.member.id);
    return spendPrivateCredit(tx, { gymId: f.gymId, memberId: f.member.id, lessonTypeId, bookingId, now });
  });
}
function giveBack(f: Fixture, bookingId: string, at = now, by: PrivateCreditReturnBy = {}) {
  return database.forGym(f.gymId, async tx => {
    await lockMemberPrivateCredits(tx, f.member.id);
    return returnPrivateCredit(tx, { gymId: f.gymId, bookingId, now: at, ...by });
  });
}
const balance = async (f: Fixture, lessonTypeId = f.type.id, at = now) => (await database.forGym(f.gymId, tx => usablePrivateLots(tx, f.member.id, lessonTypeId, at)))
  .reduce((total, row) => total + row.remaining, 0);

describe('private lesson credits', () => {
  it('spends one credit per booking, once, from the lot expiring first, never at or after its expiry', async () => {
    const f = await privatesFixture(database);
    const never = await lot(f, 2, { createdAt: new Date('2027-01-01T00:00:00Z') });
    const late = await lot(f, 1, { expiresAt: new Date('2027-05-01T00:00:00Z') });
    const soon = await lot(f, 1, { expiresAt: new Date('2027-04-01T00:00:00Z') });
    await lot(f, 4, { expiresAt: now });
    expect((await database.forGym(f.gymId, tx => usablePrivateLots(tx, f.member.id, f.type.id, now))).map(row => row.id))
      .toEqual([soon.grant.id, late.grant.id, never.grant.id]);
    const first = await booking(f);
    const spent = await spend(f, first.id);
    expect(spent).toMatchObject({ outcome: 'spent', entry: { kind: 'use', credits: -1, lotId: soon.grant.id, bookingId: first.id, createdAt: now } });
    expect(await spend(f, first.id)).toEqual(spent);
    expect((await ledger(f)).filter(row => row.kind === 'use')).toHaveLength(1);
    expect(await balance(f)).toBe(3);
  });

  it('lets one of two concurrent spends take the last credit, and the other spend nothing', async () => {
    const f = await privatesFixture(database);
    await lot(f, 1);
    const [a, b] = [await booking(f), await booking(f)];
    const locked = Promise.withResolvers<number>(), gate = Promise.withResolvers<void>();
    const first = database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      const result = await spendPrivateCredit(tx, { gymId: f.gymId, memberId: f.member.id, lessonTypeId: f.type.id, bookingId: a.id, now });
      locked.resolve(await backendPid(tx));
      await gate.promise;
      return result;
    });
    const holder = await locked.promise;
    const second = spend(f, b.id);
    try { await waitForWaiter(database, holder); } finally { gate.resolve(); }
    expect((await first).outcome).toBe('spent');
    expect(await second).toEqual({ outcome: 'insufficient_credits' });
    expect((await ledger(f)).filter(row => row.kind === 'use').map(row => row.bookingId)).toEqual([a.id]);
  });

  it('never pays a private with class credits or another lesson type\'s credits', async () => {
    const f = await privatesFixture(database);
    const sale = await f.factory('classPackSales', f.gymId, { householdId: f.home.id, memberId: f.member.id });
    await f.factory('classCreditEntries', f.gymId, { memberId: f.member.id, kind: 'grant', credits: 5, saleId: sale.id, adjustmentId: null, reason: null });
    const other = await f.factory('privateLessonTypes', f.gymId, { name: 'Small group', durationMinutes: 90 });
    await lot(f, 3, { lessonTypeId: other.id });
    const lesson = await booking(f);
    expect(await spend(f, lesson.id)).toEqual({ outcome: 'insufficient_credits' });
    expect((await ledger(f)).filter(row => row.kind !== 'grant')).toEqual([]);
    await expect(spend(f, lesson.id, other.id)).rejects.toMatchObject({ code: 'conflict' });
    const stranger = await f.factory('privateBookings', f.gymId, { lessonTypeId: f.type.id });
    await expect(spend(f, stranger.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('spends nothing on a booking paid another way or no longer confirmed, and keeps an earlier spend', async () => {
    const f = await privatesFixture(database);
    await lot(f, 3);
    const invoice = await f.factory('invoices', f.gymId, { householdId: f.home.id });
    const invoiced = await f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId: f.type.id,
      payment: 'invoice', invoiceId: invoice.id });
    const cancelled = await f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId: f.type.id,
      status: 'cancelled', cancelledAt: now });
    await expect(spend(f, invoiced.id)).rejects.toMatchObject({ code: 'conflict' });
    await expect(spend(f, cancelled.id)).rejects.toMatchObject({ code: 'conflict' });
    expect((await ledger(f)).filter(row => row.kind !== 'grant')).toEqual([]);
    const paid = await booking(f);
    const spent = await spend(f, paid.id);
    await database.forGym(f.gymId, tx => tx.update(privateBookings).set({ status: 'cancelled', cancelledAt: now }).where(eq(privateBookings.id, paid.id)));
    expect(await spend(f, paid.id)).toEqual(spent);
    expect(await balance(f)).toBe(2);
  });

  it('returns a spent credit once, and keeps it spent when its pack was reversed', async () => {
    const f = await privatesFixture(database);
    const kept = await lot(f, 2);
    const [one, two, none] = [await booking(f), await booking(f), await booking(f)];
    await spend(f, one.id); await spend(f, two.id);
    expect(await balance(f)).toBe(0);
    expect(await giveBack(f, one.id)).toBe(true);
    expect(await giveBack(f, one.id)).toBe(true);
    expect((await ledger(f)).filter(row => row.kind === 'return')).toMatchObject([{ bookingId: one.id, lotId: kept.grant.id, credits: 1 }]);
    expect(await balance(f)).toBe(1);
    expect(await giveBack(f, none.id)).toBeNull();
    await f.factory('privateCreditEntries', f.gymId, { memberId: f.member.id, lessonTypeId: f.type.id, kind: 'reverse', credits: -1,
      saleId: kept.sale.id, lotId: kept.grant.id });
    expect(await giveBack(f, two.id)).toBe(false);
    expect(await giveBack(f, two.id)).toBe(false);
    expect((await ledger(f)).filter(row => row.kind === 'return')).toHaveLength(1);
    expect(await balance(f)).toBe(0);
  });

  it('writes nothing and answers expired when the credit\'s lot has expired, and returns it before then', async () => {
    const f = await privatesFixture(database);
    // `now` is 12:00; the lot expires at 13:00 and another, never expiring, keeps the balance readable after that.
    const expiresAt = new Date('2027-03-01T13:00:00Z');
    const short = await lot(f, 2, { expiresAt });
    await lot(f, 1, { createdAt: new Date('2027-02-15T00:00:00Z') });
    const [early, late] = [await booking(f), await booking(f)];
    await spend(f, early.id); await spend(f, late.id);
    expect((await ledger(f)).filter(row => row.kind === 'use').map(row => row.lotId)).toEqual([short.grant.id, short.grant.id]);
    // Before the expiry the credit comes back as before.
    expect(await giveBack(f, early.id, new Date('2027-03-01T12:30:00Z'))).toBe(true);
    // From the exact expiry instant on, nothing is written and the balance doesn't move.
    const after = new Date('2027-03-01T14:00:00Z');
    expect(await balance(f, f.type.id, after)).toBe(1);
    expect(await giveBack(f, late.id, expiresAt)).toBe('expired');
    expect(await giveBack(f, late.id, after)).toBe('expired');
    expect((await ledger(f)).filter(row => row.kind === 'return').map(row => row.bookingId)).toEqual([early.id]);
    expect(await balance(f, f.type.id, after)).toBe(1);
    // A credit already returned before its lot expired keeps its first answer.
    expect(await giveBack(f, early.id, after)).toBe(true);
    // Staff cancelling for the booker answer the same.
    expect(await giveBack(f, late.id, after, { by: 'staff' })).toBe('expired');
  });
  it('grants the gym\'s cancellation one fresh credit for an expired lot, which a later refund of its pack doesn\'t take back', async () => {
    const f = await privatesFixture(database);
    // The lot's pack never expires by its terms here (the sale has no expiry days), so the fresh credit doesn't either.
    const expiresAt = new Date('2027-03-01T13:00:00Z'), after = new Date('2027-03-01T14:00:00Z');
    const short = await lot(f, 1, { expiresAt });
    const lesson = await booking(f);
    await spend(f, lesson.id);
    expect(await giveBack(f, lesson.id, after, { by: 'gym', timezone: 'UTC' })).toBe(true);
    const [fresh] = (await ledger(f)).filter(row => row.kind === 'grant' && row.bookingId === lesson.id);
    expect(fresh).toMatchObject({ credits: 1, saleId: null, expiresAt: null, lessonTypeId: f.type.id });
    expect(await giveBack(f, lesson.id, after, { by: 'gym', timezone: 'UTC' })).toBe(true);
    expect((await ledger(f)).filter(row => row.bookingId === lesson.id).map(row => row.kind).sort()).toEqual(['grant', 'use']);
    // A full refund of the old pack reverses only the old lot.
    await f.factory('privateCreditEntries', f.gymId, { memberId: f.member.id, lessonTypeId: f.type.id, kind: 'reverse', credits: -1,
      lotId: short.grant.id, saleId: short.sale.id });
    expect(await database.forGym(f.gymId, tx => usablePrivateLots(tx, f.member.id, f.type.id, after)))
      .toMatchObject([{ id: fresh!.id, remaining: 1 }]);
  });

  it('leaves class check-in and class eligibility as they were with private credits present', async () => {
    const f = await privatesFixture(database);
    const answers = () => database.forGym(f.gymId, async tx => ({
      lacks: await lacksClassEligibility(tx, f.member.id, now), lots: (await usableLots(tx, f.member.id, now)).length }));
    const checkIn = () => database.forGym(f.gymId, async tx => {
      await lockMemberCredits(tx, f.member.id);
      return (await drawCredits(tx, { gymId: f.gymId, memberId: f.member.id, credits: 1, now, kind: 'use', attendanceId: uuidv7() })).outcome;
    });
    const before = await answers();
    expect(before).toEqual({ lacks: false, lots: 0 });
    await lot(f, 5);
    expect(await answers()).toEqual(before);
    expect(await checkIn()).toBe('insufficient_credits');
    // A class pack holder with its class credits used up still lacks them, whatever private credits remain.
    const sale = await f.factory('classPackSales', f.gymId, { householdId: f.home.id, memberId: f.member.id });
    const grant = await f.factory('classCreditEntries', f.gymId, { memberId: f.member.id, kind: 'grant', credits: 1, saleId: sale.id, adjustmentId: null, reason: null });
    expect(await answers()).toEqual({ lacks: false, lots: 1 });
    expect(await checkIn()).toBe('drawn');
    expect(await answers()).toEqual({ lacks: true, lots: 0 });
    expect(await checkIn()).toBe('insufficient_credits');
    expect((await ledger(f)).every(row => row.kind === 'grant')).toBe(true);
    expect(grant.kind).toBe('grant');
  });
});
