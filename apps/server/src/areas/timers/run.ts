// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Reviewed expression: a settings save moves the timer's own run revision on.
import { and, eq, sql } from 'drizzle-orm';
import { forGym, RevisionConflictError, roundTimers } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { roundTimerSchema, timerRunRequestSchema, timerStateSchema, type RoundTimer, type TimerRun, type TimerRunAction,
  type TimerState } from '@plaingym/shared/contracts';
import { timerElapsedMs, timerTotalSeconds, type TimerShape } from '@plaingym/shared/timer-phase';
import { clock as defaultClock } from '../../core/clock.js';

export type RoundTimerRow = typeof roundTimers.$inferSelect;
/** The stored run: idle, running since `startedAt` with `elapsedMs` counted before it, or paused at `elapsedMs`. */
export interface StoredRun {
  readonly status: 'idle' | 'running' | 'paused';
  readonly startedAt: Date | null;
  readonly elapsedMs: number;
}

const idle: StoredRun = { status: 'idle', startedAt: null, elapsedMs: 0 };
const asState = (run: StoredRun) => ({ status: run.status, startedAt: run.startedAt?.getTime() ?? null, elapsedMs: run.elapsedMs });
const finished = (timer: TimerShape, run: StoredRun, now: Date) =>
  run.status !== 'idle' && timerElapsedMs(timer, asState(run), now.getTime()) >= timerTotalSeconds(timer) * 1000;

/**
 * The run after an action at `now`, or null when the action doesn't apply to the run as it stands: Start needs an idle
 * or finished run (a finished one starts again from the top), Pause a running one, Resume a paused one; Reset always
 * applies. Pausing keeps everything counted so far, never more than the run's length and never less than before.
 */
export function nextRun(timer: TimerShape, run: StoredRun, action: TimerRunAction, now: Date): StoredRun | null {
  switch (action) {
    case 'start':
      return run.status === 'idle' || finished(timer, run, now) ? { status: 'running', startedAt: now, elapsedMs: 0 } : null;
    case 'pause':
      return run.status === 'running'
        ? { status: 'paused', startedAt: null, elapsedMs: Math.max(run.elapsedMs, timerElapsedMs(timer, asState(run), now.getTime())) }
        : null;
    case 'resume':
      return run.status === 'paused' ? { status: 'running', startedAt: now, elapsedMs: run.elapsedMs } : null;
    case 'reset':
      return idle;
  }
}

/**
 * The run columns a settings save writes: saving a timer's settings resets its run, and the run revision moves on so
 * a control still holding the old run is refused.
 */
export const resetRunColumns = () => ({
  runStatus: 'idle' as const, runStartedAt: null, runElapsedMs: 0, runRevision: sql<number>`${roundTimers.runRevision} + 1`,
});

const storedRun = (row: RoundTimerRow): StoredRun => ({ status: row.runStatus as StoredRun['status'], startedAt: row.runStartedAt, elapsedMs: row.runElapsedMs });
export function timerRunOf(row: RoundTimerRow): TimerRun {
  return { status: row.runStatus as TimerRun['status'], startedAt: row.runStartedAt?.toISOString() ?? null,
    elapsedMs: row.runElapsedMs, revision: row.runRevision };
}
const settingsOf = (row: RoundTimerRow) => ({ name: row.name, rounds: row.rounds, roundSeconds: row.roundSeconds,
  restSeconds: row.restSeconds, prepSeconds: row.prepSeconds, warningSeconds: row.warningSeconds });
/** A stored timer as staff read it. */
export function roundTimerOf(row: RoundTimerRow): RoundTimer {
  return roundTimerSchema.parse({ id: row.id, ...settingsOf(row), publicKey: row.publicKey, run: timerRunOf(row),
    revision: row.revision, createdAt: row.createdAt.toISOString() });
}
/** What a timer screen reads: settings, run and the server's time, without IDs. */
export function timerStateOf(row: RoundTimerRow, now: Date): TimerState {
  return timerStateSchema.parse({ ...settingsOf(row), run: timerRunOf(row), serverTime: now.toISOString() });
}

export type TimerSelector = { readonly id: string } | { readonly publicKey: string };

/**
 * Applies a run action under the timer's row lock: the request's run revision must be the stored one (else a revision
 * conflict, 409), and the action must apply to the run as it stands (else a conflict). An unknown timer, or one of
 * another gym, is not found. Run actions aren't audited.
 */
export function createTimerRuns(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return {
    async apply(gymId: string, timer: TimerSelector, input: unknown): Promise<RoundTimerRow> {
      const { action, runRevision } = timerRunRequestSchema.parse(input);
      if ('publicKey' in timer && !/^[A-Za-z0-9_-]{22}$/.test(timer.publicKey)) throw new AppError('not_found', 'Timer not found');
      return scope(gymId, async (tx) => {
        const match = and(eq(roundTimers.gymId, gymId), 'id' in timer ? eq(roundTimers.id, timer.id) : eq(roundTimers.publicKey, timer.publicKey));
        const [row] = await tx.select().from(roundTimers).where(match).for('update');
        if (!row) throw new AppError('not_found', 'Timer not found');
        if (row.runRevision !== runRevision) throw new RevisionConflictError();
        const now = clock.now(), next = nextRun(row, storedRun(row), action, now);
        if (!next) throw new AppError('conflict', 'The timer is not in a state for that action.', { reason: ['run_state'] });
        const [updated] = await tx.update(roundTimers).set({ runStatus: next.status, runStartedAt: next.startedAt,
          runElapsedMs: next.elapsedMs, runRevision: row.runRevision + 1 })
          .where(and(eq(roundTimers.gymId, gymId), eq(roundTimers.id, row.id))).returning();
        return updated!;
      });
    },
  };
}
