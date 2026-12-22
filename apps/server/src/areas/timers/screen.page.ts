// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import type { Translator } from '@plaingym/shared';
import type { BrandScheme } from '@plaingym/shared/brand';
import type { TimerState } from '@plaingym/shared/contracts';
import { timerPhaseAt, type TimerPhaseAt } from '@plaingym/shared/timer-phase';
import { currentFormattingLocale, currentLanguage } from '../../core/context-locale.js';
import { clockText } from './screen.js';

/** The timer screen's script, served from the app so the page runs under the strict policy below. */
export const timerScreenScriptPath = '/public/timers/screen.js';
/** Timer screens load their styles and script from the app only, and read and post to it only. */
export const timerScreenDirectives = ["default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "connect-src 'self'", "img-src 'self'",
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"];
/** The run actions a screen with controls offers, in the order it shows them. */
export const timerScreenActions = ['start', 'pause', 'resume', 'reset'] as const;
/**
 * The message templates the script fills in, by key. Each is rendered with its placeholders kept (`{round}`), so the
 * script and the server say the same thing.
 */
const messageKeys = ['idle', 'getReady', 'round', 'rest', 'restNext', 'finished', 'summary', 'summaryRest', 'conflict', 'runFailed',
  'linkGone', 'gone', 'offline', 'showcase', 'enableSound', 'fullScreen', 'exitFullScreen'] as const;
const placeholders = { round: '{round}', rounds: '{rounds}', rest: '{rest}' };

const key = (name: string) => `timers/screen:${name}`;
/** The line above the clock: the phase, with the round where there is one. */
export function phaseLabel(phase: TimerPhaseAt, rounds: number, t: Translator): string {
  switch (phase.phase) {
    case 'idle': return t(key('idle'));
    case 'get_ready': return t(key('getReady'));
    case 'round': return t(key('round'), { round: String(phase.round), rounds: String(rounds) });
    case 'rest': return t(key('rest'));
    case 'finished': return t(key('finished'));
  }
}
/** The timer's shape in one line, such as `5 × 3:00, rest 1:00`. */
export function timerSummary(timer: { rounds: number; roundSeconds: number; restSeconds: number }, t: Translator): string {
  const values = { rounds: String(timer.rounds), round: clockText(timer.roundSeconds), rest: clockText(timer.restSeconds) };
  return timer.restSeconds > 0 && timer.rounds > 1 ? t(key('summaryRest'), values) : t(key('summary'), values);
}
/** The line under the clock: the next round while resting, else the timer's shape. */
function detailLine(state: TimerState, phase: TimerPhaseAt, t: Translator): string {
  return phase.phase === 'rest'
    ? t(key('restNext'), { round: String(phase.round + 1), rounds: String(state.rounds) })
    : timerSummary(state, t);
}
/** Idle shows the first round's length; every other phase its own seconds left. */
const shownClock = (state: TimerState, phase: TimerPhaseAt) => clockText(phase.phase === 'idle' ? state.roundSeconds : phase.secondsLeft);

const control = 'inline-flex min-h-14 min-w-28 items-center justify-center rounded-xl px-6 py-3 text-xl font-semibold sm:text-2xl outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring disabled:bg-muted disabled:text-muted-foreground';
// The filled button has no border, so a disabled one keeps its edge with an inset ring.
const primaryControl = `${control} bg-primary text-primary-foreground hover:not-disabled:bg-primary/90 disabled:ring-1 disabled:ring-inset disabled:ring-border`;
const secondaryControl = `${control} border border-border bg-background text-foreground hover:not-disabled:bg-muted`;
const tool = 'inline-flex min-h-11 items-center justify-center rounded-lg border border-border bg-background px-4 py-2 text-lg font-semibold text-foreground hover:bg-muted outline-offset-2 sm:text-2xl focus-visible:outline-2 focus-visible:outline-ring';

export interface TimerScreenPageInput {
  readonly gymName: string;
  /** The light or dark look the gym chose for its displays; unset follows the device. */
  readonly scheme?: BrandScheme | undefined;
  readonly state: TimerState;
  /** `/timer/{key}/state`, which the script reads each second. */
  readonly statePath: string;
  /** The display link's run action path; only a screen under the display link has controls. */
  readonly runPath?: string;
  /** The display hub's path, linked from a screen under the display link. */
  readonly hubPath?: string;
  readonly t: Translator;
}

/**
 * A timer screen, sized for a tablet or TV across the room and still usable on a phone: the phase, a large countdown
 * and the next step, as the server's state stands now. The script (`screen.browser.ts`) keeps it counting, beeps
 * after the first tap, keeps the screen awake and offers full screen. The page carries `noindex` and `no-referrer`
 * beside the response headers. With `runPath` it adds Start, Pause, Resume and Reset.
 */
export function timerScreenPage(input: TimerScreenPageInput): string {
  const { state, t } = input;
  const phase = timerPhaseAt(state, state.run, Date.parse(state.serverTime));
  const message = (name: (typeof messageKeys)[number]) => h('span', { 'data-message': name }, t(key(name), placeholders));
  const controls = input.runPath
    ? h('div', { role: 'group', 'aria-label': t(key('controls')), class: 'flex flex-wrap justify-center gap-3 sm:gap-4' },
      ...timerScreenActions.map((action) => h('button', { type: 'button', 'data-action': action, hidden: true,
        class: action === 'reset' ? secondaryControl : primaryControl }, t(key(action)))))
    : null;
  return '<!doctype html>' + h('html', { lang: currentLanguage(), class: input.scheme ?? 'theme-system' },
    h('head', null, h('meta', { charset: 'utf-8' }), h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
      h('meta', { name: 'color-scheme', content: input.scheme ?? 'light dark' }), h('meta', { name: 'robots', content: 'noindex, nofollow' }),
      h('meta', { name: 'referrer', content: 'no-referrer' }), h('title', null, `${state.name} · ${input.gymName}`),
      h('link', { rel: 'stylesheet', href: '/public/pages/styles.css' }), h('link', { rel: 'stylesheet', href: '/public/pages/theme.css?screen=display' }),
      h('script', { src: timerScreenScriptPath, defer: true })),
    h('body', { class: 'm-0 min-h-screen bg-background text-foreground' },
      h('main', { 'data-timer-screen': '', 'data-state-url': input.statePath, ...(input.runPath ? { 'data-run-url': input.runPath } : {}),
        'data-initial': JSON.stringify(state), 'data-locale': currentFormattingLocale(), 'data-phase': phase.phase,
        // Present or absent, for the `group-data-*` variants (the stylesheet's class scan takes no `=`).
        ...(phase.phase === 'rest' ? { 'data-rest': '' } : {}), ...(phase.warning ? { 'data-warning': '' } : {}),
        ...(phase.paused ? { 'data-paused': '' } : {}),
        class: 'group mx-auto flex min-h-screen w-full max-w-7xl flex-col gap-4 px-4 py-4 sm:gap-6 sm:px-8 sm:py-6' },
      h('header', { class: 'flex flex-wrap items-start justify-between gap-3' },
        h('div', { class: 'min-w-0 space-y-1' },
          h('p', { class: 'break-words text-lg font-semibold text-muted-foreground sm:text-2xl' }, input.gymName),
          h('h1', { class: 'break-words text-2xl font-bold sm:text-4xl' }, state.name)),
        h('div', { class: 'flex flex-wrap gap-2' },
          h('button', { type: 'button', 'data-timer-sound': '', hidden: true, class: tool }, t(key('enableSound'))),
          h('button', { type: 'button', 'data-timer-fullscreen': '', hidden: true, class: tool }, t(key('fullScreen'))))),
      h('section', { class: 'flex flex-1 flex-col items-center justify-center gap-2 text-center sm:gap-4' },
        h('p', { 'data-timer-label': '', 'aria-live': 'polite',
          class: 'break-words text-3xl font-bold sm:text-5xl lg:text-6xl group-data-rest:text-sky-700 dark:group-data-rest:text-sky-300' },
        phaseLabel(phase, state.rounds, t)),
        h('p', { 'data-timer-clock': '', role: 'timer',
          class: 'm-0 font-bold leading-none tabular-nums text-[22vw] sm:text-[18vw] group-data-rest:text-sky-700 dark:group-data-rest:text-sky-300 group-data-warning:text-amber-600 dark:group-data-warning:text-amber-400 group-data-paused:opacity-60' },
        shownClock(state, phase)),
        h('p', { 'data-timer-paused': '', hidden: !phase.paused, class: 'text-2xl font-semibold uppercase tracking-wide sm:text-4xl' }, t(key('paused'))),
        h('p', { 'data-timer-detail': '', class: 'break-words text-xl text-muted-foreground sm:text-3xl' }, detailLine(state, phase, t))),
      h('p', { 'data-timer-note': '', role: 'status', hidden: true,
        class: 'mx-auto max-w-3xl rounded-xl border border-border bg-card px-4 py-3 text-center text-xl text-card-foreground sm:text-2xl' }),
      controls,
      h('noscript', null, h('p', { class: 'text-center text-lg' }, t(key('noScript')))),
      h('footer', { class: 'flex flex-wrap justify-center gap-4 text-lg' },
        input.hubPath ? h('a', { href: input.hubPath, class: 'inline-flex min-h-11 items-center underline' }, t(key('hub'))) : null,
        h('a', { href: '/source', class: 'inline-flex min-h-11 items-center underline', rel: 'noreferrer' }, t(key('source')))),
      h('div', { hidden: true, 'data-messages': '' }, ...messageKeys.map(message))))).toString();
}
