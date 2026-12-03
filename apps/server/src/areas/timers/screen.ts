// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq } from 'drizzle-orm';
import { forGym, roundTimers } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { timerPublicKeySchema, type TimerState } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import { createTimerRuns, timerStateOf } from './run.js';

/** A timer as the display hub lists it: its key, for the page's path, and what its tile says. */
export interface TimerListing {
  readonly publicKey: string;
  readonly name: string;
  readonly rounds: number;
  readonly roundSeconds: number;
  readonly restSeconds: number;
}

const notFound = () => new AppError('not_found', 'Timer not found');

/**
 * What a timer screen reads and does, by the timer's public key within the resolved gym. A malformed key, an unknown
 * one and another gym's are all not found, alike. The state carries the server's time, so a screen whose clock is
 * off still counts down right.
 */
export function createTimerScreens(options: { scope?: typeof forGym; clock?: Clock } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const runs = createTimerRuns({ scope, clock });
  return {
    async state(gymId: string, key: string): Promise<TimerState> {
      if (!timerPublicKeySchema.safeParse(key).success) throw notFound();
      const [row] = await scope(gymId, (tx) => tx.select().from(roundTimers)
        .where(and(eq(roundTimers.gymId, gymId), eq(roundTimers.publicKey, key))));
      if (!row) throw notFound();
      return timerStateOf(row, clock.now());
    },
    /**
     * Applies a run action (Start, Pause, Resume or Reset) to the gym's timer with this key, under its run revision,
     * and answers the state after it. A stale revision is a revision conflict; an action that doesn't apply, a conflict.
     */
    async run(gymId: string, key: string, input: unknown): Promise<TimerState> {
      if (!timerPublicKeySchema.safeParse(key).success) throw notFound();
      const row = await runs.apply(gymId, { publicKey: key }, input);
      return timerStateOf(row, clock.now());
    },
    /** The gym's timers, oldest first, for the display hub's tiles. */
    async list(gymId: string): Promise<TimerListing[]> {
      return scope(gymId, (tx) => tx.select({ publicKey: roundTimers.publicKey, name: roundTimers.name, rounds: roundTimers.rounds,
        roundSeconds: roundTimers.roundSeconds, restSeconds: roundTimers.restSeconds }).from(roundTimers)
        .where(eq(roundTimers.gymId, gymId)).orderBy(asc(roundTimers.createdAt), asc(roundTimers.id)));
    },
  };
}
export type TimerScreens = ReturnType<typeof createTimerScreens>;

/** A duration as a countdown shows it: `m:ss`, or `h:mm:ss` from an hour on. */
export function clockText(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds)), h = Math.floor(whole / 3600), m = Math.floor((whole % 3600) / 60), s = whole % 60;
  const pad = (value: number) => String(value).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
