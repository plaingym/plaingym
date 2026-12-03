// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { timerElapsedMs, timerPhaseAt, timerTotalSeconds, type TimerRunState, type TimerShape } from './timer-phase.js';

// 3 rounds of 60 s with 20 s rests, a 10 s get-ready and a 15 s warning: 10 + 60 + 20 + 60 + 20 + 60 = 230 s.
const timer: TimerShape = { rounds: 3, roundSeconds: 60, restSeconds: 20, prepSeconds: 10, warningSeconds: 15 };
const start = Date.parse('2026-12-02T18:00:00Z');
const running = (elapsedMs = 0, startedAt: number = start): TimerRunState => ({ status: 'running', startedAt: new Date(startedAt).toISOString(), elapsedMs });
const at = (seconds: number, run: TimerRunState = running()) => timerPhaseAt(timer, run, start + seconds * 1000);
const phase = (seconds: number, run?: TimerRunState) => { const { phase, round, secondsLeft, warning } = at(seconds, run); return { phase, round, secondsLeft, warning }; };

describe('timerPhaseAt', () => {
  it('adds the get-ready countdown, every round and the rests between rounds', () => {
    expect(timerTotalSeconds(timer)).toBe(230);
    expect(timerTotalSeconds({ ...timer, rounds: 1 })).toBe(70);
    expect(timerTotalSeconds({ ...timer, prepSeconds: 0, restSeconds: 0 })).toBe(180);
  });
  it('shows an idle timer at its full length, whatever the time', () => {
    expect(timerPhaseAt(timer, { status: 'idle', startedAt: null, elapsedMs: 0 }, start + 99_000))
      .toEqual({ phase: 'idle', round: null, secondsLeft: 230, warning: false, paused: false, elapsedMs: 0, totalSeconds: 230 });
  });
  it('counts the get-ready down before round 1', () => {
    expect(phase(0)).toEqual({ phase: 'get_ready', round: null, secondsLeft: 10, warning: false });
    expect(phase(9.2)).toEqual({ phase: 'get_ready', round: null, secondsLeft: 1, warning: false });
    expect(phase(10)).toEqual({ phase: 'round', round: 1, secondsLeft: 60, warning: false });
  });
  it('starts on round 1 when there is no get-ready', () => {
    expect(timerPhaseAt({ ...timer, prepSeconds: 0 }, running(), start)).toMatchObject({ phase: 'round', round: 1, secondsLeft: 60 });
  });
  it('walks each round and the rest after it, with no rest after the last round', () => {
    expect(phase(59.5)).toEqual({ phase: 'round', round: 1, secondsLeft: 11, warning: true });
    expect(phase(70)).toEqual({ phase: 'rest', round: 1, secondsLeft: 20, warning: false });
    expect(phase(89.9)).toEqual({ phase: 'rest', round: 1, secondsLeft: 1, warning: false });
    expect(phase(90)).toEqual({ phase: 'round', round: 2, secondsLeft: 60, warning: false });
    expect(phase(150)).toEqual({ phase: 'rest', round: 2, secondsLeft: 20, warning: false });
    expect(phase(170)).toEqual({ phase: 'round', round: 3, secondsLeft: 60, warning: false });
    expect(phase(229.999)).toEqual({ phase: 'round', round: 3, secondsLeft: 1, warning: true });
    expect(phase(230)).toEqual({ phase: 'finished', round: null, secondsLeft: 0, warning: false });
  });
  it('skips rests of zero seconds', () => {
    const noRest = { ...timer, restSeconds: 0 };
    expect(timerPhaseAt(noRest, running(), start + 70_000)).toMatchObject({ phase: 'round', round: 2, secondsLeft: 60 });
  });
  it('turns the warning on for the last warning seconds of each round only', () => {
    expect(phase(54)).toMatchObject({ round: 1, secondsLeft: 16, warning: false });
    expect(phase(55)).toMatchObject({ round: 1, secondsLeft: 15, warning: true });
    expect(phase(135)).toMatchObject({ round: 2, secondsLeft: 15, warning: true });
    expect(phase(75)).toMatchObject({ phase: 'rest', warning: false });
    expect(timerPhaseAt({ ...timer, warningSeconds: 0 }, running(), start + 69_900)).toMatchObject({ phase: 'round', warning: false });
  });
  it('stays finished however long after the end', () => {
    expect(at(86_400)).toMatchObject({ phase: 'finished', secondsLeft: 0, elapsedMs: 230_000 });
  });
  it('holds a paused run where it stopped and continues from there once resumed', () => {
    const paused: TimerRunState = { status: 'paused', startedAt: null, elapsedMs: 75_000 };
    expect(phase(500, paused)).toEqual({ phase: 'rest', round: 1, secondsLeft: 15, warning: false });
    expect(at(500, paused).paused).toBe(true);
    // Resumed 400 s after the start: 75 s counted before, then 5 s more of the rest and 10 s into round 2.
    const resumed = running(75_000, start + 400_000);
    expect(phase(400, resumed)).toEqual({ phase: 'rest', round: 1, secondsLeft: 15, warning: false });
    expect(phase(415, resumed)).toEqual({ phase: 'round', round: 2, secondsLeft: 60, warning: false });
    expect(phase(425, resumed)).toEqual({ phase: 'round', round: 2, secondsLeft: 50, warning: false });
    expect(at(415, resumed).paused).toBe(false);
  });
  it('never counts backwards when the clock is behind the start', () => {
    expect(timerElapsedMs(timer, running(5_000), start - 60_000)).toBe(5_000);
    expect(phase(-60, running(5_000))).toEqual({ phase: 'get_ready', round: null, secondsLeft: 5, warning: false });
  });
  it('accepts the start as epoch milliseconds too', () => {
    expect(timerPhaseAt(timer, { status: 'running', startedAt: start, elapsedMs: 0 }, start + 10_000)).toMatchObject({ phase: 'round', round: 1 });
  });
});
