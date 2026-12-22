// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AttendanceActivity as Activity } from '@plaingym/shared/contracts';
import { AttendanceActivity, calendarColumns } from './attendance-activity.js';
import { Heatmap, type HeatmapColumn } from './heatmap.js';

afterEach(cleanup);
const year: Activity = { from: '2025-12-22', to: '2026-12-21', total: 6, thisWeek: 0, streakWeeks: 1200,
  days: [{ date: '2025-12-22', count: 1 }, { date: '2026-03-02', count: 4 }, { date: '2026-12-20', count: 1 }] };
const focused = () => document.activeElement?.getAttribute('aria-label');
const chosen = () => screen.getByTestId('heatmap-chosen').textContent;

describe('attendance activity', () => {
  it('draws each day of the range once, in Monday weeks, with gaps outside it', () => {
    const columns = calendarColumns(year), days = columns.flatMap(column => column.cells.filter(cell => cell !== null));
    expect(columns.every(column => column.cells.length === 7)).toBe(true);
    expect(columns).toHaveLength(53);
    expect(days).toHaveLength(365);
    expect(new Set(days.map(day => day.key)).size).toBe(365);
    expect([days[0]!.key, days.at(-1)!.key]).toEqual([year.from, year.to]);
    // 21 December 2026 is a Monday, so the rest of its week is still to come.
    expect(columns.at(-1)!.cells.map(cell => cell?.key ?? null)).toEqual(['2026-12-21', null, null, null, null, null, null]);
    expect(columns.flatMap(column => column.heading ?? [])).toEqual(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);
  });
  it('draws the leap day', () => {
    const days = calendarColumns({ from: '2027-03-02', to: '2028-03-01', days: [{ date: '2028-02-29', count: 1 }] }).flatMap(column => column.cells.filter(cell => cell !== null));
    expect(days).toHaveLength(366);
    expect(days.find(day => day.key === '2028-02-29')).toMatchObject({ level: 1, label: 'Tuesday, February 29, 2028: 1 visit' });
  });
  it('says the counts and every day in words, and grows the mark with the count', () => {
    render(<AttendanceActivity activity={year} />);
    expect(screen.getByText('This week').parentElement!.textContent).toBe('This weekNo visits');
    expect(screen.getByText('1,200 weeks')).toBeDefined();
    expect(screen.getByText('6 visits')).toBeDefined();
    expect(screen.getByRole('button', { name: 'More about Streak' })).toBeDefined();
    const grid = within(screen.getByRole('grid', { name: 'Visits by day' })), marks = (name: string) => grid.getByRole('gridcell', { name }).querySelector('.bg-primary')?.className ?? null;
    expect(grid.getAllByRole('gridcell')).toHaveLength(365);
    expect(marks('Monday, December 22, 2025: 1 visit')).toContain('size-1/2');
    expect(marks('Monday, March 2, 2026: 4 visits')).toContain('size-full');
    expect(marks('Tuesday, March 3, 2026: No visits')).toBeNull();
    // The legend names what each mark stands for.
    expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual(['None', '1', '2', '3 or more']);
  });
  it('lists the days with a visit in a table, newest first, or says there are none', () => {
    const view = render(<AttendanceActivity activity={year} />);
    // A closed disclosure's content stays in the page, hidden until someone opens it.
    const rows = within(screen.getByRole('table', { hidden: true })).getAllByRole('row', { hidden: true }).slice(1).map(row => row.textContent);
    expect(rows).toEqual(['Sunday, December 20, 20261', 'Monday, March 2, 20264', 'Monday, December 22, 20251']);
    view.rerender(<AttendanceActivity activity={{ ...year, days: [], total: 0, streakWeeks: 0 }} />);
    expect(screen.queryByRole('table', { hidden: true })).toBeNull();
    expect(screen.getByText('No visits in the last 12 months.')).toBeDefined();
    expect(screen.getByText('No streak yet')).toBeDefined();
  });
  it('is one Tab stop that the arrow keys, Home and End move through', async () => {
    const user = userEvent.setup(); render(<AttendanceActivity activity={year} />);
    expect(chosen()).toBe('Choose a day to see its visits.');
    await user.tab(); expect(focused()).toBe('More about Streak');
    // The newest day comes first.
    await user.tab(); expect(focused()).toBe('Monday, December 21, 2026: No visits');
    expect(chosen()).toBe('Monday, December 21, 2026: No visits');
    // Up from Monday is the Sunday before it.
    await user.keyboard('{ArrowUp}'); expect(focused()).toBe('Sunday, December 20, 2026: 1 visit');
    await user.keyboard('{ArrowLeft}'); expect(focused()).toBe('Sunday, December 13, 2026: No visits');
    await user.keyboard('{ArrowDown}'); expect(focused()).toBe('Monday, December 14, 2026: No visits');
    await user.keyboard('{ArrowRight}'); expect(focused()).toBe('Monday, December 21, 2026: No visits');
    // Nothing is past the last day.
    await user.keyboard('{ArrowRight}'); expect(focused()).toBe('Monday, December 21, 2026: No visits');
    await user.keyboard('{ArrowDown}'); expect(focused()).toBe('Monday, December 21, 2026: No visits');
    await user.keyboard('{Home}'); expect(focused()).toBe('Monday, December 22, 2025: 1 visit');
    await user.keyboard('{ArrowUp}'); expect(focused()).toBe('Monday, December 22, 2025: 1 visit');
    await user.keyboard('{End}'); expect(focused()).toBe('Monday, December 21, 2026: No visits');
    expect(screen.getAllByRole('gridcell').filter(cell => cell.tabIndex === 0)).toHaveLength(1);
    await user.tab(); expect(document.activeElement?.tagName).toBe('SUMMARY');
  });
  it('shows a tapped day under the grid', async () => {
    const user = userEvent.setup(); render(<AttendanceActivity activity={year} />);
    await user.click(screen.getByRole('gridcell', { name: 'Monday, March 2, 2026: 4 visits' }));
    expect(chosen()).toBe('Monday, March 2, 2026: 4 visits');
    expect(screen.getByRole('gridcell', { selected: true }).getAttribute('aria-label')).toBe('Monday, March 2, 2026: 4 visits');
  });
});

