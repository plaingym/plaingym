// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { StaffRole } from '@plaingym/shared';
import { formatMinorUnits } from '@plaingym/shared/money';
import { ShellServicesContext } from '../../app/context.js';
import { createShellServices } from '../../app/services.js';
import { visibleAdminNavigation } from '../../app/admin-shell.js';
import { createRegistries } from '../../lib/registries.js';
import { ReportsPage, ReportsWorkspace, type ReportName } from './page.js';
import { reportClient, type ReportClient } from './api.js';
import * as csv from './csv.js';
import { attendanceFixture, busyHoursFixture, coachingFixture, coachingOwnFixture, coachId, credentialsFixture, membersFixture, otherCoachId, otherTagId, revenueFixture, fixtureId } from './fixtures.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function client(): ReportClient {
  // No busy hours, so the attendance tab has its report's table alone; the busy hours tests answer with the fixture.
  return { attendance: vi.fn(async () => attendanceFixture), members: vi.fn(async () => membersFixture), revenue: vi.fn(async () => revenueFixture),
    attendanceHours: vi.fn(async () => ({ ...busyHoursFixture, checkIns: 0, hours: [] })),
    coaching: vi.fn(async () => coachingFixture), credentials: vi.fn(async () => credentialsFixture) };
}
function provider(content: React.ReactNode) {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{content}</QueryClientProvider>);
}
function mount(service = client(), roles: readonly StaffRole[] = ['owner']) {
  return provider(<ReportsWorkspace gymId={fixtureId} userId={fixtureId} timezone="America/Los_Angeles" roles={roles} client={service} />);
}
const titles = { attendance: 'Attendance', coaching: 'Coaching', members: 'Members', revenue: 'Revenue', credentials: 'Credentials' };
async function choose(name: ReportName) {
  await userEvent.click(screen.getByRole('tab', { name: titles[name] }));
  await screen.findAllByRole('table');
}
function renderedCells(table: HTMLElement) {
  return within(table).getAllByRole('row').map(row => [...row.querySelectorAll('th, td')].map(cell => cell.textContent ?? ''));
}
function csvCells(value: string, columns: number) {
  expect(value.startsWith('\uFEFF')).toBe(true);
  const cells = [...value.matchAll(/"((?:[^"]|"")*)"(?=,|\r\n)/g)].map(match => match[1]!.replaceAll('""', '"'));
  const rows: string[][] = [];
  for (let index = 0; index < cells.length; index += columns) rows.push(cells.slice(index, index + columns));
  return rows;
}

