// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DataTable, tablePages } from './table.js';
import { attendanceTable, countColumns, membersTable, revenueTable } from './data.js';
import { attendanceFixture, membersFixture, revenueFixture } from './fixtures.js';
import * as csv from './csv.js';
import { reportCsv } from './csv.js';
import { loadLanguage } from '../../lib/i18n.js';

// Restored here too, so a failed assertion can't leave a mocked size or download behind for the next test.
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
it('formats period dates in the table while keeping ISO boundaries for export', () => {
  const table = membersTable(membersFixture);
  render(<DataTable title="Members" filename="members.csv" table={table}/>);
  expect(screen.getByText('Oct 1, 2026')).toBeDefined();
  expect(reportCsv(table)).toContain('"2026-10-01","2026-11-01"');
});
it('finds a new count column by key after inserting text columns', () => {
  const keys = ['period', 'notes', 'addedCount', 'name', 'checkIns'];
  const counts = countColumns(keys, ['checkIns', 'addedCount']);
  expect(counts).toEqual([2, 4]);
  render(<DataTable title="Counts" filename="counts.csv" table={{ columns: keys, countColumns: counts,
    rows: [['October', '1200', '2400', 'Club', '1200']] }}/>);
  expect(screen.getByText('2,400')).toBeDefined();
  expect(screen.getByText('1,200')).toBeDefined();
  expect(screen.getByText('1200')).toBeDefined();
});

it.each(['Unknown', 'NaN', 'Infinity', '', ' '])('preserves nonnumeric count cell %s', cell => {
  const { container } = render(<DataTable title="Counts" filename="counts.csv" table={{ columns: ['Period', 'Count'], countColumns: [1], rows: [['October', cell]] }}/>);
  expect(container.querySelector('td')?.textContent).toBe(cell);
});
it.each(['attendance', 'members'])('groups %s counts for display and preserves plain CSV numbers', kind => {
  const table = kind === 'attendance' ? attendanceTable({ ...attendanceFixture, buckets: attendanceFixture.buckets.map(bucket => ({ ...bucket,
    totals: { checkIns: 1200, uniqueMembers: 2400 } })) }) : membersTable({ ...membersFixture,
    buckets: membersFixture.buckets.map(bucket => ({ ...bucket, activeAtEnd: 1200, netChange: -2400 })) });
  render(<DataTable table={table} title="Report" filename="report.csv"/>);
  expect(screen.getAllByText('1,200').length).toBeGreaterThan(0);
  expect(screen.getAllByText(kind === 'attendance' ? '2,400' : '-2,400').length).toBeGreaterThan(0);
  const csv = reportCsv(table);
  expect(csv).toContain('"1200"');
  expect(csv).not.toContain('"1,200"');
});

it('shows report figures in a Brazilian gym\'s formats, keeping money and churn as dot decimals in the file', async () => {
  await loadLanguage('pt-BR', 'BR');
  try {
    const revenue = revenueTable(revenueFixture.currencies[0]!);
    render(<DataTable title="Receita" filename="revenue.csv" table={revenue}/>);
    expect(screen.getAllByText((_, node) => node?.textContent?.replace(/\s/g, ' ') === 'US$ 50,00').length).toBeGreaterThan(0);
    expect(reportCsv(revenue)).toContain('"50.00"');
    expect(reportCsv(revenue)).toContain('"Data inicial"');
    cleanup();
    const members = membersTable(membersFixture);
    render(<DataTable title="Alunos" filename="members.csv" table={members}/>);
    expect(screen.getAllByText('30,00%').length).toBeGreaterThan(0);
    expect(screen.getByText('1 de out. de 2026')).toBeDefined();
    expect(reportCsv(members)).toContain('"30.00%"');
    expect(reportCsv(members)).not.toContain('30,00');
    // A month without a churn figure keeps its translated text.
    expect(screen.getByText(members.rows[1]!.at(-1)!)).toBeDefined();
  } finally { await loadLanguage('en'); }
});

/** Twelve months of four coaches, as a gym's year of coaching. */
function coachingYear() {
  const coaches = ['Avery', 'Blake', 'Casey', 'Drew'];
  return { monthColumns: [0], columns: ['Month', 'Coach', 'Classes taught', 'Covers'], textColumns: [1], countColumns: [2, 3],
    rows: Array.from({ length: 12 }, (_, month) => coaches.map(coach => [`2026-${String(month + 1).padStart(2, '0')}`, coach, '3', '1'])).flat() };
}
const shownMonths = () => [...document.querySelectorAll('tbody th')].map(cell => cell.textContent);