describe('heatmap', () => {
  const columns: HeatmapColumn[] = ['a', 'b', 'c'].map((name, column) => ({ key: name, heading: name.toUpperCase(), cells: [0, 1].map(row =>
    column === 1 && row === 0 ? null : { key: name + row, level: 2, label: `${name}, row ${row}: 5` }) }));
  const heatmap = (splitAt?: number) => <Heatmap label="Any grid" rowLabels={['First', 'Second']} columns={columns} {...splitAt === undefined ? {} : { splitAt }} hint="Choose one"
    legend={{ label: 'Amount', levels: ['0', '1', '2', '3'] }} table={{ summary: 'Table', caption: 'All', headings: ['Place', 'Amount'], rows: [], empty: 'Nothing' }} />;
  it('draws any two dimensions, whole or in two halves', () => {
    const view = render(heatmap());
    expect(screen.getAllByRole('rowgroup')).toHaveLength(1);
    expect(screen.getAllByRole('row').map(row => within(row).getAllByRole('gridcell').length)).toEqual([2, 1, 2]);
    view.rerender(heatmap(2));
    expect(screen.getAllByRole('rowgroup').map(half => within(half).getAllByRole('row').length)).toEqual([2, 1]);
  });
  it('steps over a gap', async () => {
    const user = userEvent.setup(); render(heatmap());
    await user.click(screen.getByRole('gridcell', { name: 'a, row 0: 5' }));
    await user.keyboard('{ArrowRight}'); expect(focused()).toBe('c, row 0: 5');
    await user.keyboard('{ArrowUp}'); expect(focused()).toBe('b, row 1: 5');
    await user.keyboard('{ArrowUp}'); expect(focused()).toBe('a, row 1: 5');
  });
});
