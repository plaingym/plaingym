// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { beforeEach, describe, expect, it } from 'vitest';
import { asc, eq, gte } from 'drizzle-orm';
import { disputeReversalEntries, invoiceDisputeRecords } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { chargedMembership, type ChargedMembership } from './lost-dispute.test-helper.js';
import { clearJobs } from './scenarios/workflow-fixture.js';

const db = useTestDatabase();
beforeEach(() => clearJobs(db));

/** The invoice is paid on 1 March and its dispute lost on 20 April. */
const lossDay = '2028-04-20', reportMonths = ['2028-03', '2028-04', '2028-05', '2028-06', '2028-07'];
const go = ({ f }: ChargedMembership, day: string) => f.clock.set(new Date(`${day}T17:00:00Z`));
/** Every month from the payment's to the current one. */
const months = (s: ChargedMembership) => s.month('2028-03', s.f.clock.now().toISOString().slice(0, 7));
/** What each month returned and lost, by month. */
const returnedAndLost = async (s: ChargedMembership) => Object.fromEntries((await months(s))
  .map((bucket, index) => [reportMonths[index]!, [bucket.totals.refunds, bucket.totals.reversals]]));

/** Each dispute's dated entries, in order. */
const entries = async ({ f }: ChargedMembership) => (await db.forGym(f.gymId, tx => tx.select({ disputeId: invoiceDisputeRecords.disputeId,
  amountCents: disputeReversalEntries.amountCents, occurredAt: disputeReversalEntries.occurredAt }).from(disputeReversalEntries)
  .innerJoin(invoiceDisputeRecords, eq(invoiceDisputeRecords.id, disputeReversalEntries.disputeRecordId))
  .orderBy(asc(disputeReversalEntries.occurredAt), asc(disputeReversalEntries.id))))
  .map(row => [row.disputeId, row.occurredAt.toISOString().slice(0, 10), row.amountCents] as const);

/** All months together say what the invoice does, and, unless one is missing, each dispute's entries add up to what it reversed. */
async function expectMonthsToMatchInvoice(s: ChargedMembership, complete = true) {
  const entered = await entries(s);
  if (complete) for (const [id, reversedCents] of Object.entries(await s.reversed()))
    expect(entered.filter(([disputeId]) => disputeId === id).reduce((sum, [, , amountCents]) => sum + amountCents, 0)).toBe(reversedCents ?? 0);
  const all = await months(s), invoice = await s.invoice(), { refunds } = await s.f.read();
  const sum = (field: 'refunds' | 'reversals' | 'net') => all.reduce((total, bucket) => total + bucket.totals[field], 0);
  const refunded = refunds.filter(row => row.status === 'succeeded').reduce((total, row) => total + row.amountCents, 0);
  expect(sum('reversals')).toBe(invoice.reversedCents);
  expect(sum('refunds')).toBe(refunded);
  expect(sum('net')).toBe(10000 - refunded - invoice.reversedCents);
  for (const bucket of all) for (const field of ['refunds', 'reversals', 'net'] as const)
    expect(bucket.groups.reduce((total, group) => total + group[field], 0)).toBe(bucket.totals[field]);
}

