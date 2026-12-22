// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { StaffRole } from '@plaingym/shared';
import { ApiError } from '../../lib/api.js';
import type { ReportClient } from './api.js';
import * as csv from './csv.js';
import { credentialFiltersFromSearch, credentialsTable } from './credentials.js';
import { checkTypeId, credentialsFixture, fixtureId, membershipTypeId } from './fixtures.js';
import { ReportsWorkspace } from './page.js';

afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState(null, '', '/'); });
function client(): ReportClient {
  const unused = vi.fn(async () => { throw new Error('not this report'); });
  return { attendance: unused, attendanceHours: unused, members: unused, revenue: unused, coaching: unused,
    credentials: vi.fn(async () => credentialsFixture) };
}
function mount(service = client(), roles: readonly StaffRole[] = ['owner']) {
  return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ReportsWorkspace gymId={fixtureId} userId={fixtureId} timezone="America/Los_Angeles" roles={roles} client={service} />
  </QueryClientProvider>);
}
async function open(service = client(), roles?: readonly StaffRole[]) {
  window.history.replaceState(null, '', '/admin/reports?report=credentials');
  mount(service, roles);
  return screen.findByRole('table', { name: 'Credentials' });
}
const cells = (table: HTMLElement) => within(table).getAllByRole('row').map(row => [...row.querySelectorAll('th, td')].map(cell => cell.textContent ?? ''));

describe.each([360, 1280])('credentials report at %i px', width => {
  beforeEach(() => Object.defineProperty(window, 'innerWidth', { configurable: true, value: width }));
  afterEach(() => Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 }));
  it('lists each holder and credential, marks restricted ones, and leaves them out of the CSV', async () => {
    const downloads: { value: string; filename: string }[] = [];
    vi.spyOn(csv, 'downloadCsv').mockImplementation((table, filename) => { downloads.push({ value: csv.reportCsv(table), filename }); });
    const table = await open();
    // No month range for a standing on today.
    expect(screen.queryByLabelText('From month')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Credentials', selected: true })).toBeDefined();
    expect(cells(table)).toEqual([['Name', 'Holder', 'Credential', 'State', 'Expires', 'Number'],
      ['=Avery, "Member"', 'Member', 'Governing body membership', 'Expired', 'Oct 31, 2026', 'GB-1'],
      ['Blake Coach', 'Staff', 'Background check (restricted)', 'Expiring', 'Nov 20, 2026', ''],
      ['Blake Coach', 'Staff', 'Governing body membership', 'Missing', '', '']]);
    expect(screen.getByRole('region', { name: 'Credentials' }).className).toContain('overflow-x-auto');
    expect(screen.getByText('The CSV file leaves out restricted credentials.')).toBeDefined();
    expect(screen.getByText('3 rows')).toBeDefined();
    await userEvent.click(screen.getByRole('button', { name: 'Download CSV: Credentials' }));
    expect(downloads[0]!.filename).toBe('credentials-2026-11-15.csv');
    expect(downloads[0]!.value).toBe('﻿' + [['Name', 'Holder', 'Credential', 'State', 'Expires', 'Number'],
      ["'=Avery, \"\"Member\"\"", 'Member', 'Governing body membership', 'Expired', '2026-10-31', 'GB-1'],
      ['Blake Coach', 'Staff', 'Governing body membership', 'Missing', '', '']]
      .map(row => row.map(cell => '"' + cell + '"').join(',')).join('\r\n') + '\r\n');
    expect(downloads[0]!.value).not.toContain('Background check');
  });
});

