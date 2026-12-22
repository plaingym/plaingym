// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCallback, useState } from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SessionListPanel as AttendanceRosterPanel, MemberAttendancePanel } from './panels.js';
import { ApiError } from '../../lib/api.js';
import { registration } from './registrations.js';
import { SessionCountsProvider, type SessionCounts } from '../../lib/session-summary.js';
import { Dialog } from '../../components/ui/dialog.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { stubWarnings, warning } from '../credentials/warnings.test-helper.js';
import { CredentialCheckinRefused } from './client.js';
const client = vi.hoisted(() => ({ members: vi.fn(), roster: vi.fn(), record: vi.fn(), undo: vi.fn(), totals: vi.fn(), activity: vi.fn(), labels: vi.fn(), visitExists: vi.fn() }));
// A roster read that names no left-out bookings has none.
vi.mock('./client.js', async (original) => ({ ...await original<typeof import('./client.js')>(), attendanceClient: { ...client,
  roster: async (id: string, offset: number) => ({ unlisted: [], ...await client.roster(id, offset) }) } }));
// The session list's booking side: its form reads the class, and a cancellation or a booking goes through this client.
const bookings = vi.hoisted(() => ({ roster: vi.fn(), list: vi.fn(), members: vi.fn(), session: vi.fn(), sessions: vi.fn(), book: vi.fn(), cancel: vi.fn() }));
vi.mock('../bookings/client.js', () => ({ bookingClient: bookings }));
// Without the app's query client the panels read no credential warnings. A coach signs in unless a test says otherwise.
const coach = () => ({ gym: { timezone: 'America/New_York' }, session: { roles: ['coach'] } });
const shell = vi.hoisted(() => ({ data: { gym: { timezone: 'America/New_York' } } as { gym: { id?: string; timezone: string }; session?: { roles: string[] } } }));
vi.mock('../../app/context.js', () => ({ useBootstrap: () => shell }));
// Capabilities a test takes away from every role, to show what a role without them sees.
const withheld = vi.hoisted(() => new Set<string>());
vi.mock('@plaingym/shared', async (original) => {
  const shared = await original<typeof import('@plaingym/shared')>();
  return { ...shared, canStaff: (roles: Parameters<typeof shared.canStaff>[0], capability: Parameters<typeof shared.canStaff>[1]) =>
    !withheld.has(capability) && shared.canStaff(roles, capability) };
});
const memberId = '00000000-0000-7000-8000-000000000001';
const sessionId = '00000000-0000-7000-8000-000000000002';
const programId = '00000000-0000-7000-8000-000000000003';
const tagId = '00000000-0000-7000-8000-000000000004';
const walkInId = '00000000-0000-7000-8000-000000000005';

/** A small in-memory session roster: the server's eligible order is the order rows are kept in. */
type Row = { memberId: string; displayName: string; birthday?: boolean; booking: { status: 'booked' | 'waitlisted'; queueRank: number | null } | null;
  attendance: { id: string; source: string } | null };
let rows: Row[] = [], total: number | null = null;
/** Active bookings the eligible roster leaves out: Cancelled members who hold a place and haven't checked in. */
let unlisted: Row[] = [];
const booked = (id: string, displayName: string, birthday = false): Row => ({ memberId: id, displayName, birthday, booking: { status: 'booked', queueRank: null }, attendance: null });
const waitlisted = (id: string, displayName: string, queueRank: number): Row => ({ memberId: id, displayName, booking: { status: 'waitlisted', queueRank }, attendance: null });
const entries = (list: Row[]) => list.map(row => ({ displayName: row.displayName, birthday: row.birthday ?? false, booking: row.booking && { ...row.booking, id: 'booking-' + row.memberId, memberId: row.memberId },
  attendance: row.attendance && { ...row.attendance, memberId: row.memberId } }));