type Step = readonly [day: string, id: string, amount: number, status: 'pending' | 'succeeded' | 'failed'];
const april = '2028-04', may = '2028-05', june = '2028-06', march = '2028-03';
describe('the month of a lost dispute reads the same after a refund', () => {
  it.each<{ name: string; before?: Step; steps: readonly Step[]; taken: number; expected: Record<string, number[]> }>([
    { name: 'made before the loss', before: ['2028-03-10', 're_one', 3000, 'succeeded'], steps: [], taken: 7000,
      expected: { [march]: [3000, 0], [april]: [0, 7000] } },
    { name: 'reported in a later month', steps: [['2028-05-10', 're_one', 3000, 'succeeded']], taken: 7000,
      expected: { [march]: [0, 0], [april]: [0, 10000], [may]: [3000, -3000] } },
    { name: 'reported in a later month for the whole payment', steps: [['2028-05-10', 're_one', 10000, 'succeeded']], taken: 0,
      expected: { [march]: [0, 0], [april]: [0, 10000], [may]: [10000, -10000] } },
    { name: 'reported in two parts, in two months', steps: [['2028-05-10', 're_one', 3000, 'succeeded'], ['2028-06-10', 're_two', 2000, 'succeeded']],
      taken: 5000, expected: { [march]: [0, 0], [april]: [0, 10000], [may]: [3000, -3000], [june]: [2000, -2000] } },
    { name: 'that fails in the month after', steps: [['2028-05-10', 're_one', 3000, 'succeeded'], ['2028-06-10', 're_one', 3000, 'failed']],
      taken: 10000, expected: { [march]: [0, 0], [april]: [0, 10000], [may]: [3000, -3000], [june]: [-3000, 3000] } },
    { name: 'pending for a month before it succeeds', steps: [['2028-05-10', 're_one', 3000, 'pending'], ['2028-06-10', 're_one', 3000, 'succeeded']],
      taken: 7000, expected: { [march]: [0, 0], [april]: [0, 10000], [may]: [0, -3000], [june]: [3000, 0] } },
    { name: 'made before the loss that fails after it', before: ['2028-03-10', 're_one', 3000, 'succeeded'],
      steps: [['2028-05-10', 're_one', 3000, 'failed']], taken: 10000,
      expected: { [march]: [3000, 0], [april]: [0, 7000], [may]: [-3000, 3000] } },
  ])('$name', async ({ before, steps, taken, expected }) => {
    const s = await chargedMembership(db);
    if (before) { go(s, before[0]); await s.returned(before[1], before[2], before[3]); }
    go(s, lossDay);
    await s.dispute('dp_one', 'lost');
    await expectMonthsToMatchInvoice(s);
    // Read once the month is over, so nothing but its figures can differ below.
    go(s, '2028-05-01');
    const closed = (await months(s)).slice(0, 2);
    for (const [day, id, amount, status] of steps) {
      go(s, day);
      await s.returned(id, amount, status);
      expect((await months(s)).slice(0, 2)).toEqual(closed);
      await expectMonthsToMatchInvoice(s);
    }
    expect(await returnedAndLost(s)).toMatchObject(expected);
    expect(await s.invoice()).toMatchObject({ reversedCents: taken });
    expect(await s.detail()).toMatchObject(taken ? { reversals: [{ amountCents: taken, reversedAt: `${lossDay}T17:00:00.000Z` }] } : {});
  });

  it('reported in the same month, whose figures count both', async () => {
    const s = await chargedMembership(db);
    go(s, lossDay);
    await s.dispute('dp_one', 'lost');
    go(s, '2028-04-25');
    await s.returned('re_one', 3000);
    await expectMonthsToMatchInvoice(s);
    expect(await returnedAndLost(s)).toEqual({ [march]: [0, 0], [april]: [3000, 7000] });
  });

  it('for each of two disputes, of which the later one gives way first', async () => {
    const s = await chargedMembership(db);
    go(s, lossDay);
    await s.dispute('dp_one', 'lost', 6000);
    go(s, '2028-05-10');
    await s.dispute('dp_two', 'lost', 4000);
    go(s, '2028-06-10');
    await s.returned('re_one', 5000);
    await expectMonthsToMatchInvoice(s);
    expect(await entries(s)).toEqual([['dp_one', lossDay, 6000], ['dp_two', '2028-05-10', 4000], ['dp_one', '2028-06-10', -1000],
      ['dp_two', '2028-06-10', -4000]].sort((a, b) => String(a[1]).localeCompare(String(b[1]))));
    expect(await returnedAndLost(s)).toEqual({ [march]: [0, 0], [april]: [0, 6000], [may]: [0, 4000], [june]: [5000, -5000] });
  });
});

it('enters nothing for a report it already recorded', async () => {
  const s = await chargedMembership(db);
  go(s, lossDay);
  const loss = await s.dispute('dp_one', 'lost');
  go(s, '2028-05-10');
  const refund = await s.returned('re_one', 3000);
  const entered = [['dp_one', lossDay, 10000], ['dp_one', '2028-05-10', -3000]];
  expect(await entries(s)).toEqual(entered);
  go(s, '2028-06-10');
  for (const event of [loss, refund]) { await s.f.inbox.replay(s.f.gymId, event); await s.f.drain(); }
  await s.dispute('dp_one', 'lost');
  await s.returned('re_one', 3000);
  expect(await entries(s)).toEqual(entered);
});

