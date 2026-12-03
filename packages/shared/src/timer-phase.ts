// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Where a round timer's shared run stands at a moment. Pure and dependency-free, so the admin, the server and a
 * standalone browser script all compute the same phase from the same state.
 *
 * A run is one countdown of segments: the get-ready countdown (when set), then each round, with a rest after every
 * round but the last (when set). A running run has counted `elapsedMs` before `startedAt` and keeps counting from it;
 * a paused one holds `elapsedMs`; an idle one hasn't started.
 */
export interface TimerShape {
  readonly rounds: number;
  readonly roundSeconds: number;
  readonly restSeconds: number;
  readonly prepSeconds: number;
  readonly warningSeconds: number;
}
export type TimerRunStatus = 'idle' | 'running' | 'paused';
export interface TimerRunState {
  readonly status: TimerRunStatus;
  /** The instant a running run last started or resumed (ISO 8601, or epoch milliseconds); null unless running. */
  readonly startedAt: string | number | null;
  /** Time counted before `startedAt` (running) or in all (paused). */
  readonly elapsedMs: number;
}
export type TimerPhase =
  | { readonly phase: 'idle'; readonly round: null; readonly secondsLeft: number; readonly warning: false }
  | { readonly phase: 'get_ready'; readonly round: null; readonly secondsLeft: number; readonly warning: false }
  | { readonly phase: 'round'; readonly round: number; readonly secondsLeft: number; readonly warning: boolean }
  /** The rest after round `round`. */
  | { readonly phase: 'rest'; readonly round: number; readonly secondsLeft: number; readonly warning: false }
  | { readonly phase: 'finished'; readonly round: null; readonly secondsLeft: 0; readonly warning: false };
export type TimerPhaseAt = TimerPhase & {
  /** Whether the run is paused at this phase. */
  readonly paused: boolean;
  /** Time counted into the run, never more than its total. */
  readonly elapsedMs: number;
  readonly totalSeconds: number;
};

/** The whole run's length in seconds: get-ready, every round and the rests between rounds. */
export function timerTotalSeconds(timer: TimerShape): number {
  return timer.prepSeconds + timer.rounds * timer.roundSeconds + (timer.rounds - 1) * timer.restSeconds;
}

const instantMs = (value: string | number) => typeof value === 'number' ? value : Date.parse(value);

/**
 * Time counted into a run at `nowMs`, between 0 and the run's total. A clock behind `startedAt` counts nothing
 * since then, so a run never moves backwards.
 */
export function timerElapsedMs(timer: TimerShape, run: TimerRunState, nowMs: number): number {
  if (run.status === 'idle') return 0;
  const since = run.status === 'running' && run.startedAt !== null ? Math.max(0, nowMs - instantMs(run.startedAt)) : 0;
  const elapsed = run.elapsedMs + (Number.isFinite(since) ? since : 0);
  return Math.min(Math.max(0, elapsed), timerTotalSeconds(timer) * 1000);
}

/** Whole seconds a countdown shows for `ms` left: 0.2 s left shows 1, exactly 0 shows 0. */
const shownSeconds = (ms: number) => Math.ceil(ms / 1000);

/**
 * The phase, the seconds its countdown shows and whether the round's warning is on, at `nowMs` (the server's time
 * as the screen knows it). The warning is on for the last `warningSeconds` of each round.
 */
export function timerPhaseAt(timer: TimerShape, run: TimerRunState, nowMs: number): TimerPhaseAt {
  const totalSeconds = timerTotalSeconds(timer), paused = run.status === 'paused';
  if (run.status === 'idle')
    return { phase: 'idle', round: null, secondsLeft: totalSeconds, warning: false, paused: false, elapsedMs: 0, totalSeconds };
  const elapsedMs = timerElapsedMs(timer, run, nowMs);
  const extra = { paused, elapsedMs, totalSeconds };
  let offset = elapsedMs;
  const prepMs = timer.prepSeconds * 1000, roundMs = timer.roundSeconds * 1000, restMs = timer.restSeconds * 1000;
  if (offset < prepMs) return { phase: 'get_ready', round: null, secondsLeft: shownSeconds(prepMs - offset), warning: false, ...extra };
  offset -= prepMs;
  for (let round = 1; round <= timer.rounds; round++) {
    if (offset < roundMs) {
      const left = roundMs - offset;
      return { phase: 'round', round, secondsLeft: shownSeconds(left), warning: timer.warningSeconds > 0 && left <= timer.warningSeconds * 1000, ...extra };
    }
    offset -= roundMs;
    if (round === timer.rounds) break;
    if (offset < restMs) return { phase: 'rest', round, secondsLeft: shownSeconds(restMs - offset), warning: false, ...extra };
    offset -= restMs;
  }
  return { phase: 'finished', round: null, secondsLeft: 0, warning: false, ...extra };
}
