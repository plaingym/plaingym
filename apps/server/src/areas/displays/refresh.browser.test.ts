// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import type { Leaderboard } from './leaderboard.js';
import { leaderboardPage, leaderboardRefreshSeconds, listBoard } from './leaderboard.page.js';
import { pipsBoard } from './leaderboard.pips.js';
import { raceBoard } from './leaderboard.race.js';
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
function load(value: Leaderboard, server: () => Answer, draw = page) {
  answer = server;
  document.documentElement.innerHTML = draw(value);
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

/** A board whose members all have a photo. */
const pictured = (...names: string[]): Leaderboard => {
  const value = board(...names);
  return { ...value, entries: value.entries.map((entry) => ({ ...entry, photo: `/display/old-token/leaderboard/photos/${entry.firstName}` })) };
};
const photos = () => [...document.querySelectorAll<HTMLImageElement>('img[data-avatar-photo]')];
const hiddenPhotos = () => photos().map((photo) => photo.hidden);

describe('a leaderboard photo that cannot be read', () => {
  it('is hidden when it fails to load, over the initials drawn under it, and the others stay', () => {
    load(pictured('Rosa', 'Ty'), () => ({ status: 200, html: page(pictured('Rosa', 'Ty')) }));
    expect(hiddenPhotos()).toEqual([false, false]);
    expect(photos().map((photo) => photo.parentElement!.textContent)).toEqual(['RB', 'TB']);
    photos()[1]!.dispatchEvent(new Event('error'));
    expect(hiddenPhotos()).toEqual([false, true]);
  });
  it('is hidden in a board a read swapped in too', async () => {
    load(board('Rosa'), () => ({ status: 200, html: page(pictured('Ty')) }));
    await vi.advanceTimersByTimeAsync(interval);
    expect(hiddenPhotos()).toEqual([false]);
    photos()[0]!.dispatchEvent(new Event('error'));
    expect(hiddenPhotos()).toEqual([true]);
  });
  it('is hidden when it had failed before the script ran, and a loaded or loading one stays', () => {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockImplementation(function (this: HTMLImageElement) {
      return !this.src.endsWith('/Cal');
    });
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockImplementation(function (this: HTMLImageElement) {
      return this.src.endsWith('/Ty') ? 200 : 0;
    });
    load(pictured('Rosa', 'Ty', 'Cal'), () => 'offline');
    expect(hiddenPhotos()).toEqual([true, false, false]);
  });
});

/** A Race board on Wednesday: each row's name and its check-ins from Monday. */
const racing = (...rows: [string, number[]][]): Leaderboard => ({ ...board(), entries: rows.map(([firstName, week], index) => ({
  place: index + 1, firstName, lastInitial: 'B', initials: firstName[0] + 'B', count: week.reduce((sum, count) => sum + count, 0),
  days: days.map((_, day) => week[day] ?? 0), photo: null })) });
const racePage = (value: Leaderboard) => leaderboardPage({ gymName: 'Harbour Gym', board: value, path, t, style: 'race', draw: raceBoard });
const bars = () => [...document.querySelectorAll('[data-race-bar]')].map((bar) => bar.getAttribute('width'));
const widthsNow = () => bars().map((width) => parseFloat(width!));
const marked = () => [...document.querySelectorAll('[data-race-day][data-race-current]')].map((day) => day.textContent);
const week = racing(['Ana', [2, 0, 2]], ['Ben', [1, 1, 0]]);
/** Long enough for a replay of Monday to Wednesday to end. */
const replayed = 2_200, fiveMinutes = 300_000;

describe('the Race board\'s motion', () => {
  let slides: { name: string; from: string }[] = [];
  /** Each row sits 100 px below the one before it, as a browser would lay them out; jsdom lays nothing out. */
  beforeEach(() => {
    slides = [];
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const index = this.matches('li[data-move-key]') ? [...this.parentElement!.children].indexOf(this) : 0;
      return { top: 40 + index * 100 } as DOMRect;
    });
    Object.defineProperty(Element.prototype, 'animate', { configurable: true, value(this: HTMLElement, frames: { transform: string }[]) {
      slides.push({ name: this.dataset.moveKey!, from: frames[0]!.transform });
    } });
  });
  afterEach(() => { Reflect.deleteProperty(Element.prototype, 'animate'); });

  /** Loads a Race page whose server answers with `next()`. */
  function race(value: Leaderboard, next: () => Leaderboard = () => value) {
    answer = () => ({ status: 200, html: racePage(next()) });
    document.documentElement.innerHTML = racePage(value);
    new Function(displayRefreshBrowserScript)();
  }
  const reducedMotion = () => vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }));

  it('replays the week on load: the bars grow day by day from Monday to today', async () => {
    race(week);
    expect(bars()).toEqual(['0%', '0%']);
    expect(marked()).toEqual(['Mon']);
    await vi.advanceTimersByTimeAsync(350);
    expect(widthsNow()[0]).toBeGreaterThan(15);
    expect(widthsNow()[0]).toBeLessThan(35);
    await vi.advanceTimersByTimeAsync(354);
    expect(widthsNow()[0]).toBeCloseTo(50, 0);
    expect(widthsNow()[1]).toBeCloseTo(25, 0);
    expect(marked()).toEqual(['Tue']);
    await vi.advanceTimersByTimeAsync(replayed - 704);
    expect(bars()).toEqual(['100%', '50%']);
    expect(marked()).toEqual(['Wed']);
    expect(slides).toEqual([]);
  });
  it('replays again every 5 minutes, through the reads in between', async () => {
    const loaded = Date.now();
    /** Runs the clock on to `ms` after the page loaded. */
    const until = (ms: number) => vi.advanceTimersByTimeAsync(loaded + ms - Date.now());
    race(week);
    for (const due of [fiveMinutes, 2 * fiveMinutes]) {
      await until(due - 1);
      expect(bars()).toEqual(['100%', '50%']);
      await until(due + 16);
      expect(widthsNow()[0]).toBeLessThan(10);
      expect(marked()).toEqual(['Mon']);
      await until(due + replayed);
      expect(bars()).toEqual(['100%', '50%']);
      expect(marked()).toEqual(['Wed']);
    }
    expect(reads()).toBe(10);
  });
  it('carries a replay under way on in the board a read swaps in', async () => {
    race(week, () => racing(['Ana', [2, 0, 2]], ['Ben', [1, 1, 1]]));
    await vi.advanceTimersByTimeAsync(704);
    const before = document.querySelector('[data-refresh-region]');
    // Resume reads at once, while the load's replay is still going.
    toggle().click(); toggle().click();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(1);
    expect(document.querySelector('[data-refresh-region]')).not.toBe(before);
    expect(widthsNow()[0]).toBeCloseTo(50, 0);
    expect(marked()).toEqual(['Tue']);
    await vi.advanceTimersByTimeAsync(replayed - 704);
    expect(bars()).toEqual(['100%', '75%']);
    expect(marked()).toEqual(['Wed']);
  });
  it('slides the two rows a read swaps from where they were, and no others', async () => {
    let current = racing(['Ana', [4, 0, 0]], ['Ben', [3, 0, 0]], ['Cal', [2, 0, 0]], ['Dee', [1, 0, 0]]);
    race(current, () => current);
    await vi.advanceTimersByTimeAsync(interval);
    expect(reads()).toBe(1);
    expect(slides).toEqual([]);
    current = racing(['Ana', [4, 0, 0]], ['Cal', [2, 0, 2]], ['Ben', [3, 0, 0]], ['Dee', [1, 0, 0]]);
    await vi.advanceTimersByTimeAsync(interval);
    expect(slides).toEqual([{ name: 'Cal B.', from: 'translateY(100px)' }, { name: 'Ben B.', from: 'translateY(-100px)' }]);
  });
  it('tells apart two rows shown alike by their weeks', async () => {
    let current = racing(['Ana', [3, 0, 0]], ['Ana', [0, 2, 0]]);
    race(current, () => current);
    current = racing(['Ana', [0, 2, 2]], ['Ana', [3, 0, 0]]);
    await vi.advanceTimersByTimeAsync(interval);
    expect(slides).toEqual([{ name: 'Ana B.', from: 'translateY(100px)' }, { name: 'Ana B.', from: 'translateY(-100px)' }]);
  });
  it('moves nothing while the device asks for reduced motion: no replay and no slide', async () => {
    reducedMotion();
    let current = racing(['Ana', [4, 0, 0]], ['Ben', [2, 0, 0]]);
    race(current, () => current);
    expect(bars()).toEqual(['100%', '50%']);
    expect(marked()).toEqual(['Wed']);
    current = racing(['Ben', [2, 0, 6]], ['Ana', [4, 0, 0]]);
    await vi.advanceTimersByTimeAsync(interval);
    expect([...document.querySelectorAll('[data-move-key]')].map((row) => row.getAttribute('data-move-key'))).toEqual(['Ben B.', 'Ana B.']);
    expect(bars()).toEqual(['100%', '50%']);
    await vi.advanceTimersByTimeAsync(fiveMinutes - interval + 16);
    expect(bars()).toEqual(['100%', '50%']);
    expect(marked()).toEqual(['Wed']);
    expect(slides).toEqual([]);
  });
  it('does not replay while updates are paused or the page is hidden', async () => {
    race(week);
    await vi.advanceTimersByTimeAsync(replayed);
    toggle().click();
    await vi.advanceTimersByTimeAsync(fiveMinutes - replayed + 16);
    expect(bars()).toEqual(['100%', '50%']);
    toggle().click();
    await vi.advanceTimersByTimeAsync(0);
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(fiveMinutes);
    expect(bars()).toEqual(['100%', '50%']);
    expect(marked()).toEqual(['Wed']);
  });
  it('stops replaying once the link no longer opens the page', async () => {
    race(week);
    answer = () => ({ status: 404 });
    await vi.advanceTimersByTimeAsync(interval);
    expect(document.querySelector('[data-refresh-region]')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a board that does not fit a wall screen', () => {
  const ten = board('Ana', 'Ben', 'Cy', 'Dee', 'Eve', 'Fay', 'Gil', 'Hal', 'Ida', 'Jo');
  const wall = (matches: boolean) => vi.stubGlobal('matchMedia', (query: string) =>
    ({ matches: matches && query === '(min-width: 1024px) and (orientation: landscape)' }));
  const rows = () => [...document.querySelectorAll('[data-page-rows] > li')];
  const onScreen = () => rows().filter((row) => !row.hasAttribute('data-paged-out')).map((row) => row.getAttribute('data-place'));
  const pageShown = () => document.querySelector<HTMLElement>('[data-page-note]')!;
  /** A screen 800 px tall on which the page is 400 px tall plus 100 px for each row shown: four rows fit. */
  beforeEach(() => {
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, get: () => 800 });
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, get: () => 400 + 100 * onScreen().length });
  });
  afterEach(() => {
    Reflect.deleteProperty(document.documentElement, 'clientHeight');
    Reflect.deleteProperty(document.documentElement, 'scrollHeight');
  });

  it('shows as many rows as fit and turns the page every 10 seconds, round to the first', async () => {
    wall(true);
    load(ten, () => ({ status: 200, html: page(ten) }));
    expect(onScreen()).toEqual(['1', '2', '3', '4']);
    expect(pageShown().hidden).toBe(false);
    expect(pageShown().textContent).toBe('1 / 3');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onScreen()).toEqual(['5', '6', '7', '8']);
    expect(pageShown().textContent).toBe('2 / 3');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onScreen()).toEqual(['9', '10']);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onScreen()).toEqual(['1', '2', '3', '4']);
    // Every row stays in the page: a paged-out one leaves only the screen.
    expect(rows()).toHaveLength(10);
  });
  it('turns no page while updates are paused', async () => {
    wall(true);
    load(ten, () => ({ status: 200, html: page(ten) }));
    toggle().click();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pageShown().textContent).toBe('1 / 3');
    expect(onScreen()).toEqual(['1', '2', '3', '4']);
  });
  it('pages the board a read swaps in, staying on the page shown', async () => {
    wall(true);
    load(ten, () => ({ status: 200, html: page(ten) }));
    await vi.advanceTimersByTimeAsync(interval);
    expect(reads()).toBe(1);
    // Six turns went by, so the screen is back on the first page; the next turn carries on from the new board.
    expect(onScreen()).toEqual(['1', '2', '3', '4']);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onScreen()).toEqual(['5', '6', '7', '8']);
    expect(pageShown().textContent).toBe('2 / 3');
  });
  it('shows every row and no page number when they fit', () => {
    wall(true);
    load(board('Ana', 'Ben'), () => ({ status: 200, html: page(ten) }));
    expect(onScreen()).toEqual(['1', '2']);
    expect(pageShown().hidden).toBe(true);
    // Not marked as paged, so a two-column board still reads down its columns.
    expect(document.querySelector('[data-page-rows]')!.hasAttribute('data-paged')).toBe(false);
  });
  it('keeps data-paged without a page note when every row fits on one page only in row order', async () => {
    wall(true);
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, get: () =>
      document.querySelector('[data-page-rows]')?.hasAttribute('data-paged') ? 400 + 40 * onScreen().length : 900 });
    load(ten, () => ({ status: 200, html: page(ten) }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onScreen()).toHaveLength(10);
    expect(pageShown().hidden).toBe(true);
    expect(document.querySelector('[data-page-rows]')!.hasAttribute('data-paged')).toBe(true);
    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(document.documentElement.clientHeight);
  });
  it('reads down in two stacked columns when they fit although the fixed rows do not', async () => {
    wall(true);
    const list = () => document.querySelector('[data-page-rows]');
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, get: () =>
      list()?.hasAttribute('data-stacked') ? 700 : list()?.hasAttribute('data-paged') ? 400 + 40 * onScreen().length : 900 });
    const columns = (value: Leaderboard) => leaderboardPage({ gymName: 'Harbour Gym', board: value, path, t, style: 'pips', draw: pipsBoard });
    load(ten, () => ({ status: 200, html: columns(ten) }), columns);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onScreen()).toHaveLength(10);
    expect(pageShown().hidden).toBe(true);
    expect(list()!.hasAttribute('data-stacked')).toBe(true);
    expect(list()!.hasAttribute('data-paged')).toBe(false);
  });
  it('tries no stacked columns on a list without them', async () => {
    wall(true);
    const list = () => document.querySelector('[data-page-rows]');
    let tried = false;
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, get: () => {
      tried ||= Boolean(list()?.hasAttribute('data-stacked'));
      return list()?.hasAttribute('data-paged') ? 400 + 40 * onScreen().length : 900;
    } });
    load(ten, () => ({ status: 200, html: page(ten) }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(tried).toBe(false);
    expect(list()!.hasAttribute('data-paged')).toBe(true);
  });
  it('keeps every row when the page is too tall even with one, since pages would not help', async () => {
    wall(true);
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, get: () => 900 + 100 * onScreen().length });
    load(ten, () => ({ status: 200, html: page(ten) }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onScreen()).toHaveLength(10);
    expect(pageShown().hidden).toBe(true);
    expect(document.querySelector('[data-page-rows]')!.hasAttribute('data-paged')).toBe(false);
  });
  it('leaves a phone to scroll: every row at once', async () => {
    wall(false);
    load(ten, () => ({ status: 200, html: page(ten) }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onScreen()).toHaveLength(10);
    expect(pageShown().hidden).toBe(true);
    expect(document.querySelector('[data-display-refresh]')!.hasAttribute('data-short-screen')).toBe(false);
  });
});
