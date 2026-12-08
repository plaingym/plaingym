// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RoundTimer, TimerPresetGroup } from '@plaingym/shared/contracts';
import { TimersSettings } from './settings.js';
import { formatClock, formatMinutes, parseClock, sampleClock } from './clock.js';

const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), DELETE: vi.fn() }));
vi.mock('../../lib/api.js', async (original) => ({ ...await original<typeof import('../../lib/api.js')>(), api: client }));
const demo = vi.hoisted(() => ({ mode: undefined as 'sandbox' | 'showcase' | undefined, status: 'ready' as 'pending' | 'error' | 'ready' }));
vi.mock('../demo/notice.js', async (original) => ({ ...await original<typeof import('../demo/notice.js')>(), useDemoMode: () => demo.mode,
  useDemoDiscoveryStatus: () => demo.status }));

const key = 'k'.repeat(22), start = Date.parse('2026-12-02T18:00:00Z');
const reply = (status: number, data?: unknown) => ({ response: { ok: status < 300, status, headers: new Headers() }, data, error: status >= 300 ? data : undefined });
const idle = { status: 'idle', startedAt: null, elapsedMs: 0, revision: 1 } as const;
const timer = (changes: Partial<RoundTimer> = {}): RoundTimer => ({ id: '0198a2b1-0000-7000-8000-000000000001', name: 'Interval rounds', rounds: 5, roundSeconds: 300,
  restSeconds: 60, prepSeconds: 10, warningSeconds: 30, publicKey: key, run: idle, revision: 1, createdAt: '2026-12-02T17:00:00.000Z', ...changes });
let server: RoundTimer[];
const presets: TimerPresetGroup[] = [
  { packId: 'second', packName: 'Zeta classes', applied: true, presets: [
    { id: 'tabata', name: 'Tabata', rounds: 8, roundSeconds: 20, restSeconds: 10, prepSeconds: 10, warningSeconds: 0 },
    { id: 'long', name: 'Long block', rounds: 1, roundSeconds: 1200, restSeconds: 0, prepSeconds: 10, warningSeconds: 60 }] },
  { packId: 'first', packName: 'Alpha classes', applied: false, presets: [
    { id: 'tabata', name: 'Rounds', rounds: 5, roundSeconds: 180, restSeconds: 60, prepSeconds: 0, warningSeconds: 10 }] },
];
/** The timer list as the server sends it, with its time `ahead` ms past this browser's clock. */
const listed = (data: RoundTimer[], ahead = 0) => ({ data, serverTime: new Date(Date.now() + ahead).toISOString() });
const reads = async (path: string) => reply(200, path === '/api/timer-presets' ? { data: presets } : listed(server));
const clock = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const showcase = { error: { code: 'forbidden', details: { reason: ['demo_showcase_read_only'] } } };
/**
 * What a click's request leads to is rendered in a later task, which may come after the click returns: wait for it with
 * `findBy*` or `waitFor`. Their polling interval is faked, so they see only a change to the page; time passes by `clock`.
 */
