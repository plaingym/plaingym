// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '@plaingym/shared';
import type { TimerState } from '@plaingym/shared/contracts';
import { timerPhaseAt, timerTotalSeconds, timerElapsedMs, type TimerRunState, type TimerShape } from '@plaingym/shared/timer-phase';
import { showcaseReason } from '../../demo/guard.js';
import { showcaseReadOnlyReason, timerLinkCheckIntervalMs, timerPhaseSource, timerScreenBrowserScript } from './screen.browser.js';
import { timerScreenPage } from './screen.page.js';
import messages from '../../../../../locales/en/timers/screen.json' with { type: 'json' };

const t = createTranslator({ 'timers/screen': messages });
const serverNow = Date.parse('2026-12-02T18:00:00Z');
const minutes = (n: number) => n * 60_000;
type Answer = { status: number; body?: unknown; headers?: Record<string, string> };
type Call = { path: string; init: RequestInit };

let hidden = false, calls: Call[] = [], answer: (call: Call) => Answer;
/** The server's time as the stubbed server answers it: the device's clock minus its error. */
let deviceError = 0;
const serverTime = () => new Date(Date.now() - deviceError).toISOString();

function stateOf(shape: Partial<TimerShape> & { run?: Partial<TimerState['run']> } = {}): TimerState {
  const { run, ...rest } = shape;
  return { name: 'Intervals', rounds: 2, roundSeconds: 60, restSeconds: 30, prepSeconds: 0, warningSeconds: 10, ...rest,
    run: { status: 'idle', startedAt: null, elapsedMs: 0, revision: 1, ...run }, serverTime: new Date(serverNow).toISOString() };
}
/** Renders the page as the server would at `serverNow`, on a device whose clock is `error` ahead, and runs the script. */
function load(state: TimerState, options: { controls?: boolean; error?: number; server?: (call: Call) => Answer } = {}) {
  deviceError = options.error ?? 0;
  vi.setSystemTime(serverNow + deviceError);
  let current = state;
  answer = options.server ?? (() => ({ status: 200, body: { data: { ...current, serverTime: serverTime() } } }));
  document.documentElement.innerHTML = timerScreenPage({ gymName: 'Harbour Gym', state, statePath: '/timer/k/state', t,
    ...(options.controls ? { runPath: '/display/token/timers/k/run', hubPath: '/display/token' } : {}) });
  new Function(timerScreenBrowserScript)();
  return { set(next: TimerState) { current = next; } };
}
const text = (selector: string) => document.querySelector(selector)!.textContent;
const visible = () => [...document.querySelectorAll<HTMLButtonElement>('[data-action]')].filter((button) => !button.hidden).map((button) => button.dataset.action);
const reads = () => calls.filter((call) => call.path === '/timer/k/state').length;
const posts = () => calls.filter((call) => call.init.method === 'POST');
const click = async (action: string) => {
  document.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!.click();
  await vi.advanceTimersByTimeAsync(0);
};

// Each case's script listens on the one document: its listeners go with the case, so no earlier screen reads or asks
// for a wake lock in a later one.
let listeners: [string, EventListenerOrEventListenerObject][] = [];
const addListener = document.addEventListener.bind(document);
beforeEach(() => {
  vi.useFakeTimers();
  hidden = false; calls = [];
  document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions) => {
    listeners.push([type, listener]); addListener(type, listener, options);
  }) as typeof document.addEventListener;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit = {}) => {
    const call = { path, init }; calls.push(call);
    const { status, body, headers } = answer(call);
    return { status, ok: status >= 200 && status < 300, headers: new Headers(headers ?? {}), json: async () => body };
  }));
});
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  for (const [type, listener] of listeners) document.removeEventListener(type, listener);
  listeners = [];
  Reflect.deleteProperty(document, 'addEventListener');
  document.documentElement.innerHTML = '';
});

