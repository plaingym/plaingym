// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import type { Leaderboard } from './leaderboard.js';
import { leaderboardPage, leaderboardRefreshSeconds, listBoard } from './leaderboard.page.js';
import { displayRefreshBrowserScript } from './refresh.browser.js';
import linkMessages from '../../../../../locales/en/displays/link.json' with { type: 'json' };
import messages from '../../../../../locales/en/displays/leaderboard.json' with { type: 'json' };

const t = createTranslator({ 'displays/link': linkMessages, 'displays/leaderboard': messages });
const path = '/display/old-token/leaderboard', interval = leaderboardRefreshSeconds * 1000;
const days = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'];
const board = (...names: string[]): Leaderboard => ({ weekStart: '2026-11-30', weekEnd: '2026-12-06', days, today: '2026-12-02',
  entries: names.map((firstName, index) => ({ place: index + 1, firstName, lastInitial: 'B', initials: firstName[0] + 'B',
    count: names.length - index, days: [names.length - index, 0, 0, 0, 0, 0, 0], photo: null })),
  totals: { thisWeek: [names.length, 0, 0, 0, 0, 0, 0], lastWeek: [0, 0, 0, 0, 0, 0, 0], lastWeekToDate: 0 } });
const page = (value: Leaderboard) => leaderboardPage({ gymName: 'Harbour Gym', board: value, path, t, style: 'list', draw: listBoard });
type Answer = { status: number; html?: string; headers?: Record<string, string> } | 'offline';

let hidden = false, calls: { path: string; init: RequestInit }[] = [], answer: () => Answer;
let listeners: [string, EventListenerOrEventListenerObject][] = [];
const addListener = document.addEventListener.bind(document);
beforeEach(() => {
  vi.useFakeTimers();
  hidden = false; calls = [];
  document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions) => {
    listeners.push([type, listener]); addListener(type, listener, options);
  }) as typeof document.addEventListener;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ path: url, init });
    const next = answer();
    if (next === 'offline') throw new TypeError('Failed to fetch');
    return { status: next.status, ok: next.status >= 200 && next.status < 300, headers: new Headers(next.headers ?? {}), text: async () => next.html ?? '' };
  }));
});
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  for (const [type, listener] of listeners) document.removeEventListener(type, listener);
  listeners = [];
  Reflect.deleteProperty(document, 'addEventListener');
  document.documentElement.innerHTML = '';
});

/** Renders the page as the server would, marks the document so a reload would show, and runs the script. */
function load(value: Leaderboard, server: () => Answer) {
  answer = server;
  document.documentElement.innerHTML = page(value);
  document.body.dataset.loaded = 'once';
  new Function(displayRefreshBrowserScript)();
}
/** Each place as a screen reader reads it, without the avatar hidden from them. */
const shown = () => [...document.querySelectorAll('li[data-place]')]
  .map((item) => [...item.querySelectorAll(':scope > :not([aria-hidden="true"])')].map((part) => part.textContent).join(''));
const toggle = () => document.querySelector<HTMLButtonElement>('[data-refresh-toggle]')!;
const note = () => document.querySelector<HTMLElement>('[data-refresh-note]')!;
const reads = () => calls.length;