describe('report tables and CSV downloads', () => {
  it('resets a program removed from a refetched report and immediately displays all programs', async () => {
    const service = client(), cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={cache}><ReportsWorkspace gymId={fixtureId} userId={fixtureId} timezone="America/Los_Angeles" roles={['owner']} client={service} /></QueryClientProvider>);
    await screen.findByRole('table');
    await userEvent.selectOptions(screen.getByLabelText('Program', { exact: true }), fixtureId);
    vi.mocked(service.attendance).mockResolvedValue({ ...attendanceFixture,
      buckets: attendanceFixture.buckets.map(bucket => ({ ...bucket, programs: bucket.programs.filter(program => program.programId !== fixtureId) })) });
    await cache.invalidateQueries({ queryKey: ['reports', fixtureId, fixtureId, 'attendance'] });
    await waitFor(() => expect(screen.getByLabelText('Program', { exact: true })).toHaveProperty('value', 'all'));
    expect(renderedCells(screen.getByRole('table'))[1]!.slice(-3)).toEqual(['All programs', '9', '4']);
  });
  it.each(['attendance', 'members', 'revenue'] as const)('%s downloads ISO dates alongside the displayed rows and formula neutralization', async name => {
    const downloads: { value: string; filename: string }[] = [];
    vi.spyOn(csv, 'downloadCsv').mockImplementation((table, filename) => { downloads.push({ value: csv.reportCsv(table), filename }); });
    mount(); await choose(name);
    const tables = screen.getAllByRole('table');
    for (const table of tables) {
      const title = table.querySelector('caption')!.textContent!;
      await userEvent.click(screen.getByRole('button', { name: 'Download CSV: ' + title }));
      const download = downloads.at(-1)!;
      const rendered = renderedCells(table);
      // A monthly report's file has one column more: a period's two dates, where the table names its month.
      const exported = csvCells(download.value, rendered[0]!.length + 1);
      expect(exported[0]!.slice(0, 2)).toEqual(['Start date', 'Before date']);
      for (const row of exported.slice(1)) expect(row.slice(0, 2).every(cell => /^\d{4}-\d{2}-\d{2}$/.test(cell))).toBe(true);
      // Revenue's last four columns are amounts: plain decimals in the file, money in the table.
      const amount = (column: number) => name === 'revenue' && column >= 6;
      expect(exported.map((row, index) => index === 0 ? ['Month', ...row.slice(2)]
        : [new Intl.DateTimeFormat('en', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(new Date(row[0]! + 'T00:00:00Z')),
          ...row.map((cell, column) => amount(column) ? new Intl.NumberFormat('en', { style: 'currency', currency: row[3]! }).format(Number(cell)) : cell).slice(2)]))
        // The table's columns sit one to the left of the file's from the second on.
        .toEqual(rendered.map((row, index) => row.map((cell, column) => !(index > 0 && amount(column + 1))
          && /^[=+\-@\t\r]/.test(cell) && !/^-?\d+(\.\d+)?$/.test(cell) ? "'" + cell : cell)));
      expect(download.filename).toMatch(new RegExp('^' + name + '-\\d{4}-\\d{2}-\\d{4}-\\d{2}.*\\.csv$'));
    }
    if (name === 'attendance') {
      expect(renderedCells(tables[0]!)[1]!.slice(-3)).toEqual(['All programs', '9', '4']);
      expect(renderedCells(tables[0]!)[2]!.slice(-3)).toEqual(['=Program, "adults"\nMonday', '7', '3']);
      expect(renderedCells(tables[0]!)[4]!.slice(-3)).toEqual(['All programs', '0', '0']);
    } else if (name === 'members') {
      const rows = renderedCells(tables[0]!);
      expect(rows[1]!.slice(-8)).toEqual(['10', '2', '1', '3', '0', '10', '2', '30.00%']);
      expect(rows[2]!.at(-1)).toBe('N/A');
      expect(rows[2]![1]).toBe('In progress');
    } else {
      expect(tables).toHaveLength(3);
      const usd = renderedCells(tables[0]!);
      expect(usd[1]!.slice(-7)).toEqual(['USD', 'Plan', '@Plan, "adults"\nMonthly', '$50.00', '$0.00', '$7.00', '$43.00']);
      expect(usd[2]!.slice(-6)).toEqual(['Tax', 'Local tax', '$5.00', '$0.00', '$0.00', '$5.00']);
      expect(usd[5]!.at(-1)).toBe('-$10.00');
      expect(renderedCells(tables[1]!)[1]!.at(-1)).toBe('¥4,300');
      expect(renderedCells(tables[2]!)[1]!.at(-1)).toBe(formatMinorUnits(4300, 'KWD'));
    }
  });

  it('keeps both dates on a weekly attendance table, which has no month to name', async () => {
    const service = client();
    vi.mocked(service.attendance).mockResolvedValue({ ...attendanceFixture, granularity: 'week' });
    mount(service);
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Start date' })).toBeDefined();
    expect(within(table).getByRole('columnheader', { name: 'Before date' })).toBeDefined();
    expect(within(table).queryByRole('columnheader', { name: 'Month' })).toBeNull();
  });

  it('filters attendance, includes missing zero periods, and requests weeks using the same month range', async () => {
    const service = client(); mount(service);
    await screen.findByRole('table');
    await userEvent.selectOptions(screen.getByLabelText('Program', { exact: true }), fixtureId);
    const rows = renderedCells(screen.getByRole('table'));
    expect(rows).toHaveLength(3); expect(rows[2]!.slice(-2)).toEqual(['0', '0']);
    await userEvent.selectOptions(screen.getByLabelText('Attendance period'), 'week');
    await waitFor(() => expect(service.attendance).toHaveBeenLastCalledWith(expect.objectContaining({ granularity: 'week' }), expect.any(AbortSignal)));
    expect((screen.getByLabelText('Program', { exact: true }) as HTMLSelectElement).value).toBe('all');
    expect(service.members).not.toHaveBeenCalled(); expect(service.revenue).not.toHaveBeenCalled();
  });
  it('breaks attendance down by class tag, filters to one tag and downloads the tag rows without another request', async () => {
    const downloads: { value: string; filename: string }[] = [];
    vi.spyOn(csv, 'downloadCsv').mockImplementation((table, filename) => { downloads.push({ value: csv.reportCsv(table), filename }); });
    const service = client(); mount(service);
    await screen.findByRole('table');
    await userEvent.selectOptions(screen.getByLabelText('Program', { exact: true }), fixtureId);
    await userEvent.selectOptions(screen.getByLabelText('Break down by'), 'tag');
    expect(screen.queryByLabelText('Program', { exact: true })).toBeNull();
    const filter = screen.getByLabelText('Class tag', { exact: true });
    expect(filter).toHaveProperty('value', 'all');
    expect(within(filter).getAllByRole('option').map(option => option.textContent)).toEqual(['All class tags', '+Tag, "no-gi"', 'Striking', 'No tag']);
    expect(renderedCells(screen.getByRole('table')).slice(1).map(row => row.slice(-3))).toEqual([
      ['All class tags', '9', '4'], ['+Tag, "no-gi"', '6', '3'], ['Striking', '4', '2'], ['No tag', '2', '2'], ['All class tags', '0', '0'],
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV: Attendance data' }));
    expect(downloads.at(-1)!.filename).toMatch(/^attendance-\d{4}-\d{2}-\d{4}-\d{2}-month-tags\.csv$/);
    const exported = csvCells(downloads.at(-1)!.value, 6);
    expect(exported[0]!.slice(-3)).toEqual(['Class tag', 'Check-ins', 'Unique members']);
    expect(exported.slice(1).map(row => row[3])).toEqual(['All class tags', '\'+Tag, "no-gi"', 'Striking', 'No tag', 'All class tags']);
    await userEvent.selectOptions(filter, otherTagId);
    expect(renderedCells(screen.getByRole('table')).slice(1).map(row => row.slice(-3))).toEqual([['Striking', '4', '2'], ['Striking', '0', '0']]);
    await choose('members'); await choose('attendance');
    expect(screen.getByLabelText('Break down by')).toHaveProperty('value', 'tag');
    expect(screen.getByLabelText('Class tag', { exact: true })).toHaveProperty('value', otherTagId);
    expect(service.attendance).toHaveBeenCalledTimes(1);
    await userEvent.selectOptions(screen.getByLabelText('Break down by'), 'program');
    expect(screen.getByLabelText('Program', { exact: true })).toHaveProperty('value', 'all');
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV: Attendance data' }));
    expect(downloads.at(-1)!.filename).toMatch(/^attendance-\d{4}-\d{2}-\d{4}-\d{2}-month\.csv$/);
    expect(service.attendance).toHaveBeenCalledTimes(1);
  });
  it('lists No tag last in the filter when only an earlier period has untagged visits', async () => {
    const service = client(), counts = { checkIns: 1, uniqueMembers: 1 };
    const rows = [{ tagId: null, tagName: null, ...counts }, { tagId: otherTagId, tagName: 'Striking', ...counts }];
    service.attendance = vi.fn(async () => ({ ...attendanceFixture,
      buckets: attendanceFixture.buckets.map((bucket, index) => ({ ...bucket, tags: [rows[index]!] })) }));
    mount(service);
    await screen.findByRole('table');
    await userEvent.selectOptions(screen.getByLabelText('Break down by'), 'tag');
    expect(within(screen.getByLabelText('Class tag', { exact: true })).getAllByRole('option').map(option => option.textContent))
      .toEqual(['All class tags', 'Striking', 'No tag']);
  });
  it('retains the program filter and fresh queries across every tab switch', async () => {
    const service = client(); mount(service);
    await screen.findByRole('table');
    await userEvent.selectOptions(screen.getByLabelText('Program', { exact: true }), fixtureId);
    await choose('members'); await choose('revenue'); await choose('attendance');
    expect(screen.getByLabelText('Program', { exact: true })).toHaveProperty('value', fixtureId);
    expect(renderedCells(screen.getByRole('table'))).toHaveLength(3);
    await choose('members'); await choose('revenue');
    expect(service.attendance).toHaveBeenCalledTimes(1);
    expect(service.members).toHaveBeenCalledTimes(1);
    expect(service.revenue).toHaveBeenCalledTimes(1);
  });
  it('shows members to combined coach and front desk roles while keeping revenue hidden', async () => {
    const service = client(); mount(service, ['coach', 'front_desk']);
    await screen.findByRole('table');
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Attendance', 'Coaching', 'Members', 'Credentials']);
    await choose('members'); expect(service.members).toHaveBeenCalledTimes(1);
    expect(service.revenue).not.toHaveBeenCalled();
  });
  it('applies a valid inclusive 24-month range and rejects reversed or longer ranges without a request', async () => {
    const service = client(); mount(service); await screen.findByRole('table');
    const from = screen.getByLabelText('From month'), to = screen.getByLabelText('Through month');
    const submit = async (start: string, end: string) => {
      fireEvent.change(from, { target: { value: start } }); fireEvent.change(to, { target: { value: end } });
      await userEvent.click(screen.getByRole('button', { name: 'Apply range' }));
    };
    await submit('2024-01', '2025-12');
    await waitFor(() => expect(service.attendance).toHaveBeenLastCalledWith({ from: '2024-01', to: '2025-12', granularity: 'month' }, expect.any(AbortSignal)));
    const count = vi.mocked(service.attendance).mock.calls.length;
    await submit('2023-12', '2025-12'); expect(await screen.findByRole('alert')).toBeDefined();
    await submit('2025-12', '2025-01'); expect(service.attendance).toHaveBeenCalledTimes(count);
    await submit('2025-01', '2025-01'); await waitFor(() => expect(service.attendance).toHaveBeenCalledTimes(count + 1));
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('supports arrow, Home and End navigation between accessible tabs', async () => {
    mount(); await screen.findByRole('table');
    screen.getByRole('tab', { name: 'Attendance' }).focus();
    await userEvent.keyboard('{ArrowRight}'); expect(document.activeElement?.textContent).toBe('Coaching');
    await userEvent.keyboard('{End}'); expect(document.activeElement?.textContent).toBe('Credentials');
    await userEvent.keyboard('{Home}'); expect(document.activeElement?.textContent).toBe('Attendance');
  });
  it('scrolls the tab strip to the tab an arrow key selects, without wrapping the tabs', async () => {
    const box = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') === 'tablist') return { left: 0, right: 100, top: 0, bottom: 40, width: 100, height: 40 } as DOMRect;
      if (this.getAttribute('aria-selected') === 'true') return { left: 140, right: 240, top: 0, bottom: 40, width: 100, height: 40 } as DOMRect;
      return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 } as DOMRect;
    });
    try {
      mount(); await screen.findByRole('table');
      const strip = screen.getByRole('tablist');
      expect(strip.className).not.toContain('flex-wrap');
      screen.getByRole('tab', { name: 'Attendance' }).focus();
      const before = strip.scrollLeft;
      await userEvent.keyboard('{ArrowRight}');
      await waitFor(() => expect(strip.scrollLeft).toBe(before + 140));
    } finally { box.mockRestore(); }
  });
  it.each(['attendance', 'coaching', 'members', 'revenue'] as const)('shows %s error and retry without server details', async report => {
    const service = client(); vi.mocked(service[report]).mockRejectedValueOnce(new Error('private database details'));
    mount(service); await userEvent.click(screen.getByRole('tab', { name: titles[report] }));
    const error = await screen.findByRole('alert'); expect(error.textContent).not.toContain('private');
    expect(screen.queryByRole('table')).toBeNull();
    await userEvent.click(within(error).getByRole('button'));
    expect((await screen.findAllByRole('table')).length).toBeGreaterThan(0);
  });
  it.each(['attendance', 'coaching', 'members', 'revenue'] as const)('shows an empty %s response', async report => {
    const service = client();
    service.attendance = vi.fn(async () => ({ ...attendanceFixture, buckets: [] }));
    service.coaching = vi.fn(async () => ({ ...coachingFixture, buckets: [] }));
    service.members = vi.fn(async () => ({ ...membersFixture, buckets: [] }));
    service.revenue = vi.fn(async () => ({ ...revenueFixture, currencies: [] }));
    mount(service); await userEvent.click(screen.getByRole('tab', { name: titles[report] }));
    expect(await screen.findByText('No activity in this range')).toBeDefined();
  });
  it('shows an empty coaching answer, not zero help, when no coach taught a class in the range', async () => {
    const service = client();
    service.coaching = vi.fn(async () => ({ ...coachingFixture, coaches: [],
      buckets: coachingFixture.buckets.map(bucket => ({ ...bucket, coaches: [], totals: { taught: 0, covered: 0 } })) }));
    mount(service); await userEvent.click(screen.getByRole('tab', { name: 'Coaching' }));
    expect(await screen.findByText('No activity in this range')).toBeDefined();
    expect(screen.queryByRole('table')).toBeNull();
  });
});

it('formats report ranges and calendar dates without raw ISO on screen', async () => {
  mount();
  const table = await screen.findByRole('table');
  // A monthly report names each month once, in one column, as the coaching report does.
  expect(within(table).getByRole('columnheader', { name: 'Month' })).toBeDefined();
  expect(within(table).queryByRole('columnheader', { name: 'Before date' })).toBeNull();
  expect(table.textContent).toContain('October 2026');
  expect(table.textContent).not.toMatch(/2026-10/);
  expect(screen.getByText(/^Showing /).textContent).toMatch(/Showing [A-Z][a-z]+ \d{4} through [A-Z][a-z]+ \d{4}\./);
});
it('shows periods of nothing but zeros as an empty report, not a chart and table of zeros', async () => {
  const service = client();
  service.attendance = vi.fn(async () => ({ ...attendanceFixture, buckets: attendanceFixture.buckets.map(bucket => ({ ...bucket, programs: [], tags: [], totals: { checkIns: 0, uniqueMembers: 0 } })) }));
  mount(service);
  expect(await screen.findByText('No activity in this range')).toBeDefined();
  // With every program shown, another filter wouldn't help: only the range is suggested.
  expect(screen.getByText('Choose another range.')).toBeDefined();
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByRole('img')).toBeNull();
});
it('keeps the attendance period select while another period loads or fails, so a failed period can be switched back', async () => {
  const service = client();
  service.attendance = vi.fn(async (query: Parameters<ReportClient['attendance']>[0]) => {
    if (query.granularity === 'week') throw new Error('unavailable');
    return attendanceFixture;
  }) as ReportClient['attendance'];
  mount(service);
  await screen.findByRole('table');
  const period = screen.getByLabelText('Attendance period');
  await userEvent.selectOptions(period, 'week');
  await waitFor(() => expect(screen.queryByRole('table')).toBeNull());
  await waitFor(() => expect(service.attendance).toHaveBeenLastCalledWith(expect.objectContaining({ granularity: 'week' }), expect.any(AbortSignal)));
  // The same select stays in place through the failed week request.
  expect(screen.getByLabelText('Attendance period')).toBe(period);
  await userEvent.selectOptions(period, 'month');
  expect(await screen.findByRole('table')).toBeDefined();
});

