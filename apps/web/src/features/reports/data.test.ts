// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { loadLanguage } from '../../lib/i18n.js';
import { attendanceTable, busyHours, coachingTable, membersTable, monthlyTable, revenueTable } from './data.js';
import { attendanceFixture, busyHoursFixture, coachingFixture, coachingOwnFixture, membersFixture, revenueFixture, fixtureId, otherTagId } from './fixtures.js';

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
it('draws a column per hour from the first to the last with a check-in, and a row per weekday from the gym week start', () => {
  const sunday = busyHours(busyHoursFixture);
  expect(sunday.rowLabels).toEqual(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
  expect(sunday.columns.map(column => Number(column.key))).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  expect(sunday.splitAt).toBeUndefined();
  // Every third hour is named, but never the last column, where a name would run past the grid.
  expect(sunday.columns.flatMap(column => column.heading ?? [])).toEqual(['6 AM', '9 AM', '12 PM', '3 PM']);
  const level = (key: string) => sunday.columns.flatMap(column => column.cells).find(cell => cell!.key === key)!.level;
  // Against the busiest hour's four: one, two and four check-ins, and none.
  expect([level('1-6'), level('3-18'), level('1-18'), level('0-6')]).toEqual([1, 2, 3, 0]);
  const monday = busyHours({ ...busyHoursFixture, weekStartsOn: 1 });
  expect(monday.rowLabels).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
  expect(monday.csv.rows.map(row => row[0])).toEqual(['Monday', 'Monday', 'Wednesday', 'Saturday']);
  const sundayVisit = { ...busyHoursFixture, checkIns: 10, hours: [{ weekday: 0, hour: 12, checkIns: 1 }, ...busyHoursFixture.hours] };
  expect(busyHours(sundayVisit).csv.rows.map(row => row[0])[0]).toBe('Sunday');
  expect(busyHours({ ...sundayVisit, weekStartsOn: 1 }).csv.rows.map(row => row[0]).at(-1)).toBe('Sunday');
});
it('lists the same hours in the table and the CSV file, with each average over the weekdays the range has had', () => {
  const model = busyHours(busyHoursFixture);
  expect(model.csv.columns).toEqual(['Day', 'Hour', 'Check-ins', 'Average per week']);
  expect(model.csv.rows).toEqual([['Monday', '06:00', '1', '0.17'], ['Monday', '18:00', '4', '0.67'],
    ['Wednesday', '18:00', '2', '0.4'], ['Saturday', '10:00', '2', '0.33']]);
  expect(model.rows.map(row => [row.name, row.value])).toEqual([
    ['Monday, 6:00 AM', '1 check-in, 0.17 a week on average'], ['Monday, 6:00 PM', '4 check-ins, 0.67 a week on average'],
    ['Wednesday, 6:00 PM', '2 check-ins, 0.4 a week on average'], ['Saturday, 10:00 AM', '2 check-ins, 0.33 a week on average'],
  ]);
  const cells = model.columns.flatMap(column => column.cells);
  expect(cells.find(cell => cell!.key === '1-18')!.label).toBe('Monday, 6:00 PM: 4 check-ins, 0.67 a week on average');
  expect(cells.find(cell => cell!.key === '2-18')!.label).toBe('Tuesday, 6:00 PM: no check-ins');
});
it('writes an hour with its minutes in words where the language has a 24-hour clock', async () => {
  await loadLanguage('pt-BR', 'BR');
  try {
    const model = busyHours(busyHoursFixture);
    expect(model.rows[1]!.name).toBe('segunda-feira, 18:00');
    expect(model.columns.flatMap(column => column.heading ?? [])[0]).toBe('06');
  } finally { await loadLanguage('en'); }
});
it('keeps twelve hour columns around a few busy hours, and halves a long day for a phone', () => {
  const at = (...hours: number[]) => busyHours({ ...busyHoursFixture, hours: hours.map(hour => ({ weekday: 1, hour, checkIns: 1 })) });
  const hoursOf = (model: ReturnType<typeof busyHours>) => model.columns.map(column => Number(column.key));
  // Two midday hours get five more on each side.
  expect(hoursOf(at(12, 13))).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
  expect(hoursOf(at(23))).toEqual([12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23]);
  expect(hoursOf(at(0))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const long = at(0, 23);
  expect(long.columns).toHaveLength(24);
  expect(long.splitAt).toBe(12);
  expect(long.columns.flatMap(column => column.heading ? [column.key] : [])).toEqual(['0', '3', '6', '9', '12', '15', '18', '21']);
  expect(at(6, 20).splitAt).toBe(8);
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