describe("the script's phase arithmetic", () => {
  it('gives the same phase as the shared one for every kind of timer and moment', () => {
    const copy = new Function(`${timerPhaseSource}; return { phaseAt, totalSeconds, elapsedAt };`)() as {
      phaseAt: typeof timerPhaseAt; totalSeconds: typeof timerTotalSeconds; elapsedAt: typeof timerElapsedMs };
    const start = Date.parse('2026-12-02T18:00:00Z');
    let compared = 0;
    for (const rounds of [1, 3]) for (const prepSeconds of [0, 10]) for (const restSeconds of [0, 15]) for (const warningSeconds of [0, 5]) {
      const timer = { rounds, roundSeconds: 20, restSeconds, prepSeconds, warningSeconds };
      const runs: TimerRunState[] = [{ status: 'idle', startedAt: null, elapsedMs: 0 },
        { status: 'running', startedAt: new Date(start).toISOString(), elapsedMs: 0 },
        { status: 'running', startedAt: start, elapsedMs: 7_250 }, { status: 'paused', startedAt: null, elapsedMs: 31_500 }];
      expect(copy.totalSeconds(timer)).toBe(timerTotalSeconds(timer));
      for (const run of runs) for (let at = start - 2_000; at <= start + (timerTotalSeconds(timer) + 3) * 1000; at += 250) {
        expect(copy.phaseAt(timer, run, at)).toEqual(timerPhaseAt(timer, run, at));
        expect(copy.elapsedAt(timer, run, at)).toBe(timerElapsedMs(timer, run, at));
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(1000);
  });
});

describe('the timer screen', () => {
  it('counts down right with the device clock five minutes ahead or behind', async () => {
    for (const error of [minutes(5), -minutes(5)]) {
      calls = [];
      load(stateOf({ run: { status: 'running', startedAt: new Date(serverNow - 10_000).toISOString(), revision: 2 } }), { error });
      expect(text('[data-timer-clock]')).toBe('0:50');
      expect(text('[data-timer-label]')).toBe('Round 1 of 2');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(text('[data-timer-clock]')).toBe('0:47');
      await vi.advanceTimersByTimeAsync(39_000);
      expect(document.querySelector<HTMLElement>('[data-timer-screen]')!.hasAttribute('data-warning')).toBe(true);
      expect(text('[data-timer-clock]')).toBe('0:08');
      vi.clearAllTimers();
    }
  });
  it('reads the state each second while visible, and not while hidden', async () => {
    load(stateOf());
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads()).toBe(6);
    expect(calls[0]!.init).toMatchObject({ cache: 'no-store', credentials: 'omit' });
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads()).toBe(6);
    hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toBe(7);
  });
  it('follows a start made elsewhere within a second', async () => {
    const screen = load(stateOf());
    await vi.advanceTimersByTimeAsync(0);
    expect(text('[data-timer-label]')).toBe('Ready');
    screen.set(stateOf({ prepSeconds: 10, run: { status: 'running', startedAt: new Date(Date.now()).toISOString(), revision: 2 } }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(text('[data-timer-label]')).toBe('Get ready');
    expect(text('[data-timer-clock]')).toBe('0:09');
  });
  it('stops and says so when the timer is gone', async () => {
    load(stateOf(), { server: () => ({ status: 404, body: { error: { code: 'not_found' } } }) });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(reads()).toBe(1);
    expect(text('[data-timer-note]')).toBe(t('timers/screen:gone'));
  });
  it('waits as long as a rate limit asks', async () => {
    load(stateOf(), { server: () => ({ status: 429, headers: { 'Retry-After': '10' } }) });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(reads()).toBe(2);
  });
  it('has no controls on the public page', async () => {
    load(stateOf());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(document.querySelectorAll('[data-action]')).toHaveLength(0);
    expect(posts()).toHaveLength(0);
  });
});

describe('sound, wake lock and full screen', () => {
  function audio() {
    const tones: number[] = [];
    let made = 0;
    const param = { value: 0, setValueAtTime() {}, exponentialRampToValueAtTime() {} };
    class FakeAudioContext {
      currentTime = 0; state = 'running'; destination = {};
      constructor() { made++; }
      resume() { return Promise.resolve(); }
      createGain() { return { gain: param, connect() {} }; }
      createOscillator() {
        let startedAt = 0;
        return { type: '', frequency: { value: 0 }, connect() {}, start(at: number) { startedAt = at; }, stop(at: number) { tones.push(Math.round((at - startedAt) * 100) / 100); } };
      }
    }
    vi.stubGlobal('AudioContext', FakeAudioContext);
    return { tones, made: () => made };
  }
  it('plays nothing before a tap, then three beeps at the warning and a long tone at each round\'s start and end', async () => {
    const sound = audio();
    // Round 1 has 10 s left: the warning (5 s) and the round's end pass before any tap.
    load(stateOf({ roundSeconds: 20, restSeconds: 10, warningSeconds: 5, run: { status: 'running', startedAt: new Date(serverNow - 10_000).toISOString(), revision: 2 } }));
    expect(document.querySelector<HTMLElement>('[data-timer-sound]')!.hidden).toBe(false);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(sound.made()).toBe(0);
    document.dispatchEvent(new Event('pointerdown'));
    expect(sound.made()).toBe(1);
    expect(document.querySelector<HTMLElement>('[data-timer-sound]')!.hidden).toBe(true);
    // The rest ends at 30 s: round 2 starts with a long tone.
    await vi.advanceTimersByTimeAsync(9_000);
    expect(sound.tones).toHaveLength(1);
    expect(sound.tones[0]).toBeGreaterThan(0.5);
    // Round 2's warning at 45 s: three short beeps.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sound.tones).toHaveLength(4);
    expect(sound.tones.slice(1).every((length) => length < 0.5)).toBe(true);
    // Round 2 ends at 50 s: the run is finished, with a long tone.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sound.tones).toHaveLength(5);
    expect(text('[data-timer-label]')).toBe('Finished');
  });
  it('stays quiet on a page that comes back into view mid-run', async () => {
    const sound = audio();
    const screen = load(stateOf({ roundSeconds: 20, warningSeconds: 5, run: { status: 'running', startedAt: new Date(serverNow).toISOString(), revision: 2 } }));
    document.dispatchEvent(new Event('pointerdown'));
    await vi.advanceTimersByTimeAsync(0);
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    // Hidden pages' timers are throttled: here, nothing runs for a while, then the page comes back in round 2.
    vi.setSystemTime(Date.now() + 55_000);
    screen.set(stateOf({ roundSeconds: 20, warningSeconds: 5, run: { status: 'running', startedAt: new Date(serverNow).toISOString(), revision: 2 } }));
    hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(200);
    expect(text('[data-timer-label]')).toBe('Round 2 of 2');
    expect(sound.tones).toHaveLength(0);
  });
  it('plays round 1\'s long tone when a timer with no get-ready time is started elsewhere', async () => {
    const sound = audio();
    const screen = load(stateOf());
    document.dispatchEvent(new Event('pointerdown'));
    await vi.advanceTimersByTimeAsync(0);
    screen.set(stateOf({ run: { status: 'running', startedAt: serverTime(), revision: 2 } }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(text('[data-timer-label]')).toBe('Round 1 of 2');
    expect(sound.tones).toHaveLength(1);
    expect(sound.tones[0]).toBeGreaterThan(0.5);
  });
  it('plays nothing while hidden, when it reads nothing', async () => {
    const sound = audio();
    load(stateOf({ roundSeconds: 20, warningSeconds: 5, run: { status: 'running', startedAt: new Date(serverNow).toISOString(), revision: 2 } }));
    document.dispatchEvent(new Event('pointerdown'));
    await vi.advanceTimersByTimeAsync(0);
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    // The redraw keeps running (throttled in a real browser) past the warning and round 1's end.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sound.tones).toHaveLength(0);
  });
  it('holds a wake lock where the browser has one, and asks again when the page comes back', async () => {
    const release: (() => void)[] = [];
    const request = vi.fn(async () => ({ addEventListener: (_: string, listener: () => void) => { release.push(listener); } }));
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request } });
    load(stateOf());
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledWith('screen');
    release[0]!();
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(2);
    Reflect.deleteProperty(navigator, 'wakeLock');
  });
  it('offers full screen only where the browser can', async () => {
    load(stateOf());
    expect(document.querySelector<HTMLElement>('[data-timer-fullscreen]')!.hidden).toBe(true);
    const enter = vi.fn(async () => {});
    Object.defineProperty(document.documentElement, 'requestFullscreen', { configurable: true, value: enter });
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: vi.fn(async () => {}) });
    load(stateOf());
    const button = document.querySelector<HTMLButtonElement>('[data-timer-fullscreen]')!;
    expect(button.hidden).toBe(false);
    button.click();
    expect(enter).toHaveBeenCalled();
    Reflect.deleteProperty(document, 'exitFullscreen');
    Reflect.deleteProperty(document.documentElement, 'requestFullscreen');
  });
});