function setup() { return userEvent.setup({ delay: null }); }
/** For a request whose answer should change nothing: a real moment in which a change would have been rendered. */
const settle = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 10); }));
async function show() {
  render(<TimersSettings />);
  await clock(0);
}
beforeEach(() => {
  // setTimeout stays real: Testing Library's own waits after each user event use it.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(start);
  server = [timer()];
  demo.mode = undefined;
  demo.status = 'ready';
  for (const mock of Object.values(client)) mock.mockReset();
  client.GET.mockImplementation(reads);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('clock text', () => {
  it('formats and reads minutes and seconds', () => {
    expect([formatClock(300), formatClock(1750), formatClock(3725), formatClock(0)]).toEqual(['5:00', '29:10', '1:02:05', '0:00']);
    expect([parseClock('5:00'), parseClock(' 12:30 '), parseClock('5'), parseClock('5:7'), parseClock('x'), parseClock('1:60')]).toEqual([300, 750, 300, null, null, null]);
    expect([formatMinutes(3600), parseClock(formatMinutes(3600)), formatMinutes(65)]).toEqual(['60:00', 3600, '1:05']);
  });
  it('corrects the clock by the quickest of the last ten reads', () => {
    const at = (ms: number) => new Date(ms).toISOString();
    // A 200 ms read whose server time sits at its middle: the server is 1.5 s ahead.
    let state = sampleClock([], at(11_600), 10_000, 10_200);
    expect(state.offset).toBe(1_500);
    // A slow read with a different estimate is kept but doesn't move the correction.
    state = sampleClock(state.samples, at(13_000), 10_000, 12_000);
    expect(state.offset).toBe(1_500);
    expect(state.samples).toEqual([{ offset: 1_500, trip: 200 }, { offset: 2_000, trip: 2_000 }]);
    // Ten later reads push the quick one out.
    for (let index = 0; index < 10; index++) state = sampleClock(state.samples, at(20_400), 20_000, 20_400);
    expect(state.offset).toBe(200);
    expect(state.samples).toHaveLength(10);
  });
});

describe('the timers list', () => {
  it('shows each timer with its total length, public link and QR code', async () => {
    await show();
    const card = screen.getByRole('region', { name: 'Interval rounds' });
    expect(within(card).getByText('5 rounds of 5:00, 1:00 rest between')).toBeDefined();
    expect(within(card).getByText('Total length 29:10')).toBeDefined();
    expect(within(card).getByText(window.location.origin + '/timer/' + key)).toBeDefined();
    expect((within(card).getByAltText('QR code of the public link for Interval rounds') as HTMLImageElement).src.startsWith('data:image/svg+xml')).toBe(true);
    expect(within(card).getByText('Ready')).toBeDefined();
    expect(within(card).getByRole('link', { name: 'Open timer' }).getAttribute('href')).toBe(window.location.origin + '/timer/' + key);
  });
  it.each(['showcase', 'sandbox'] as const)('offers a timer\'s QR code in a demo only on a private copy; the link stays (%s)', async (mode) => {
    demo.mode = mode;
    await show();
    expect(screen.getByText(window.location.origin + '/timer/' + key)).toBeDefined();
    expect(screen.getByRole('link', { name: 'Open timer' })).toBeDefined();
    expect(screen.queryAllByRole('img')).toHaveLength(mode === 'sandbox' ? 1 : 0);
  });
  it.each(['pending', 'error'] as const)('offers no QR code while demo discovery is %s; the link stays', async (status) => {
    demo.status = status;
    await show();
    expect(screen.getByText(window.location.origin + '/timer/' + key)).toBeDefined();
    expect(screen.queryByRole('img')).toBeNull();
  });
  it('says so when there are none, and when they cannot be loaded', async () => {
    server = [];
    await show();
    expect(screen.getByText(/No timers yet/)).toBeDefined();
    cleanup();
    client.GET.mockRejectedValue(new Error('private details'));
    await show();
    expect(screen.getByRole('alert').textContent).toContain('could not be loaded');
    expect(document.body.textContent).not.toContain('private details');
  });
  it('waits as long as a refused read says, without showing a failure', async () => {
    const refused = { ...reply(429, { error: { code: 'rate_limited' } }), response: { ok: false, status: 429, headers: new Headers({ 'Retry-After': '5' }) } };
    client.GET.mockResolvedValueOnce(refused);
    await show();
    expect(screen.queryByRole('alert')).toBeNull();
    await clock(4_000);
    expect(client.GET).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    await clock(1_000);
    expect(client.GET).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('region', { name: 'Interval rounds' })).toBeDefined();
    // A later refusal keeps the timers on screen and says nothing either.
    client.GET.mockResolvedValueOnce(refused);
    await clock(1_000);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('region', { name: 'Interval rounds' })).toBeDefined();
  });
  describe('a conflict while a refused read has to wait', () => {
    const conflict = reply(409, { error: { code: 'conflict' } });
    /** Shows the timers, then has the next read refused for a minute. */
    async function waiting() {
      const user = setup(); await show();
      client.GET.mockResolvedValueOnce({ ...reply(429, { error: { code: 'rate_limited' } }),
        response: { ok: false, status: 429, headers: new Headers({ 'Retry-After': '60' }) } });
      await clock(1_000);
      for (const method of [client.POST, client.PUT, client.DELETE]) method.mockResolvedValue(conflict);
      return { user, reads: client.GET.mock.calls.length };
    }
    const button = (name: string) => screen.getByRole('button', { name });
    const inDialog = (name: string) => within(screen.getByRole('dialog')).getByRole('button', { name });
    it.each<[string, (user: ReturnType<typeof setup>) => Promise<void>]>([
      ['a run action', async (user) => { await user.click(button('Start')); }],
      ['a delete', async (user) => { await user.click(button('Delete')); await user.click(inDialog('Delete timer')); }],
      ['a new public address', async (user) => { await user.click(button('New public address')); await user.click(inDialog('Make a new link')); }],
      ['a save', async (user) => { await user.click(button('Edit')); await user.click(inDialog('Save')); }],
    ])('does not say the timer was reloaded after %s, and reads only once the wait ends', async (_name, act) => {
      const { user, reads: before } = await waiting();
      await act(user);
      await screen.findByText(/changed somewhere else, and what you see may be out of date/);
      expect(screen.queryByText(/reloaded/)).toBeNull();
      await clock(58_000);
      expect(client.GET).toHaveBeenCalledTimes(before);
      await clock(2_000);
      expect(client.GET.mock.calls.length).toBeGreaterThan(before);
      expect(await screen.findByText(/has been reloaded/)).toBeDefined();
      expect(screen.queryByText(/may be out of date/)).toBeNull();
    });
    it('says the timer was reloaded again once reads are answered', async () => {
      const { user } = await waiting();
      await user.click(button('Start'));
      await screen.findByText(/may be out of date/);
      await clock(60_000);
      await user.click(button('Start'));
      expect(await screen.findByText(/has been reloaded/)).toBeDefined();
      expect(screen.queryByText(/may be out of date/)).toBeNull();
    });
  });
  it.each([['a run action', 'Start'], ['a save', 'Save']])('tells of a conflict after %s once its own read answers, not an earlier one\'s', async (_name, press) => {
    const user = setup(); await show();
    if (press === 'Save') await user.click(screen.getByRole('button', { name: 'Edit' }));
    for (const method of [client.POST, client.PUT]) method.mockResolvedValue(reply(409, { error: { code: 'conflict' } }));
    const answers: ((status: number) => void)[] = [];
    client.GET.mockImplementation(() => new Promise((resolve) => { answers.push((status) => resolve(reply(status, listed(server)))); }));
    const again = async () => { await user.click(screen.getByRole('button', { name: press })); await settle(); };
    await again();
    expect(answers).toHaveLength(1);
    expect(screen.queryByText(/changed somewhere else/)).toBeNull();
    // The second press conflicts too, then the first one's read fails and the second one's is answered.
    await again();
    await act(async () => { answers[0]!(500); });
    await settle();
    expect(answers).toHaveLength(2);
    expect(screen.queryByText(/changed somewhere else/)).toBeNull();
    await act(async () => { answers[1]!(200); });
    expect(await screen.findByText(/changed somewhere else.*has been reloaded/)).toBeDefined();
    expect(screen.queryByText(/what you see may be out of date/)).toBeNull();
  });
  it.each([['a run action', 'Start'], ['a save', 'Save']])('drops "out of date" after %s once a later read works', async (_name, press) => {
    const user = setup(); await show();
    if (press === 'Save') await user.click(screen.getByRole('button', { name: 'Edit' }));
    for (const method of [client.POST, client.PUT]) method.mockResolvedValue(reply(409, { error: { code: 'conflict' } }));
    client.GET.mockResolvedValue(reply(500));
    await user.click(screen.getByRole('button', { name: press }));
    await screen.findByText(/changed somewhere else, and what you see may be out of date/);
    client.GET.mockImplementation(reads);
    await clock(1_000);
    expect(await screen.findByText(/changed somewhere else.*has been reloaded/)).toBeDefined();
    expect(screen.queryByText(/out of date/)).toBeNull();
  });
  it.each<[string, string, string, () => HTMLElement]>([
    ['a delete', 'Delete', 'Delete timer', () => screen.getByRole('button', { name: 'Edit' })],
    ['a save', 'Edit', 'Save', () => within(screen.getByRole('dialog')).getByLabelText('Name')],
  ])('leaves focus where the person moved it when a later read changes the message of %s', async (_name, open, press, elsewhere) => {
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: open }));
    for (const method of [client.PUT, client.DELETE]) method.mockResolvedValue(reply(409, { error: { code: 'conflict' } }));
    client.GET.mockResolvedValue(reply(500));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: press }));
    await screen.findByText(/changed somewhere else, and what you see may be out of date/);
    const target = elsewhere();
    act(() => { target.focus(); });
    client.GET.mockImplementation(reads);
    await clock(1_000);
    expect(await screen.findByText(/changed somewhere else.*has been reloaded/)).toBeDefined();
    expect(document.activeElement).toBe(target);
  });
  it('turns the add button off at 50 timers', async () => {
    server = Array.from({ length: 50 }, (_, index) => timer({ id: `0198a2b1-0000-7000-8000-${String(index).padStart(12, '0')}`, name: `Timer ${index}`, publicKey: String(index).padStart(22, 'k') }));
    await show();
    expect((screen.getByRole('button', { name: 'Add timer' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('creating and editing', () => {
  it('creates a timer from minutes and seconds', async () => {
    server = [];
    const created = timer({ id: '0198a2b1-0000-7000-8000-0000000000aa' });
    client.POST.mockResolvedValue(reply(201, { data: created }));
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Add timer' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Interval rounds');
    await user.type(within(dialog).getByLabelText('Rounds'), '5');
    await user.type(within(dialog).getByLabelText('Round length'), '5:00');
    await user.clear(within(dialog).getByLabelText('Rest between rounds')); await user.type(within(dialog).getByLabelText('Rest between rounds'), '1:00');
    await user.clear(within(dialog).getByLabelText('Get-ready countdown (seconds)')); await user.type(within(dialog).getByLabelText('Get-ready countdown (seconds)'), '10');
    await user.clear(within(dialog).getByLabelText(/^Warning before/)); await user.type(within(dialog).getByLabelText(/^Warning before/), '30');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(client.POST).toHaveBeenCalledWith('/api/timers', { body: { name: 'Interval rounds', rounds: 5, roundSeconds: 300, restSeconds: 60, prepSeconds: 10, warningSeconds: 30 } });
    expect(await screen.findByText('Saved Interval rounds.')).toBeDefined();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Total length 29:10')).toBeDefined();
  });
  it('names the fields that do not read, and sends nothing', async () => {
    server = [];
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Add timer' }));
    const dialog = screen.getByRole('dialog');
    await user.type(within(dialog).getByLabelText('Rounds'), '5');
    await user.type(within(dialog).getByLabelText('Round length'), '5:00');
    await user.type(within(dialog).getByLabelText('Name'), 'Open mat');
    await user.clear(within(dialog).getByLabelText(/^Warning before/)); await user.type(within(dialog).getByLabelText(/^Warning before/), '70');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(within(dialog).getByText('Enter 0 to 60 seconds, shorter than the round.')).toBeDefined();
    expect(client.POST).not.toHaveBeenCalled();
  });
  it('saves an edit with the timer revision and says it resets the run', async () => {
    client.PUT.mockResolvedValue(reply(200, { data: timer({ name: 'Open mat', revision: 2, run: { ...idle, revision: 2 } }) }));
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/back to ready/)).toBeDefined();
    await user.clear(within(dialog).getByLabelText('Name')); await user.type(within(dialog).getByLabelText('Name'), 'Open mat');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(client.PUT).toHaveBeenCalledWith('/api/timers/{id}', { params: { path: { id: server[0]!.id } },
      body: { name: 'Open mat', rounds: 5, roundSeconds: 300, restSeconds: 60, prepSeconds: 10, warningSeconds: 30, revision: 1 } });
    expect(await screen.findByRole('region', { name: 'Open mat' })).toBeDefined();
  });
  it('saves a 60-minute round without retyping it, from fields a phone can type a colon into', async () => {
    server = [timer({ roundSeconds: 3600 })];
    client.PUT.mockResolvedValue(reply(200, { data: timer({ roundSeconds: 3600, revision: 2 }) }));
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    const dialog = screen.getByRole('dialog'), round = within(dialog).getByLabelText('Round length') as HTMLInputElement;
    expect(round.value).toBe('60:00');
    expect([round.inputMode, (within(dialog).getByLabelText('Rest between rounds') as HTMLInputElement).inputMode]).toEqual(['text', 'text']);
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(client.PUT.mock.calls[0]![1]).toMatchObject({ body: { roundSeconds: 3600 } });
  });
  it('closes an untouched form at once, and asks before discarding a change', async () => {
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    await user.type(within(screen.getByRole('dialog')).getByLabelText('Name'), ' two');
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('dialog')).toBeDefined();
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toBeDefined();
  });
  it('keeps a deleted timer gone when a read asked for before the delete answers after it', async () => {
    client.DELETE.mockResolvedValue(reply(200, { data: { id: server[0]!.id } }));
    const user = setup(); await show();
    let answer = () => {};
    const before = [...server];
    client.GET.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(reply(200, listed(before))); }));
    await clock(1_000);
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete timer' }));
    await screen.findByText('Deleted Interval rounds.');
    await act(async () => { answer(); });
    expect(screen.queryByRole('region', { name: 'Interval rounds' })).toBeNull();
  });
  it('deletes only after the confirm', async () => {
    client.DELETE.mockResolvedValue(reply(200, { data: { id: server[0]!.id } }));
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(client.DELETE).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete timer' }));
    expect(client.DELETE).toHaveBeenCalledWith('/api/timers/{id}', { params: { path: { id: server[0]!.id } }, body: { revision: 1 } });
    expect(await screen.findByText('Deleted Interval rounds.')).toBeDefined();
    expect(screen.queryByRole('region', { name: 'Interval rounds' })).toBeNull();
  });
});

