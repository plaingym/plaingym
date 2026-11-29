// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { invoices, members } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { drawCredits, lockMemberCredits, usableLots } from '../billing/packs/ledger.js';
import { lockMemberPrivateCredits, returnPrivateCredit, spendPrivateCredit, usablePrivateLots } from './credits.js';
import { packsFixture, type PacksFixture } from './packs.fixture.test-helper.js';
import { privateCreditsNotGranted, privateCreditsReversed } from './packs.credits.js';
import { createPrivatePackReversal } from './packs.jobs.js';

const database = useTestDatabase();

/** Sells the fixture's pack, pays it in full by cash and runs the paid effect, as the runtime would. */
async function bought(f: PacksFixture) {
  const invoice = await f.sell();
  const paymentId = await f.pay(invoice.id, invoice.amountCents);
  await f.run('activate_memberships');
  return { invoice, paymentId };
}
/** Books and spends `count` of the member's credits. */
async function spend(f: PacksFixture, count: number) {
  const bookings = [];
  for (let n = 0; n < count; n++) {
    const booking = await f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId: f.type.id });
    const spent = await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      return spendPrivateCredit(tx, { gymId: f.gymId, memberId: f.member.id, lessonTypeId: f.type.id, bookingId: booking.id, now: f.clock.now() });
    });
    expect(spent.outcome).toBe('spent');
    bookings.push(booking);
  }
  return bookings;
}
const balance = async (f: PacksFixture) => (await database.forGym(f.gymId, tx => usablePrivateLots(tx, f.member.id, f.type.id, f.clock.now())))
  .reduce((total, lot) => total + lot.remaining, 0);
const reverse = (f: PacksFixture) => createPrivatePackReversal(f.base).run(f.gymId);