describe('credentials report filters', () => {
  it('sends the chosen filters and sort, and refuses a bad number of days without a request', async () => {
    const service = client(); await open(service);
    expect(service.credentials).toHaveBeenLastCalledWith({ sort: 'expiresOn', direction: 'asc' }, expect.any(AbortSignal));
    await userEvent.selectOptions(screen.getByLabelText('Credential'), membershipTypeId);
    await userEvent.selectOptions(screen.getByLabelText('Holders'), 'staff');
    await userEvent.selectOptions(screen.getByLabelText('State'), 'expiring');
    await userEvent.selectOptions(screen.getByLabelText('Sort by'), 'name');
    await userEvent.selectOptions(screen.getByLabelText('Order'), 'desc');
    const days = screen.getByLabelText('Expiring within (days)');
    fireEvent.change(days, { target: { value: '400' } });
    await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    expect((await screen.findByRole('alert')).textContent).toContain('1 to 365');
    expect(service.credentials).toHaveBeenCalledTimes(1);
    fireEvent.change(days, { target: { value: '45' } });
    await userEvent.click(screen.getByRole('button', { name: 'Apply filters' }));
    await waitFor(() => expect(service.credentials).toHaveBeenLastCalledWith({ typeId: membershipTypeId, holder: 'staff', state: 'expiring',
      sort: 'name', direction: 'desc', withinDays: 45 }, expect.any(AbortSignal)));
    expect(screen.queryByRole('alert')).toBeNull();
    // The restricted type is offered, marked, to a role that sees it.
    expect(within(screen.getByLabelText('Credential')).getByRole('option', { name: 'Background check (restricted)' }).getAttribute('value')).toBe(checkTypeId);
  });
  it('opens filtered from a dashboard link, ignoring values it does not know', async () => {
    window.history.replaceState(null, '', `/admin/reports?report=credentials&state=expired&holder=members&type=${membershipTypeId}&days=20`);
    const service = client(); mount(service);
    await screen.findByRole('table', { name: 'Credentials' });
    expect(service.credentials).toHaveBeenCalledWith({ sort: 'expiresOn', direction: 'asc', state: 'expired', holder: 'members',
      typeId: membershipTypeId, withinDays: 20 }, expect.any(AbortSignal));
    expect(screen.getByLabelText('State')).toHaveProperty('value', 'expired');
    expect(credentialFiltersFromSearch('?state=revoked&holder=all&type=x&days=0')).toEqual({ sort: 'expiresOn', direction: 'asc' });
  });
  it('shows the empty and refused answers', async () => {
    const service = client();
    vi.mocked(service.credentials).mockResolvedValueOnce({ ...credentialsFixture, types: [], rows: [] });
    await open(service).catch(() => undefined);
    expect(await screen.findByText('No credential types yet')).toBeDefined();
    cleanup();
    vi.mocked(service.credentials).mockResolvedValueOnce({ ...credentialsFixture, rows: [] });
    await open(service).catch(() => undefined);
    expect(await screen.findByText('Nobody matches these filters')).toBeDefined();
    cleanup();
    vi.mocked(service.credentials).mockRejectedValueOnce(new ApiError(404, 'not_found', []));
    await open(service).catch(() => undefined);
    expect(await screen.findByText("That credential type isn't available. Choose another.")).toBeDefined();
  });
  it('is a tab for every role that opens reports, and the only one front desk has', async () => {
    await open(client(), ['coach']);
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Attendance', 'Coaching', 'Credentials']);
    cleanup();
    const service = client();
    mount(service, ['front_desk']);
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Credentials']);
    // Without a link to it, the page opens on its one tab, with no month range.
    expect(screen.getByRole('tab', { name: 'Credentials', selected: true })).toBeDefined();
    expect(await screen.findByRole('table', { name: 'Credentials' })).toBeDefined();
    expect(screen.queryByLabelText('From month')).toBeNull();
    expect(service.attendance).not.toHaveBeenCalled(); expect(service.coaching).not.toHaveBeenCalled();
  });
  it('builds a CSV table without restricted rows and with ISO dates', () => {
    const table = credentialsTable(credentialsFixture, { csv: true });
    expect(table.rows.map(row => row[4])).toEqual(['2026-10-31', '']);
    expect(table.dateColumns).toEqual([]);
    expect(credentialsTable(credentialsFixture, { csv: false }).rows).toHaveLength(3);
  });
});
