// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RoundTimer } from '@plaingym/shared/contracts';
import { TimersSettings } from './settings.js';
import { formatClock, formatMinutes, parseClock } from './clock.js';

const client = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), PUT: vi.fn(), DELETE: vi.fn() }));
vi.mock('../../lib/api.js', async (original) => ({ ...await original<typeof import('../../lib/api.js')>(), api: client }));

const key = 'k'.repeat(22), start = Date.parse('2026-12-02T18:00:00Z');
const reply = (status: number, data?: unknown) => ({ response: { ok: status < 300, status, headers: new Headers() }, data, error: status >= 300 ? data : undefined });
const idle = { status: 'idle', startedAt: null, elapsedMs: 0, revision: 1 } as const;
const timer = (changes: Partial<RoundTimer> = {}): RoundTimer => ({ id: '0198a2b1-0000-7000-8000-000000000001', name: 'BJJ rounds', rounds: 5, roundSeconds: 300,
  restSeconds: 60, prepSeconds: 10, warningSeconds: 30, publicKey: key, run: idle, revision: 1, createdAt: '2026-12-02T17:00:00.000Z', ...changes });
let server: RoundTimer[];
const clock = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const showcase = { error: { code: 'forbidden', details: { reason: ['demo_showcase_read_only'] } } };
/** Fake timers don't reach Testing Library's waiting, so every wait here is an explicit `clock`. */
function setup() { return userEvent.setup({ delay: null }); }
async function show() {
  render(<TimersSettings />);
  await clock(0);
}
beforeEach(() => {
  // setTimeout stays real: Testing Library's own waits after each user event use it.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(start);
  server = [timer()];
  for (const mock of Object.values(client)) mock.mockReset();
  client.GET.mockImplementation(async () => reply(200, { data: server }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('clock text', () => {
  it('formats and reads minutes and seconds', () => {
    expect([formatClock(300), formatClock(1750), formatClock(3725), formatClock(0)]).toEqual(['5:00', '29:10', '1:02:05', '0:00']);
    expect([parseClock('5:00'), parseClock(' 12:30 '), parseClock('5'), parseClock('5:7'), parseClock('x'), parseClock('1:60')]).toEqual([300, 750, 300, null, null, null]);
    expect([formatMinutes(3600), parseClock(formatMinutes(3600)), formatMinutes(65)]).toEqual(['60:00', 3600, '1:05']);
  });
});

describe('the timers list', () => {
  it('shows each timer with its total length, public link and QR code', async () => {
    await show();
    const card = screen.getByRole('region', { name: 'BJJ rounds' });
    expect(within(card).getByText('5 rounds of 5:00, 1:00 rest between')).toBeDefined();
    expect(within(card).getByText('Total length 29:10')).toBeDefined();
    expect(within(card).getByText(window.location.origin + '/timer/' + key)).toBeDefined();
    expect((within(card).getByAltText('QR code of the public link for BJJ rounds') as HTMLImageElement).src.startsWith('data:image/svg+xml')).toBe(true);
    expect(within(card).getByText('Ready')).toBeDefined();
    expect(within(card).getByRole('link', { name: 'Open timer' }).getAttribute('href')).toBe(window.location.origin + '/timer/' + key);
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
    await user.type(within(dialog).getByLabelText('Name'), 'BJJ rounds');
    await user.type(within(dialog).getByLabelText('Rounds'), '5');
    await user.type(within(dialog).getByLabelText('Round length'), '5:00');
    await user.clear(within(dialog).getByLabelText('Rest between rounds')); await user.type(within(dialog).getByLabelText('Rest between rounds'), '1:00');
    await user.clear(within(dialog).getByLabelText('Get-ready countdown (seconds)')); await user.type(within(dialog).getByLabelText('Get-ready countdown (seconds)'), '10');
    await user.clear(within(dialog).getByLabelText(/^Warning before/)); await user.type(within(dialog).getByLabelText(/^Warning before/), '30');
    await user.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect(client.POST).toHaveBeenCalledWith('/api/timers', { body: { name: 'BJJ rounds', rounds: 5, roundSeconds: 300, restSeconds: 60, prepSeconds: 10, warningSeconds: 30 } });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('Saved BJJ rounds.')).toBeDefined();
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
    await clock(0);
    expect(screen.getByRole('region', { name: 'Open mat' })).toBeDefined();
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
    client.GET.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(reply(200, { data: before })); }));
    await clock(1_000);
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete timer' }));
    await act(async () => { answer(); });
    expect(screen.queryByRole('region', { name: 'BJJ rounds' })).toBeNull();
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
    expect(screen.queryByRole('region', { name: 'BJJ rounds' })).toBeNull();
    expect(screen.getByText('Deleted BJJ rounds.')).toBeDefined();
  });
});