function page() {
  return { data: entries(rows), pagination: { total: total ?? rows.length },
    counts: { booked: 0, waitlisted: 0, checkedIn: rows.filter(row => row.attendance).length }, ...unlisted.length ? { unlisted: entries(unlisted) } : {} };
}
/** Records a coach visit at 6:05 PM in the gym's zone and puts it on the roster. */
async function recordVisit({ memberId: id }: { memberId: string }) {
  const attendance = { id: 'visit-' + id, source: 'coach', occurredAt: '2026-11-20T23:05:00.000Z' };
  const row = rows.find(entry => entry.memberId === id);
  if (row) row.attendance = attendance;
  else rows.push({ memberId: id, displayName: id === walkInId ? 'Sam Ng' : 'Unknown', booking: null, attendance });
  return { ...attendance, memberId: id };
}
beforeEach(() => {
  for (const mock of Object.values(client)) mock.mockReset();
  for (const mock of Object.values(bookings)) mock.mockReset();
  shell.data = coach(); withheld.clear();
  bookings.session.mockResolvedValue({ id: sessionId, name: 'Fundamentals', startsAt: '2099-11-02T18:00:00Z', cancelBefore: '2099-11-02T17:00:00Z', capacity: 2 });
  bookings.members.mockResolvedValue([]);
  rows = [booked(memberId, 'River Lee')]; total = null; unlisted = [];
  client.roster.mockImplementation(async () => page());
  client.members.mockResolvedValue([{ id: walkInId, firstName: 'Sam', lastName: 'Ng' }]);
  client.record.mockImplementation(recordVisit);
  client.undo.mockImplementation(async (id: string) => {
    const row = rows.find(entry => entry.attendance?.id === id)!;
    row.attendance = null;
    rows = rows.filter(entry => entry.booking || entry.attendance);
    return { id, memberId: row.memberId, source: 'coach' };
  });
  client.totals.mockResolvedValue({ memberId, total: 1200, openMat: 1200, byProgram: [{ programId, count: 1200 }], byTag: [{ tagId, count: 1200 }] });
  client.activity.mockResolvedValue({ from: '2025-11-21', to: '2026-11-20', days: [{ date: '2026-11-18', count: 1 }], total: 1, thisWeek: 1, streakWeeks: 1 });
  client.labels.mockResolvedValue({ programs: [{ id: programId, name: 'Fundamentals', active: true }], tags: [{ id: tagId, name: 'Practice' }] });
  client.visitExists.mockImplementation(async (id: string) => rows.some(entry => entry.attendance?.id === id));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const listed = () => within(screen.getByRole('list')).getAllByRole('listitem').map(item => item.textContent);
describe('registered attendance panels', () => {
  it('explains that repeat open-mat check-ins reuse the gym-local day visit', async () => {
    render(<MemberAttendancePanel memberId={memberId}/>);
    expect(await screen.findByText(/Repeat check-ins on the same gym-local day return the existing visit/)).toBeDefined();
    expect(screen.queryByText(/Each submission records a separate visit/)).toBeNull();
  });
  it("draws the member's year of visits, reads it again after a recorded visit, and leaves it out for someone who never visited", async () => {
    const user = userEvent.setup(), view = render(<MemberAttendancePanel memberId={memberId}/>);
    const grid = await screen.findByRole('grid', { name: 'Visits by day' });
    expect(within(grid).getByRole('gridcell', { name: 'Wednesday, November 18, 2026: 1 visit' })).toBeDefined();
    expect(client.activity).toHaveBeenCalledWith(memberId);
    client.activity.mockResolvedValue({ from: '2025-11-21', to: '2026-11-20', days: [{ date: '2026-11-18', count: 1 }, { date: '2026-11-20', count: 1 }],
      total: 2, thisWeek: 2, streakWeeks: 1 });
    await user.click(screen.getByRole('button', { name: 'Record open training visit' }));
    await screen.findByRole('gridcell', { name: 'Friday, November 20, 2026: 1 visit' });
    view.unmount();
    client.totals.mockResolvedValue({ memberId, total: 0, openMat: 0, byProgram: [], byTag: [] });
    render(<MemberAttendancePanel memberId={memberId}/>);
    await screen.findByText('Total visits: 0');
    expect(screen.queryByRole('grid')).toBeNull();
  });
  it("keeps the totals and recording a visit when the year can't be read, and draws it once Refresh reads it", async () => {
    client.activity.mockRejectedValueOnce(new Error('unavailable'));
    const user = userEvent.setup(); render(<MemberAttendancePanel memberId={memberId}/>);
    await screen.findByText('Total visits: 1,200');
    expect(await screen.findByRole('alert')).toBeDefined();
    expect(screen.queryByRole('grid')).toBeNull();
    expect(screen.getByRole('button', { name: 'Record open training visit' }).hasAttribute('disabled')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Refresh attendance' }));
    await screen.findByRole('grid', { name: 'Visits by day' });
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('lists the eligible session roster in order with waitlist places, and never the gym-wide member list', async () => {
    rows = [booked(memberId, 'River Lee'), waitlisted('w1', 'Ada One', 1), waitlisted('w2', 'Bo Two', 2)];
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    expect(listed()).toEqual([expect.stringContaining('River Lee'), expect.stringContaining('Ada OneWaitlisted · #1'), expect.stringContaining('Bo TwoWaitlisted · #2')]);
    expect(listed()[0]).not.toContain('Waitlisted');
    expect(client.roster).toHaveBeenCalledWith(sessionId, 0);
    expect(client.members).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Search members' })).toBeNull();
  });
  it('checks in a waitlisted member without changing their place, and refreshes the roster', async () => {
    rows = [booked(memberId, 'River Lee'), waitlisted('w1', 'Ada One', 1)];
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Check in Ada One' }));
    await screen.findByRole('button', { name: 'Ada One is checked in' });
    // A screen reader hears the new checked-in count from the polite live line, as it did from the old roster.
    const live = screen.getByTestId('checked-in-live');
    expect(live.getAttribute('aria-live')).toBe('polite'); expect(live.textContent).toBe('1 checked in');
    expect(client.record).toHaveBeenCalledWith({ memberId: 'w1', sessionId, programId: null });
    expect(client.roster).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Waitlisted · #1')).toBeDefined();
    expect(screen.getByText(/ 1 checked in$/)).toBeDefined();
  });
  /**
   * Stands in for the session dialog: `dialog.change` makes a change elsewhere (a capacity change in the dialog, a booking
   * from another device) and has the dialog report it, as the real one does; `dialog.published` holds what the list published.
   */
  function bookingsDialog() {
    const dialog = { change: (_change: () => void) => undefined as void, published: [] as (SessionCounts | null)[] };
    const Session = () => {
      const [changed, setChanged] = useState(0);
      const publish = useCallback((counts: SessionCounts | null) => { dialog.published.push(counts); }, []);
      dialog.change = change => { change(); setChanged(value => value + 1); };
      return <SessionCountsProvider publish={publish} changed={changed}><AttendanceRosterPanel sessionId={sessionId}/></SessionCountsProvider>;
    };
    return { dialog, Session };
  }
  /** Waits until the roster has made `expected` reads and has no load in progress, then a while longer: a loop would keep counting. */
  async function settledReads(expected: number) {
    await waitFor(() => {
      expect(client.roster).toHaveBeenCalledTimes(expected);
      expect(screen.queryByText('Loading bookings and check-ins…')).toBeNull();
    });
    await act(() => new Promise(resolve => setTimeout(resolve, 200)));
    expect(client.roster).toHaveBeenCalledTimes(expected);
    return expected;
  }
  it('follows booking changes made in the same session dialog without a refresh', async () => {
    rows = [booked(memberId, 'River Lee'), waitlisted('w1', 'Ada One', 1), waitlisted('w2', 'Bo Two', 2)];
    const { dialog, Session } = bookingsDialog();
    const user = userEvent.setup(); render(<Session/>);
    await screen.findByText('River Lee');
    // One read when the list opens.
    let reads = await settledReads(1);
    // Each change the dialog reports is followed by exactly one read.
    const after = async (change: () => void, shown: () => void) => {
      act(() => dialog.change(change));
      await waitFor(shown);
      reads = await settledReads(reads + 1);
    };
    // A staff booking for a new member.
    await after(() => rows.splice(1, 0, booked('b2', 'Cy Three')), () => expect(listed()).toEqual([expect.stringContaining('River Lee'),
      expect.stringContaining('Cy Three'), expect.stringContaining('Ada OneWaitlisted · #1'), expect.stringContaining('Bo TwoWaitlisted · #2')]));
    // One booked member replaces another: every count stays the same, the rows do not.
    await after(() => { rows[1] = booked('b3', 'Di Four'); }, () => expect(screen.getByText('Di Four')).toBeDefined());
    expect(screen.queryByText('Cy Three')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check in Cy Three' })).toBeNull();
    // A walk-in checked in at the kiosk leaves both booking counts alone.
    await after(() => rows.push({ memberId: 'k1', displayName: 'Kim Kiosk', booking: null, attendance: { id: 'visit-k1', source: 'kiosk' } }),
      () => expect(screen.getByRole('button', { name: 'Kim Kiosk is checked in' })).toBeDefined());
    // Cancelling the first waitlisted booking moves the next member up.
    await after(() => { rows = rows.filter(row => row.memberId !== 'w1'); rows.find(row => row.memberId === 'w2')!.booking!.queueRank = 1; },
      () => expect(screen.queryByText('Ada One')).toBeNull());
    expect(listed()[2]).toContain('Bo TwoWaitlisted · #1');
    // Raising the capacity promotes the last waitlisted member.
    await after(() => { rows.find(row => row.memberId === 'w2')!.booking = { status: 'booked', queueRank: null }; },
      () => expect(screen.queryByText(/Waitlisted/)).toBeNull());
    // A check-in: one read from its own refresh, and the dialog's summary gets the new count from it.
    await user.click(screen.getByRole('button', { name: 'Check in River Lee' }));
    await screen.findByRole('button', { name: 'River Lee is checked in' });
    reads = await settledReads(reads + 1);
    expect(dialog.published.at(-1)).toEqual({ booked: 0, waitlisted: 0, checkedIn: 2, stale: false });
  });
  it('publishes whole-session counts to the dialog, marks them stale while a read fails, and clears them on close', async () => {
    rows = [booked(memberId, 'River Lee')];
    const { dialog, Session } = bookingsDialog();
    const view = render(<Session/>);
    await screen.findByText('River Lee');
    await waitFor(() => expect(dialog.published.at(-1)).toEqual({ booked: 0, waitlisted: 0, checkedIn: 0, stale: false }));
    expect(screen.getByTestId('roster-counts').textContent).toBe('Booked 0 · 0 waitlisted · 0 checked in');
    client.roster.mockRejectedValueOnce(new Error('offline'));
    act(() => dialog.change(() => undefined));
    await waitFor(() => expect(dialog.published.at(-1)).toEqual({ booked: 0, waitlisted: 0, checkedIn: 0, stale: true }));
    act(() => dialog.change(() => rows.push(booked('b2', 'Cy Three'))));
    await screen.findByRole('button', { name: 'Check in Cy Three' });
    await waitFor(() => expect(dialog.published.at(-1)).toEqual({ booked: 0, waitlisted: 0, checkedIn: 0, stale: false }));
    view.unmount();
    expect(dialog.published.at(-1)).toBeNull();
  });
  it('keeps the rows on screen when a failed check-in\'s roster reload also fails, and Refresh recovers', async () => {
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByRole('button', { name: 'Check in River Lee' });
    client.record.mockRejectedValueOnce(new Error('offline'));
    client.roster.mockRejectedValueOnce(new Error('offline'));
    await user.click(screen.getByRole('button', { name: 'Check in River Lee' }));
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(2));
    expect(screen.getByText(/Please try again\./)).toBeDefined();
    expect(screen.getByText('Bookings and check-ins could not be loaded. Refresh to try again.')).toBeDefined();
    expect(listed()).toEqual([expect.stringContaining('River Lee')]);
    expect(screen.getByRole('button', { name: 'Check in River Lee' })).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByText('Bookings and check-ins could not be loaded. Refresh to try again.')).toBeNull());
    expect(listed()).toEqual([expect.stringContaining('River Lee')]);
    await user.click(screen.getByRole('button', { name: 'Check in River Lee' }));
    await screen.findByRole('button', { name: 'River Lee is checked in' });
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('shows no rows and the load alert when the first roster read fails, and Refresh recovers', async () => {
    client.roster.mockRejectedValueOnce(new Error('offline'));
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    expect((await screen.findByRole('alert')).textContent).toContain('Bookings and check-ins could not be loaded. Refresh to try again.');
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByText('River Lee')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByRole('button', { name: 'Check in River Lee' });
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('drops a refused walk-in from the picker by searching again', async () => {
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    const picker = screen.getByRole<HTMLInputElement>('combobox', { name: 'Check in someone else' });
    await user.type(picker, 'Sam Ng');
    await screen.findByRole('option', { name: 'Sam Ng' });
    client.record.mockRejectedValueOnce(new ApiError(409, 'conflict'));
    client.members.mockResolvedValueOnce([]);
    await user.click(screen.getByRole('option', { name: 'Sam Ng' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Please try again.');
    await user.click(picker);
    await waitFor(() => expect(screen.queryByRole('option', { name: 'Sam Ng' })).toBeNull());
    await waitFor(() => expect(client.members).toHaveBeenCalledTimes(2));
    expect(client.members).toHaveBeenLastCalledWith('Sam Ng');
  });
  it('shows a new waitlist place after a refresh', async () => {
    rows = [waitlisted('w1', 'Ada One', 1), waitlisted('w2', 'Bo Two', 2)];
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Waitlisted · #2');
    rows = [waitlisted('w2', 'Bo Two', 1)];
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByText('Ada One')).toBeNull());
    expect(listed()).toEqual([expect.stringContaining('Bo TwoWaitlisted · #1')]);
  });
  it('badges lapsed credentials on the roster and in the check-in result, from one read per roster page, at 360 px', async () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
    shell.data = { gym: { id: '00000000-0000-7000-8000-000000000009', timezone: 'America/New_York' }, session: { roles: ['coach'] } };
    rows = [booked(memberId, 'River Lee'), booked('00000000-0000-7000-8000-000000000006', 'Ada One')];
    const { requests } = stubWarnings([warning('member', memberId, { typeName: 'Governing body membership', state: 'expiring', expiresOn: '2026-03-20' }),
      warning('member', walkInId, { typeName: 'Governing body membership', state: 'expired' })]);
    try {
      const user = userEvent.setup();
      render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AttendanceRosterPanel sessionId={sessionId}/></QueryClientProvider>);
      const badge = await screen.findByText('Governing body membership: expires Mar 20, 2026');
      expect(badge.closest('li')?.textContent).toContain('River Lee');
      expect(badge.parentElement?.className).toContain('flex-wrap');
      expect(listed()[1]).not.toContain('Governing body');
      expect(requests).toEqual([{ memberIds: [memberId, '00000000-0000-7000-8000-000000000006'].sort(), staffProfileIds: [] }]);
      // A warning never blocks: the lapsed member checks in as usual.
      await user.click(screen.getByRole('button', { name: 'Check in River Lee' }));
      await screen.findByRole('button', { name: 'River Lee is checked in' });
      // The staff-facing result of a walk-in check-in names its lapse too.
      await user.type(screen.getByRole('combobox', { name: 'Check in someone else' }), 'Sam');
      await user.click(await screen.findByRole('option', { name: 'Sam Ng' }));
      const result = (await screen.findByText('Sam Ng is checked in.')).closest('[role="status"]')!;
      expect(await within(result as HTMLElement).findByText('Governing body membership: expired')).toBeDefined();
    } finally {
      shell.data = { gym: { timezone: 'America/New_York' } }; vi.unstubAllGlobals();
    }
  });
  it.each([360, 1280])('marks a member\'s birthday beside their name on the roster at %i px', async width => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    rows = [booked(memberId, 'River Lee', true), booked('00000000-0000-7000-8000-000000000006', 'Ada One', false)];
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    const badge = await screen.findByText('Birthday');
    const row = badge.closest('li')!;
    expect(row.textContent).toContain('River Lee');
    expect(badge.parentElement?.className).toContain('flex-wrap');
    expect(screen.getAllByText('Birthday')).toHaveLength(1);
    const otherRow = screen.getByText('Ada One').closest('li')!;
    expect(within(otherRow).queryByText('Birthday')).toBeNull();
  });
  it('checks in a walk-in chosen from the eligible picker, lists them, and undo removes them', async () => {
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    const picker = screen.getByRole('combobox', { name: 'Check in someone else' });
    await user.type(picker, 'S');
    expect(client.members).not.toHaveBeenCalled(); // One letter is too short to search.
    await user.type(picker, 'am');
    await user.click(await screen.findByRole('option', { name: 'Sam Ng' }));
    await screen.findByRole('button', { name: 'Sam Ng is checked in' });
    expect(client.members).toHaveBeenLastCalledWith('Sam');
    expect(client.record).toHaveBeenCalledTimes(1);
    expect(client.record).toHaveBeenCalledWith({ memberId: walkInId, sessionId, programId: null });
    expect(screen.getByText('Sam Ng is checked in.')).toBeDefined();
    expect((picker as HTMLInputElement).value).toBe('');
    await user.click(screen.getByRole('button', { name: 'Undo check-in for Sam Ng' }));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));
    await waitFor(() => expect(screen.queryByText('Sam Ng')).toBeNull());
    expect(client.undo).toHaveBeenCalledWith('visit-' + walkInId);
    expect(screen.getByRole('button', { name: 'Check in River Lee' })).toBeDefined();
  });
  it('keeps the selected walk-in available after a failed save and clears the draft after retry', async () => {
    client.record.mockRejectedValueOnce(new Error('Unavailable'));
    const close = vi.fn(), user = userEvent.setup();
    render(<Dialog title="Session" closeLabel="Close session" onClose={close}><AttendanceRosterPanel sessionId={sessionId}/></Dialog>);
    await screen.findByText('River Lee');
    const picker = screen.getByRole<HTMLInputElement>('combobox', { name: 'Check in someone else' });
    await user.type(picker, 'Sam');
    await user.click(await screen.findByRole('option', { name: 'Sam Ng' }));
    await screen.findByRole('alert');
    expect(picker.value).toBe('Sam Ng');
    await user.click(picker);
    await user.keyboard('{ArrowDown}');
    await user.click(await screen.findByRole('option', { name: 'Sam Ng' }));
    await screen.findByRole('button', { name: 'Sam Ng is checked in' });
    expect(client.record).toHaveBeenCalledTimes(2);
    expect(picker.value).toBe('');
    await user.click(screen.getByRole('button', { name: 'Close session' }));
    expect(close).toHaveBeenCalledOnce();
  });
  /** The list in a session dialog that reports a change on `reread()`, so the list follows with a read of its own. */
  function countsDialog() {
    let reads = 0;
    const dialog = () => <SessionCountsProvider publish={vi.fn()} changed={++reads}>
      <AttendanceRosterPanel sessionId={sessionId}/>
    </SessionCountsProvider>;
    const view = render(dialog());
    return { reread: async () => {
      const before = client.roster.mock.calls.length;
      view.rerender(dialog());
      await waitFor(() => expect(client.roster.mock.calls.length).toBe(before + 1));
      await act(() => new Promise(resolve => setTimeout(resolve, 50)));
    } };
  }
  /** Each visit recorded from now on needs credits, except that the next visits take the given IDs and spend a credit. */
  const needingCredits = (spent: string[] = []) => client.record.mockImplementation(async (input: { memberId: string }) => {
    const attendance = await recordVisit(input), id = spent.shift();
    if (!id) return { ...attendance, needsCredits: true };
    rows.find(row => row.memberId === input.memberId)!.attendance!.id = id;
    return { ...attendance, id, needsCredits: false };
  });
  const chooseWalkIn = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(screen.getByRole('combobox', { name: 'Check in someone else' }), 'Sam');
    await user.click(await screen.findByRole('option', { name: 'Sam Ng' }));
  };
  const banner = (message: string | RegExp) => screen.getByText(message).closest('[role="status"]')!.textContent;
  it('shows a past-tense acknowledgment and its credit warning for a walk-in on another page, and keeps it', async () => {
    rows = Array.from({ length: 50 }, (_, index) => booked('booked-' + index, 'Booked ' + index));
    client.roster.mockImplementation(async (_sessionId: string, offset: number) => {
      const result = page();
      return { ...result, data: result.data.slice(offset, offset + 50) };
    });
    needingCredits();
    const user = userEvent.setup(), { reread } = countsDialog();
    await screen.findByText('Booked 0');
    await chooseWalkIn(user);
    await screen.findByText(/ 1 checked in$/);
    const acknowledged = /^Checked in Sam Ng at 6:05\sPM\.$/;
    await screen.findByText(acknowledged);
    expect(screen.queryByRole('button', { name: 'Sam Ng is checked in' })).toBeNull();
    expect(screen.queryByText('Sam Ng is checked in.')).toBeNull();
    expect(banner(acknowledged)).toContain('This member needs more credits.');
    // A later read of the same page doesn't clear it: the walk-in was never listed here.
    await reread();
    expect(banner(acknowledged)).toContain('This member needs more credits.');
    expect(screen.queryByText(/is checked in\./)).toBeNull();
  });
  it('clears a walk-in banner and its credit warning when another device undoes that attendance', async () => {
    needingCredits();
    const user = userEvent.setup(), { reread } = countsDialog();
    await screen.findByText('River Lee');
    await chooseWalkIn(user);
    await screen.findByRole('button', { name: 'Sam Ng is checked in' });
    expect(banner('Sam Ng is checked in.')).toContain('This member needs more credits.');
    // Another coach undoes the walk-in.
    rows = rows.filter(row => row.memberId !== walkInId);
    await reread();
    await waitFor(() => expect(screen.queryByText('Sam Ng is checked in.')).toBeNull());
    expect(screen.queryByText(/Sam Ng/)).toBeNull();
    expect(screen.queryByText(/needs more credits/)).toBeNull();
    expect(screen.getByText(/ 0 checked in$/)).toBeDefined();
  });
  it('gives a replacement visit for the same member only its own feedback', async () => {
    needingCredits();
    const user = userEvent.setup(), { reread } = countsDialog();
    // A check-in from the roster row warns in the row.
    await user.click(await screen.findByRole('button', { name: 'Check in River Lee' }));
    const row = () => screen.getAllByRole('listitem')[0]!;
    await within(row()).findByRole('button', { name: 'River Lee is checked in' });
    expect(within(row()).getByRole('status').textContent).toContain('This member needs more credits.');
    // Undone on another device, then River checks in again at the kiosk: a new attendance that spent a credit.
    rows[0]!.attendance = { id: 'kiosk-visit', source: 'kiosk' };
    await reread();
    await waitFor(() => expect(screen.queryByText(/needs more credits/)).toBeNull());
    expect(within(row()).getByRole('button', { name: 'River Lee is checked in' })).toBeDefined();
    // A walk-in that needed credits, undone elsewhere, then recorded again here with another ID that spent one.
    await chooseWalkIn(user);
    await screen.findByRole('button', { name: 'Sam Ng is checked in' });
    expect(banner('Sam Ng is checked in.')).toContain('This member needs more credits.');
    rows = rows.filter(entry => entry.memberId !== walkInId);
    await reread();
    await waitFor(() => expect(screen.queryByText('Sam Ng is checked in.')).toBeNull());
    needingCredits(['visit-again']);
    await chooseWalkIn(user);
    await screen.findByRole('button', { name: 'Sam Ng is checked in' });
    expect(banner('Sam Ng is checked in.')).not.toContain('needs more credits');
    expect(screen.queryByText(/needs more credits/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Undo check-in for Sam Ng' }));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));
    await waitFor(() => expect(client.undo).toHaveBeenLastCalledWith('visit-again'));
  });
  it.each([false, true])('clears the saved picker draft and respects another draft (%s)', async otherDraft => {
    const close = vi.fn(), user = userEvent.setup();
    render(<Dialog title="Session" closeLabel="Close session" onClose={close}>
      <input aria-label="Session notes"/><AttendanceRosterPanel sessionId={sessionId}/>
    </Dialog>);
    await screen.findByText('River Lee');
    if (otherDraft) await user.type(screen.getByLabelText('Session notes'), 'Keep this edit');
    await user.type(screen.getByRole('combobox', { name: 'Check in someone else' }), 'Sam');
    await user.click(await screen.findByRole('option', { name: 'Sam Ng' }));
    await screen.findByRole('button', { name: 'Sam Ng is checked in' });
    await user.click(screen.getByRole('button', { name: 'Close session' }));
    if (otherDraft) {
      expect(await screen.findByRole('alert')).toBeDefined();
      expect(close).not.toHaveBeenCalled();
    } else expect(close).toHaveBeenCalledOnce();
  });
  it('shows a safe error when the walk-in lookup fails', async () => {
    client.members.mockRejectedValue(new Error('private lookup detail'));
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    await user.type(screen.getByRole('combobox', { name: 'Check in someone else' }), 'Sam');
    expect((await screen.findByRole('alert')).textContent).toContain('Members could not be searched');
    expect(document.body.textContent).not.toContain('private lookup detail');
    expect(client.record).not.toHaveBeenCalled();
  });
  it('explains an empty roster', async () => {
    rows = [];
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    expect(await screen.findByText('No one is booked yet')).toBeDefined();
    expect(screen.getByRole('combobox', { name: 'Check in someone else' })).toBeDefined();
  });
  it('confirms an undo, removes the checked state, and refreshes session counts', async () => {
    rows[0]!.attendance = { id: 'visit', source: 'kiosk' };
    const publish = vi.fn(), user = userEvent.setup();
    render(<SessionCountsProvider publish={publish}><AttendanceRosterPanel sessionId={sessionId}/></SessionCountsProvider>);
    await waitFor(() => expect(publish).toHaveBeenLastCalledWith({ booked: 0, waitlisted: 0, checkedIn: 1, stale: false }));
    await user.click(await screen.findByRole('button', { name: 'Undo check-in for River Lee' }));
    expect(client.undo).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Keep check-in' }));
    expect(client.undo).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Undo check-in for River Lee' }));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));
    await screen.findByRole('button', { name: 'Check in River Lee' });
    expect(client.undo).toHaveBeenCalledWith('visit');
    expect(publish).toHaveBeenLastCalledWith({ booked: 0, waitlisted: 0, checkedIn: 0, stale: false });
    expect(screen.queryByRole('dialog')).toBeNull();
    // The row's Undo button is gone, so focus lands on the list's heading.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Bookings and check-ins' })));
  });
  it('keeps a failed undo retryable and never offers undo for imported visits', async () => {
    rows[0]!.attendance = { id: 'visit', source: 'coach' };
    const undo = client.undo.getMockImplementation()!;
    client.undo.mockRejectedValueOnce(new Error('private database detail'));
    const user = userEvent.setup(), view = render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Undo check-in for River Lee' }));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));
    await waitFor(() => expect(screen.getAllByRole('alert').length).toBeGreaterThan(0));
    expect(screen.getByRole('button', { name: 'River Lee is checked in' })).toBeDefined();
    expect(document.body.textContent).not.toContain('private database detail');
    await user.click(screen.getByRole('button', { name: 'Keep check-in' }));
    expect(screen.queryByRole('alert')).toBeNull();
    client.undo.mockImplementation(undo);
    await user.click(screen.getByRole('button', { name: 'Undo check-in for River Lee' }));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));
    await screen.findByRole('button', { name: 'Check in River Lee' });
    view.unmount(); rows[0]!.attendance = { id: 'import', source: 'import' };
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByRole('button', { name: 'River Lee is checked in' });
    expect(screen.queryByRole('button', { name: 'Undo check-in for River Lee' })).toBeNull();
  });
  it('enables the staff member tab, leaves the session dialog to the one list, and safely ignores missing extension IDs', () => {
    expect(registration.memberTabs?.[0]).toMatchObject({ enabled: true, component: MemberAttendancePanel,
      permission: { kind: 'staff', capability: 'attendance.manage' } });
    expect(registration.sessionPanels).toBeUndefined();
    const view = render(<><MemberAttendancePanel/><AttendanceRosterPanel/></>);
    expect(view.container.textContent).toBe(''); expect(client.roster).not.toHaveBeenCalled(); expect(client.members).not.toHaveBeenCalled();
  });
  it('checks in a member once and displays previously checked-in members without another submission', async () => {
    const user = userEvent.setup(), view = render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Check in River Lee' }));
    const checked = await screen.findByRole('button', { name: 'River Lee is checked in' });
    expect((checked as HTMLButtonElement).disabled).toBe(true);
    // Disabled, but legible: a done check-in keeps full opacity in the success colors.
    expect(checked.className).toContain('text-success'); expect(checked.className).not.toContain('disabled:opacity-50');
    await user.click(checked);
    expect(client.record).toHaveBeenCalledTimes(1);
    expect(client.record).toHaveBeenCalledWith({ memberId, sessionId, programId: null });
    view.unmount();
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    expect((await screen.findByRole('button', { name: 'River Lee is checked in' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('pages the eligible roster without dropping the session scope', async () => {
    total = 51;
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(client.roster).toHaveBeenLastCalledWith(sessionId, 50));
  });
  it('shows no rows when the read of another page fails, instead of the previous page under the new pager', async () => {
    total = 51;
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    client.roster.mockRejectedValueOnce(new Error('Roster unavailable'));
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Bookings and check-ins could not be loaded. Refresh to try again.');
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByText('River Lee')).toBeNull();
  });
  it('keeps rows with a quiet stale note when a follow-up read fails, and clears it on the next success or Refresh', async () => {
    rows = [booked(memberId, 'River Lee')];
    const { dialog, Session } = bookingsDialog();
    const user = userEvent.setup(); render(<Session/>);
    await screen.findByText('River Lee');
    let reads = await settledReads(1);
    client.roster.mockRejectedValueOnce(new Error('offline'));
    act(() => dialog.change(() => rows.push(booked('b2', 'Cy Three'))));
    const staleNote = await screen.findByText('This list may be out of date. Refresh to try again.');
    expect(staleNote.getAttribute('role')).toBe('status');
    expect(listed()).toEqual([expect.stringContaining('River Lee')]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Bookings and check-ins could not be loaded. Refresh to try again.')).toBeNull();
    expect(document.activeElement?.getAttribute('role')).not.toBe('alert');
    reads = await settledReads(reads + 1);
    act(() => dialog.change(() => undefined));
    await screen.findByText('Cy Three');
    expect(screen.queryByText('This list may be out of date. Refresh to try again.')).toBeNull();
    reads = await settledReads(reads + 1);
    // Refresh also clears the stale note.
    client.roster.mockRejectedValueOnce(new Error('offline'));
    act(() => dialog.change(() => undefined));
    await screen.findByText('This list may be out of date. Refresh to try again.');
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByText('This list may be out of date. Refresh to try again.')).toBeNull());
    await settledReads(reads + 2);
  });
  it('reads once per check-in and undo, and once per change the dialog reports', async () => {
    rows = [booked(memberId, 'River Lee')];
    const { dialog, Session } = bookingsDialog();
    const user = userEvent.setup(); render(<Session/>);
    await screen.findByText('River Lee');
    let reads = await settledReads(1);
    await user.click(screen.getByRole('button', { name: 'Check in River Lee' }));
    await screen.findByRole('button', { name: 'River Lee is checked in' });
    reads = await settledReads(reads + 1);
    await user.click(screen.getByRole('button', { name: 'Undo check-in for River Lee' }));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));
    await screen.findByRole('button', { name: 'Check in River Lee' });
    reads = await settledReads(reads + 1);
    act(() => dialog.change(() => rows.push(booked('b2', 'Cy Three'))));
    await screen.findByText('Cy Three');
    await settledReads(reads + 1);
  });
  it('hides the previous page rows while a page change loads, keeping the pager and count', async () => {
    rows = Array.from({ length: 51 }, (_, index) => booked('booked-' + index, 'Booked ' + index));
    let resolvePageTwo: (() => void) | null = null;
    client.roster.mockImplementation((_sessionId: string, offset: number) => {
      const result = { ...page(), data: page().data.slice(offset, offset + 50) };
      if (offset === 50) return new Promise<ReturnType<typeof page>>(resolve => { resolvePageTwo = () => resolve(result); });
      return Promise.resolve(result);
    });
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Booked 0');
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(resolvePageTwo).not.toBeNull());
    expect(screen.queryByText('Booked 0')).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.getByText(/ 0 checked in$/)).toBeDefined();
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDefined();
    act(() => { resolvePageTwo!(); });
    await screen.findByText('Booked 50');
    expect(listed()).toEqual([expect.stringContaining('Booked 50')]);
  });
  it('keeps credit-needing row check-in feedback when a concurrent booking pushes the member to another page', async () => {
    rows = Array.from({ length: 50 }, (_, index) => booked('booked-' + index, 'Booked ' + index));
    client.roster.mockImplementation(async (_sessionId: string, offset: number) => {
      const result = page();
      return { ...result, data: result.data.slice(offset, offset + 50) };
    });
    needingCredits();
    const user = userEvent.setup(), { reread } = countsDialog();
    await screen.findByText('Booked 49');
    await user.click(screen.getByRole('button', { name: 'Check in Booked 49' }));
    await screen.findByRole('button', { name: 'Booked 49 is checked in' });
    // A concurrent booking pushes Booked 49 onto page two; checkedIn stays 1.
    rows.unshift(booked('concurrent', 'New Booking'));
    await reread();
    const acknowledged = /^Checked in Booked 49 at 6:05\sPM\.$/;
    await screen.findByText(acknowledged);
    expect(banner(acknowledged)).toContain('This member needs more credits.');
    // If Booked 49 is later undone elsewhere (checkedIn drops to 0), the feedback clears.
    rows.find(entry => entry.memberId === 'booked-49')!.attendance = null;
    await reread();
    await waitFor(() => expect(screen.queryByText(acknowledged)).toBeNull());
    expect(screen.queryByText(/needs more credits/)).toBeNull();
  });
  it('keeps a listed walk-in feedback when pushed off page, and clears it when the checked-in count falls', async () => {
    needingCredits();
    const user = userEvent.setup(), { reread } = countsDialog();
    await screen.findByText('River Lee');
    await chooseWalkIn(user);
    await screen.findByRole('button', { name: 'Sam Ng is checked in' });
    expect(banner('Sam Ng is checked in.')).toContain('This member needs more credits.');
    // On a single-page roster (total <= 50), a read lacking the walk-in clears the feedback even if the count stays 1.
    const singlePageTotal = page();
    client.roster.mockResolvedValueOnce({
      data: singlePageTotal.data.filter(entry => (entry.booking?.memberId ?? entry.attendance?.memberId) !== walkInId),
      pagination: { total: 2 },
      counts: { booked: 1, waitlisted: 0, checkedIn: 1 },
    });
    await reread();
    await waitFor(() => expect(screen.queryByText(/Sam Ng/)).toBeNull());
    expect(screen.queryByText(/needs more credits/)).toBeNull();
    // Re-record Sam Ng to test the multi-page steps: pushed off-page keeps neutral wording, and clears when undone.
    rows = rows.filter(entry => entry.memberId !== walkInId);
    await reread();
    await chooseWalkIn(user);
    await screen.findByRole('button', { name: 'Sam Ng is checked in' });
    const withSam = page();
    client.roster.mockResolvedValueOnce({
      data: withSam.data.filter(entry => (entry.booking?.memberId ?? entry.attendance?.memberId) !== walkInId),
      pagination: { total: 51 },
      counts: { booked: 50, waitlisted: 0, checkedIn: 1 },
    });
    await reread();
    const multiPageLine = /^Checked in Sam Ng at 6:05\sPM\.$/;
    await screen.findByText(multiPageLine);
    expect(banner(multiPageLine)).toContain('This member needs more credits.');
    // With checkedIn one lower, the walk-in was undone elsewhere and the feedback clears.
    rows = rows.filter(entry => entry.memberId !== walkInId);
    await reread();
    await waitFor(() => expect(screen.queryByText(multiPageLine)).toBeNull());
    expect(screen.queryByText(/needs more credits/)).toBeNull();
  });
  it('keeps an undone booked row disabled until a reload succeeds, and drops a walk-in count and total when reload fails', async () => {
    rows[0]!.attendance = { id: 'visit', source: 'coach' };
    const user = userEvent.setup(), view = render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Undo check-in for River Lee' }));
    client.roster.mockRejectedValueOnce(new Error('offline'));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Refresh to try again.');
    expect(screen.getByText('River Lee')).toBeDefined();
    expect((screen.getByRole('button', { name: 'Check in River Lee' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/ 0 checked in$/)).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Check in River Lee' }) as HTMLButtonElement).disabled).toBe(false));
    view.unmount();

    rows = [
      { memberId: walkInId, displayName: 'Sam Ng', booking: null, attendance: { id: 'visit-sam', source: 'coach' } },
      ...Array.from({ length: 50 }, (_, index) => booked('booked-' + index, 'Booked ' + index)),
    ];
    client.roster.mockImplementation(async (_sessionId: string, offset: number) => ({ ...page(), data: page().data.slice(offset, offset + 50) }));
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByRole('button', { name: 'Undo check-in for Sam Ng' });
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Undo check-in for Sam Ng' }));
    client.roster.mockRejectedValueOnce(new Error('offline'));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Refresh to try again.');
    expect(screen.queryByText('Sam Ng')).toBeNull();
    expect(screen.getByText(/ 0 checked in$/)).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Next page' })).toBeNull();
  });
  it('ignores a walk-in choice while another save is running without re-searching', async () => {
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    const picker = screen.getByRole<HTMLInputElement>('combobox', { name: 'Check in someone else' });
    await user.type(picker, 'Sam Ng');
    const option = await screen.findByRole('option', { name: 'Sam Ng' });
    let resolveRecord!: (value: Awaited<ReturnType<typeof recordVisit>>) => void;
    client.record.mockImplementationOnce(() => new Promise(resolve => { resolveRecord = resolve; }));
    act(() => {
      screen.getByRole('button', { name: 'Check in River Lee' }).click();
      option.click();
    });
    await act(() => new Promise(resolve => setTimeout(resolve, 300)));
    expect(client.members).toHaveBeenCalledTimes(1);
    expect(client.record).toHaveBeenCalledTimes(1);
    expect(client.record).toHaveBeenCalledWith({ memberId, sessionId, programId: null });
    rows[0]!.attendance = { id: 'visit-' + memberId, source: 'coach' };
    await act(async () => { resolveRecord({ id: 'visit-' + memberId, source: 'coach', occurredAt: '2026-11-20T23:05:00.000Z', memberId }); });
    await screen.findByRole('button', { name: 'River Lee is checked in' });
    await user.click(picker);
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('option', { name: 'Sam Ng' })).toBeDefined();
    expect(client.members).toHaveBeenCalledTimes(1);
  });
  it('keeps off-page feedback on a replayed check-in and verifies before clearing on a lower count', async () => {
    rows = [
      ...Array.from({ length: 50 }, (_, index) => booked('booked-' + index, 'Booked ' + index)),
      { ...booked('other-1', 'Ada One'), attendance: { id: 'visit-other-1', source: 'kiosk' } },
      { ...booked('other-2', 'Bo Two'), attendance: { id: 'visit-other-2', source: 'kiosk' } },
      { ...booked(walkInId, 'Sam Ng'), attendance: { id: 'visit-sam', source: 'kiosk' } },
    ];
    client.roster.mockImplementation(async (_sessionId: string, offset: number) => ({ ...page(), data: page().data.slice(offset, offset + 50) }));
    client.record.mockResolvedValueOnce({ id: 'visit-sam', memberId: walkInId, source: 'kiosk', occurredAt: '2026-11-20T23:05:00.000Z', needsCredits: true });
    rows[50]!.attendance = null;
    rows[51]!.attendance = null;
    const user = userEvent.setup(), { reread } = countsDialog();
    await screen.findByText('Booked 0');
    await chooseWalkIn(user);
    const acknowledged = /^Checked in Sam Ng at 6:05\sPM\.$/;
    await screen.findByText(acknowledged);
    expect(banner(acknowledged)).toContain('This member needs more credits.');
    await waitFor(() => expect(client.visitExists).toHaveBeenCalledTimes(1));

    // Another member checks in on page two (count 2), then is undone elsewhere (count 1) while Sam Ng still exists.
    rows[50]!.attendance = { id: 'visit-other-1', source: 'kiosk' };
    await reread();
    rows[50]!.attendance = null;
    client.visitExists.mockResolvedValueOnce(true);
    await reread();
    await waitFor(() => expect(client.visitExists).toHaveBeenCalledTimes(2));
    expect(client.visitExists).toHaveBeenCalledWith('visit-sam', walkInId, sessionId);
    expect(banner(acknowledged)).toContain('This member needs more credits.');

    // A rejected verification check keeps the feedback.
    rows[50]!.attendance = { id: 'visit-other-1', source: 'kiosk' };
    await reread();
    rows[50]!.attendance = null;
    client.visitExists.mockRejectedValueOnce(new Error('offline'));
    await reread();
    await waitFor(() => expect(client.visitExists).toHaveBeenCalledTimes(3));
    expect(banner(acknowledged)).toContain('This member needs more credits.');

    // Once Sam Ng is actually undone elsewhere, visitExists returns false and clears the feedback and warning.
    rows[52]!.attendance = null;
    await reread();
    await waitFor(() => expect(screen.queryByText(acknowledged)).toBeNull());
    expect(screen.queryByText(/needs more credits/)).toBeNull();
  });
  it('shows the load-failed alert when a follow-up interrupts a pending Refresh and fails', async () => {
    rows = [booked(memberId, 'River Lee')];
    const { dialog, Session } = bookingsDialog();
    const user = userEvent.setup(); render(<Session/>);
    await screen.findByText('River Lee');
    await settledReads(1);
    client.roster.mockImplementationOnce(() => new Promise(() => undefined));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    client.roster.mockRejectedValueOnce(new Error('offline'));
    act(() => dialog.change(() => undefined));
    expect((await screen.findByRole('alert')).textContent).toContain('Bookings and check-ins could not be loaded. Refresh to try again.');
    expect(screen.queryByText('This list may be out of date. Refresh to try again.')).toBeNull();
  });
  it('reads additional walk-in pages when the first page is full of listed members, and stops at one under 50', async () => {
    rows = Array.from({ length: 50 }, (_, index) => booked('m-' + index, 'Member ' + index));
    client.members.mockImplementation(async (_search: string, offset = 0) => offset === 0
      ? Array.from({ length: 50 }, (_, index) => ({ id: 'm-' + index, firstName: 'Member', lastName: String(index) }))
      : [{ id: walkInId, firstName: 'Sam', lastName: 'Ng' }]);
    const user = userEvent.setup(), view = render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Member 0');
    await user.type(screen.getByRole('combobox', { name: 'Check in someone else' }), 'Sam');
    expect(await screen.findByRole('option', { name: 'Sam Ng' })).toBeDefined();
    expect(client.members.mock.calls.map(([search, offset = 0]) => [search, offset])).toEqual([['Sam', 0], ['Sam', 50]]);
    view.unmount();

    client.members.mockReset();
    client.members.mockResolvedValueOnce([{ id: 'm-0', firstName: 'Member', lastName: '0' }, { id: walkInId, firstName: 'Sam', lastName: 'Ng' }]);
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Member 0');
    await user.type(screen.getByRole('combobox', { name: 'Check in someone else' }), 'Sam');
    expect(await screen.findByRole('option', { name: 'Sam Ng' })).toBeDefined();
    expect(client.members).toHaveBeenCalledTimes(1);
  });
  it('keeps the pager and checked-in count after a failed Next page and lets Previous page load page one', async () => {
    rows = Array.from({ length: 51 }, (_, index) => booked('booked-' + index, 'Booked ' + index));
    client.roster.mockImplementation(async (_sessionId: string, offset: number) => ({ ...page(), data: page().data.slice(offset, offset + 50) }));
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Booked 0');
    client.roster.mockRejectedValueOnce(new Error('offline'));
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Bookings and check-ins could not be loaded. Refresh to try again.');
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByText('Booked 0')).toBeNull();
    expect(screen.getByText(/ 0 checked in$/)).toBeDefined();
    const prev = screen.getByRole('button', { name: 'Previous page' }) as HTMLButtonElement;
    expect(prev.disabled).toBe(false);
    await user.click(prev);
    await screen.findByText('Booked 0');
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('does not show the old page again when stepping back after a failed Next page and that read fails too', async () => {
    rows = Array.from({ length: 51 }, (_, index) => booked('booked-' + index, 'Booked ' + index));
    client.roster.mockImplementation(async (_sessionId: string, offset: number) => ({ ...page(), data: page().data.slice(offset, offset + 50) }));
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Booked 0');
    client.roster.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Previous page' }));
    await waitFor(() => expect(client.roster).toHaveBeenLastCalledWith(sessionId, 0));
    await screen.findByRole('alert');
    expect(screen.queryByText('Booked 0')).toBeNull();
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDefined();
  });
  it('leaves members already listed on the roster page out of walk-in suggestions', async () => {
    rows = [booked(memberId, 'River Lee'), { memberId: 'k1', displayName: 'Kim Kiosk', booking: null, attendance: { id: 'visit-k1', source: 'kiosk' } }];
    client.members.mockResolvedValue([
      { id: memberId, firstName: 'River', lastName: 'Lee' },
      { id: 'k1', firstName: 'Kim', lastName: 'Kiosk' },
      { id: walkInId, firstName: 'Sam', lastName: 'Ng' },
    ]);
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    const picker = screen.getByRole('combobox', { name: 'Check in someone else' });
    await user.type(picker, 'am');
    expect(await screen.findByRole('option', { name: 'Sam Ng' })).toBeDefined();
    expect(screen.queryByRole('option', { name: 'River Lee' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'Kim Kiosk' })).toBeNull();
  });
  it('removes stale actions when the refresh after undo fails and can reload the roster', async () => {
    rows[0]!.attendance = { id: 'visit', source: 'coach' };
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Undo check-in for River Lee' }));
    client.roster.mockRejectedValueOnce(new Error('Roster unavailable'));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Refresh to try again.');
    expect(screen.queryByRole('button', { name: 'Undo check-in for River Lee' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByRole('button', { name: 'Check in River Lee' });
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('shows safe failures and allows a failed check-in to be retried', async () => {
    client.record.mockRejectedValueOnce(new Error('private SQL detail'));
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Check in River Lee' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Please try again');
    expect(document.body.textContent).not.toContain('private SQL detail');
    await user.click(screen.getByRole('button', { name: 'Check in River Lee' }));
    await screen.findByRole('button', { name: 'River Lee is checked in' });
    expect(client.record).toHaveBeenCalledTimes(2);
  });
  it('reloads the roster after a refused check-in, so a member who left the eligible list drops off', async () => {
    // A member checked in before staff Cancelled them stays listed with their visit; one not yet checked in is refused.
    rows = [booked(memberId, 'River Lee'), booked('gone', 'Ada One'), { ...booked('kept', 'Bo Two'), attendance: { id: 'kept-visit', source: 'coach' } }];
    client.record.mockImplementationOnce(async () => {
      rows = rows.filter(row => row.memberId !== 'gone');
      throw new Error('Member is cancelled');
    });
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    expect(await screen.findByRole('button', { name: 'Undo check-in for Bo Two' })).toBeDefined();
    expect(client.roster).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Check in Ada One' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Please try again');
    await waitFor(() => expect(screen.queryByText('Ada One')).toBeNull());
    expect(client.roster).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert')).toBeDefined();
    expect(listed()).toEqual([expect.stringContaining('River Lee'), expect.stringContaining('Bo Two')]);
    expect(screen.getByRole('button', { name: 'Undo check-in for Bo Two' })).toBeDefined();
  });
  it('keeps a failed undo visible when a booking change reloads the roster', async () => {
    rows[0]!.attendance = { id: 'visit', source: 'coach' };
    client.undo.mockRejectedValueOnce(new Error('Undo failed'));
    const publish = vi.fn(), user = userEvent.setup();
    const dialog = (booked: number) => <SessionCountsProvider publish={publish} changed={booked}>
      <AttendanceRosterPanel sessionId={sessionId}/>
    </SessionCountsProvider>;
    const view = render(dialog(1));
    await user.click(await screen.findByRole('button', { name: 'Undo check-in for River Lee' }));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));
    const confirmation = within(screen.getByRole('dialog'));
    await confirmation.findByRole('alert');
    rows.push(booked('other', 'Sam Ng'));
    view.rerender(dialog(2));
    await screen.findByText('Sam Ng');
    expect(confirmation.getByRole('alert').textContent).toContain('Please try again');
  });
  it('asks for a reason when a credential requirement refuses a roster check-in, and records it with the reason', async () => {
    client.record.mockImplementation(async (input: { memberId: string; overrideReason?: string }) => {
      if (!input.overrideReason) throw new CredentialCheckinRefused(['Governing body membership', 'First aid']);
      return recordVisit(input);
    });
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Check in River Lee' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Check in without a required credential' }));
    expect(dialog.getByText(/River Lee doesn't hold a credential this gym requires/)).toBeDefined();
    expect(dialog.getByText('Missing or expired: Governing body membership and First aid')).toBeDefined();
    // Nothing was recorded, and the roster shows no error behind the dialog.
    expect(screen.queryByRole('alert')).toBeNull();
    const confirm = dialog.getByRole('button', { name: 'Check in with this reason' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    await user.type(dialog.getByLabelText('Reason'), '   ');
    expect(confirm.disabled).toBe(true);
    await user.type(dialog.getByLabelText('Reason'), 'Renewal shown on paper ');
    await user.click(confirm);
    expect(await screen.findByRole('button', { name: 'River Lee is checked in' })).toBeDefined();
    expect(client.record).toHaveBeenLastCalledWith({ memberId, sessionId, programId: null, overrideReason: 'Renewal shown on paper' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('records a refused walk-in with a reason and clears the walk-in picker', async () => {
    client.record.mockImplementation(async (input: { memberId: string; overrideReason?: string }) => {
      if (!input.overrideReason) throw new CredentialCheckinRefused(['Governing body membership']);
      return recordVisit(input);
    });
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    await chooseWalkIn(user);
    const dialog = within(await screen.findByRole('dialog', { name: 'Check in without a required credential' }));
    await user.type(dialog.getByLabelText('Reason'), 'Card in the post');
    await user.click(dialog.getByRole('button', { name: 'Check in with this reason' }));
    await screen.findByRole('button', { name: 'Sam Ng is checked in' });
    expect(client.record).toHaveBeenLastCalledWith({ memberId: walkInId, sessionId, programId: null, overrideReason: 'Card in the post' });
    expect(screen.getByRole<HTMLInputElement>('combobox', { name: 'Check in someone else' }).value).toBe('');
  });
  it('closes the credential reason dialog without checking in, and names no type the user may not read', async () => {
    client.record.mockRejectedValue(new CredentialCheckinRefused([]));
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Check in River Lee' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.queryByText(/Missing or expired/)).toBeNull();
    await user.click(dialog.getByRole('button', { name: "Don't check in" }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect((screen.getByRole('button', { name: 'Check in River Lee' }) as HTMLButtonElement).disabled).toBe(false);
    expect(client.record).toHaveBeenCalledTimes(1);
  });
  it('asks for a reason before recording a refused open training visit from the member page', async () => {
    client.record.mockImplementation(async (input: { memberId: string; overrideReason?: string }) => {
      if (!input.overrideReason) throw new CredentialCheckinRefused(['Governing body membership']);
      return recordVisit(input);
    });
    const user = userEvent.setup(); render(<MemberAttendancePanel memberId={memberId}/>);
    await screen.findByText('Total visits: 1,200');
    await user.click(screen.getByRole('button', { name: 'Record open training visit' }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Check in without a required credential' }));
    expect(dialog.getByText(/This member doesn't hold a credential/)).toBeDefined();
    await user.type(dialog.getByLabelText('Reason'), 'Card in the post');
    await user.click(dialog.getByRole('button', { name: 'Check in with this reason' }));
    await screen.findByText('Open training visit recorded.');
    expect(client.record).toHaveBeenLastCalledWith({ memberId, sessionId: null, programId: null, overrideReason: 'Card in the post' });
  });
  it('renders program/tag totals and records an open-mat visit without a session', async () => {
    const user = userEvent.setup(); render(<MemberAttendancePanel memberId={memberId}/>);
    await screen.findByText('Total visits: 1,200');
    expect(screen.getByRole('rowheader', { name: 'Fundamentals' })).toBeDefined();
    expect(screen.getByRole('rowheader', { name: 'Practice' })).toBeDefined();
    // Total, open training, one program and one tag; no separate classes count.
    expect(screen.getAllByText('1,200')).toHaveLength(4);
    expect(screen.getByText('Open training visits: 1,200')).toBeDefined();
    expect(screen.queryByText(/Classes attended/)).toBeNull();
    await user.selectOptions(screen.getByLabelText('Program'), programId);
    await user.click(screen.getByRole('button', { name: 'Record open training visit' }));
    await screen.findByText('Open training visit recorded.');
    expect(client.record).toHaveBeenCalledWith({ memberId, sessionId: null, programId });
    await waitFor(() => expect(client.totals).toHaveBeenCalledTimes(2));
  });
  it('can record unclassified open mat, and clears prior member/session state when extension IDs change', async () => {
    const user = userEvent.setup(), view = render(<MemberAttendancePanel memberId={memberId}/>);
    await screen.findByText('Total visits: 1,200');
    await user.click(screen.getByRole('button', { name: 'Record open training visit' }));
    await screen.findByText('Open training visit recorded.');
    expect(client.record).toHaveBeenCalledWith({ memberId, sessionId: null, programId: null });
    client.totals.mockReturnValue(new Promise(() => undefined));
    view.rerender(<MemberAttendancePanel memberId="another-member"/>);
    expect(screen.queryByText('Total visits: 1,200')).toBeNull();
    expect(screen.queryByText('Open training visit recorded.')).toBeNull();
  });
});

it('warns the roster when staff checked in a pack holder without spending a credit', async () => {
  const record = client.record.getMockImplementation()!;
  client.record.mockImplementation(async (input: { memberId: string }) => ({ ...await record(input), needsCredits: true }));
  const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
  await user.click(await screen.findByRole('button', { name: 'Check in River Lee' }));
  const row = screen.getByRole('listitem');
  await within(row).findByRole('button', { name: 'River Lee is checked in' });
  expect(within(row).getByRole('status').textContent).toContain('This member needs more credits.');
  await user.click(screen.getByRole('button', { name: 'Undo check-in for River Lee' }));
  await user.click(screen.getByRole('button', { name: 'Undo check-in' }));
  await screen.findByRole('button', { name: 'Check in River Lee' });
  expect(screen.queryByText(/needs more credits/)).toBeNull();
});

it('also warns for an open-mat credit override in the member tab', async () => {
  client.record.mockResolvedValue({ id: 'visit', memberId, source: 'coach', needsCredits: true });
  const user = userEvent.setup(); render(<MemberAttendancePanel memberId={memberId}/>);
  await screen.findByRole('option', { name: 'Fundamentals' });
  await user.click(screen.getByRole('button', { name: 'Record open training visit' }));
  expect(await screen.findByText('Checked in without spending a credit. This member needs more credits.')).toBeDefined();
});

/** Each render of a test's stand-in session dialog reports one change, as the dialog does after a change elsewhere. */
let dialogChanges = 0;
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe('coach roster recheck, undo read ordering, and busy walk-in notice', () => {
  it('rechecks off-page feedback on each count drop and ignores answers to older checks', async () => {
    const setupRoster = async () => {
      rows = [
        { ...booked('booked-0', 'Booked 0'), attendance: { id: 'visit-0', source: 'kiosk' } },
        { ...booked('booked-1', 'Booked 1'), attendance: { id: 'visit-1', source: 'kiosk' } },
        ...Array.from({ length: 48 }, (_, index) => booked('booked-' + (index + 2), 'Booked ' + (index + 2))),
      ];
      client.roster.mockImplementation(async (_sessionId: string, offset: number) => ({ ...page(), data: page().data.slice(offset, offset + 50) }));
      client.record.mockImplementation(async (input: { memberId: string }) => ({ ...await recordVisit(input), needsCredits: true }));
      client.visitExists.mockResolvedValueOnce(true);
      let reads = 0;
      const dialog = () => <SessionCountsProvider publish={vi.fn()} changed={++reads}>
        <AttendanceRosterPanel sessionId={sessionId}/>
      </SessionCountsProvider>;
      const view = render(dialog());
      const reread = async () => {
        const before = client.roster.mock.calls.length;
        view.rerender(dialog());
        await waitFor(() => expect(client.roster.mock.calls.length).toBe(before + 1));
        await act(() => new Promise(resolve => setTimeout(resolve, 50)));
      };
      const user = userEvent.setup();
      await screen.findByText('Booked 0');
      await user.type(screen.getByRole('combobox', { name: 'Check in someone else' }), 'Sam');
      await user.click(await screen.findByRole('option', { name: 'Sam Ng' }));
      const acknowledged = /^Checked in Sam Ng at 6:05\sPM\.$/;
      await screen.findByText(acknowledged);
      await waitFor(() => expect(client.visitExists).toHaveBeenCalledTimes(1));
      await act(() => new Promise(resolve => setTimeout(resolve, 20)));
      expect(screen.getByText(/ 3 checked in$/)).toBeDefined();
      return { view, reread, acknowledged };
    };

    // Run 1: count 2 starts call 1, count 1 starts call 2; call 1 true keeps it, call 2 false clears it.
    {
      const { view, reread, acknowledged } = await setupRoster();
      const call1 = deferred<boolean>(), call2 = deferred<boolean>();
      client.visitExists.mockReturnValueOnce(call1.promise).mockReturnValueOnce(call2.promise);
      rows[0]!.attendance = null;
      await reread();
      await waitFor(() => expect(client.visitExists).toHaveBeenCalledTimes(2));
      rows[1]!.attendance = null;
      await reread();
      await waitFor(() => expect(client.visitExists).toHaveBeenCalledTimes(3));
      await act(async () => { call1.resolve(true); });
      expect(screen.getByText(acknowledged)).toBeDefined();
      expect(screen.getByText(/needs more credits/)).toBeDefined();
      await act(async () => { call2.resolve(false); });
      await waitFor(() => expect(screen.queryByText(acknowledged)).toBeNull());
      expect(screen.queryByText(/needs more credits/)).toBeNull();
      view.unmount();
    }

    // Run 2: call 2 resolves true, then older call 1 resolves false: the feedback stays.
    {
      client.visitExists.mockReset();
      const { reread, acknowledged } = await setupRoster();
      const call1 = deferred<boolean>(), call2 = deferred<boolean>();
      client.visitExists.mockReturnValueOnce(call1.promise).mockReturnValueOnce(call2.promise);
      rows[0]!.attendance = null;
      await reread();
      await waitFor(() => expect(client.visitExists).toHaveBeenCalledTimes(2));
      rows[1]!.attendance = null;
      await reread();
      await waitFor(() => expect(client.visitExists).toHaveBeenCalledTimes(3));
      await act(async () => { call2.resolve(true); });
      expect(screen.getByText(acknowledged)).toBeDefined();
      await act(async () => { call1.resolve(false); });
      await act(() => new Promise(resolve => setTimeout(resolve, 20)));
      expect(screen.getByText(acknowledged)).toBeDefined();
      expect(screen.getByText(/needs more credits/)).toBeDefined();
    }
  });

  it('checks an off-page visit once on the first read when it lacks the visit even if the count did not drop', async () => {
    // Part A: 51-row roster, walk-in recorded and undone elsewhere before the first read, count unchanged.
    rows = Array.from({ length: 51 }, (_, index) => booked('booked-' + index, 'Booked ' + index));
    client.roster.mockImplementation(async (_sessionId: string, offset: number) => ({ ...page(), data: page().data.slice(offset, offset + 50) }));
    client.record.mockResolvedValueOnce({ id: 'visit-sam', memberId: walkInId, source: 'coach', occurredAt: '2026-11-20T23:05:00.000Z', needsCredits: true });
    client.visitExists.mockResolvedValueOnce(false);
    const user = userEvent.setup();
    const view = render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Booked 0');
    await user.type(screen.getByRole('combobox', { name: 'Check in someone else' }), 'Sam');
    await user.click(await screen.findByRole('option', { name: 'Sam Ng' }));
    const acknowledged = /^Checked in Sam Ng at 6:05\sPM\.$/;
    await waitFor(() => expect(client.visitExists).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText(acknowledged)).toBeNull());
    expect(screen.queryByText(/needs more credits/)).toBeNull();
    view.unmount();

    // Part B: replayed check-in already on page two; visitExists returns true, feedback stays, same-count reads make no further call.
    client.visitExists.mockReset();
    rows = [
      ...Array.from({ length: 50 }, (_, index) => booked('booked-' + index, 'Booked ' + index)),
      { ...booked(walkInId, 'Sam Ng'), attendance: { id: 'visit-sam', source: 'kiosk' } },
    ];
    client.record.mockResolvedValueOnce({ id: 'visit-sam', memberId: walkInId, source: 'kiosk', occurredAt: '2026-11-20T23:05:00.000Z', needsCredits: true });
    client.visitExists.mockResolvedValueOnce(true);
    let reads = 0;
    const dialog = () => <SessionCountsProvider publish={vi.fn()} changed={++reads}>
      <AttendanceRosterPanel sessionId={sessionId}/>
    </SessionCountsProvider>;
    const secondView = render(dialog());
    const reread = async () => {
      const before = client.roster.mock.calls.length;
      secondView.rerender(dialog());
      await waitFor(() => expect(client.roster.mock.calls.length).toBe(before + 1));
      await act(() => new Promise(resolve => setTimeout(resolve, 50)));
    };
    await screen.findByText('Booked 0');
    await user.type(screen.getByRole('combobox', { name: 'Check in someone else' }), 'Sam');
    await user.click(await screen.findByRole('option', { name: 'Sam Ng' }));
    await screen.findByText(acknowledged);
    await waitFor(() => expect(client.visitExists).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/needs more credits/)).toBeDefined();
    await reread();
    await reread();
    expect(client.visitExists).toHaveBeenCalledTimes(1);
    expect(screen.getByText(acknowledged)).toBeDefined();
    expect(screen.getByText(/needs more credits/)).toBeDefined();
  });

  it('ignores a quiet follow-up read started before an undo resolved when the undo refresh fails', async () => {
    rows = [{ ...booked(memberId, 'River Lee'), attendance: { id: 'visit', source: 'coach' } }];
    const staleRoster = page();
    const pendingFollowUp = deferred<ReturnType<typeof page>>();
    const pendingUndo = deferred<{ id: string; memberId: string; source: string }>();
    const Session = ({ counts }: { counts: SessionCounts | null }) => (
      <SessionCountsProvider publish={vi.fn()} changed={counts ? ++dialogChanges : 0}>
        <AttendanceRosterPanel sessionId={sessionId}/>
      </SessionCountsProvider>
    );
    const view = render(<Session counts={{ booked: 1, waitlisted: 0, checkedIn: 1 }}/>);
    await screen.findByRole('button', { name: 'Undo check-in for River Lee' });
    await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(1));

    // Trigger a quiet Bookings follow-up read that stays in flight while the coach confirms undo.
    client.roster.mockReturnValueOnce(pendingFollowUp.promise);
    view.rerender(<Session counts={{ booked: 1, waitlisted: 0, checkedIn: 1 }}/>);
    await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(2));

    client.undo.mockReturnValueOnce(pendingUndo.promise);
    client.roster.mockRejectedValueOnce(new Error('offline'));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Undo check-in for River Lee' }));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));

    await act(async () => {
      pendingUndo.resolve({ id: 'visit', memberId, source: 'coach' });
      await Promise.resolve();
      pendingFollowUp.resolve(staleRoster);
    });

    expect((await screen.findByRole('alert')).textContent).toContain('Refresh to try again.');
    expect(screen.getByText('River Lee')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Undo check-in for River Lee' })).toBeNull();
    expect((screen.getByRole('button', { name: 'Check in River Lee' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/ 0 checked in$/)).toBeDefined();
  });

  it('shows a busy notice when a walk-in is chosen during another save, keeps the query, and clears when the save ends', async () => {
    rows = [booked(memberId, 'River Lee'), booked('b2', 'Bo Two')];
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    const picker = screen.getByRole<HTMLInputElement>('combobox', { name: 'Check in someone else' });
    await user.type(picker, 'Sam Ng');
    const option = await screen.findByRole('option', { name: 'Sam Ng' });

    const firstSave = deferred<Awaited<ReturnType<typeof recordVisit>>>();
    client.record.mockReturnValueOnce(firstSave.promise);
    act(() => {
      screen.getByRole('button', { name: 'Check in River Lee' }).click();
      option.click();
    });
    const busyNotice = 'Another change is still saving. Choose the member again once it finishes.';
    expect((await screen.findByText(busyNotice)).getAttribute('role')).toBe('status');
    expect(picker.value).toBe('Sam Ng');
    expect(client.members).toHaveBeenCalledTimes(1);

    rows[0]!.attendance = { id: 'visit-' + memberId, source: 'coach' };
    await act(async () => {
      firstSave.resolve({ id: 'visit-' + memberId, source: 'coach', occurredAt: '2026-11-20T23:05:00.000Z', memberId });
    });
    await screen.findByRole('button', { name: 'River Lee is checked in' });
    await waitFor(() => expect(picker.disabled).toBe(false));
    expect(screen.queryByText(busyNotice)).toBeNull();

    // Choosing while another save runs shows it again; a later successful choice clears the query and shows no notice.
    await user.click(picker);
    await user.keyboard('{ArrowDown}');
    const optionAgain = await screen.findByRole('option', { name: 'Sam Ng' });
    const secondSave = deferred<Awaited<ReturnType<typeof recordVisit>>>();
    client.record.mockReturnValueOnce(secondSave.promise);
    act(() => {
      screen.getByRole('button', { name: 'Check in Bo Two' }).click();
      optionAgain.click();
    });
    expect(await screen.findByText(busyNotice)).toBeDefined();
    rows[1]!.attendance = { id: 'visit-b2', source: 'coach' };
    await act(async () => {
      secondSave.resolve({ id: 'visit-b2', source: 'coach', occurredAt: '2026-11-20T23:05:00.000Z', memberId: 'b2' });
    });
    await screen.findByRole('button', { name: 'Bo Two is checked in' });
    await waitFor(() => expect(picker.disabled).toBe(false));
    expect(screen.queryByText(busyNotice)).toBeNull();
    await user.click(picker);
    await user.keyboard('{ArrowDown}');
    await user.click(screen.getByRole('option', { name: 'Sam Ng' }));
    await screen.findByRole('button', { name: 'Sam Ng is checked in' });
    expect(picker.value).toBe('');
    expect(screen.queryByText(busyNotice)).toBeNull();
  });

  it('shows the busy notice when a walk-in is chosen during an undo and clears when the undo ends', async () => {
    rows = [{ ...booked(memberId, 'River Lee'), attendance: { id: 'visit', source: 'coach' } }];
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByRole('button', { name: 'Undo check-in for River Lee' });
    const picker = screen.getByRole<HTMLInputElement>('combobox', { name: 'Check in someone else' });
    await user.type(picker, 'Sam Ng');
    const option = await screen.findByRole('option', { name: 'Sam Ng' });

    const pendingUndo = deferred<{ id: string; memberId: string; source: string }>();
    client.undo.mockReturnValueOnce(pendingUndo.promise);
    act(() => { screen.getByRole('button', { name: 'Undo check-in for River Lee' }).click(); });
    const confirmUndo = await screen.findByRole('button', { name: 'Undo check-in' });
    act(() => {
      confirmUndo.click();
      option.click();
    });

    const busyNotice = 'Another change is still saving. Choose the member again once it finishes.';
    expect((await screen.findByText(busyNotice)).getAttribute('role')).toBe('status');
    expect(picker.value).toBe('Sam Ng');

    rows[0]!.attendance = null;
    await act(async () => {
      pendingUndo.resolve({ id: 'visit', memberId, source: 'coach' });
    });
    await screen.findByRole('button', { name: 'Check in River Lee' });
    await waitFor(() => expect(picker.disabled).toBe(false));
    expect(screen.queryByText(busyNotice)).toBeNull();
  });

  it('ignores a failed quiet follow-up read started before an undo resolved', async () => {
    rows = [{ ...booked(memberId, 'River Lee'), attendance: { id: 'visit', source: 'coach' } }];
    const pendingFollowUp = deferred<ReturnType<typeof page>>();
    const pendingRefresh = deferred<ReturnType<typeof page>>();
    const pendingUndo = deferred<{ id: string; memberId: string; source: string }>();
    const Session = ({ counts }: { counts: SessionCounts | null }) => (
      <SessionCountsProvider publish={vi.fn()} changed={counts ? ++dialogChanges : 0}>
        <AttendanceRosterPanel sessionId={sessionId}/>
      </SessionCountsProvider>
    );
    const view = render(<Session counts={{ booked: 1, waitlisted: 0, checkedIn: 1 }}/>);
    await screen.findByRole('button', { name: 'Undo check-in for River Lee' });
    await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(1));

    client.roster.mockReturnValueOnce(pendingFollowUp.promise);
    view.rerender(<Session counts={{ booked: 1, waitlisted: 0, checkedIn: 1 }}/>);
    await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(2));

    client.undo.mockReturnValueOnce(pendingUndo.promise);
    client.roster.mockReturnValueOnce(pendingRefresh.promise);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Undo check-in for River Lee' }));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));

    rows[0]!.attendance = null;
    await act(async () => {
      pendingUndo.resolve({ id: 'visit', memberId, source: 'coach' });
      await Promise.resolve();
      pendingFollowUp.reject(new Error('offline'));
      // A rejection reaches the old read's handler two ticks later; it must run before React replaces the read effect.
      await Promise.resolve();
      await Promise.resolve();
    });

    // The refresh read is still pending, so nothing has had a chance to clear an error the old read raised.
    expect(client.roster).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(/out of date/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => {
      pendingRefresh.resolve(page());
    });
    expect((screen.getByRole('button', { name: 'Check in River Lee' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(/out of date/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(/ 0 checked in$/)).toBeDefined();
  });

  it.each(['succeeds', 'fails'])('ignores a quiet follow-up read that %s after a check-in resolved and applies the refresh read', async outcome => {
    // The old read also lists a member the screen doesn't, so applying it would show.
    rows = [booked(memberId, 'River Lee'), booked('b2', 'Bo Two')];
    const staleRoster = page();
    rows = [booked(memberId, 'River Lee')];
    const pendingFollowUp = deferred<ReturnType<typeof page>>();
    const pendingRecord = deferred<Awaited<ReturnType<typeof recordVisit>>>();
    const pendingRefresh = deferred<ReturnType<typeof page>>();
    const Session = ({ counts }: { counts: SessionCounts | null }) => (
      <SessionCountsProvider publish={vi.fn()} changed={counts ? ++dialogChanges : 0}>
        <AttendanceRosterPanel sessionId={sessionId}/>
      </SessionCountsProvider>
    );
    const view = render(<Session counts={{ booked: 1, waitlisted: 0, checkedIn: 0 }}/>);
    await screen.findByRole('button', { name: 'Check in River Lee' });
    await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(1));

    client.roster.mockReturnValueOnce(pendingFollowUp.promise);
    view.rerender(<Session counts={{ booked: 1, waitlisted: 0, checkedIn: 0 }}/>);
    await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(2));

    client.record.mockReturnValueOnce(pendingRecord.promise);
    client.roster.mockReturnValueOnce(pendingRefresh.promise);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Check in River Lee' }));

    rows[0]!.attendance = { id: 'visit-' + memberId, source: 'coach' };
    await act(async () => {
      pendingRecord.resolve({ id: 'visit-' + memberId, source: 'coach', occurredAt: '2026-11-20T23:05:00.000Z', memberId });
      await Promise.resolve();
      if (outcome === 'succeeds') pendingFollowUp.resolve(staleRoster);
      else pendingFollowUp.reject(new Error('offline'));
      // The old read's handler (two ticks later for a rejection) must run before React replaces the read effect.
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(client.roster).toHaveBeenCalledTimes(3);
    expect(screen.queryByText('Bo Two')).toBeNull();
    expect(screen.queryByText(/out of date/)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect((screen.getByRole('button', { name: 'River Lee is checked in' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/ 1 checked in$/)).toBeDefined();
    await act(async () => {
      pendingRefresh.resolve(page());
    });
    const checkedBtn = await screen.findByRole('button', { name: 'River Lee is checked in' }) as HTMLButtonElement;
    expect(checkedBtn.disabled).toBe(true);
    expect(screen.getByText(/ 1 checked in$/)).toBeDefined();
  });

  it('shows a row check-in and updated count at once when the follow-up reload fails, and allows undo', async () => {
    rows = [booked(memberId, 'River Lee')];
    const user = userEvent.setup();
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByRole('button', { name: 'Check in River Lee' });
    expect(screen.getByText(/ 0 checked in$/)).toBeDefined();

    client.roster.mockRejectedValueOnce(new Error('offline'));
    await user.click(screen.getByRole('button', { name: 'Check in River Lee' }));

    expect((await screen.findByRole('alert')).textContent).toContain('Bookings and check-ins could not be loaded. Refresh to try again.');
    const checkedBtn = screen.getByRole('button', { name: 'River Lee is checked in' }) as HTMLButtonElement;
    expect(checkedBtn.disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Undo check-in for River Lee' })).toBeDefined();
    expect(screen.getByText(/ 1 checked in$/)).toBeDefined();

    await user.click(screen.getByRole('button', { name: 'Undo check-in for River Lee' }));
    await user.click(screen.getByRole('button', { name: 'Undo check-in' }));
    expect(client.undo).toHaveBeenCalledWith('visit-' + memberId);
  });

  it('leaves a row and count unchanged when a replayed check-in resolves for a member already shown checked in', async () => {
    rows = [booked(memberId, 'River Lee')];
    const pendingFollowUp = deferred<ReturnType<typeof page>>();
    const pendingRecord = deferred<Awaited<ReturnType<typeof recordVisit>>>();
    const Session = ({ counts }: { counts: SessionCounts | null }) => (
      <SessionCountsProvider publish={vi.fn()} changed={counts ? ++dialogChanges : 0}>
        <AttendanceRosterPanel sessionId={sessionId}/>
      </SessionCountsProvider>
    );
    const view = render(<Session counts={{ booked: 1, waitlisted: 0, checkedIn: 0 }}/>);
    await screen.findByRole('button', { name: 'Check in River Lee' });
    await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(1));

    client.roster.mockReturnValueOnce(pendingFollowUp.promise);
    view.rerender(<Session counts={{ booked: 1, waitlisted: 0, checkedIn: 0 }}/>);
    await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(2));

    client.record.mockReturnValueOnce(pendingRecord.promise);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Check in River Lee' }));

    // A concurrent read before record resolves already shows River Lee checked in.
    rows[0]!.attendance = { id: 'visit-kiosk', source: 'kiosk' };
    await act(async () => {
      pendingFollowUp.resolve(page());
      await Promise.resolve();
    });
    expect(screen.getByText(/ 1 checked in$/)).toBeDefined();

    client.roster.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      pendingRecord.resolve({ id: 'visit-kiosk', source: 'kiosk', occurredAt: '2026-11-20T23:05:00.000Z', memberId });
    });

    expect((await screen.findByRole('alert')).textContent).toContain('Bookings and check-ins could not be loaded. Refresh to try again.');
    expect(screen.getByText(/ 1 checked in$/)).toBeDefined();
    expect((screen.getByRole('button', { name: 'River Lee is checked in' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('leaves listed rows and count unchanged for a walk-in when the follow-up reload fails, keeping the walk-in banner', async () => {
    rows = [booked(memberId, 'River Lee')];
    const user = userEvent.setup();
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByRole('button', { name: 'Check in River Lee' });
    expect(screen.getByText(/ 0 checked in$/)).toBeDefined();

    const picker = screen.getByRole('combobox', { name: 'Check in someone else' });
    await user.type(picker, 'Sam');
    await screen.findByRole('option', { name: 'Sam Ng' });
    client.roster.mockRejectedValueOnce(new Error('offline'));
    await user.click(screen.getByRole('option', { name: 'Sam Ng' }));

    expect((await screen.findByRole('alert')).textContent).toContain('Bookings and check-ins could not be loaded. Refresh to try again.');
    expect(screen.getByText('Sam Ng is checked in.')).toBeDefined();
    expect(listed()).toEqual([expect.stringContaining('River Lee')]);
    expect((screen.getByRole('button', { name: 'Check in River Lee' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText(/ 0 checked in$/)).toBeDefined();
  });
});

describe('one session list of bookings and check-ins', () => {
  /** A booked member, one booked and checked in, a waitlisted one, and a walk-in checked in without a booking. */
  function everyKind() {
    rows = [booked(memberId, 'River Lee'), { ...booked('both', 'Bo Both'), attendance: { id: 'visit-both', source: 'coach' } },
      waitlisted('w1', 'Ada One', 1), { memberId: walkInId, displayName: 'Sam Ng', booking: null, attendance: { id: 'visit-walk', source: 'coach' } }];
  }
  const row = (name: string) => within(screen.getByRole('list')).getAllByRole('listitem').find(item => item.querySelector('p')?.textContent === name)!;
  /** Cancelling drops the booking: a member who checked in stays as a walk-in, anyone else leaves the list. */
  function cancelling() {
    bookings.cancel.mockImplementation(async (id: string) => {
      const entry = rows.find(item => item.booking && 'booking-' + item.memberId === id)!;
      if (entry.attendance) entry.booking = null; else rows = rows.filter(item => item !== entry);
      return { id, status: 'cancelled' };
    });
  }
  it('shows each person once, with their booking state and check-in together and only their own actions', async () => {
    everyKind();
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    expect(listed()).toHaveLength(4);
    for (const name of ['River Lee', 'Bo Both', 'Ada One', 'Sam Ng']) expect(screen.getAllByText(name)).toHaveLength(1);
    expect(screen.getAllByRole('region', { name: 'Bookings and check-ins' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Refresh' })).toHaveLength(1);
    const names = (name: string) => within(row(name)).getAllByRole('button').map(button => button.getAttribute('aria-label'));
    expect(row('River Lee').textContent).toContain('Booked');
    expect(names('River Lee')).toEqual(['Check in River Lee', 'Cancel booking for River Lee']);
    expect(row('Bo Both').textContent).toContain('Booked');
    expect(names('Bo Both')).toEqual(['Bo Both is checked in', 'Undo check-in for Bo Both', 'Cancel booking for Bo Both']);
    expect(row('Ada One').textContent).toContain('Waitlisted · #1');
    expect(names('Ada One')).toEqual(['Check in Ada One', 'Cancel booking for Ada One']);
    expect(row('Sam Ng').textContent).toContain('Walk-in');
    expect(names('Sam Ng')).toEqual(['Sam Ng is checked in', 'Undo check-in for Sam Ng']);
  });
  it('cancels a booking after its confirmation, with the chosen notice, keeping a checked-in member as a walk-in', async () => {
    everyKind(); cancelling();
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Cancel booking for Bo Both' }));
    // The confirmation takes the list's place, so the session dialog never opens a second dialog.
    const form = await screen.findByRole('form', { name: 'Cancel this booking?' });
    expect(screen.queryByRole('region', { name: 'Bookings and check-ins' })).toBeNull();
    await user.click(within(form).getByRole('checkbox', { name: 'Email' }));
    await user.type(within(form).getByLabelText('Note for the email (optional)'), 'See you next week');
    await user.click(within(form).getByRole('button', { name: 'Cancel booking' }));
    expect(bookings.cancel).toHaveBeenCalledWith('booking-both', { channels: ['email'], note: 'See you next week' });
    expect((await screen.findByText('Booking cancelled.')).getAttribute('role')).toBe('status');
    await waitFor(() => expect(row('Bo Both').textContent).toContain('Walk-in'));
    expect(within(row('Bo Both')).queryByRole('button', { name: 'Cancel booking for Bo Both' })).toBeNull();
    expect(within(row('Bo Both')).getByRole('button', { name: 'Bo Both is checked in' })).toBeDefined();
    expect(document.activeElement?.textContent).toBe('Bookings and check-ins');
    // Without a check-in the row leaves; Keep booking leaves a booking alone and returns focus to its button.
    await user.click(screen.getByRole('button', { name: 'Cancel booking for River Lee' }));
    await user.click(within(await screen.findByRole('form', { name: 'Cancel this booking?' })).getByRole('button', { name: 'Keep booking' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Cancel booking for River Lee' }));
    await user.click(screen.getByRole('button', { name: 'Cancel booking for Ada One' }));
    await user.click(within(await screen.findByRole('form', { name: 'Cancel this booking?' })).getByRole('button', { name: 'Cancel booking' }));
    expect(bookings.cancel).toHaveBeenLastCalledWith('booking-w1', undefined);
    await waitFor(() => expect(screen.queryByText('Ada One')).toBeNull());
    expect(bookings.cancel).toHaveBeenCalledTimes(2);
  });
  it('steps back a page when cancelling the only booking of the last page, instead of showing the empty state', async () => {
    const first = Array.from({ length: 50 }, (_, index) => booked('p' + index, 'Person ' + index));
    const last = booked('last', 'Last One');
    let cancelled = false;
    client.roster.mockImplementation(async (_id: string, offset = 0) => {
      if (offset === 0) return { data: entries(first), pagination: { total: cancelled ? 50 : 51 }, counts: { booked: 0, waitlisted: 0, checkedIn: 0 } };
      if (cancelled) throw new Error('offline');
      return { data: entries([last]), pagination: { total: 51 }, counts: { booked: 0, waitlisted: 0, checkedIn: 0 } };
    });
    bookings.cancel.mockImplementation(async (id: string) => { cancelled = true; return { id, status: 'cancelled' }; });
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Person 0');
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel booking for Last One' }));
    await user.click(within(await screen.findByRole('form', { name: 'Cancel this booking?' })).getByRole('button', { name: 'Cancel booking' }));
    expect(await screen.findByText('Person 0')).toBeDefined();
    expect(screen.queryByText('No one is booked yet')).toBeNull();
  });
  it('steps back a page when undoing the only walk-in of the last page, instead of showing the empty state', async () => {
    const first = Array.from({ length: 50 }, (_, index) => booked('p' + index, 'Person ' + index));
    const walkIn: Row = { memberId: walkInId, displayName: 'Sam Ng', booking: null, attendance: { id: 'visit-' + walkInId, source: 'coach' } };
    let undone = false;
    client.roster.mockImplementation(async (_id: string, offset = 0) => {
      if (offset === 0) return { data: entries(first), pagination: { total: undone ? 50 : 51 }, counts: { booked: 0, waitlisted: 0, checkedIn: undone ? 0 : 1 } };
      if (undone) throw new Error('offline');
      return { data: entries([walkIn]), pagination: { total: 51 }, counts: { booked: 0, waitlisted: 0, checkedIn: 1 } };
    });
    client.undo.mockImplementation(async (id: string) => { undone = true; return { id, memberId: walkInId, source: 'coach' }; });
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Person 0');
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await user.click(await screen.findByRole('button', { name: 'Undo check-in for Sam Ng' }));
    await user.click(await screen.findByRole('button', { name: 'Undo check-in' }));
    expect(await screen.findByText('Person 0')).toBeDefined();
    expect(screen.queryByText('No one is booked yet')).toBeNull();
  });
  it('decides the step-back from a read that landed mid-cancel, and once the last unlisted booking goes', async () => {
    const first = Array.from({ length: 50 }, (_, index) => booked('p' + index, 'Person ' + index));
    const last = booked('last', 'Last One'), extra = booked('extra', 'Late Arrival');
    // 1. A quiet read adds a row while cancel is in flight: the page is not empty after cancel, so it stays on page 2.
    let resolveCancel!: (value: { id: string; status: string }) => void;
    let midRead = false;
    client.roster.mockImplementation(async (_id: string, offset = 0) => {
      if (offset === 0) return { data: entries(first), pagination: { total: 51 }, counts: { booked: 0, waitlisted: 0, checkedIn: 0 } };
      if (midRead) return { data: entries([last, extra]), pagination: { total: 52 }, counts: { booked: 0, waitlisted: 0, checkedIn: 0 } };
      return { data: entries([last]), pagination: { total: 51 }, counts: { booked: 0, waitlisted: 0, checkedIn: 0 } };
    });
    bookings.cancel.mockImplementationOnce(() => new Promise(resolve => { resolveCancel = resolve; }));
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Person 0');
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel booking for Last One' }));
    await user.click(within(await screen.findByRole('form', { name: 'Cancel this booking?' })).getByRole('button', { name: 'Cancel booking' }));
    midRead = true;
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(client.roster).toHaveBeenCalledWith(sessionId, 50));
    await waitFor(() => expect(client.roster.mock.calls.filter(([, o]) => o === 50)).toHaveLength(2));
    client.roster.mockRejectedValueOnce(new Error('offline'));
    resolveCancel({ id: 'booking-last', status: 'cancelled' });
    await waitFor(() => expect(screen.queryByText('Last One')).toBeNull());
    expect(screen.getByText('Late Arrival')).toBeDefined();
    expect(screen.queryByText('Person 0')).toBeNull();

    // 2. A quiet read leaves only the cancelled row while cancel is in flight: the page empties, so it steps back to page 1.
    cleanup();
    let page2Rows = [last, extra], cancelled = false;
    client.roster.mockImplementation(async (_id: string, offset = 0) => {
      if (offset === 0) return { data: entries(first), pagination: { total: cancelled ? 50 : 52 }, counts: { booked: 0, waitlisted: 0, checkedIn: 0 } };
      if (cancelled) throw new Error('offline');
      return { data: entries(page2Rows), pagination: { total: 50 + page2Rows.length }, counts: { booked: 0, waitlisted: 0, checkedIn: 0 } };
    });
    bookings.cancel.mockImplementationOnce(() => new Promise(resolve => { resolveCancel = resolve; }));
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Person 0');
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel booking for Last One' }));
    await user.click(within(await screen.findByRole('form', { name: 'Cancel this booking?' })).getByRole('button', { name: 'Cancel booking' }));
    page2Rows = [last];
    const beforeFocus = client.roster.mock.calls.length;
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(client.roster.mock.calls.length).toBe(beforeFocus + 1));
    cancelled = true;
    resolveCancel({ id: 'booking-last', status: 'cancelled' });
    expect(await screen.findByText('Person 0')).toBeDefined();
    expect(screen.queryByText('No one is booked yet')).toBeNull();

    // 3. The last page empties of listed rows, then of the only booking the eligible roster leaves out (which its total
    // never counted): the list steps back to page 1.
    cleanup();
    const gone = booked('gone', 'Cy Gone');
    cancelled = false;
    client.roster.mockImplementation(async (_id: string, offset = 0) => {
      if (offset === 0) return { data: entries(first), pagination: { total: cancelled ? 50 : 51 }, counts: { booked: 0, waitlisted: 0, checkedIn: 0 } };
      if (cancelled) throw new Error('offline');
      return { data: entries([last]), unlisted: entries([gone]), pagination: { total: 51 }, counts: { booked: 0, waitlisted: 0, checkedIn: 0 } };
    });
    bookings.cancel.mockImplementation(async () => ({ id: 'booking-any', status: 'cancelled' }));
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Person 0');
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await screen.findByText('Cy Gone');
    cancelled = true;
    await user.click(await screen.findByRole('button', { name: 'Cancel booking for Last One' }));
    await user.click(within(await screen.findByRole('form', { name: 'Cancel this booking?' })).getByRole('button', { name: 'Cancel booking' }));
    await waitFor(() => expect(screen.queryByText('Last One')).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Cancel booking for Cy Gone' }));
    await user.click(within(await screen.findByRole('form', { name: 'Cancel this booking?' })).getByRole('button', { name: 'Cancel booking' }));
    expect(await screen.findByText('Person 0')).toBeDefined();
    expect(screen.queryByText('No one is booked yet')).toBeNull();
  });
  it('keeps the eligible total when a booking that roster leaves out is cancelled', async () => {
    const first = Array.from({ length: 50 }, (_, index) => booked('p' + index, 'Person ' + index));
    const counts = { booked: 0, waitlisted: 0, checkedIn: 0 };
    let total = 50, resolveCancel!: (value: { id: string; status: string }) => void;
    client.roster.mockImplementation(async () => ({ data: entries(first), unlisted: entries([booked('gone', 'Cy Gone')]), pagination: { total }, counts }));
    bookings.cancel.mockImplementationOnce(() => new Promise(resolve => { resolveCancel = resolve; }));
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Cancel booking for Cy Gone' }));
    await user.click(within(await screen.findByRole('form', { name: 'Cancel this booking?' })).getByRole('button', { name: 'Cancel booking' }));
    // A quiet read mid-cancel finds a 51st eligible person: the second page must stay reachable if the next read fails.
    total = 51;
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(2));
    client.roster.mockRejectedValueOnce(new Error('offline'));
    await act(async () => resolveCancel({ id: 'booking-gone', status: 'cancelled' }));
    await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(3));
    expect(screen.getByRole('button', { name: 'Next page' })).toBeDefined();
  });
  it('holds the dialog and the row actions while a booking saves', async () => {
    everyKind();
    let finish!: (value: unknown) => void;
    bookings.book.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    bookings.members.mockResolvedValue([{ id: memberId, firstName: 'Kai', lastName: 'Fox' }]);
    const close = vi.fn(), user = userEvent.setup();
    render(<Dialog title="Session" closeLabel="Close session" onClose={close}><AttendanceRosterPanel sessionId={sessionId}/></Dialog>);
    await screen.findByText('River Lee');
    await user.type(screen.getByRole('combobox', { name: 'Member' }), 'Kai');
    await user.click(await screen.findByRole('option', { name: 'Kai Fox' }));
    const submit = screen.getAllByRole('button').find(button => button.closest('form')?.querySelector('h4') && (button as HTMLButtonElement).type === 'submit')!;
    await user.click(submit);
    await waitFor(() => expect((screen.getByRole('button', { name: 'Check in River Lee' }) as HTMLButtonElement).disabled).toBe(true));
    for (const name of ['Undo check-in for Bo Both', 'Cancel booking for River Lee']) expect((screen.getByRole('button', { name })as HTMLButtonElement).disabled).toBe(true);
    // The dialog ignores a close request while the booking is in flight: no close, and no discard prompt for the typed draft either.
    await user.click(screen.getByRole('button', { name: 'Close session' }));
    expect(close).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    finish({ id: 'new', status: 'booked', queueRank: null });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Check in River Lee' }) as HTMLButtonElement).disabled).toBe(false));
  });
  it('drops a cancelled booking at once, so a failed reload never offers it again', async () => {
    everyKind(); cancelling();
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Cancel booking for Ada One' }));
    client.roster.mockRejectedValueOnce(new Error('offline'));
    await user.click(within(await screen.findByRole('form', { name: 'Cancel this booking?' })).getByRole('button', { name: 'Cancel booking' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Bookings and check-ins could not be loaded.');
    expect(screen.queryByText('Ada One')).toBeNull();
    expect(screen.getByTestId('roster-counts').textContent).toBe('Booked 0 · 0 waitlisted · 2 checked in');
  });
  it('lists the bookings Cancelled members still hold, counted, with Cancel booking and no check-in', async () => {
    unlisted = [booked('gone', 'Cy Gone'), waitlisted('late', 'Di Late', 2)];
    bookings.cancel.mockImplementation(async (id: string) => { unlisted = unlisted.filter(row => 'booking-' + row.memberId !== id); return { id, status: 'cancelled' }; });
    client.roster.mockImplementation(async () => ({ ...page(), counts: { booked: 1, waitlisted: 1, checkedIn: 0 } }));
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Cy Gone');
    // After the eligible roster: booked, then the waitlist; each shown once, counted in the heading and the summary.
    expect(listed().map(text => text?.split(/Booked|Waitlisted/)[0])).toEqual(['River Lee', 'Cy Gone', 'Di Late']);
    expect(screen.getByTestId('roster-counts').textContent).toBe('Booked 2 · 2 waitlisted · 0 checked in');
    expect(screen.getByTestId('roster-counts').hasAttribute('aria-live')).toBe(false);
    for (const name of ['Cy Gone', 'Di Late']) {
      expect(row(name).textContent).toContain('Can’t check in: Cancelled or personal data erased');
      expect(within(row(name)).getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual([`Cancel booking for ${name}`]);
    }
    expect(row('Di Late').textContent).toContain('Waitlisted · #2');
    await user.click(screen.getByRole('button', { name: 'Cancel booking for Cy Gone' }));
    await user.click(within(await screen.findByRole('form', { name: 'Cancel this booking?' })).getByRole('button', { name: 'Cancel booking' }));
    expect(bookings.cancel).toHaveBeenCalledWith('booking-gone', undefined);
    await waitFor(() => expect(screen.queryByText('Cy Gone')).toBeNull());
    expect(screen.getByTestId('roster-counts').textContent).toBe('Booked 1 · 2 waitlisted · 0 checked in');
    // Only such bookings: the list shows them, not the empty state, and a role without bookings.manage sees no action.
    cleanup(); rows = []; withheld.add('bookings.manage');
    client.roster.mockImplementation(async () => page());
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('Di Late');
    expect(screen.queryByText('No one is booked yet')).toBeNull();
    expect(within(row('Di Late')).queryAllByRole('button')).toEqual([]);
  });
  it('drops the count of the state a cancelled booking was listed in, after a read moved it off the waitlist', async () => {
    rows = [waitlisted('w1', 'Ada One', 1)]; cancelling();
    const counted = () => ({ ...page(), counts: { booked: rows.filter(row => row.booking?.status === 'booked').length,
      waitlisted: rows.filter(row => row.booking?.status === 'waitlisted').length, checkedIn: 0 } });
    client.roster.mockImplementation(async () => counted());
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Cancel booking for Ada One' }));
    // A place opens while the confirmation is open: a quiet read lists the booking as booked.
    rows = [booked('w1', 'Ada One')];
    const before = client.roster.mock.calls.length;
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(client.roster.mock.calls.length).toBe(before + 1));
    await waitFor(() => expect(screen.getByTestId('roster-counts').textContent).toBe('Booked 1 · 0 waitlisted · 0 checked in'));
    client.roster.mockRejectedValueOnce(new Error('offline'));
    await user.click(within(screen.getByRole('form', { name: 'Cancel this booking?' })).getByRole('button', { name: 'Cancel booking' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Bookings and check-ins could not be loaded.');
    expect(screen.getByTestId('roster-counts').textContent).toBe('Booked 0 · 0 waitlisted · 0 checked in');
  });
  it('shows a refused cancellation in its confirmation, and above the list after Keep booking', async () => {
    everyKind();
    bookings.cancel.mockRejectedValueOnce(new ApiError(409, 'conflict'));
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await user.click(await screen.findByRole('button', { name: 'Cancel booking for River Lee' }));
    const form = await screen.findByRole('form', { name: 'Cancel this booking?' });
    await user.click(within(form).getByRole('button', { name: 'Cancel booking' }));
    expect((await within(form).findByRole('alert')).textContent).toContain('The booking window, cancellation cutoff or capacity may have changed.');
    await user.click(within(form).getByRole('button', { name: 'Keep booking' }));
    expect((await screen.findByRole('alert')).textContent).toContain('The booking window, cancellation cutoff or capacity may have changed.');
    expect(screen.getByText('River Lee')).toBeDefined();
    // Refresh clears it.
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
  it('books a member from the list, reports their waitlist place and starts again from the first page', async () => {
    total = 51;
    bookings.members.mockResolvedValue([{ id: 'cy', firstName: 'Cy', lastName: 'Three' }]);
    bookings.book.mockImplementation(async (input: { memberId: string }) => {
      rows.push(waitlisted(input.memberId, 'Cy Three', 2));
      return { id: 'booking-cy', memberId: input.memberId, sessionId, status: 'waitlisted', waitlistPosition: 2, queueRank: 2 };
    });
    const user = userEvent.setup(); render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(client.roster).toHaveBeenLastCalledWith(sessionId, 50));
    await user.type(screen.getByRole('combobox', { name: 'Member' }), 'Cy');
    await user.click(await screen.findByRole('option', { name: 'Cy Three' }));
    await user.click(screen.getByRole('button', { name: 'Book a place' }));
    expect(bookings.book).toHaveBeenCalledWith({ memberId: 'cy', sessionId, allowWaitlist: true });
    expect(await screen.findByText('Added to the waitlist at position 2.')).toBeDefined();
    await waitFor(() => expect(client.roster).toHaveBeenLastCalledWith(sessionId, 0));
    expect(await screen.findByText('Cy Three')).toBeDefined();
    expect(row('Cy Three').textContent).toContain('Waitlisted · #2');
  });
  it('shows a role without check-in permission each check-in state, but no check-in action', async () => {
    everyKind(); withheld.add('attendance.manage');
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    expect(screen.queryByRole('button', { name: /^Check in|is checked in$|^Undo/ })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Check in someone else' })).toBeNull();
    expect(row('River Lee').textContent).toContain('Not checked in');
    expect(row('Bo Both').textContent).toContain('Checked in');
    expect(row('Sam Ng').textContent).toContain('Checked in');
    expect(screen.getAllByRole('button', { name: /^Cancel booking for/ })).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Book a place' })).toBeDefined();
  });
  it('shows a role without booking permission no booking action', async () => {
    everyKind(); withheld.add('bookings.manage');
    render(<AttendanceRosterPanel sessionId={sessionId}/>);
    await screen.findByText('River Lee');
    expect(screen.queryByRole('button', { name: /^Cancel booking/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Book a place' })).toBeNull();
    expect(bookings.session).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Check in River Lee' })).toBeDefined();
  });
  it('reads again every 45 seconds and on focus while the tab is visible, coalescing a tab return, and never while hidden', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const view = render(<AttendanceRosterPanel sessionId={sessionId}/>);
      await screen.findByText('River Lee');
      expect(client.roster).toHaveBeenCalledTimes(1);
      act(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
      await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(2));
      await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
      await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(3));
      hidden.mockReturnValue(true);
      act(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
      await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
      expect(client.roster).toHaveBeenCalledTimes(3);
      hidden.mockReturnValue(false);
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await waitFor(() => expect(client.roster).toHaveBeenCalledTimes(4));
      // A quiet read keeps the rows and their actions on screen.
      expect(screen.queryByText('Loading bookings and check-ins…')).toBeNull();
      view.unmount();
      act(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
      await act(async () => { await vi.advanceTimersByTimeAsync(45_000); });
      expect(client.roster).toHaveBeenCalledTimes(4);
    } finally { vi.useRealTimers(); }
  });
});
