// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { attendanceTable, coachingTable, membersTable, monthlyTable, revenueTable } from './data.js';
import { attendanceFixture, coachingFixture, coachingOwnFixture, membersFixture, revenueFixture, fixtureId, otherTagId } from './fixtures.js';

const second = '01900000-0000-7000-8000-000000000002';
const data = { ...attendanceFixture, buckets: attendanceFixture.buckets.map((bucket, index) => index === 1 ? bucket : ({ ...bucket,
  programs: [...bucket.programs.slice(0, 1), { programId: second, programName: 'Kids', checkIns: 5, uniqueMembers: 4 }, ...bucket.programs.slice(1)],
  totals: { checkIns: 14, uniqueMembers: 8 } })) };
// Start date, end date, program name and the two counts; the period status is not under test here.
const cells = (row: string[]) => [row[0], row[1], row[3], row[4], row[5]];

it('builds a row for the total and each program, in the count column order', () => {
  const table = attendanceTable(data);
  expect(table.rows.map(cells)).toEqual([
    ['2026-10-01', '2026-11-01', 'All programs', '14', '8'],
    ['2026-10-01', '2026-11-01', '=Program, "adults"\nMonday', '7', '3'],
    ['2026-10-01', '2026-11-01', 'Kids', '5', '4'],
    ['2026-10-01', '2026-11-01', 'No program', '2', '2'],
    ['2026-11-01', '2026-12-01', 'All programs', '0', '0'],
  ]);
  expect(table.rows.every(row => row.length === table.columns.length)).toBe(true);
  expect(table.countColumns).toEqual([4, 5]);
});
it('builds one row per period for a selected program, with zeros where it has no counts', () => {
  expect(attendanceTable(data, fixtureId).rows.map(cells)).toEqual([
    ['2026-10-01', '2026-11-01', '=Program, "adults"\nMonday', '7', '3'],
    ['2026-11-01', '2026-12-01', '=Program, "adults"\nMonday', '0', '0'],
  ]);
  expect(attendanceTable(data, 'unassigned').rows.map(cells)).toEqual([
    ['2026-10-01', '2026-11-01', 'No program', '2', '2'],
    ['2026-11-01', '2026-12-01', 'No program', '0', '0'],
  ]);
});
it('builds a row for the total and each class tag, with the visits without a tag under No tag', () => {
  const table = attendanceTable(attendanceFixture, 'all', 'tag');
  expect(table.columns[3]).toBe('Class tag');
  expect(table.rows.map(cells)).toEqual([
    ['2026-10-01', '2026-11-01', 'All class tags', '9', '4'],
    ['2026-10-01', '2026-11-01', '+Tag, "no-gi"', '6', '3'],
    ['2026-10-01', '2026-11-01', 'Striking', '4', '2'],
    ['2026-10-01', '2026-11-01', 'No tag', '2', '2'],
    ['2026-11-01', '2026-12-01', 'All class tags', '0', '0'],
  ]);
  expect(table).toMatchObject({ textColumns: [3], countColumns: [4, 5] });
});
it('builds one row per period for a selected class tag or for the visits without one', () => {
  expect(attendanceTable(attendanceFixture, otherTagId, 'tag').rows.map(cells)).toEqual([
    ['2026-10-01', '2026-11-01', 'Striking', '4', '2'],
    ['2026-11-01', '2026-12-01', 'Striking', '0', '0'],
  ]);
  expect(attendanceTable(attendanceFixture, 'unassigned', 'tag').rows.map(cells)).toEqual([
    ['2026-10-01', '2026-11-01', 'No tag', '2', '2'],
    ['2026-11-01', '2026-12-01', 'No tag', '0', '0'],
  ]);
});
it('shows a monthly table with one Month column in place of the two dates, leaving the file\'s table as it was', () => {
  const members = membersTable(membersFixture), shown = monthlyTable(members);
  expect(shown.columns).toEqual(['Month', ...members.columns.slice(2)]);
  expect(shown.rows.map(row => row[0])).toEqual(['2026-10', '2026-11']);
  expect(shown.rows.map(row => row.slice(1))).toEqual(members.rows.map(row => row.slice(2)));
  expect(shown.monthColumns).toEqual([0]);
  expect(shown.dateColumns).toBeUndefined();
  // Every column mark moves with its column, and the percentages and amounts stay with their rows.
  expect(shown.countColumns).toEqual(members.countColumns!.map(column => column - 1));
  expect(shown.percents).toEqual({ ...members.percents, columns: [members.percents!.columns[0]! - 1] });
  const revenue = revenueTable(revenueFixture.currencies[0]!), money = monthlyTable(revenue);
  expect(money.money).toEqual({ ...revenue.money, columns: [5, 6, 7, 8] });
  expect(money.textColumns).toEqual([4]);
  expect(money.columns.slice(5)).toEqual(['Payments', 'Refunds', 'Lost disputes', 'Net']);
  expect(members.columns.slice(0, 2)).toEqual(['Start date', 'Before date']);
  expect(members.rows[0]!.slice(0, 2)).toEqual(['2026-10-01', '2026-11-01']);
});
it('builds coaching rows per month and coach for every coach, and per month only for the viewer', () => {
  const all = coachingTable(coachingFixture);
  expect(all.rows).toEqual([['2026-10', 'Avery Coach', '3', '1'], ['2026-10', '=Blake, "Coach"', '2', '0'],
    ['2026-11', 'Avery Coach', '0', '0'], ['2026-11', '=Blake, "Coach"', '1', '0']]);
  expect(all).toMatchObject({ monthColumns: [0], textColumns: [1], countColumns: [2, 3] });
  const own = coachingTable(coachingOwnFixture);
  expect(own.columns).toEqual(['Month', 'Classes taught', 'Covers']);
  expect(own.rows).toEqual([['2026-10', '3', '1'], ['2026-11', '0', '0']]);
});
