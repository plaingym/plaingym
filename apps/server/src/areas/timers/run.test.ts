// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { auditEvents, RevisionConflictError, roundTimers, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError } from '@plaingym/shared';
import { timerPhaseAt } from '@plaingym/shared/timer-phase';
import { TestClock } from '../../core/clock.js';
import { createTimerRuns, nextRun, timerStateOf, type StoredRun } from './run.js';

const timer = { rounds: 2, roundSeconds: 60, restSeconds: 30, prepSeconds: 10, warningSeconds: 10 };
const at = (seconds: number) => new Date(Date.UTC(2026, 11, 2, 18, 0, seconds));
const idle: StoredRun = { status: 'idle', startedAt: null, elapsedMs: 0 };

describe('run transitions', () => {
  it('starts an idle run, pauses with the time counted, resumes and resets', () => {
    const running = nextRun(timer, idle, 'start', at(0))!;
    expect(running).toEqual({ status: 'running', startedAt: at(0), elapsedMs: 0 });
    const paused = nextRun(timer, running, 'pause', at(25))!;
    expect(paused).toEqual({ status: 'paused', startedAt: null, elapsedMs: 25_000 });
    const resumed = nextRun(timer, paused, 'resume', at(100))!;
    expect(resumed).toEqual({ status: 'running', startedAt: at(100), elapsedMs: 25_000 });
    expect(nextRun(timer, resumed, 'pause', at(110))).toEqual({ status: 'paused', startedAt: null, elapsedMs: 35_000 });
    expect(nextRun(timer, resumed, 'reset', at(110))).toEqual(idle);
  });
  it('never moves backwards: pausing keeps at least what was counted, and a clock behind the start counts nothing more', () => {
    const resumed: StoredRun = { status: 'running', startedAt: at(100), elapsedMs: 25_000 };
    expect(nextRun(timer, resumed, 'pause', at(90))).toEqual({ status: 'paused', startedAt: null, elapsedMs: 25_000 });
  });
  it('counts no more than the run length, and a finished run starts again from the top', () => {
    const running: StoredRun = { status: 'running', startedAt: at(0), elapsedMs: 0 };
    expect(nextRun(timer, running, 'pause', at(3_600))).toEqual({ status: 'paused', startedAt: null, elapsedMs: 160_000 });
    expect(nextRun(timer, running, 'start', at(3_600))).toEqual({ status: 'running', startedAt: at(3_600), elapsedMs: 0 });
  });
  it('refuses an action that does not apply to the run as it stands', () => {
    const running: StoredRun = { status: 'running', startedAt: at(0), elapsedMs: 0 };
    const paused: StoredRun = { status: 'paused', startedAt: null, elapsedMs: 5_000 };
    expect(nextRun(timer, running, 'start', at(5))).toBeNull();
    expect(nextRun(timer, running, 'resume', at(5))).toBeNull();
    expect(nextRun(timer, paused, 'pause', at(5))).toBeNull();
    expect(nextRun(timer, paused, 'start', at(5))).toBeNull();
    expect(nextRun(timer, idle, 'pause', at(5))).toBeNull();
    expect(nextRun(timer, idle, 'resume', at(5))).toBeNull();
  });
});

const db = useTestDatabase(), factory = createFactories(db);
async function fixture() {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const row = await factory('roundTimers', gymId, timer);
  return { gymId, row };
}
describe('run actions', () => {
  it('apply in order under the run revision, keep the time across pause and resume, and are not audited', async () => {
    const f = await fixture(), clock = new TestClock(at(0).toISOString()), runs = createTimerRuns({ scope: db.forGym, clock });
    const started = await runs.apply(f.gymId, { id: f.row.id }, { action: 'start', runRevision: 1 });
    expect(started).toMatchObject({ runStatus: 'running', runElapsedMs: 0, runRevision: 2 });
    clock.set(at(40).toISOString());
    const paused = await runs.apply(f.gymId, { publicKey: f.row.publicKey }, { action: 'pause', runRevision: 2 });
    expect(paused).toMatchObject({ runStatus: 'paused', runStartedAt: null, runElapsedMs: 40_000, runRevision: 3 });
    clock.set(at(500).toISOString());
    const resumed = await runs.apply(f.gymId, { id: f.row.id }, { action: 'resume', runRevision: 3 });
    expect(resumed).toMatchObject({ runStatus: 'running', runElapsedMs: 40_000, runRevision: 4 });
    // 10 s get ready, then 40 s before the pause and 20 s since: round 1 has 10 s left, inside its warning.
    expect(timerPhaseAt(timer, timerStateOf(resumed, at(520)).run, at(520).getTime()))
      .toMatchObject({ phase: 'round', round: 1, secondsLeft: 10, warning: true, paused: false });
    expect(await db.forGym(f.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.gymId, f.gymId)))).toEqual([]);
  });
  it('refuses a stale run revision as a conflict and leaves the run as it was', async () => {
    const f = await fixture(), runs = createTimerRuns({ scope: db.forGym, clock: new TestClock(at(0).toISOString()) });
    await runs.apply(f.gymId, { id: f.row.id }, { action: 'start', runRevision: 1 });
    await expect(runs.apply(f.gymId, { id: f.row.id }, { action: 'reset', runRevision: 1 })).rejects.toBeInstanceOf(RevisionConflictError);
    const [row] = await db.forGym(f.gymId, (tx) => tx.select().from(roundTimers).where(eq(roundTimers.id, f.row.id)));
    expect(row).toMatchObject({ runStatus: 'running', runRevision: 2 });
  });
  it('refuses an action that does not apply as a conflict', async () => {
    const f = await fixture(), runs = createTimerRuns({ scope: db.forGym, clock: new TestClock(at(0).toISOString()) });
    const error = await runs.apply(f.gymId, { id: f.row.id }, { action: 'pause', runRevision: 1 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'conflict' });
  });
  it('does not find another gym\'s timer or a malformed key', async () => {
    const a = await fixture(), b = await fixture(), runs = createTimerRuns({ scope: db.forGym, clock: new TestClock(at(0).toISOString()) });
    for (const selector of [{ id: b.row.id }, { publicKey: b.row.publicKey }, { publicKey: 'not a key' }]) {
      await expect(runs.apply(a.gymId, selector, { action: 'start', runRevision: 1 })).rejects.toMatchObject({ code: 'not_found' });
    }
    const [row] = await db.forGym(b.gymId, (tx) => tx.select().from(roundTimers).where(eq(roundTimers.id, b.row.id)));
    expect(row).toMatchObject({ runStatus: 'idle', runRevision: 1 });
  });
});