describe('the display refresh script on the leaderboard', () => {
  it('reads the page again each interval without cookies and swaps in the board without reloading the document', async () => {
    let current = board('Rosa');
    load(current, () => ({ status: 200, html: page(current) }));
    expect(shown()).toEqual(['1.Rosa B.1 check-in']);
    current = board('Rosa', 'Ty');
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(reads()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls[0]).toMatchObject({ path, init: { cache: 'no-store', credentials: 'omit' } });
    expect(shown()).toEqual(['1.Rosa B.2 check-ins', '2.Ty B.1 check-in']);
    expect(document.body.dataset.loaded).toBe('once');
    expect(document.querySelectorAll('[data-refresh-region]')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(interval);
    expect(reads()).toBe(2);
  });
  it('stops after one read on a link that no longer opens the page, says so, and reads no more', async () => {
    load(board('Rosa'), () => ({ status: 404, html: '{"error":{"code":"not_found"}}' }));
    await vi.advanceTimersByTimeAsync(interval);
    expect(reads()).toBe(1);
    expect(note().hidden).toBe(false);
    expect(note().textContent).toBe('This page is no longer available. Scan the display link again.');
    expect(document.querySelector('[data-refresh-region]')).toBeNull();
    expect(toggle().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(interval * 30);
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(interval * 2);
    expect(reads()).toBe(1);
  });
  it('after a 429 waits as long as Retry-After says before the next read', async () => {
    let first = true;
    load(board('Rosa'), () => {
      if (first) { first = false; return { status: 429, headers: { 'Retry-After': '150' } }; }
      return { status: 200, html: page(board('Ty')) };
    });
    await vi.advanceTimersByTimeAsync(interval);
    expect(reads()).toBe(1);
    expect(shown()).toEqual(['1.Rosa B.1 check-in']);
    await vi.advanceTimersByTimeAsync(149_000);
    expect(reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reads()).toBe(2);
    expect(shown()).toEqual(['1.Ty B.1 check-in']);
  });
  it('keeps the board through a failed read and a server error, and the next good read updates it', async () => {
    const answers: Answer[] = ['offline', { status: 503 }, { status: 200, html: page(board('Ty')) }];
    load(board('Rosa'), () => answers.shift()!);
    await vi.advanceTimersByTimeAsync(interval);
    expect(shown()).toEqual(['1.Rosa B.1 check-in']);
    expect(note().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(interval);
    expect(shown()).toEqual(['1.Rosa B.1 check-in']);
    await vi.advanceTimersByTimeAsync(interval);
    expect(reads()).toBe(3);
    expect(shown()).toEqual(['1.Ty B.1 check-in']);
  });
  it('Pause stops the reads, and Resume reads at once and goes on', async () => {
    load(board('Rosa'), () => ({ status: 200, html: page(board('Ty')) }));
    expect(toggle().hidden).toBe(false);
    expect(toggle().textContent).toBe('Pause updates');
    toggle().click();
    expect(toggle().textContent).toBe('Resume updates');
    await vi.advanceTimersByTimeAsync(interval * 5);
    expect(reads()).toBe(0);
    toggle().click();
    expect(toggle().textContent).toBe('Pause updates');
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(1);
    expect(shown()).toEqual(['1.Ty B.1 check-in']);
    await vi.advanceTimersByTimeAsync(interval);
    expect(reads()).toBe(2);
  });
  it('keeps the board when Pause is pressed during a read, and reads no more until Resume', async () => {
    let release = () => {};
    load(board('Rosa'), () => ({ status: 200, html: page(board('Ty')) }));
    const slow = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return slow(...args);
    });
    await vi.advanceTimersByTimeAsync(interval);
    expect(reads()).toBe(0);
    toggle().click();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(1);
    expect(shown()).toEqual(['1.Rosa B.1 check-in']);
    await vi.advanceTimersByTimeAsync(interval * 3);
    expect(reads()).toBe(1);
    toggle().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(2);
    expect(shown()).toEqual(['1.Ty B.1 check-in']);
  });
  it('reads nothing while hidden, and reads once it comes back with its time due', async () => {
    load(board('Rosa'), () => ({ status: 200, html: page(board('Ty')) }));
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(interval * 3);
    expect(reads()).toBe(0);
    hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(1);
  });
  it('waits out the rest of the interval when it comes back early', async () => {
    load(board('Rosa'), () => ({ status: 200, html: page(board('Ty')) }));
    await vi.advanceTimersByTimeAsync(10_000);
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(10_000);
    hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(interval - 20_000 - 1);
    expect(reads()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(reads()).toBe(1);
  });
});
