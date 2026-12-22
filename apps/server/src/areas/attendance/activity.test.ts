// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { attendanceActivitySchema } from '@plaingym/shared/contracts';
import { addDays } from '@plaingym/shared/time';
import { attendanceActivity, yearStart } from './activity.js';

/** Reads like the database does: the start is included, the end isn't. */
const source = (visits: readonly string[]) => vi.fn(async ({ since, until }: { since: Date; until: Date }) =>
  visits.map(at => new Date(at)).filter(at => at >= since && at < until));
async function activity(visits: readonly string[], now: string, timezone: string) {
  return attendanceActivitySchema.parse(await attendanceActivity(source(visits), { now: new Date(now), timezone }));
}
/** A visit at noon UTC in each of `count` weeks in a row, the last on `date`. */
const weekly = (date: string, count: number) => Array.from({ length: count }, (_, index) => addDays(date, -7 * index) + 'T12:00:00Z');

describe('a year of attendance', () => {
  it('covers the twelve months that end today, also around a leap day', () => {
    expect(yearStart('2026-12-21')).toBe('2025-12-22');
    expect(yearStart('2026-01-01')).toBe('2025-01-02');
    expect(yearStart('2028-02-29')).toBe('2027-03-01');
    expect(yearStart('2029-02-28')).toBe('2028-02-29');
    expect(yearStart('2029-03-01')).toBe('2028-03-02');
  });
  it('counts a leap day as a day of its own', async () => {
    const read = await activity(['2028-02-28T12:00:00Z', '2028-02-29T12:00:00Z', '2028-02-29T18:00:00Z', '2028-03-01T12:00:00Z'], '2028-03-01T20:00:00Z', 'UTC');
    expect(read).toEqual({ from: '2027-03-02', to: '2028-03-01', total: 4, thisWeek: 4, streakWeeks: 1,
      days: [{ date: '2028-02-28', count: 1 }, { date: '2028-02-29', count: 2 }, { date: '2028-03-01', count: 1 }] });
  });
  it("puts a visit near midnight on the gym's own day and week", async () => {
    // Sunday 22 November 23:30 and Monday 23 November 00:30 in New York; both are Monday in UTC.
    const visits = ['2026-11-23T04:30:00Z', '2026-11-23T05:30:00Z'];
    const own = await activity(visits, '2026-11-24T12:00:00Z', 'America/New_York');
    expect(own.days).toEqual([{ date: '2026-11-22', count: 1 }, { date: '2026-11-23', count: 1 }]);
    expect([own.thisWeek, own.streakWeeks]).toEqual([1, 2]);
    const utc = await activity(visits, '2026-11-24T12:00:00Z', 'UTC');
    expect(utc.days).toEqual([{ date: '2026-11-23', count: 2 }]);
    expect([utc.thisWeek, utc.streakWeeks]).toEqual([2, 1]);
  });
  it('ends with today in the gym\'s zone, and leaves out the days before the twelve months', async () => {
    // 21 December has begun in Auckland while it is still the 20th in UTC.
    const read = await activity(['2025-12-21T10:59:00Z', '2025-12-21T11:01:00Z', '2026-12-20T11:30:00Z'], '2026-12-20T12:00:00Z', 'Pacific/Auckland');
    expect(read).toMatchObject({ from: '2025-12-22', to: '2026-12-21', total: 2, thisWeek: 1 });
    expect(read.days).toEqual([{ date: '2025-12-22', count: 1 }, { date: '2026-12-21', count: 1 }]);
  });
  it.each([
    // The clocks change on Sunday 8 March (a 23-hour day) and Sunday 1 November 2026 (a 25-hour day) in New York.
    ['forward', ['2026-03-08T04:59:00Z', '2026-03-08T05:00:00Z', '2026-03-09T03:59:00Z', '2026-03-09T04:00:00Z'], '2026-03-09T16:00:00Z',
      [{ date: '2026-03-07', count: 1 }, { date: '2026-03-08', count: 2 }, { date: '2026-03-09', count: 1 }]],
    ['back', ['2026-11-01T03:59:00Z', '2026-11-01T04:00:00Z', '2026-11-02T04:59:00Z', '2026-11-02T05:00:00Z'], '2026-11-02T17:00:00Z',
      [{ date: '2026-10-31', count: 1 }, { date: '2026-11-01', count: 2 }, { date: '2026-11-02', count: 1 }]],
  ])('keeps the day the clocks go %s whole', async (_way, visits, now, days) => {
    const read = await activity(visits, now, 'America/New_York');
    expect(read.days).toEqual(days);
    expect([read.thisWeek, read.streakWeeks]).toEqual([1, 2]);
  });
  it('starts the day at its first instant where the clocks skip midnight', async () => {
    // In Santiago 6 September 2026 starts at 01:00 (04:00 UTC).
    const read = await activity(['2026-09-06T03:59:00Z', '2026-09-06T04:00:00Z'], '2026-09-06T16:00:00Z', 'America/Santiago');
    expect(read.days).toEqual([{ date: '2026-09-05', count: 1 }, { date: '2026-09-06', count: 1 }]);
  });
  it('is empty for a year without visits, without reading further back', async () => {
    const read = source(['2020-01-01T12:00:00Z']);
    expect(await attendanceActivity(read, { now: new Date('2026-12-21T12:00:00Z'), timezone: 'UTC' }))
      .toEqual({ from: '2025-12-22', to: '2026-12-21', days: [], total: 0, thisWeek: 0, streakWeeks: 0 });
    expect(read).toHaveBeenCalledTimes(1);
  });
  it('carries a streak across New Year', async () => {
    // The week of Monday 28 December 2026 holds both the last and the first days of a year.
    const visits = ['2026-12-16T12:00:00Z', '2026-12-23T12:00:00Z', '2027-01-01T12:00:00Z', '2027-01-06T12:00:00Z'];
    expect(await activity(visits, '2027-01-07T12:00:00Z', 'UTC')).toMatchObject({ thisWeek: 1, streakWeeks: 4, total: 4 });
  });
  it("doesn't end a streak before the current week is over", async () => {
    const visits = weekly('2026-12-16', 3);
    // Nothing yet in the week of Monday 21 December.
    expect(await activity(visits, '2026-12-21T08:00:00Z', 'UTC')).toMatchObject({ thisWeek: 0, streakWeeks: 3 });
    expect(await activity(visits, '2026-12-27T23:00:00Z', 'UTC')).toMatchObject({ thisWeek: 0, streakWeeks: 3 });
    expect(await activity(visits, '2026-12-28T00:00:00Z', 'UTC')).toMatchObject({ thisWeek: 0, streakWeeks: 0 });
    expect(await activity([...visits, '2026-12-22T12:00:00Z'], '2026-12-22T13:00:00Z', 'UTC')).toMatchObject({ thisWeek: 1, streakWeeks: 4 });
    // A missed week before it does.
    expect(await activity(['2026-12-02T12:00:00Z', '2026-12-16T12:00:00Z'], '2026-12-17T12:00:00Z', 'UTC')).toMatchObject({ streakWeeks: 1 });
  });
  it('follows a streak past the twelve months instead of cutting it short', async () => {
    const read = await activity(weekly('2026-12-21', 130), '2026-12-21T20:00:00Z', 'UTC');
    expect(read.streakWeeks).toBe(130);
    // The older weeks count for the streak alone: the twelve months hold the 53 Mondays from 22 December 2025.
    expect(read.total).toBe(53);
    expect(read.days[0]!.date).toBe('2025-12-22');
  });
  it("counts no visit after today, such as one an import dated wrongly", async () => {
    expect(await activity(['2026-12-22T00:00:00Z'], '2026-12-21T12:00:00Z', 'UTC')).toMatchObject({ total: 0, thisWeek: 0, streakWeeks: 0 });
  });
});