it('pages by whole periods, never splitting one, and gives a long period a page of its own', () => {
  const rows = (...sizes: number[]) => sizes.flatMap((size, period) => Array.from({ length: size }, () => [String(period)]));
  expect(tablePages([])).toEqual([0]);
  expect(tablePages(rows(4, 4, 4), 8)).toEqual([0, 8]);
  expect(tablePages(rows(4, 4, 4), 12)).toEqual([0]);
  expect(tablePages(rows(3, 10, 2, 2), 8)).toEqual([0, 3, 13]);
  expect(tablePages(rows(10, 1), 8)).toEqual([0, 10]);
  expect(tablePages(coachingYear().rows)).toEqual([0, 24]);
});

it('pages a year of coaching rows, keeping every row in the CSV, and starts again on the first page for new data', async () => {
  const table = coachingYear();
  const downloads: string[] = [];
  vi.spyOn(csv, 'downloadCsv').mockImplementation(value => { downloads.push(csv.reportCsv(value)); });
  const { rerender } = render(<DataTable title="Coaching data" filename="coaching.csv" table={table}/>);
  const pages = screen.getByRole('navigation', { name: 'Pages: Coaching data' });
  expect(within(pages).getByText('Rows 1–24 of 48')).toBeDefined();
  expect(screen.getAllByRole('row')).toHaveLength(25);
  expect(new Set(shownMonths())).toEqual(new Set(['January 2026', 'February 2026', 'March 2026', 'April 2026', 'May 2026', 'June 2026']));
  expect((within(pages).getByRole('button', { name: 'Previous rows' }) as HTMLButtonElement).disabled).toBe(true);
  await userEvent.click(within(pages).getByRole('button', { name: 'Next rows' }));
  expect(within(pages).getByText('Rows 25–48 of 48')).toBeDefined();
  expect(shownMonths()[0]).toBe('July 2026');
  expect((within(pages).getByRole('button', { name: 'Next rows' }) as HTMLButtonElement).disabled).toBe(true);
  await userEvent.click(screen.getByRole('button', { name: 'Download CSV: Coaching data' }));
  expect(downloads.at(-1)!.split('\r\n').filter(Boolean)).toHaveLength(49);
  rerender(<DataTable title="Coaching data" filename="coaching.csv" table={{ ...table }}/>);
  expect(screen.getByText('Rows 1–24 of 48')).toBeDefined();
});

it('shows no pager for a table that fits on one page', () => {
  render(<DataTable title="Members" filename="members.csv" table={membersTable(membersFixture)}/>);
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.queryByText(/^Rows /)).toBeNull();
});

it('pins the period column and shows a scroll hint and edge shade only while columns are out of view', () => {
  const sizes = { scrollWidth: 900, clientWidth: 300, scrollLeft: 0 };
  for (const key of ['scrollWidth', 'clientWidth', 'scrollLeft'] as const)
    vi.spyOn(HTMLElement.prototype, key, 'get').mockImplementation(function (this: HTMLElement) { return this.getAttribute('role') === 'region' ? sizes[key] : 0; });
  render(<DataTable title="Member activity data" filename="members.csv" table={membersTable(membersFixture)}/>);
  const region = screen.getByRole('region', { name: 'Member activity data' });
  const hint = screen.getByText('Scroll the table sideways to see every column.');
  expect(region.getAttribute('aria-describedby')).toBe(hint.id);
  expect(screen.getByTestId('scroll-shade')).toBeDefined();
  for (const cell of [screen.getByRole('columnheader', { name: 'Start date' }), screen.getAllByRole('rowheader')[0]!])
    expect(cell.className).toContain('sticky left-0');
  // The pinned cells' layer stays inside the table, under the phone menu's backdrop.
  expect(region.parentElement!.className).toContain('isolate');
  // Scrolled to the last column: the shade goes, the hint stays while the table is wider than its box.
  sizes.scrollLeft = 600; fireEvent.scroll(region);
  expect(screen.queryByTestId('scroll-shade')).toBeNull();
  expect(screen.getByText('Scroll the table sideways to see every column.')).toBeDefined();
  vi.restoreAllMocks();
  cleanup();
  render(<DataTable title="Member activity data" filename="members.csv" table={membersTable(membersFixture)}/>);
  // The hint's line stays reserved (invisible, hidden from readers) so the table doesn't shift when it appears.
  const reserved = screen.getByTestId('scroll-hint');
  expect(reserved.className).toContain('invisible');
  expect(reserved.getAttribute('aria-hidden')).toBe('true');
  expect(screen.getByRole('region', { name: 'Member activity data' }).hasAttribute('aria-describedby')).toBe(false);
  expect(screen.queryByTestId('scroll-shade')).toBeNull();
});

it('keeps numeric text and money cells unchanged', () => {
  render(<DataTable title="Revenue" filename="revenue.csv" table={{ columns: ['Period', 'Name', 'Amount'], textColumns: [1],
    rows: [['Oct 1', '1200', '1200.00']] }}/>);
  expect(screen.getByText('1200')).toBeDefined();
  expect(screen.getByText('1200.00')).toBeDefined();
});
