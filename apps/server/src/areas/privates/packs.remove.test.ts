// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { lockMemberPrivateCredits, returnPrivateCredit, spendPrivateCredit, usablePrivateLots } from './credits.js';
import { packsFixture, type PacksFixture } from './packs.fixture.test-helper.js';
import { privateCreditsRemoved } from './packs.credits.js';
import { createPrivatePackReversal } from './packs.jobs.js';

const database = useTestDatabase();

/** Sells the fixture's pack, pays it by card and runs the paid effect. Answers its invoice, payment and lot. */
async function bought(f: PacksFixture) {
  const invoice = await f.sell(), paymentId = uuidv7();
  await f.transitions.cardSucceeded(f.context, { invoiceId: invoice.id, paymentId, amountCents: invoice.amountCents, currency: 'USD',
    paidAt: f.clock.now().toISOString(), method: 'card', paymentIntentId: 'pi_' + uuidv7(), chargeId: 'ch_' + uuidv7() });
  const before = new Set((await f.ledger()).map(row => row.id));
  await f.run('activate_memberships');
  return { invoice, paymentId, lot: (await f.ledger()).find(row => row.kind === 'grant' && !before.has(row.id))! };
}
const request = (lotId: string, credits = 1, reason = 'Entered twice') => ({ requestId: uuidv7(), lotId, credits, reason });
const balance = async (f: PacksFixture) => (await database.forGym(f.gymId, tx => usablePrivateLots(tx, f.member.id, f.type.id, f.clock.now())))
  .reduce((total, lot) => total + lot.remaining, 0);
/** Books a lesson and spends a credit on it, as a booking does; throws when the member has none. */
async function book(f: PacksFixture) {
  const booking = await f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId: f.type.id });
  await database.forGym(f.gymId, async tx => {
    await lockMemberPrivateCredits(tx, f.member.id);
    const spent = await spendPrivateCredit(tx, { gymId: f.gymId, memberId: f.member.id, lessonTypeId: f.type.id, bookingId: booking.id, now: f.clock.now() });
    if (spent.outcome !== 'spent') throw new Error(spent.outcome);
  });
  return booking;
}
const removals = async (f: PacksFixture) => (await f.ledger()).filter(row => row.kind === 'remove');
const refused = (reason: string) => ({ code: 'conflict', details: { reason: [reason] } });

