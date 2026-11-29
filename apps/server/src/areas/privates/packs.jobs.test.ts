// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { TestClock } from '../../core/clock.js';
import { lockMemberPrivateCredits, returnPrivateCredit, spendPrivateCredit, usablePrivateLots } from './credits.js';
import { packsFixture, type PacksFixture } from './packs.fixture.test-helper.js';
import { createPrivatePackJobs, expiryCandidates } from './packs.jobs.js';
import { jobs } from './jobs.js';

const database = useTestDatabase();
const expire = (f: PacksFixture, at: string) => {
  const clock = new TestClock(at), job = createPrivatePackJobs({ scope: database.forGym, settings: f.settings }).find(row => row.id === 'privates.credits.expire')!;
  return job.handler({}, { jobId: uuidv7(), gymId: f.gymId, timezone: 'America/New_York', clock, attempt: 1 });
};
const usable = (f: PacksFixture, at: string) => database.forGym(f.gymId, tx => usablePrivateLots(tx, f.member.id, f.type.id, new Date(at)))
  .then(lots => lots.map(lot => lot.remaining));

/** Sells, pays on `paidAt` and grants a pack of `lessons` expiring `expiryDays` after that local date. */
async function lot(f: PacksFixture, paidAt: string, expiryDays: number | null, lessons = 2) {
  const pack = await f.factory('privateLessonPacks', f.gymId, { lessonTypeId: f.type.id, lessons, expiryDays, amountCents: 0 });
  f.clock.set(paidAt);
  const invoice = await f.sales.sell(f.context, pack.id, { memberId: f.member.id, dueOn: paidAt.slice(0, 10) });
  await f.credits.grant(f.gymId, invoice.id);
  return (await f.ledger()).find(row => row.kind === 'grant' && row.createdAt.getTime() === new Date(paidAt).getTime() && row.credits === lessons)!;
}