describe('the control panel', () => {
  const running = (at: number, elapsedMs = 0) => timer({ run: { status: 'running', startedAt: new Date(at).toISOString(), elapsedMs, revision: 2 } });
  it('starts with get ready, then counts round 1 down', async () => {
    client.POST.mockImplementation(async () => { server = [running(Date.now())]; return reply(200, { data: server[0] }); });
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(client.POST).toHaveBeenCalledWith('/api/timers/{id}/run', { params: { path: { id: server[0]!.id } }, body: { action: 'start', runRevision: 1 } });
    expect(screen.getByText('Get ready')).toBeDefined();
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
  it('holds one clock correction while the whole-second Date header wavers', async () => {
    server = [running(start)];
    let reads = 0;
    client.GET.mockImplementation(async () => {
      const headers = new Headers({ date: new Date(Date.now() + (reads++ ? 2_000 : 3_000)).toUTCString() });
      const answer = reply(200, { data: server });
      return { ...answer, response: { ...answer.response, headers } };
    });
    await show();
    expect(screen.getByLabelText('Time left 0:07')).toBeDefined();
    await clock(1_000);
    expect(screen.getByLabelText('Time left 0:06')).toBeDefined();
    await clock(1_000);
    expect(screen.getByLabelText('Time left 0:05')).toBeDefined();
  });
  it('offers Start for a run paused at its end, and says to try again when the server still counts it', async () => {
    server = [timer({ run: { status: 'paused', startedAt: null, elapsedMs: 1_750_000, revision: 4 } })];
    client.POST.mockResolvedValue(reply(409, { error: { code: 'conflict', details: { reason: ['run_state'] } } }));
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Start' }));
    await clock(0);
    expect(client.POST).toHaveBeenCalledWith('/api/timers/{id}/run', { params: { path: { id: server[0]!.id } }, body: { action: 'start', runRevision: 4 } });
    expect(screen.getByText(/not ready for that yet/)).toBeDefined();
  });
  it('resets to ready', async () => {
    server = [running(start)];
    client.POST.mockImplementation(async () => { server = [timer({ run: { ...idle, revision: 3 } })]; return reply(200, { data: server[0] }); });
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(client.POST).toHaveBeenCalledWith('/api/timers/{id}/run', { params: { path: { id: server[0]!.id } }, body: { action: 'reset', runRevision: 2 } });
    expect(screen.getByText('Ready')).toBeDefined();
    expect((screen.getByRole('button', { name: 'Reset' }) as HTMLButtonElement).disabled).toBe(true);
  });
  it('reads the timers again when a run action finds the run moved on', async () => {
    client.POST.mockResolvedValue(reply(409, { error: { code: 'conflict' } }));
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Start' }));
    await clock(0);
    expect(screen.getByText(/changed somewhere else/)).toBeDefined();
  });
  it('runs the countdown in this browser only where the demo refuses writes', async () => {
    client.POST.mockResolvedValue(reply(403, showcase));
    const user = setup(); await show();
    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(screen.getByText(/runs on this screen only/)).toBeDefined();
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