describe('removing private lesson credits', () => {
  it('writes one entry with its staff user and trimmed reason, and an audit without the reason', async () => {
    const f = await packsFixture(database), { invoice, lot } = await bought(f);
    const input = request(lot.id, 2, '  Entered twice \n');
    const entry = await f.credits.remove(f.context, f.member.id, input);
    expect(entry).toMatchObject({ id: input.requestId, kind: 'remove', credits: -2, lotId: lot.id, saleId: null, bookingId: null, reason: 'Entered twice',
      createdBy: f.user.id, invoiceId: invoice.id, invoiceNumber: invoice.number });
    expect(await balance(f)).toBe(3);
    const audits = await f.audits(privateCreditsRemoved);
    expect(audits).toMatchObject([{ actorKind: 'user', actorUserId: f.user.id, targetType: 'private_credit_entry', targetId: entry.id,
      after: { memberId: f.member.id, lotId: lot.id, saleId: lot.saleId, credits: -2 } }]);
    expect(JSON.stringify(audits)).not.toContain('Entered twice');
    const { data } = await f.credits.read(f.gymId, f.member.id, {});
    expect(data.lots).toMatchObject([{ id: lot.id, remaining: 3 }]);
    expect(data.entries.find(row => row.kind === 'remove')).toEqual(entry);
  });

  it('answers a retry with the same entry, also once the lot is used up or expired, and refuses its ID for anything else', async () => {
    const f = await packsFixture(database, { lessons: 3, expiryDays: 30 }), { lot } = await bought(f), other = await bought(f);
    const input = request(lot.id, 2), entry = await f.credits.remove(f.context, f.member.id, input);
    // UUIDs match whatever their case.
    const upper = { ...input, requestId: input.requestId.toUpperCase(), lotId: lot.id.toUpperCase() };
    expect(await Promise.all([input, input, upper].map(body => f.credits.remove(f.context, f.member.id, body)))).toEqual([entry, entry, entry]);
    await f.credits.remove(f.context, f.member.id, request(lot.id));
    f.clock.advance(31 * 86_400_000);
    expect(await f.credits.remove(f.context, f.member.id, input)).toEqual(entry);
    const neighbour = await f.factory('members', f.gymId, { householdId: f.home.id });
    for (const changes of [{ credits: 1 }, { reason: 'Something else' }, { lotId: other.lot.id }, { requestId: lot.id }])
      await expect(f.credits.remove(f.context, f.member.id, { ...input, ...changes }), JSON.stringify(changes)).rejects.toMatchObject(refused('request_id_reused'));
    await expect(f.credits.remove(f.context, neighbour.id, input)).rejects.toMatchObject(refused('request_id_reused'));
    // An ID another gym's row holds is refused too, without saying whose it is.
    const foreign = await packsFixture(database), theirs = await bought(foreign);
    await expect(foreign.credits.remove(foreign.context, foreign.member.id, { ...input, lotId: theirs.lot.id })).rejects.toMatchObject(refused('request_id_reused'));
    expect(await removals(f)).toHaveLength(2);
    expect(await f.audits(privateCreditsRemoved)).toHaveLength(2);
    expect(await removals(foreign)).toEqual([]);
  });

  it('writes one entry and one audit when the same request arrives twice at once', async () => {
    const f = await packsFixture(database), { lot } = await bought(f), input = request(lot.id);
    const [first, second] = await Promise.all([f.credits.remove(f.context, f.member.id, input), f.credits.remove(f.context, f.member.id, input)]);
    expect(first).toEqual(second);
    expect(await removals(f)).toHaveLength(1);
    expect(await f.audits(privateCreditsRemoved)).toHaveLength(1);
    expect(await balance(f)).toBe(4);
  });

  it('refuses more credits than are left, an expired lot, another member\'s or gym\'s lot, a movement\'s ID and an erased member', async () => {
    const f = await packsFixture(database, { expiryDays: 30 }), { lot } = await bought(f), foreign = await packsFixture(database), theirs = await bought(foreign);
    const neighbour = await f.factory('members', f.gymId, { householdId: f.home.id });
    const remove = (memberId: string, body: object) => f.credits.remove(f.context, memberId, body);
    await expect(remove(f.member.id, request(lot.id, 6))).rejects.toMatchObject(refused('insufficient_credits'));
    const missing = { code: 'not_found' };
    await expect(remove(neighbour.id, request(lot.id))).rejects.toMatchObject(missing);
    await expect(remove(f.member.id, request(theirs.lot.id))).rejects.toMatchObject(missing);
    await expect(remove(foreign.member.id, request(theirs.lot.id))).rejects.toMatchObject(missing);
    await book(f);
    await expect(remove(f.member.id, request((await f.ledger()).find(row => row.kind === 'use')!.id))).rejects.toMatchObject(missing);
    // Refused from the lot's exact expiry instant, before the nightly expiry has run and after.
    f.clock.advance(lot.expiresAt!.getTime() - f.clock.now().getTime());
    await expect(remove(f.member.id, request(lot.id))).rejects.toMatchObject(refused('credits_expired'));
    await f.credits.expire(f.gymId, f.member.id);
    await expect(remove(f.member.id, request(lot.id))).rejects.toMatchObject(refused('credits_expired'));
    await database.forGym(f.gymId, tx => tx.update(members).set({ anonymizedAt: f.clock.now() }).where(eq(members.id, f.member.id)));
    await expect(remove(f.member.id, request(lot.id))).rejects.toMatchObject(missing);
    expect(await removals(f)).toEqual([]);
    expect(await removals(foreign)).toEqual([]);
    expect(await f.audits(privateCreditsRemoved)).toEqual([]);
  });

  it('lets exactly one of two removals, or of a removal and a booking, have the last credit', async () => {
    for (const rival of ['removal', 'booking'] as const) {
      const f = await packsFixture(database, { lessons: 1 }), { lot } = await bought(f);
      const results = await Promise.allSettled([f.credits.remove(f.context, f.member.id, request(lot.id)),
        rival === 'booking' ? book(f) : f.credits.remove(f.context, f.member.id, request(lot.id))]);
      expect(results.filter(result => result.status === 'fulfilled'), rival).toHaveLength(1);
      expect((await f.ledger()).reduce((total, row) => total + row.credits, 0), rival).toBe(0);
      expect(await f.ledger(), rival).toHaveLength(2);
    }
  });

  it('puts back only what a failed refund took, never a removed credit', async () => {
    const f = await packsFixture(database, { lessons: 3 }), { invoice, paymentId, lot } = await bought(f);
    await f.credits.remove(f.context, f.member.id, request(lot.id));
    const refund = { invoiceId: invoice.id, paymentId, refundId: uuidv7(), amountCents: invoice.amountCents, currency: 'USD',
      status: 'succeeded' as const, processorId: 're_' + uuidv7() };
    await f.transitions.refund(f.context, refund);
    expect(await createPrivatePackReversal(f.base).run(f.gymId)).toBe(1);
    expect(await balance(f)).toBe(0);
    await expect(f.credits.remove(f.context, f.member.id, request(lot.id))).rejects.toMatchObject(refused('insufficient_credits'));
    f.clock.advance(60_000);
    await f.transitions.refund(f.context, { ...refund, status: 'failed' });
    await createPrivatePackReversal(f.base).run(f.gymId);
    expect((await f.ledger()).map(row => [row.kind, row.credits]).sort()).toEqual([['grant', 3], ['reinstate', 2], ['remove', -1], ['reverse', -2]]);
    expect(await balance(f)).toBe(2);
  });

  it('keeps a booked lesson\'s credit, which its cancellation still returns', async () => {
    const f = await packsFixture(database, { lessons: 2 }), { lot } = await bought(f), booking = await book(f);
    await f.credits.remove(f.context, f.member.id, request(lot.id));
    await expect(f.credits.remove(f.context, f.member.id, request(lot.id))).rejects.toMatchObject(refused('insufficient_credits'));
    expect(await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      return returnPrivateCredit(tx, { gymId: f.gymId, bookingId: booking.id, now: f.clock.now() });
    })).toBe(true);
    expect(await balance(f)).toBe(1);
  });

  it('takes back the new credit a gym cancellation gave for an expired pack, for good', async () => {
    const f = await packsFixture(database, { lessons: 1, expiryDays: 1 });
    await bought(f);
    const booking = await book(f);
    f.clock.advance(3 * 86_400_000);
    const cancel = () => database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      return returnPrivateCredit(tx, { gymId: f.gymId, bookingId: booking.id, now: f.clock.now(), by: 'gym', timezone: 'UTC' });
    });
    expect(await cancel()).toBe(true);
    const fresh = (await f.ledger()).find(row => row.kind === 'grant' && row.bookingId === booking.id)!;
    expect(await balance(f)).toBe(1);
    expect(await f.credits.remove(f.context, f.member.id, request(fresh.id))).toMatchObject({ credits: -1, lotId: fresh.id, invoiceId: null, invoiceNumber: null });
    // Cancelling again grants no second one.
    expect(await cancel()).toBe(true);
    expect(await balance(f)).toBe(0);
    await expect(book(f)).rejects.toThrow('insufficient_credits');
  });
});
