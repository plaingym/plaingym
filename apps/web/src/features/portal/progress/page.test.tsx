// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { answer, portalTestCache, storedFor, stubHouseholdLists } from '../household/test-cache.test-helper.js';
import type { PortalClient } from '../schedule/client.js';
import { PortalProgressPage } from './page.js';

vi.mock('../../../app/context.js', () => ({ useBootstrap: () => ({ data: { gym: { id: 'gym', timezone: 'UTC' }, session: { userId: 'user' } } }) }));
const parent = '00000000-0000-7000-8000-000000000001', child = '00000000-0000-7000-8000-000000000002';
const program = '00000000-0000-7000-8000-000000000003', first = '00000000-0000-7000-8000-000000000004', second = '00000000-0000-7000-8000-000000000005';
const progress = {
  history: [{ id: 'h1', memberId: child, programId: program, rankId: first, rankSystemId: program, subRank: 1, promotedAt: '2026-10-01T00:00:00.000Z', certificateNumber: null }],
  programs: [{ id: program, name: 'Grappling', current: { rankId: first, subRank: 1 }, next: { rankId: second, subRank: 0 } }],
  ranks: [{ id: first, name: 'First', color: '#ffffff', subRanks: [{ id: 'one', name: 'One stripe' }] }, { id: second, name: 'Second', color: '#0000ff', subRanks: [] }],
  criteria: [{ programId: program, rankId: second, criterionId: 'classes-since-promotion', labelKey: 'ranks/ranks:classes', current: 1, required: 2, eligible: false }],
  hasRankedPrograms: true,
  activity: { from: '2025-10-30', to: '2026-10-29', days: [{ date: '2026-10-11', count: 1 }, { date: '2026-10-28', count: 2 }], total: 3, thisWeek: 2, streakWeeks: 1 },
};
const emptyYear = { from: '2025-10-30', to: '2026-10-29', days: [], total: 0, thisWeek: 0, streakWeeks: 0 };
/** A member with no ranked program or promotion, in a gym that has ranks or has none. */
const nothing = (hasRankedPrograms: boolean) => ({ history: [], programs: [], ranks: [], criteria: [], hasRankedPrograms, activity: emptyYear });
const awaiting = 'Attendance history. Rank progress will show here after training in a program that has ranks.';
const visitsHelp = 'Visits show here after a check-in.';
const rankHelp = 'Visits show here after a check-in, along with rank progress in any program that has ranks.';
/** The first visit has no class (open training); the others are classes. */
const visit = (n: number) => ({ id: 'v' + n, memberId: child, sessionId: n === 1 ? null : 's' + n, programId: program, programName: 'Grappling', occurredAt: `2026-10-${10 + n}T18:00:00.000Z`, source: 'kiosk' });
const client = { context: vi.fn(), members: vi.fn(), progress: vi.fn(), attendance: vi.fn() };
beforeEach(() => {
  for (const mock of Object.values(client)) mock.mockReset();
  client.context.mockResolvedValue(answer({ role: 'payer', householdId: parent, memberId: parent }));
  client.members.mockResolvedValue(answer([{ id: parent, name: 'Pat Parent' }, { id: child, name: 'Casey Parent' }]));
  client.progress.mockImplementation(async (memberId: string) => answer(memberId === child ? progress : nothing(true)));
  client.attendance.mockImplementation(async (memberId: string, offset: number) => memberId !== child ? { data: [], pagination: { limit: 20, offset, total: 0 }, householdId: 'household' }
    : { data: [visit(offset + 1)], pagination: { limit: 1, offset, total: 2 }, householdId: 'household' });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const page = () => render(<QueryClientProvider client={portalTestCache('gym', 'user', 'household', { defaultOptions: { queries: { retry: false } } })}>
  <PortalProgressPage client={client as unknown as PortalClient} /></QueryClientProvider>);

describe('portal progress', () => {
  it('groups the attendance total without changing pagination offsets', async () => {
    client.attendance.mockResolvedValue({ data: [visit(1)], pagination: { limit: 20, offset: 0, total: 1200 }, householdId: 'household' });
    page();
    expect(await screen.findByText('Visits: 1,200')).toBeDefined();
  });
  it('renders the class name returned with a session attendance', async () => {
    client.attendance.mockResolvedValue({ data: [{ ...visit(1), sessionId: first, sessionName: 'Evening fundamentals' }], pagination: { limit: 20, offset: 0, total: 1 }, householdId: 'household' });
    page(); expect(await screen.findByText('Evening fundamentals · Grappling')).toBeDefined();
  });
  it("a parent sees a child's rank, next step, criterion bars and attendance", async () => {
    const user = userEvent.setup(); page();
    await screen.findByText('No attendance recorded yet');
    await user.selectOptions(screen.getByLabelText('Progress for'), child);
    await screen.findByText('Current: First, One stripe');
    expect(screen.getByText('Next: Second')).toBeDefined();
    expect(screen.getByRole('progressbar', { name: 'Classes since promotion Grappling' }).getAttribute('value')).toBe('1');
    expect(screen.getByText('Grappling · First, One stripe')).toBeDefined();
    await screen.findByText('Open training · Grappling');
    expect(screen.getByText('Visits: 2')).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Show more' }));
    await screen.findByText('Class · Grappling');
    expect(client.attendance).toHaveBeenLastCalledWith(child, 1, 'household');
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });
  it("draws the chosen member's year of visits from the progress answer, and none for a member who never visited", async () => {
    const user = userEvent.setup(); page();
    await screen.findByText('No attendance recorded yet');
    expect(screen.queryByRole('grid')).toBeNull();
    await user.selectOptions(screen.getByLabelText('Progress for'), child);
    const grid = await screen.findByRole('grid', { name: 'Visits by day' });
    expect(within(grid).getByRole('gridcell', { name: 'Wednesday, October 28, 2026: 2 visits' })).toBeDefined();
    expect(screen.getByText('This week').parentElement!.textContent).toContain('2 visits');
    expect(screen.getByText('Last 12 months').parentElement!.textContent).toContain('3 visits');
  });
  it('shows an empty year to a member whose visits are all older', async () => {
    client.progress.mockResolvedValue(answer(nothing(false)));
    client.attendance.mockResolvedValue({ data: [visit(1)], pagination: { limit: 20, offset: 0, total: 1 }, householdId: 'household' });
    page();
    await screen.findByRole('grid', { name: 'Visits by day' });
    expect(screen.getByText('No visits in the last 12 months.')).toBeDefined();
    expect(screen.getByText('No streak yet')).toBeDefined();
  });
  it('names a visit without a class by where it came from', async () => {
    const rows = [
      { ...visit(1), id: 'imported-program', source: 'import' },
      { ...visit(1), id: 'imported', source: 'import', programId: null, programName: null },
      { ...visit(1), id: 'kiosk', programId: null, programName: null },
      { ...visit(1), id: 'coach', source: 'coach' },
      { ...visit(2), id: 'class' },
      { ...visit(3), id: 'imported-class', source: 'import', sessionName: 'Evening fundamentals' },
    ];
    client.attendance.mockResolvedValue({ data: rows, pagination: { limit: 20, offset: 0, total: rows.length }, householdId: 'household' });
    const user = userEvent.setup(); page();
    await user.selectOptions(await screen.findByLabelText('Progress for'), child);
    await screen.findByText('Current: First, One stripe');
    const list = (await screen.findByText('Visits: 6')).nextElementSibling!;
    expect([...list.querySelectorAll('li > span:first-child')].map(item => item.textContent)).toEqual([
      'Imported visit · Grappling', 'Imported visit', 'Open training', 'Open training · Grappling', 'Class · Grappling', 'Evening fundamentals · Grappling',
    ]);
  });
  it('names the program of a visit the progress answer has no program for', async () => {
    const outside = { programId: second, programName: 'Conditioning' };
    const rows = [{ ...visit(1), ...outside, id: 'open' }, { ...visit(1), ...outside, id: 'imported', source: 'import' },
      { ...visit(2), ...outside, id: 'class' }, { ...visit(3), ...outside, id: 'named', sessionName: 'Evening circuit' }];
    client.progress.mockResolvedValue(answer(progress));
    client.attendance.mockResolvedValue({ data: rows, pagination: { limit: 20, offset: 0, total: rows.length }, householdId: 'household' });
    page();
    await screen.findByText('Current: First, One stripe');
    const list = (await screen.findByText('Visits: 4')).nextElementSibling!;
    expect([...list.querySelectorAll('li > span:first-child')].map(item => item.textContent)).toEqual([
      'Open training · Conditioning', 'Imported visit · Conditioning', 'Class · Conditioning', 'Evening circuit · Conditioning']);
  });
  const oneVisit = () => client.attendance.mockResolvedValue({ data: [{ ...visit(1), sessionId: first, sessionName: 'Evening conditioning', programId: null, programName: null }],
    pagination: { limit: 20, offset: 0, total: 1 }, householdId: 'household' });
  it('shows a member of a gym without ranks their attendance alone, with no word of ranks', async () => {
    client.progress.mockResolvedValue(answer(nothing(false)));
    oneVisit(); page();
    await screen.findByText('Evening conditioning');
    await screen.findByText('Attendance history.');
    expect(screen.getByText('Visits: 1')).toBeDefined();
    expect(screen.getAllByRole('heading', { level: 2 }).map(item => item.textContent)).toEqual(['Attendance']);
    expect(screen.queryByText(/rank/i)).toBeNull();
  });
  it('explains an empty attendance history in a gym without ranks without mentioning them', async () => {
    client.progress.mockResolvedValue(answer(nothing(false)));
    page();
    await screen.findByText('Attendance history.');
    expect(await screen.findByText(visitsHelp)).toBeDefined();
    expect(screen.queryByText(/rank/i)).toBeNull();
  });
  it('tells a member with visits but no ranked program that rank progress will show, in a gym with ranks', async () => {
    oneVisit(); page();
    await screen.findByText('Evening conditioning');
    expect(await screen.findByText(awaiting)).toBeDefined();
    expect(screen.getAllByRole('heading', { level: 2 }).map(item => item.textContent)).toEqual(['Attendance']);
  });
  it('says it once to a member with no visits and no ranked program, in a gym with ranks', async () => {
    page();
    await screen.findByText('No attendance recorded yet');
    expect(await screen.findByText(awaiting)).toBeDefined();
    expect(screen.getByText(visitsHelp)).toBeDefined();
    expect(screen.queryByText(rankHelp)).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Ranks' })).toBeNull();
  });
  it('keeps the attendance help of a ranked member with no visits in a gym with ranks', async () => {
    client.progress.mockResolvedValue(answer(progress));
    page();
    expect(await screen.findByText(rankHelp)).toBeDefined();
    expect(screen.getByText('Ranks, progress toward the next rank and attendance history.')).toBeDefined();
  });
  it('promises no further rank progress to a promoted member once the gym has no ranked program', async () => {
    client.progress.mockResolvedValue(answer({ ...progress, programs: [], criteria: [], hasRankedPrograms: false }));
    page();
    await screen.findByText('Program · First, One stripe');
    expect(await screen.findByText(visitsHelp)).toBeDefined();
    expect(screen.queryByText(rankHelp)).toBeNull();
  });
  it('keeps a promotion history the server sends without any program', async () => {
    client.progress.mockResolvedValue(answer({ ...progress, programs: [], criteria: [] }));
    page();
    await screen.findByText('Program · First, One stripe');
    expect(screen.getByRole('heading', { name: 'Promotion history' })).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'Ranks' })).toBeNull();
    expect(screen.queryByText('Attendance history.')).toBeNull();
  });
  it('shows a promotion certificate number only on the promotion that has one', async () => {
    const numbered = { ...progress.history[0], id: 'h2', subRank: 0, certificateNumber: 'REG-2026-0412' };
    client.progress.mockResolvedValue(answer({ ...progress, history: [progress.history[0], numbered] }));
    page();
    await screen.findByText('Certificate no. REG-2026-0412');
    expect(screen.getAllByText(/Certificate no\./)).toHaveLength(1);
  });
  it('shows the current rank the server chose, even when a same-time promotion is listed first', async () => {
    const tied = { ...progress.history[0], id: 'h2', subRank: 0 };
    client.progress.mockResolvedValue(answer({ ...progress, history: [tied, ...progress.history] }));
    page();
    await screen.findByText('Current: First, One stripe');
    expect(screen.queryByText('Current: First')).toBeNull();
  });
  it('explains a program without a current rank', async () => {
    client.progress.mockResolvedValue(answer({ ...progress, programs: [{ ...progress.programs[0], current: null }] }));
    page();
    await screen.findByText('No rank yet in this program.');
    expect(screen.getByText('Next: Second')).toBeDefined();
  });
  it('shows a program with no rank yet after ranked ones; without criteria, the coach decides its first rank too', async () => {
    const unranked = { id: 'p2', name: 'Striking', current: null, next: { rankId: 'r2', subRank: 0 } };
    client.progress.mockResolvedValue(answer({ ...progress, programs: [...progress.programs, unranked], criteria: [] }));
    page();
    await screen.findByText('No rank yet in this program.');
    expect(screen.getAllByRole('heading', { level: 3 }).map(item => item.textContent)).toEqual(['Grappling', 'Striking']);
    expect(screen.getAllByText('Your coach decides when you are ready.')).toHaveLength(2);
  });
  it("shows a first rank's criteria bars and marks them met for a program with no rank yet", async () => {
    const unranked = { id: 'p2', name: 'Striking', current: null, next: { rankId: second, subRank: 0 } };
    client.progress.mockResolvedValue(answer({ ...progress, programs: [unranked],
      criteria: [{ ...progress.criteria[0]!, programId: 'p2', current: 2, eligible: true }] }));
    page();
    await screen.findByText('No rank yet in this program.');
    expect(screen.getByText('Requirements met')).toBeDefined();
    expect(screen.getByText('2 / 2')).toBeDefined();
    expect(screen.queryByText('Your coach decides when you are ready.')).toBeNull();
  });
  it('marks the top rank', async () => {
    client.progress.mockResolvedValue(answer({ ...progress, programs: [{ ...progress.programs[0], next: null }], criteria: [] }));
    page();
    await screen.findByText('No further rank in this program.');
  });
  it('marks met requirements while the coach still decides', async () => {
    client.progress.mockResolvedValue(answer({ ...progress, criteria: [{ ...progress.criteria[0], current: 2, eligible: true }] }));
    page();
    await screen.findByText('Requirements met');
  });
  it('never shows progress or visits answered for another household than the open one, and reads the household lists again', async () => {
    const reads = stubHouseholdLists(), cache = portalTestCache('gym', 'user', 'household', { defaultOptions: { queries: { retry: false } } });
    client.progress.mockResolvedValue(answer(progress, 'other'));
    client.attendance.mockResolvedValue({ data: [visit(1)], pagination: { limit: 1, offset: 0, total: 1 }, householdId: 'other' });
    render(<QueryClientProvider client={cache}><PortalProgressPage client={client as unknown as PortalClient} /></QueryClientProvider>);
    await waitFor(() => expect(screen.getAllByText("We couldn't load progress. Please try again.")).toHaveLength(2));
    await waitFor(() => expect(reads()).toBeGreaterThan(0));
    expect(screen.queryByText('Grappling')).toBeNull();
    expect(storedFor(cache, 'gym', 'user', 'household')).toEqual(['act-for', 'context']);
  });
  /** The child's page, with its progress and first visit read, and its cache. */
  const childPage = async () => {
    const cache = portalTestCache('gym', 'user', 'household', { defaultOptions: { queries: { retry: false } } }), user = userEvent.setup();
    render(<QueryClientProvider client={cache}><PortalProgressPage client={client as unknown as PortalClient} /></QueryClientProvider>);
    await user.selectOptions(await screen.findByLabelText('Progress for'), child);
    await screen.findByText('Current: First, One stripe');
    await screen.findByText('Open training · Grappling');
    return { cache, user };
  };
  const loadError = "We couldn't load progress. Please try again.";
  it('keeps the ranks and visits on screen when their reads fail while held', async () => {
    const { cache } = await childPage();
    client.progress.mockRejectedValue(new Error('Offline'));
    client.attendance.mockRejectedValue(new Error('Offline'));
    await act(() => cache.invalidateQueries({ predicate: query => ['progress', 'attendance'].includes(String(query.queryKey[5])) }));
    const failed = cache.getQueryCache().findAll().filter(query => query.state.status === 'error' && query.state.data !== undefined);
    expect(failed.map(query => query.queryKey[5]).sort()).toEqual(['attendance', 'progress']);
    // The cache tells the page on a later timer.
    await act(() => new Promise<void>(resolve => setTimeout(resolve, 10)));
    expect(screen.getByText('Current: First, One stripe')).toBeDefined();
    expect(screen.getByText('Open training · Grappling')).toBeDefined();
    expect(screen.queryByText(loadError)).toBeNull();
    expect(screen.getByRole('button', { name: 'Show more' })).toBeDefined();
  });
  it('keeps the visits shown when asking for more fails, and says so with a retry', async () => {
    const { user } = await childPage();
    client.attendance.mockRejectedValueOnce(new Error('Offline'));
    await user.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText(loadError)).toBeDefined();
    expect(screen.getByText('Open training · Grappling')).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Class · Grappling');
    expect(screen.queryByText(loadError)).toBeNull();
    expect(client.attendance).toHaveBeenLastCalledWith(child, 1, 'household');
  });
});