describe('a new public address', () => {
  const fresh = 'n'.repeat(22);
  async function confirm(user: ReturnType<typeof setup>, button = 'Make a new link') {
    await user.click(screen.getByRole('button', { name: 'New public address' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: button }));
  }
  it('asks first, then shows the new link in place of the old one', async () => {
    client.POST.mockImplementation(async () => { server = [timer({ publicKey: fresh, revision: 2 })]; return reply(200, { data: server[0] }); });
    const user = setup(); await show();
    await confirm(user, 'Cancel');
    expect(client.POST).not.toHaveBeenCalled();
    await confirm(user);
    expect(client.POST).toHaveBeenCalledWith('/api/timers/{id}/public-key', { params: { path: { id: server[0]!.id } }, body: { revision: 1 } });
    expect(await screen.findByText(/Interval rounds has a new public link/)).toBeDefined();
    const card = screen.getByRole('region', { name: 'Interval rounds' });
    expect(within(card).getByText(window.location.origin + '/timer/' + fresh)).toBeDefined();
    expect(within(card).queryByText(window.location.origin + '/timer/' + key)).toBeNull();
    expect(within(card).getByRole('link', { name: 'Open timer' }).getAttribute('href')).toBe(window.location.origin + '/timer/' + fresh);
  });
  it('reads the timers again when the timer changed elsewhere', async () => {
    client.POST.mockResolvedValue(reply(409, { error: { code: 'conflict' } }));
    const user = setup(); await show();
    const before = client.GET.mock.calls.length;
    await confirm(user);
    expect((await screen.findByRole('alert')).textContent).toContain('changed somewhere else');
    expect(client.GET.mock.calls.length).toBeGreaterThan(before);
  });
  it('changes nothing on the read-only showcase, and says so when it fails', async () => {
    client.POST.mockResolvedValue(reply(403, showcase));
    const user = setup(); await show();
    await confirm(user);
    await settle();
    expect(screen.getByText(window.location.origin + '/timer/' + key)).toBeDefined();
    expect(screen.queryByRole('alert')).toBeNull();
    client.POST.mockResolvedValue(reply(500, { error: { code: 'internal' } }));
    await confirm(user);
    expect((await screen.findByRole('alert')).textContent).toContain('could not be changed');
    expect(screen.getByText(window.location.origin + '/timer/' + key)).toBeDefined();
  });
});