it('dates no change before the loss when the clock stepped back, so the report still adds up', async () => {
  const s = await chargedMembership(db);
  go(s, lossDay);
  await s.dispute('dp_one', 'lost');
  go(s, '2028-04-19');
  await s.returned('re_one', 10000);
  expect(await entries(s)).toEqual([['dp_one', lossDay, 10000], ['dp_one', lossDay, -10000]]);
  go(s, lossDay);
  await expectMonthsToMatchInvoice(s);
});

it('leaves a dispute lost over 30 days ago out of the dashboard when a refund changes it', async () => {
  const s = await chargedMembership(db);
  go(s, lossDay);
  await s.dispute('dp_one', 'lost');
  go(s, '2028-05-10');
  await s.returned('re_one', 3000);
  expect(await s.tile()).toMatchObject({ money: { amountCents: 7000 }, count: 1 });
  go(s, '2028-06-10');
  await s.returned('re_two', 2000);
  expect(await s.tile()).toBeUndefined();
});

it('keeps each gym’s entries out of the other’s report', async () => {
  const one = await chargedMembership(db), other = await chargedMembership(db);
  for (const s of [one, other]) go(s, lossDay);
  await one.dispute('dp_one', 'lost');
  await one.returned('re_one', 3000);
  expect(await entries(other)).toEqual([]);
  expect(await returnedAndLost(other)).toEqual({ [march]: [0, 0], [april]: [0, 0] });
  expect(await returnedAndLost(one)).toEqual({ [march]: [0, 0], [april]: [3000, 7000] });
});

describe('after a rollback, whose release writes no entries', () => {
  /** Leaves the disputes as that release does: their records changed, and only the entries before `day`. */
  const rolledBack = (s: ChargedMembership, day: string) => db.forGym(s.f.gymId, tx => tx.delete(disputeReversalEntries)
    .where(gte(disputeReversalEntries.occurredAt, new Date(`${day}T00:00:00Z`))));

  it('counts a loss without an entry on its own day, and enters it there before a later refund', async () => {
    const s = await chargedMembership(db), other = await chargedMembership(db);
    for (const gym of [s, other]) go(gym, lossDay);
    await s.dispute('dp_one', 'lost');
    await rolledBack(s, '2028-04-01');
    expect(await entries(s)).toEqual([]);
    expect(await returnedAndLost(s)).toEqual({ [march]: [0, 0], [april]: [0, 10000] });
    expect(await returnedAndLost(other)).toEqual({ [march]: [0, 0], [april]: [0, 0] });
    await expectMonthsToMatchInvoice(s, false);
    expect(await s.tile()).toMatchObject({ money: { amountCents: 10000 }, count: 1 });

    go(s, '2028-05-10');
    const closed = (await months(s)).slice(0, 2);
    await s.returned('re_one', 3000);
    expect(await entries(s)).toEqual([['dp_one', lossDay, 10000], ['dp_one', '2028-05-10', -3000]]);
    expect((await months(s)).slice(0, 2)).toEqual(closed);
    await expectMonthsToMatchInvoice(s);
  });

  it('counts a change without an entry on the day of the last entry, and enters it there before a later refund', async () => {
    const s = await chargedMembership(db);
    // A pending refund took all of the payment before the loss, so the loss reverses nothing until the refund fails.
    await s.returned('re_one', 10000, 'pending');
    go(s, lossDay);
    await s.dispute('dp_one', 'lost');
    go(s, '2028-05-10');
    await s.returned('re_one', 10000, 'failed');
    go(s, '2028-06-10');
    await s.returned('re_two', 4000);
    await rolledBack(s, '2028-06-01');
    const kept = [['dp_one', lossDay, 0], ['dp_one', '2028-05-10', 10000]];
    expect(await entries(s)).toEqual(kept);
    // On the day of the loss it would take April's reversals below zero.
    expect(await returnedAndLost(s)).toEqual({ [march]: [0, 0], [april]: [0, 0], [may]: [0, 6000], [june]: [4000, 0] });
    await expectMonthsToMatchInvoice(s, false);

    go(s, '2028-07-10');
    const closed = (await months(s)).slice(0, 4);
    await s.returned('re_three', 1000);
    expect((await entries(s)).map(([, day, amountCents]) => [day, amountCents]).sort())
      .toEqual([[lossDay, 0], ['2028-05-10', 10000], ['2028-05-10', -4000], ['2028-07-10', -1000]].sort());
    expect((await months(s)).slice(0, 4)).toEqual(closed);
    await expectMonthsToMatchInvoice(s);
  });
});