describe('when the gym is busy', () => {
  const busy = (data = busyHoursFixture) => ({ ...client(), attendanceHours: vi.fn(async () => data) });
  const title = 'When the gym is busy';
  it('shows the range check-ins by weekday and hour, and downloads the rows the table lists', async () => {
    const downloads: { value: string; filename: string }[] = [];
    vi.spyOn(csv, 'downloadCsv').mockImplementation((table, filename) => { downloads.push({ value: csv.reportCsv(table), filename }); });
    const service = busy(); mount(service);
    const grid = await screen.findByRole('grid', { name: 'Check-ins by day and hour' });
    expect(screen.getByRole('heading', { name: title })).toBeDefined();
    // The attendance fixture's check-in total for the same range.
    expect(screen.getByText('9 check-ins in this range.')).toBeDefined();
    expect(screen.queryByText(/with no time/)).toBeNull();
    expect(document.body.textContent).toContain('counting from Oct 1, 2026');
    expect(within(grid).getByRole('gridcell', { name: 'Monday, 6:00 PM: 4 check-ins, 0.67 a week on average' })).toBeDefined();
    expect(within(grid).getAllByRole('gridcell')).toHaveLength(7 * 13);
    const table = screen.getByRole('table', { name: 'Hours with check-ins, by day of the week' });
    expect(renderedCells(table)).toEqual([['Day and hour', 'Check-ins'],
      ['Monday, 6:00 AM', '1 check-in, 0.17 a week on average'], ['Monday, 6:00 PM', '4 check-ins, 0.67 a week on average'],
      ['Wednesday, 6:00 PM', '2 check-ins, 0.4 a week on average'], ['Saturday, 10:00 AM', '2 check-ins, 0.33 a week on average']]);
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV: ' + title }));
    expect(downloads.at(-1)!.filename).toMatch(/^attendance-hours-\d{4}-\d{2}-\d{4}-\d{2}\.csv$/);
    expect(csvCells(downloads.at(-1)!.value, 4)).toEqual([['Day', 'Hour', 'Check-ins', 'Average per week'],
      ['Monday', '06:00', '1', '0.17'], ['Monday', '18:00', '4', '0.67'], ['Wednesday', '18:00', '2', '0.4'], ['Saturday', '10:00', '2', '0.33']]);
  });
  it('asks for the applied month range, whatever the attendance report is filtered to', async () => {
    const service = busy(); mount(service);
    await screen.findByRole('grid');
    fireEvent.change(screen.getByLabelText('From month'), { target: { value: '2026-02' } });
    fireEvent.change(screen.getByLabelText('Through month'), { target: { value: '2026-03' } });
    await userEvent.click(screen.getByRole('button', { name: 'Apply range' }));
    await waitFor(() => expect(service.attendanceHours).toHaveBeenLastCalledWith({ from: '2026-02', to: '2026-03' }, expect.any(AbortSignal)));
    const calls = service.attendanceHours.mock.calls.length;
    await userEvent.selectOptions(await screen.findByLabelText('Program', { exact: true }), fixtureId);
    await userEvent.selectOptions(screen.getByLabelText('Attendance period'), 'week');
    expect(service.attendanceHours).toHaveBeenCalledTimes(calls);
  });
  it('says how many imported check-ins have no time, and draws and downloads only the others', async () => {
    const downloads: string[] = [];
    vi.spyOn(csv, 'downloadCsv').mockImplementation(table => { downloads.push(csv.reportCsv(table)); });
    mount(busy({ ...busyHoursFixture, checkIns: 12, withoutTime: 3 }));
    const grid = await screen.findByRole('grid', { name: 'Check-ins by day and hour' });
    expect(screen.getByText('12 check-ins in this range.')).toBeDefined();
    expect(screen.getByText("3 of them are imported check-ins with no time, so they aren't counted by day and hour.")).toBeDefined();
    expect(within(grid).getByRole('gridcell', { name: 'Sunday, 12:00 PM: no check-ins' })).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV: ' + title }));
    expect(csvCells(downloads.at(-1)!, 4).slice(1).reduce((sum, row) => sum + Number(row[2]), 0)).toBe(9);
  });
  it('shows the total and why there is no grid when every check-in is an imported date', async () => {
    mount(busy({ ...busyHoursFixture, checkIns: 1, withoutTime: 1, hours: [] }));
    expect(await screen.findByText('1 check-in in this range.')).toBeDefined();
    expect(screen.getByText("1 of them is an imported check-in with no time, so it isn't counted by day and hour.")).toBeDefined();
    expect(screen.queryByRole('grid')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download CSV: ' + title })).toBeNull();
  });
  it('leaves the section out of a range without check-ins', async () => {
    const service = client(); mount(service);
    await screen.findByRole('table');
    await waitFor(() => expect(screen.queryByRole('heading', { name: title })).toBeNull());
    expect(screen.queryByRole('grid')).toBeNull();
  });
  it('keeps the attendance report when the hours fail, and reads them again on request', async () => {
    const service = busy();
    service.attendanceHours.mockRejectedValueOnce(new Error('private database detail'));
    mount(service);
    expect(await screen.findByRole('alert')).toBeDefined();
    expect(screen.getByRole('table', { name: 'Attendance data' })).toBeDefined();
    expect(document.body.textContent).not.toContain('private database detail');
    await userEvent.click(within(screen.getByRole('alert')).getByRole('button'));
    expect(await screen.findByRole('grid')).toBeDefined();
  });
  it('is not read for another report', async () => {
    const service = busy(); mount(service, ['front_desk']);
    await screen.findByRole('table');
    expect(service.attendanceHours).not.toHaveBeenCalled();
  });
});

describe('report access through production composition', () => {
  it.each(['owner', 'admin', 'coach', 'front_desk'] as const)('shows the registered Reports navigation to %s', role => {
    const navigation = visibleAdminNavigation(createRegistries().adminNav.all(), { userId: fixtureId, displayName: 'Staff', roles: [role], member: false }, []);
    expect(navigation.some(entry => entry.href === '/admin/reports')).toBe(true);
  });
  it('hides the Reports navigation without a staff role', () => {
    const navigation = visibleAdminNavigation(createRegistries().adminNav.all(), { userId: fixtureId, displayName: 'Member', roles: [], member: true }, []);
    expect(navigation.some(entry => entry.href === '/admin/reports')).toBe(false);
  });
  it.each([{ roles: [] }] satisfies { roles: StaffRole[] }[])('refuses direct access for roles $roles before loading any report', async ({ roles }) => {
    const attendance = vi.spyOn(reportClient, 'attendance'), members = vi.spyOn(reportClient, 'members'), revenue = vi.spyOn(reportClient, 'revenue');
    const coaching = vi.spyOn(reportClient, 'coaching');
    const services = createShellServices(async () => ({ gym: { id: fixtureId, name: 'Gym', timezone: 'UTC', currency: 'USD', enabledModules: [] },
      session: { userId: fixtureId, displayName: null, roles, member: true }, login: { password: true, magicLink: false } }));
    provider(<ShellServicesContext.Provider value={services}><ReportsPage /></ShellServicesContext.Provider>);
    expect(await screen.findByText('You do not have permission to view reports.')).toBeDefined();
    expect(attendance).not.toHaveBeenCalled(); expect(members).not.toHaveBeenCalled(); expect(revenue).not.toHaveBeenCalled();
    expect(coaching).not.toHaveBeenCalled();
    expect(screen.queryByRole('tab', { name: 'Coaching' })).toBeNull();
  });
  it.each(['owner', 'admin', 'coach'] as const)('loads the route page with the production client for %s and exposes only permitted tabs', async role => {
    const attendance = vi.spyOn(reportClient, 'attendance').mockResolvedValue(attendanceFixture);
    const members = vi.spyOn(reportClient, 'members').mockResolvedValue(membersFixture);
    const revenue = vi.spyOn(reportClient, 'revenue').mockResolvedValue(revenueFixture);
    const coaching = vi.spyOn(reportClient, 'coaching').mockResolvedValue(role === 'coach' ? coachingOwnFixture : coachingFixture);
    vi.spyOn(reportClient, 'attendanceHours').mockResolvedValue({ ...busyHoursFixture, checkIns: 0, hours: [] });
    const services = createShellServices(async () => ({ gym: { id: fixtureId, name: 'Gym', timezone: 'UTC', currency: 'USD', enabledModules: [] },
      session: { userId: fixtureId, displayName: null, roles: [role], member: false }, login: { password: true, magicLink: false } }));
    provider(<ShellServicesContext.Provider value={services}><ReportsPage /></ShellServicesContext.Provider>);
    await screen.findByRole('table'); expect(attendance).toHaveBeenCalled();
    expect(screen.getAllByRole('tab').map(tab => tab.textContent))
      .toEqual(role === 'coach' ? ['Attendance', 'Coaching', 'Credentials'] : ['Attendance', 'Coaching', 'Members', 'Revenue', 'Credentials']);
    await choose('coaching'); expect(coaching).toHaveBeenCalled();
    if (role === 'coach') { expect(members).not.toHaveBeenCalled(); expect(revenue).not.toHaveBeenCalled(); }
    else { await choose('members'); expect(members).toHaveBeenCalled(); await choose('revenue'); expect(revenue).toHaveBeenCalled(); }
  });
});

describe.each([360, 1280])('coaching report at %i px', width => {
  beforeEach(() => Object.defineProperty(window, 'innerWidth', { configurable: true, value: width }));
  afterEach(() => Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 }));
  it('shows the owner every coach per month, with a CSV of the same columns and a bar chart of the totals', async () => {
    const downloads: { value: string; filename: string }[] = [];
    vi.spyOn(csv, 'downloadCsv').mockImplementation((table, filename) => { downloads.push({ value: csv.reportCsv(table), filename }); });
    const service = client(); mount(service); await choose('coaching');
    expect(service.coaching).toHaveBeenCalledWith(expect.objectContaining({ from: expect.any(String), to: expect.any(String) }), expect.any(AbortSignal));
    expect(screen.getByRole('heading', { name: 'Coaching' })).toBeDefined();
    // The chart's caption and its SVG title.
    expect(screen.getAllByText('Classes taught per month').length).toBeGreaterThan(0);
    const table = screen.getByRole('table', { name: 'Coaching data' });
    const rendered = renderedCells(table);
    expect(rendered).toEqual([['Month', 'Coach', 'Classes taught', 'Covers'],
      ['October 2026', 'Avery Coach', '3', '1'], ['October 2026', '=Blake, "Coach"', '2', '0'],
      ['November 2026', 'Avery Coach', '0', '0'], ['November 2026', '=Blake, "Coach"', '1', '0']]);
    // A phone scrolls the table inside its own region, never the page.
    expect(screen.getByRole('region', { name: 'Coaching data' }).className).toContain('overflow-x-auto');
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV: Coaching data' }));
    expect(downloads.at(-1)!.filename).toMatch(/^coaching-\d{4}-\d{2}-\d{4}-\d{2}\.csv$/);
    expect(csvCells(downloads.at(-1)!.value, 4)).toEqual([['Month', 'Coach', 'Classes taught', 'Covers'],
      ['2026-10', 'Avery Coach', '3', '1'], ['2026-10', '\'=Blake, "Coach"', '2', '0'],
      ['2026-11', 'Avery Coach', '0', '0'], ['2026-11', '\'=Blake, "Coach"', '1', '0']]);
  });
  it('shows a coach only their own months under Classes you taught', async () => {
    const service = client(); service.coaching = vi.fn(async () => coachingOwnFixture);
    mount(service, ['coach']); await choose('coaching');
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Attendance', 'Coaching', 'Credentials']);
    expect(screen.getByRole('heading', { name: 'Classes you taught' })).toBeDefined();
    const table = screen.getByRole('table', { name: 'Your coaching data' });
    expect(renderedCells(table)).toEqual([['Month', 'Classes taught', 'Covers'], ['October 2026', '3', '1'], ['November 2026', '0', '0']]);
    expect(document.body.textContent).not.toContain('Blake');
    expect(document.body.textContent).not.toContain(otherCoachId);
    expect(document.body.textContent).not.toContain(coachId);
  });
  it('tells a coach without a staff profile why there is nothing to count', async () => {
    const service = client();
    service.coaching = vi.fn(async () => ({ ...coachingOwnFixture, coaches: [],
      buckets: coachingOwnFixture.buckets.map(bucket => ({ ...bucket, coaches: [], totals: { taught: 0, covered: 0 } })) }));
    mount(service, ['coach']); await screen.findByRole('table');
    await userEvent.click(screen.getByRole('tab', { name: 'Coaching' }));
    expect(await screen.findByText('Your login has no staff profile, so there are no classes to count. Ask an owner to add one in Staff.')).toBeDefined();
    expect(screen.queryByRole('table')).toBeNull();
  });
  it('gives front desk only the Credentials report', async () => {
    const service = client(); mount(service, ['front_desk']);
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Credentials']);
    expect(screen.getByText('The credentials your gym tracks: who holds them, who lapses next and who is missing one.')).toBeDefined();
    expect(screen.queryByText('Attendance, coaching, members and revenue over time.')).toBeNull();
    await waitFor(() => expect(service.credentials).toHaveBeenCalled());
    expect(service.attendance).not.toHaveBeenCalled(); expect(service.coaching).not.toHaveBeenCalled();
    expect(service.members).not.toHaveBeenCalled(); expect(service.revenue).not.toHaveBeenCalled();
  });
});