describe('adding from a preset', () => {
  const field = (dialog: HTMLElement, label: string | RegExp) => within(dialog).getByLabelText(label) as HTMLInputElement;
  const values = (dialog: HTMLElement) => ['Name', 'Rounds', 'Round length', 'Rest between rounds', 'Get-ready countdown (seconds)', /^Warning before/]
    .map((label) => field(dialog, label).value);
  async function openNew() {
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Add timer' }));
    const dialog = screen.getByRole('dialog');
    await within(dialog).findByText('Tabata: 8 × 0:20, rest 0:10');
    return { user, dialog, picker: within(dialog).getByLabelText('Add from a preset') as HTMLSelectElement };
  }
  it('offers every preset in the new-timer form, grouped by pack in the order sent', async () => {
    const { dialog, picker } = await openNew();
    expect(client.GET).toHaveBeenCalledWith('/api/timer-presets');
    const groups = [...picker.querySelectorAll('optgroup')].map((group) => [group.label, ...[...group.querySelectorAll('option')].map((option) => option.textContent)]);
    expect(groups).toEqual([['Zeta classes', 'Tabata: 8 × 0:20, rest 0:10', 'Long block: 1 × 20:00'], ['Alpha classes', 'Rounds: 5 × 3:00, rest 1:00']]);
    expect(picker.value).toBe('');
    expect(values(dialog)).toEqual(['', '', '', '0:00', '0', '0']);
  });
  it('fills the form with the picked preset and saves it', async () => {
    client.POST.mockResolvedValue(reply(201, { data: timer({ id: '0198a2b1-0000-7000-8000-0000000000aa', name: 'Tabata', rounds: 8, roundSeconds: 20, restSeconds: 10, warningSeconds: 0 }) }));
    const { user, dialog, picker } = await openNew();
    await user.selectOptions(picker, 'Tabata: 8 × 0:20, rest 0:10');
    expect(values(dialog)).toEqual(['Tabata', '8', '0:20', '0:10', '10', '0']);
    expect(client.POST).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(client.POST).toHaveBeenCalledWith('/api/timers', { body: { name: 'Tabata', rounds: 8, roundSeconds: 20, restSeconds: 10, prepSeconds: 10, warningSeconds: 0 } });
    expect(await screen.findByText('Saved Tabata.')).toBeDefined();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('saves what was changed after picking, and another pick replaces it', async () => {
    client.POST.mockResolvedValue(reply(201, { data: timer({ id: '0198a2b1-0000-7000-8000-0000000000aa', name: 'Tabata' }) }));
    const { user, dialog, picker } = await openNew();
    await user.selectOptions(picker, 'Rounds: 5 × 3:00, rest 1:00');
    expect(values(dialog)).toEqual(['Rounds', '5', '3:00', '1:00', '0', '10']);
    await user.selectOptions(picker, 'Tabata: 8 × 0:20, rest 0:10');
    await user.clear(field(dialog, 'Rounds')); await user.type(field(dialog, 'Rounds'), '6');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(client.POST).toHaveBeenCalledWith('/api/timers', { body: { name: 'Tabata', rounds: 6, roundSeconds: 20, restSeconds: 10, prepSeconds: 10, warningSeconds: 0 } });
  });
  it('goes back to the prompt after a pick, so the same preset restores its settings', async () => {
    const { user, dialog, picker } = await openNew();
    await user.selectOptions(picker, 'Tabata: 8 × 0:20, rest 0:10');
    expect(picker.value).toBe('');
    await user.clear(field(dialog, 'Rounds')); await user.type(field(dialog, 'Rounds'), '6');
    await user.selectOptions(picker, 'Tabata: 8 × 0:20, rest 0:10');
    expect(field(dialog, 'Rounds').value).toBe('8');
  });
  it('keeps telling of a refused save after another pick', async () => {
    client.POST.mockResolvedValue(reply(409, { error: { code: 'conflict', details: { reason: ['timer_limit'] } } }));
    const { user, dialog, picker } = await openNew();
    await user.selectOptions(picker, 'Tabata: 8 × 0:20, rest 0:10');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    const refusal = (await within(dialog).findByRole('alert')).textContent;
    await user.selectOptions(picker, 'Long block: 1 × 20:00');
    expect(within(dialog).getByRole('alert').textContent).toBe(refusal);
  });
  it('clears the marks on fields a pick replaces', async () => {
    const { user, dialog, picker } = await openNew();
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(field(dialog, 'Rounds').getAttribute('aria-invalid')).toBe('true');
    await user.selectOptions(picker, 'Tabata: 8 × 0:20, rest 0:10');
    expect(field(dialog, 'Rounds').getAttribute('aria-invalid')).toBeNull();
    expect(client.POST).not.toHaveBeenCalled();
  });
  it('is not offered when editing', async () => {
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(within(screen.getByRole('dialog')).queryByLabelText('Add from a preset')).toBeNull();
    expect(client.GET).not.toHaveBeenCalledWith('/api/timer-presets');
  });
  it('says so when the presets cannot be loaded, and the form still saves', async () => {
    client.GET.mockImplementation(async (path: string) => path === '/api/timer-presets' ? reply(500, { error: { code: 'internal' } }) : reads(path));
    client.POST.mockResolvedValue(reply(201, { data: timer({ id: '0198a2b1-0000-7000-8000-0000000000aa' }) }));
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Add timer' }));
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText(/presets could not be loaded/)).toBeDefined();
    await user.type(field(dialog, 'Name'), 'Open mat'); await user.type(field(dialog, 'Rounds'), '3'); await user.type(field(dialog, 'Round length'), '2:00');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(client.POST).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Saved Interval rounds.')).toBeDefined();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('shows no picker when no pack has presets', async () => {
    client.GET.mockImplementation(async (path: string) => path === '/api/timer-presets' ? reply(200, { data: [] }) : reads(path));
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Add timer' }));
    // The picker shows as loading until the empty list arrives.
    await waitFor(() => expect(within(screen.getByRole('dialog')).queryByLabelText('Add from a preset')).toBeNull());
    expect(screen.queryByText(/presets could not be loaded/)).toBeNull();
  });
  it('is refused like any timer write on the read-only showcase', async () => {
    client.POST.mockResolvedValue(reply(403, showcase));
    const { user, dialog, picker } = await openNew();
    await user.selectOptions(picker, 'Tabata: 8 × 0:20, rest 0:10');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(client.POST).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('region', { name: 'Tabata' })).toBeNull();
    expect(screen.queryByText('Saved Tabata.')).toBeNull();
  });
  it('tells of a one-round timer without a rest between rounds', async () => {
    server = [timer({ rounds: 1, roundSeconds: 1200, restSeconds: 60 })];
    await show();
    expect(screen.getByText('1 round of 20:00')).toBeDefined();
  });
});

