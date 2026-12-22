// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- Fixtures place audit rows by the database's own time.
import { sql } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { caughtUpFirst, createAuditCatchup, createCatchupRuns, type AroundPage, type AuditCatchupStep } from '../../core/audit-catchup.js';
import { inBackground } from '../../core/background.js';
import { TestClock } from '../../core/clock.js';
import { setLogSink } from '../../core/log.js';
import { JobDeferred } from '../../infra/jobs/deferred.js';
import { createRunnerJobs } from '../billing/runner/runner.jobs.js';
import { redactEarlierJob } from '../members/erasure-redaction.js';
import { createErasureJobs } from '../members/members.routes.js';
import { createLeftoverPasswordJob } from '../staff/profiles.jobs.js';
import { auditCatchupSteps, startAuditCatchup } from './audit-catchup.steps.js';
import { atomicJson } from './backups.files.js';
import { RestoreGate } from './restore.gate.js';

const database = useTestDatabase(), factory = createFactories(database);
const action = 'test.state.changed';
const directories: string[] = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

async function logged<T>(run: (lines: Record<string, unknown>[]) => Promise<T>) {
  const lines: Record<string, unknown>[] = [], previous = setLogSink(line => { lines.push(JSON.parse(line) as Record<string, unknown>); });
  try { await run(lines); } finally { setLogSink(previous); }
  return lines;
}
/** A gym with four audit rows, read one a page, and an app whose first step holds its second page until `release`. */
async function longRun(around?: AroundPage) {
  const gym = await factory('gyms', uuidv7()), ids: string[] = [];
  for (const minutes of [400, 300, 200, 100]) {
    const id = uuidv7();
    ids.push(id);
    await database.forGym(gym.id, tx => tx.insert(auditEvents).values({ id, gymId: gym.id, actorKind: 'system', action, targetType: 'test',
      targetId: uuidv7(), occurredAt: new Date(), createdAt: sql`now() - make_interval(mins => ${minutes})` }));
  }
  const reached = Promise.withResolvers<void>(), held = Promise.withResolvers<void>(), first: string[] = [], second: string[] = [];
  const steps: AuditCatchupStep[] = [
    { key: 'a_first', actions: [action], async apply(_tx, _gymId, rows) {
      first.push(...rows.map(row => row.id));
      if (first.length === 2) { reached.resolve(); await held.promise; }
    } },
    { key: 'b_second', actions: [action], async apply(_tx, _gymId, rows) { second.push(...rows.map(row => row.id)); } },
  ];
  /** Another `steps` function is another process: it knows nothing of the gym. */
  const start = (runs = createCatchupRuns(around, message => new JobDeferred(message))) => ({ runs,
    engine: createAuditCatchup({ steps: () => steps, scope: database.forGym, pageSize: 1, requestWaitMs: 100, runs }) });
  const marks = () => database.forGym(gym.id, tx => tx.select({ step: auditCatchupMarks.step, id: auditCatchupMarks.readId }).from(auditCatchupMarks));
  return { gymId: gym.id, ids, first, second, reached: reached.promise, release: held.resolve, start, marks };
}
const cut = (gymId: string, level: string) => ({ level, event: 'audit_catchup.cut_short', gymId, steps: 'a_first, b_second' });

it('ends after the running page when the app stops, and the next start goes on from the mark', async () => {
  const f = await longRun(), { engine, runs } = f.start();
  const lines = await logged(async () => {
    // The request stops waiting and the run goes on without it.
    expect(await engine.ensureCaughtUp(f.gymId)).toEqual(['a_first', 'b_second']);
    await f.reached;
    let stopped = false;
    const stopping = runs.stop().then(() => { stopped = true; });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(stopped).toBe(false);
    f.release();
    await stopping;
  });
  expect(lines).toMatchObject([{ event: 'audit_catchup.request_went_on' }, cut(f.gymId, 'info')]);
  expect([f.first, f.second]).toEqual([f.ids.slice(0, 2), []]);
  expect(await f.marks()).toEqual([{ step: 'a_first', id: f.ids[1] }]);
  // Nothing starts once the app has stopped.
  await logged(async () => { expect(await engine.ensureCaughtUp(f.gymId)).toEqual(['a_first', 'b_second']); });
  expect(f.first).toHaveLength(2);

  // The mark's own row lies in the overlap every run reads again; the first one doesn't.
  f.first.length = 0;
  expect(await inBackground(() => f.start().engine.ensureCaughtUp(f.gymId))).toEqual([]);
  expect([f.first, f.second]).toEqual([f.ids.slice(1), f.ids]);
});