describe("the display link's controls", () => {
  const running = (revision: number, startedAt = Date.now() - deviceError) =>
    stateOf({ run: { status: 'running', startedAt: new Date(startedAt).toISOString(), revision } });
  it('shows the actions the run allows and posts each with the run revision, without cookies', async () => {
    let next: TimerState = running(2);
    load(stateOf(), { controls: true, server: (call) => call.init.method === 'POST'
      ? { status: 200, body: { data: { ...(next = running(2)), serverTime: serverTime() } } }
      : { status: 200, body: { data: { ...(posts().length ? next : stateOf()), serverTime: serverTime() } } } });
    expect(visible()).toEqual(['start']);
    await click('start');
    const [post] = posts();
    expect(post!.path).toBe('/display/token/timers/k/run');
    expect(post!.init).toMatchObject({ method: 'POST', credentials: 'omit' });
    expect(JSON.parse(post!.init.body as string)).toEqual({ action: 'start', runRevision: 1 });
    expect(visible()).toEqual(['pause', 'reset']);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(text('[data-timer-label]')).toBe('Round 1 of 2');
    expect(visible()).toEqual(['pause', 'reset']);
  });
  it('reads the state again after a conflict, and shows the run as it is', async () => {
    let conflicted = false;
    load(stateOf(), { controls: true, server: (call) => {
      if (call.init.method === 'POST') { conflicted = true; return { status: 409, body: { error: { code: 'conflict', details: { reason: ['revision_conflict'] } } } }; }
      return { status: 200, body: { data: { ...(conflicted ? stateOf({ run: { status: 'paused', elapsedMs: 5_000, revision: 4 } }) : stateOf()), serverTime: serverTime() } } };
    } });
    await vi.advanceTimersByTimeAsync(0);
    const before = reads();
    await click('start');
    expect(reads()).toBe(before + 1);
    expect(text('[data-timer-note]')).toBe(t('timers/screen:conflict'));
    expect(visible()).toEqual(['resume', 'reset']);
    expect(document.querySelector<HTMLElement>('[data-timer-paused]')!.hidden).toBe(false);
  });
  it('on the read-only showcase, runs the countdown on this screen only, says so, and writes nothing more', async () => {
    load(stateOf(), { controls: true, server: (call) => call.init.method === 'POST'
      ? { status: 403, body: { error: { code: 'forbidden', details: { reason: ['demo_showcase_read_only'] } } } }
      : { status: 200, body: { data: { ...stateOf(), serverTime: serverTime() } } } });
    await vi.advanceTimersByTimeAsync(0);
    await click('start');
    expect(text('[data-timer-note]')).toBe(t('timers/screen:showcase'));
    expect(document.querySelector<HTMLElement>('[data-timer-note]')!.hidden).toBe(false);
    const readsThen = reads();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(text('[data-timer-label]')).toBe('Round 1 of 2');
    expect(text('[data-timer-clock]')).toBe('0:55');
    expect(reads()).toBe(readsThen);
    await click('pause');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(text('[data-timer-clock]')).toBe('0:55');
    expect(visible()).toEqual(['resume', 'reset']);
    await click('reset');
    expect(text('[data-timer-label]')).toBe('Ready');
    expect(posts()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(text('[data-timer-note]')).toBe(t('timers/screen:showcase'));
  });
  it('says the link no longer works when the run action is not found', async () => {
    load(stateOf(), { controls: true, server: (call) => call.init.method === 'POST'
      ? { status: 404, body: { error: { code: 'not_found' } } }
      : { status: 200, body: { data: { ...stateOf(), serverTime: serverTime() } } } });
    await click('start');
    expect(text('[data-timer-note]')).toBe(t('timers/screen:linkGone'));
  });
  it('says the timer is gone, not the link, when the timer was removed', async () => {
    let removed = false;
    load(stateOf(), { controls: true, server: (call) => {
      if (call.init.method === 'POST') { removed = true; return { status: 404, body: { error: { code: 'not_found' } } }; }
      return removed ? { status: 404, body: { error: { code: 'not_found' } } } : { status: 200, body: { data: { ...stateOf(), serverTime: serverTime() } } };
    } });
    await vi.advanceTimersByTimeAsync(0);
    await click('start');
    expect(text('[data-timer-note]')).toBe(t('timers/screen:gone'));
  });
  it('reads again without blaming another screen when the action no longer applies to an unchanged run', async () => {
    load(stateOf(), { controls: true, server: (call) => call.init.method === 'POST'
      ? { status: 409, body: { error: { code: 'conflict', details: { reason: ['run_state'] } } } }
      : { status: 200, body: { data: { ...stateOf(), serverTime: serverTime() } } } });
    await vi.advanceTimersByTimeAsync(0);
    const before = reads();
    await click('start');
    expect(reads()).toBe(before + 1);
    expect(document.querySelector<HTMLElement>('[data-timer-note]')!.hidden).toBe(true);
  });
  const pageChecks = () => calls.filter((call) => call.path === '/display/token/timers/k').length;
  it('after its link is replaced, stops after one check of its own page, says so, and reads no more', async () => {
    let replaced = false;
    load(stateOf(), { controls: true, server: (call) => call.path === '/display/token/timers/k'
      ? (replaced ? { status: 404, body: { error: { code: 'not_found' } } } : { status: 200 })
      : { status: 200, body: { data: { ...stateOf(), serverTime: serverTime() } } } });
    await vi.advanceTimersByTimeAsync(timerLinkCheckIntervalMs);
    expect(pageChecks()).toBe(1);
    expect(calls.find((call) => call.path === '/display/token/timers/k')!.init).toMatchObject({ cache: 'no-store', credentials: 'omit' });
    replaced = true;
    await vi.advanceTimersByTimeAsync(timerLinkCheckIntervalMs);
    expect(pageChecks()).toBe(2);
    expect(text('[data-timer-note]')).toBe('This page is no longer available. Scan the display link again.');
    const readsThen = reads();
    await vi.advanceTimersByTimeAsync(timerLinkCheckIntervalMs * 10);
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    hidden = false; document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(timerLinkCheckIntervalMs * 2);
    expect(pageChecks()).toBe(2);
    expect(reads()).toBe(readsThen);
  });
  it('waits as long as Retry-After says after a 429 on its link check, and keeps counting', async () => {
    let first = true;
    load(stateOf(), { controls: true, server: (call) => {
      if (call.path !== '/display/token/timers/k') return { status: 200, body: { data: { ...stateOf(), serverTime: serverTime() } } };
      if (first) { first = false; return { status: 429, headers: { 'Retry-After': '300' } }; }
      return { status: 200 };
    } });
    await vi.advanceTimersByTimeAsync(timerLinkCheckIntervalMs);
    expect(pageChecks()).toBe(1);
    await vi.advanceTimersByTimeAsync(299_000);
    expect(pageChecks()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pageChecks()).toBe(2);
    expect(document.querySelector<HTMLElement>('[data-timer-note]')!.hidden).toBe(true);
  });
  it('checks no link on the public screen, nor while hidden', async () => {
    load(stateOf());
    await vi.advanceTimersByTimeAsync(timerLinkCheckIntervalMs * 3);
    expect(calls.every((call) => call.path === '/timer/k/state')).toBe(true);
    load(stateOf(), { controls: true });
    hidden = true; document.dispatchEvent(new Event('visibilitychange'));
    calls = [];
    await vi.advanceTimersByTimeAsync(timerLinkCheckIntervalMs * 3);
    expect(calls).toHaveLength(0);
  });
  it("recognises the demo guard's read-only refusal", () => {
    expect(showcaseReadOnlyReason).toBe(showcaseReason);
  });
});