describe('the control panel', () => {
  const running = (at: number, elapsedMs = 0) => timer({ run: { status: 'running', startedAt: new Date(at).toISOString(), elapsedMs, revision: 2 } });
  it('starts with get ready, then counts round 1 down', async () => {
    client.POST.mockImplementation(async () => { server = [running(Date.now())]; return reply(200, { data: server[0] }); });
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(client.POST).toHaveBeenCalledWith('/api/timers/{id}/run', { params: { path: { id: server[0]!.id } }, body: { action: 'start', runRevision: 1 } });
    expect(await screen.findByText('Get ready')).toBeDefined();
    expect(screen.getByLabelText('Time left 0:10')).toBeDefined();
    await clock(10_500);
    expect(screen.getByText('Round 1 of 5')).toBeDefined();
    expect(screen.getByLabelText('Time left 5:00')).toBeDefined();
    await clock(1_000);
    expect(screen.getByLabelText('Time left 4:59')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Pause' })).toBeDefined();
  });
  it('follows a pause made on another admin within a second', async () => {
    server = [running(start)];
    await show();
    await clock(5_000);
    expect(screen.getByLabelText('Time left 0:05')).toBeDefined();
    server = [timer({ run: { status: 'paused', startedAt: null, elapsedMs: 6_000, revision: 3 } })];
    await clock(1_000);
    expect(screen.getByText(/Paused/)).toBeDefined();
    expect(screen.getByLabelText('Time left 0:04')).toBeDefined();
    await clock(10_000);
    expect(screen.getByLabelText('Time left 0:04')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeDefined();
  });
  it('counts with the server when this browser\'s clock is 1.5 s behind', async () => {
    server = [running(start)];
    client.GET.mockImplementation(async () => reply(200, listed(server, 1_500)));
    await show();
    // 1.5 s of the 10 s get-ready have passed on the server: 8.5 s left, shown as 0:09 (0:10 on the browser's own clock).
    expect(screen.getByLabelText('Time left 0:09')).toBeDefined();
    await clock(1_000);
    expect(screen.getByLabelText('Time left 0:08')).toBeDefined();
    await clock(1_000);
    expect(screen.getByLabelText('Time left 0:07')).toBeDefined();
  });
  it('offers Start for a run paused at its end, and says to try again when the server still counts it', async () => {
    server = [timer({ run: { status: 'paused', startedAt: null, elapsedMs: 1_750_000, revision: 4 } })];
    client.POST.mockResolvedValue(reply(409, { error: { code: 'conflict', details: { reason: ['run_state'] } } }));
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(client.POST).toHaveBeenCalledWith('/api/timers/{id}/run', { params: { path: { id: server[0]!.id } }, body: { action: 'start', runRevision: 4 } });
    expect(await screen.findByText(/not ready for that yet/)).toBeDefined();
  });
  it('resets to ready', async () => {
    server = [running(start)];
    client.POST.mockImplementation(async () => { server = [timer({ run: { ...idle, revision: 3 } })]; return reply(200, { data: server[0] }); });
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(client.POST).toHaveBeenCalledWith('/api/timers/{id}/run', { params: { path: { id: server[0]!.id } }, body: { action: 'reset', runRevision: 2 } });
    expect(await screen.findByText('Ready')).toBeDefined();
    expect((screen.getByRole('button', { name: 'Reset' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('keeps a run error through a new public address made elsewhere, and clears it when the settings change', async () => {
    client.POST.mockResolvedValue(reply(500, { error: { code: 'internal' } }));
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Start' }));
    const error = (await screen.findByRole('alert')).textContent;
    server = [timer({ publicKey: 'n'.repeat(22), revision: 2 })];
    await clock(1_000);
    expect(screen.getByText(window.location.origin + '/timer/' + 'n'.repeat(22))).toBeDefined();
    expect(screen.getByRole('alert').textContent).toBe(error);
    server = [timer({ publicKey: 'n'.repeat(22), rounds: 6, revision: 3, run: { ...idle, revision: 2 } })];
    await clock(1_000);
    expect(screen.queryByRole('alert')).toBeNull();
  });
  it('reads the timers again when a run action finds the run moved on', async () => {
    client.POST.mockResolvedValue(reply(409, { error: { code: 'conflict' } }));
    const user = setup(); await show();
    const before = client.GET.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(await screen.findByText(/changed somewhere else/)).toBeDefined();
    expect(client.GET.mock.calls.length).toBeGreaterThan(before);
  });
  it('runs the countdown in this browser only where the demo refuses writes', async () => {
    client.POST.mockResolvedValue(reply(403, showcase));
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(await screen.findByText(/runs on this screen only/)).toBeDefined();
    expect(screen.getByText('Get ready')).toBeDefined();
    await clock(12_000);
    expect(screen.getByText('Round 1 of 5')).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Pause' }));
    await clock(30_000);
    expect(screen.getByLabelText('Time left 4:58')).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'Resume' }));
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByText('Ready')).toBeDefined();
    expect(client.POST).toHaveBeenCalledTimes(1);
  });
});