it('lets a restore wait for the running page only, then goes on from the mark if the restore ends without one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'catchup-gate-')); directories.push(root);
  const gate = new RestoreGate(root), f = await longRun(page => gate.activity(page)), { engine } = f.start();
  const restore = new RestoreGate(root);
  const lines = await logged(async () => {
    expect(await engine.ensureCaughtUp(f.gymId)).toEqual(['a_first', 'b_second']);
    await f.reached;
    await atomicJson(gate.statePath, { phase: 'verified' });
    let drained = false;
    const closing = restore.close().then(() => { drained = true; });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(drained).toBe(false);
    f.release();
    await closing;
    // While the restore has the database, no page starts.
    expect(await inBackground(() => engine.ensureCaughtUp(f.gymId))).toEqual(['a_first', 'b_second']);
  });
  expect(lines.filter(line => line.event !== 'audit_catchup.request_went_on')).toMatchObject([cut(f.gymId, 'warn'), cut(f.gymId, 'warn')]);
  expect([f.first, f.second]).toEqual([f.ids.slice(0, 2), []]);
  expect(await f.marks()).toEqual([{ step: 'a_first', id: f.ids[1] }]);

  await atomicJson(gate.statePath, { phase: 'complete' });
  restore.reopen();
  f.first.length = 0;
  // At once: being cut short is no failure to wait a minute after.
  expect(await inBackground(() => engine.ensureCaughtUp(f.gymId))).toEqual([]);
  expect([f.first, f.second]).toEqual([f.ids.slice(1), f.ids]);
});

it('defers a job whose catch-up was cut short instead of running it', async () => {
  const f = await longRun(), { engine, runs } = f.start(), handler = vi.fn(async () => undefined), lease = vi.fn();
  const context = { gymId: f.gymId, jobId: uuidv7(), timezone: 'UTC', attempt: 1, clock: new TestClock(new Date()) };
  const [job] = caughtUpFirst([{ id: 'test.job', handler }], gymId => engine.ensureCaughtUp(gymId));
  const run = (work: () => Promise<unknown>) => inBackground(work).then(() => 'ran', (error: unknown) => error);
  await logged(async () => {
    const waiting = run(() => job!.handler({}, context));
    await f.reached;
    const stopping = runs.stop();
    f.release();
    await stopping;
    expect(await waiting).toBeInstanceOf(JobDeferred);
    // So do the scheduled run and the check after a restore, which reads the steps left itself.
    expect(await run(() => engine.run(f.gymId))).toBeInstanceOf(JobDeferred);
    const check = createRunnerJobs(() => undefined, undefined, lease, gymId => engine.ensureCaughtUp(gymId))
      .find(entry => entry.id === 'billing.runner.restore')!;
    expect(await run(() => check.handler({ snapshotAt: new Date().toISOString() }, context))).toBeInstanceOf(JobDeferred);
    // And the two daily jobs that catch up themselves. Neither has its service here, so going on would fail another way.
    const daily = [createLeftoverPasswordJob(() => undefined, gymId => engine.ensureCaughtUp(gymId)),
      createErasureJobs({}, gymId => engine.ensureCaughtUp(gymId)).find(entry => entry.id === redactEarlierJob)!];
    for (const entry of daily) expect(await run(() => entry.handler({}, context)), entry.id).toBeInstanceOf(JobDeferred);
  });
  expect(handler).not.toHaveBeenCalled();
  expect(lease).not.toHaveBeenCalled();
  const next = caughtUpFirst([{ id: 'test.job', handler }], gymId => f.start().engine.ensureCaughtUp(gymId))[0]!;
  expect(await run(() => next.handler({}, context))).toBe('ran');
  expect(handler).toHaveBeenCalledOnce();
});

it('stops the app\'s own catch-up, whatever scope each call names', async () => {
  const gym = await factory('gyms', uuidv7()), app = startAuditCatchup(), keys = auditCatchupSteps().map(step => step.key);
  await app.stop();
  const lines = await logged(async () => { expect(await app.catchup(database.forGym).ensureCaughtUp(gym.id)).toEqual(keys); });
  await logged(() => expect(app.catchup(database.forGym).run(gym.id)).rejects.toBeInstanceOf(JobDeferred));
  expect(lines).toMatchObject([{ level: 'info', event: 'audit_catchup.cut_short', steps: keys.join(', ') }]);
  expect(await startAuditCatchup().catchup(database.forGym).ensureCaughtUp(gym.id)).toEqual([]);
});