describe('private lesson pack jobs', () => {
  it('reverses refunds every 15 minutes and expires lots daily at 00:09, in the batch lane, whatever the module', () => {
    expect(createPrivatePackJobs().map(({ id, cron, lane, moduleId }) => ({ id, cron, lane, moduleId }))).toEqual([
      { id: 'privates.packs.reverse', cron: '*/15 * * * *', lane: 'batch', moduleId: undefined },
      { id: 'privates.credits.expire', cron: '9 0 * * *', lane: 'batch', moduleId: undefined },
    ]);
    expect(jobs.map(job => job.id)).toEqual(expect.arrayContaining(['privates.packs.reverse', 'privates.credits.expire']));
  });

  it('expires at local midnight in New York across the 2027-03-14 clock change, and a lot is unusable from that instant', async () => {
    const f = await packsFixture(database, { timezone: 'America/New_York' });
    // Paid on 2027-03-12 and 2027-03-13 local time, one day each: midnight starting 2027-03-13 (EST) and 2027-03-14 (EST, the
    // clocks change at 02:00); and five days from 2027-03-10: midnight starting 2027-03-15 (EDT).
    const first = await lot(f, '2027-03-12T17:00:00Z', 1, 1), second = await lot(f, '2027-03-13T17:00:00Z', 1, 2);
    const third = await lot(f, '2027-03-10T17:00:00Z', 5, 3), never = await lot(f, '2027-03-10T18:00:00Z', null, 4);
    expect([first.expiresAt, second.expiresAt, third.expiresAt, never.expiresAt])
      .toEqual([new Date('2027-03-13T05:00:00Z'), new Date('2027-03-14T05:00:00Z'), new Date('2027-03-15T04:00:00Z'), null]);
    expect(await usable(f, '2027-03-14T04:59:59.999Z')).toEqual([2, 3, 4]);
    expect(await usable(f, '2027-03-14T05:00:00Z')).toEqual([3, 4]);
    expect(await usable(f, '2027-03-15T03:59:59.999Z')).toEqual([3, 4]);
    expect(await usable(f, '2027-03-15T04:00:00Z')).toEqual([4]);
    await expire(f, '2027-03-14T05:00:00Z');
    expect((await f.ledger()).filter(row => row.kind === 'expire').map(row => [row.lotId, row.credits]).sort())
      .toEqual([[first.id, -1], [second.id, -2]].sort());
    await expire(f, '2027-03-15T04:09:00Z');
    await expire(f, '2027-03-15T04:09:00Z');
    expect((await f.ledger()).filter(row => row.kind === 'expire').map(row => [row.lotId, row.credits]).sort())
      .toEqual([[first.id, -1], [second.id, -2], [third.id, -3]].sort());
    expect(await f.audits('privates.credits.expired')).toHaveLength(3);
  });

  it('expires only what is left, never a used-up lot, and returns nothing to an expired lot', async () => {
    const f = await packsFixture(database, { timezone: 'America/New_York' });
    const grant = await lot(f, '2027-03-01T17:00:00Z', 2, 3);
    const booking = await f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId: f.type.id });
    const used = await f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId: f.type.id });
    for (const row of [booking, used]) await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      await spendPrivateCredit(tx, { gymId: f.gymId, memberId: f.member.id, lessonTypeId: f.type.id, bookingId: row.id, now: f.clock.now() });
    });
    // Expiring first, so the next lesson is spent from it.
    const usedUp = await lot(f, '2027-03-01T18:00:00Z', 1, 1);
    const spare = await f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId: f.type.id });
    await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      await spendPrivateCredit(tx, { gymId: f.gymId, memberId: f.member.id, lessonTypeId: f.type.id, bookingId: spare.id, now: f.clock.now() });
    });
    expect((await database.forGym(f.gymId, tx => expiryCandidates(tx, new Date('2027-03-04T05:00:00Z')))).members).toEqual([f.member.id]);
    await expire(f, '2027-03-04T05:09:00Z');
    const expired = (await f.ledger()).filter(row => row.kind === 'expire');
    expect(expired).toMatchObject([{ lotId: grant.id, credits: -1 }]);
    expect(expired.some(row => row.lotId === usedUp.id)).toBe(false);
    // A cancelled booking's credit isn't returned to its expired lot, and the lot isn't expired twice.
    await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      expect(await returnPrivateCredit(tx, { gymId: f.gymId, bookingId: booking.id, now: new Date('2027-03-04T06:00:00Z') })).toBe('expired');
    });
    expect((await f.ledger()).some(row => row.kind === 'return')).toBe(false);
    expect(await usable(f, '2027-03-04T06:00:00Z')).toEqual([]);
    expect((await database.forGym(f.gymId, tx => expiryCandidates(tx, new Date('2027-03-05T05:00:00Z')))).members).toEqual([]);
    await expire(f, '2027-03-05T05:09:00Z');
    expect((await f.ledger()).filter(row => row.kind === 'expire')).toHaveLength(1);
  });

  it('leaves a used-up lot out of the expiry query until a credit is given back to it', async () => {
    const f = await packsFixture(database);
    const usedUp = await lot(f, '2027-03-01T17:00:00Z', 2, 1);
    const booking = await f.factory('privateBookings', f.gymId, { memberId: f.member.id, householdId: f.home.id, lessonTypeId: f.type.id });
    await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      await spendPrivateCredit(tx, { gymId: f.gymId, memberId: f.member.id, lessonTypeId: f.type.id, bookingId: booking.id, now: f.clock.now() });
    });
    const cutoff = new Date('2027-03-05T05:00:00Z');
    expect(await database.forGym(f.gymId, tx => expiryCandidates(tx, cutoff))).toEqual({ last: undefined, members: [] });
    await database.forGym(f.gymId, async tx => {
      await lockMemberPrivateCredits(tx, f.member.id);
      expect(await returnPrivateCredit(tx, { gymId: f.gymId, bookingId: booking.id, now: new Date('2027-03-02T12:00:00Z') })).toBe(true);
    });
    expect(await database.forGym(f.gymId, tx => expiryCandidates(tx, cutoff))).toEqual({ last: usedUp.id, members: [f.member.id] });
  });

  it('pages expiry candidates after a cursor', async () => {
    const f = await packsFixture(database);
    const a = await lot(f, '2027-03-01T17:00:00Z', 1, 1), b = await lot(f, '2027-03-01T18:00:00Z', 1, 2);
    const first = await database.forGym(f.gymId, tx => expiryCandidates(tx, new Date('2027-03-03T00:00:00Z')));
    expect(first).toEqual({ last: b.id, members: [f.member.id] });
    expect(await database.forGym(f.gymId, tx => expiryCandidates(tx, new Date('2027-03-03T00:00:00Z'), a.id))).toEqual({ last: b.id, members: [f.member.id] });
    expect(await database.forGym(f.gymId, tx => expiryCandidates(tx, new Date('2027-03-03T00:00:00Z'), b.id))).toEqual({ last: undefined, members: [] });
  });
});