describe('private lesson pack credits', () => {
  it('grants a paid sale\'s lessons once to its member, however often the paid effect or the grant runs', async () => {
    const f = await packsFixture(database), { invoice } = await bought(f);
    await f.run('activate_memberships');
    await f.credits.grant(f.gymId, invoice.id);
    await f.credits.grant(f.gymId, invoice.id);
    const [sale] = await database.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, invoice.id)));
    expect(sale!.status).toBe('paid');
    expect(await f.ledger()).toMatchObject([{ kind: 'grant', credits: 5, lessonTypeId: f.type.id, expiresAt: null, lotId: null, createdAt: f.clock.now() }]);
    expect(await f.audits('privates.credits.granted')).toMatchObject([{ actorKind: 'system', targetType: 'private_credit_entry' }]);
    expect(f.afterInvoicePaid).toHaveBeenCalledWith(f.gymId, invoice.id);
    expect(await balance(f)).toBe(5);
  });

  it('leaves an invoice that isn\'t a pack sale\'s alone', async () => {
    const f = await packsFixture(database);
    const other = await f.factory('invoices', f.gymId, { householdId: f.home.id, amountCents: 1000, status: 'open', number: 7 });
    await f.pay(other.id, 1000);
    await f.run('activate_memberships');
    expect(f.afterInvoicePaid).toHaveBeenCalledWith(f.gymId, other.id);
    expect(await f.ledger()).toEqual([]);
  });

  it('counts expiry from the later of the local paid date and the grant\'s, to local midnight', async () => {
    const f = await packsFixture(database, { timezone: 'America/New_York', expiryDays: 30, now: '2027-03-01T17:00:00Z' });
    const invoice = await f.sell();
    // A payment recorded late, dated a month back, still gets 30 days from the grant.
    await f.pay(invoice.id, invoice.amountCents, '2027-02-01T17:00:00Z');
    await f.run('activate_memberships');
    // 2027-03-31 starts at 04:00Z: New York is on daylight time after 2027-03-14.
    expect(await f.ledger()).toMatchObject([{ kind: 'grant', expiresAt: new Date('2027-03-31T04:00:00Z') }]);
  });

  it('grants an erased member nothing and audits that once', async () => {
    const f = await packsFixture(database), invoice = await f.sell();
    await database.forGym(f.gymId, tx => tx.update(members).set({ anonymizedAt: f.clock.now() }).where(eq(members.id, f.member.id)));
    await f.pay(invoice.id, invoice.amountCents);
    await f.run('activate_memberships');
    await f.credits.grant(f.gymId, invoice.id);
    expect(await f.ledger()).toEqual([]);
    expect(await f.audits(privateCreditsNotGranted)).toMatchObject([{ targetType: 'private_lesson_pack_sale', after: { invoiceId: invoice.id, lessons: 5 } }]);
  });

  it('takes back what is left after a full refund within one run, once, and keeps used credits used', async () => {
    const f = await packsFixture(database), { invoice, paymentId } = await bought(f);
    await spend(f, 2);
    await f.refund(invoice.id, paymentId, invoice.amountCents);
    expect((await database.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, invoice.id))))[0]!.status).toBe('refunded');
    expect(await reverse(f)).toBe(1);
    const reversed = (await f.ledger()).filter(row => row.kind === 'reverse');
    expect(reversed).toMatchObject([{ credits: -3 }]);
    expect((await f.ledger()).filter(row => row.kind === 'use')).toHaveLength(2);
    expect(await balance(f)).toBe(0);
    const before = { ledger: await f.ledger(), audits: await f.audits(privateCreditsReversed) };
    expect(await reverse(f)).toBe(0);
    expect({ ledger: await f.ledger(), audits: await f.audits(privateCreditsReversed) }).toEqual(before);
    expect(before.audits).toMatchObject([{ targetType: 'private_lesson_pack_sale', after: { invoiceId: invoice.id, credits: -3 } }]);
    // A grant replayed after the refund writes nothing, and a returned credit stays spent.
    await f.credits.grant(f.gymId, invoice.id);
    const [use] = (await f.ledger()).filter(row => row.kind === 'use');
    expect(await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      return returnPrivateCredit(tx, { gymId: f.gymId, bookingId: use!.bookingId!, now: f.clock.now() });
    })).toBe(false);
    expect(await f.ledger()).toEqual(before.ledger);
  });

  it('changes nothing for a partial refund', async () => {
    const f = await packsFixture(database), { invoice, paymentId } = await bought(f);
    await f.refund(invoice.id, paymentId, 1000);
    expect((await database.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, invoice.id))))[0]!.status).toBe('partially_refunded');
    expect(await reverse(f)).toBe(0);
    expect((await f.ledger()).map(row => row.kind)).toEqual(['grant']);
    expect(await f.audits(privateCreditsReversed)).toEqual([]);
    expect(await balance(f)).toBe(5);
  });

  it('grants nothing once the sale was refunded in full before its grant ran', async () => {
    const f = await packsFixture(database), invoice = await f.sell();
    const paymentId = await f.pay(invoice.id, invoice.amountCents);
    await f.refund(invoice.id, paymentId, invoice.amountCents);
    await f.run('activate_memberships');
    await f.credits.grant(f.gymId, invoice.id);
    expect(await f.ledger()).toEqual([]);
    expect(await reverse(f)).toBe(0);
    expect(await reverse(f)).toBe(0);
    expect(await f.audits(privateCreditsReversed)).toMatchObject([{ after: { credits: 0, entryId: null, lotId: null } }]);
    await f.credits.grant(f.gymId, invoice.id);
    expect(await f.ledger()).toEqual([]);
  });

  it('takes back a credit given back to a refunded pack whose reversal found none left', async () => {
    const f = await packsFixture(database, { lessons: 2 }), { invoice, paymentId } = await bought(f);
    const [first] = await spend(f, 2);
    await f.refund(invoice.id, paymentId, invoice.amountCents);
    expect(await reverse(f)).toBe(0);
    expect((await f.ledger()).filter(row => row.kind === 'reverse')).toEqual([]);
    // With no reverse entry the booking's credit comes back to its lot; the next run takes it.
    expect(await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      return returnPrivateCredit(tx, { gymId: f.gymId, bookingId: first!.id, now: f.clock.now() });
    })).toBe(true);
    expect(await reverse(f)).toBe(1);
    expect((await f.ledger()).filter(row => row.kind === 'reverse')).toMatchObject([{ credits: -1 }]);
    expect(await balance(f)).toBe(0);
    expect(await reverse(f)).toBe(0);
  });

  it('keeps class credits and their balance apart from every private credit change', async () => {
    const f = await packsFixture(database, { expiryDays: 1 });
    const classLot = await f.factory('classCreditEntries', f.gymId, { memberId: f.member.id, kind: 'adjust', credits: 3, createdAt: f.clock.now() });
    const classBefore = await f.classLedger();
    const { invoice, paymentId } = await bought(f);
    await spend(f, 1);
    // Class booking and kiosk check-in draw class credits only; the private lot is never one of them.
    await database.forGym(f.gymId, async tx => {
      await lockMemberCredits(tx, f.member.id);
      expect((await usableLots(tx, f.member.id, f.clock.now())).map(lot => lot.id)).toEqual([classLot.id]);
    });
    expect((await database.forGym(f.gymId, tx => usablePrivateLots(tx, f.member.id, f.type.id, f.clock.now()))).map(lot => lot.kind)).toEqual(['grant']);
    await f.refund(invoice.id, paymentId, invoice.amountCents);
    await reverse(f);
    expect(await f.classLedger()).toEqual(classBefore);
    const other = await f.factory('members', f.gymId, { householdId: f.home.id });
    const onlyPrivate = await f.sales.sell(f.context, f.pack.id, { memberId: other.id, dueOn: '2027-03-01' });
    await f.pay(onlyPrivate.id, onlyPrivate.amountCents);
    await f.run('activate_memberships');
    const drawn = await database.forGym(f.gymId, async tx => {
      await lockMemberCredits(tx, other.id);
      return drawCredits(tx, { gymId: f.gymId, memberId: other.id, credits: 1, now: f.clock.now(), kind: 'use', attendanceId: crypto.randomUUID() });
    });
    expect(drawn).toEqual({ outcome: 'insufficient_credits', balance: 0 });
    expect(await f.classLedger()).toEqual(classBefore);
  });
});
