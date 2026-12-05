// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { DataTable } from './table.js';
import { attendanceTable, countColumns, membersTable, revenueTable } from './data.js';
import { attendanceFixture, membersFixture, revenueFixture } from './fixtures.js';
import { reportCsv } from './csv.js';
import { loadLanguage } from '../../lib/i18n.js';

afterEach(cleanup);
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

it('keeps numeric text and money cells unchanged', () => {
  render(<DataTable title="Revenue" filename="revenue.csv" table={{ columns: ['Period', 'Name', 'Amount'], textColumns: [1],
    rows: [['Oct 1', '1200', '1200.00']] }}/>);
  expect(screen.getByText('1200')).toBeDefined();
  expect(screen.getByText('1200.00')).toBeDefined();
});
