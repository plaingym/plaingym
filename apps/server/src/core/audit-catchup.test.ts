// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- Fixtures place audit rows and marks by the database's own time.
import { asc, eq, sql } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, households, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- A second connection holds a transaction open on the disposable database.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { auditPage, caughtUpFirst, createAuditCatchup, type AuditCatchupStep } from './audit-catchup.js';
import { inBackground } from './background.js';
import { TestClock } from './clock.js';
import { setLogSink } from './log.js';

const database = useTestDatabase(), factory = createFactories(database);
const action = 'test.state.changed';
let gymA: string, gymB: string;
beforeEach(async () => {
  gymA = uuidv7(); gymB = uuidv7();
  for (const id of [gymA, gymB]) await factory('gyms', id);
});

/** An audit row whose transaction began `minutes` ago. */
async function audit(gymId: string, minutes: number, name = action) {
  const id = uuidv7();
  await database.forGym(gymId, tx => tx.insert(auditEvents).values({ id, gymId, actorKind: 'system', action: name, targetType: 'test',
    targetId: uuidv7(), occurredAt: new Date(), createdAt: sql`now() - make_interval(mins => ${minutes})` }));
  return id;
}
/** A step that records the IDs of each page it gets. */
function recorder(key = 'recorded', actions: readonly string[] = [action]) {
  const pages: string[][] = [];
  const step: AuditCatchupStep = { key, actions, async apply(_tx, _gymId, rows) { pages.push(rows.map(row => row.id)); } };
  return { step, pages };
}
const catchup = (steps: readonly AuditCatchupStep[], pageSize = 500) =>
  createAuditCatchup({ steps: () => steps, scope: database.forGym, pageSize });
const age = (gymId: string, minutes: number, step?: string) => database.forGym(gymId, tx => tx.update(auditCatchupMarks)
  .set({ readCreatedAt: sql`now() - make_interval(mins => ${minutes})` }).where(step ? eq(auditCatchupMarks.step, step) : undefined));
const marks = (gymId: string) => database.forGym(gymId, tx => tx.select({ step: auditCatchupMarks.step,
  at: sql<string>`${auditCatchupMarks.readCreatedAt}::text`, id: auditCatchupMarks.readId }).from(auditCatchupMarks).orderBy(asc(auditCatchupMarks.step)));
async function logged(run: () => Promise<unknown>) {
  const lines: Record<string, unknown>[] = [], previous = setLogSink(line => { lines.push(JSON.parse(line) as Record<string, unknown>); });
  try { await run(); } finally { setLogSink(previous); }
  return lines;
}

describe('reading the audit rows', () => {
  it('reads all history across pages bounded by rows read, then nothing before the mark less 10 minutes', async () => {
    const ids: string[] = [];
    for (const minutes of [90_000, 5_000, 300, 200, 60]) { ids.push(await audit(gymA, minutes)); await audit(gymA, minutes - 1, 'test.other'); }
    const { step, pages } = recorder();
    await catchup([step], 3).run(gymA);
    // Ten rows, three to a page: the other action's rows count too.
    expect(pages).toEqual([[ids[0], ids[1]], [ids[2]], [ids[3], ids[4]]]);
    const [first] = await marks(gymA);

    // The mark is how far the step has read, not its last row, an hour back.
    pages.length = 0;
    await age(gymA, 2);
    const overlap = await audit(gymA, 11), recent = await audit(gymA, 1);
    await audit(gymA, 13); // Before the mark less 10 minutes.
    await catchup([step], 3).run(gymA);
    expect(pages).toEqual([[overlap, recent]]);
    const [second] = await marks(gymA);
    expect(second!.at > first!.at).toBe(true);
  });

  it('reads past one transaction\'s rows with the same time when they fill several pages', async () => {
    const ids = Array.from({ length: 7 }, () => uuidv7()).sort();
    await database.forGym(gymA, tx => tx.insert(auditEvents).values(ids.map(id => ({ id, gymId: gymA, actorKind: 'system', action,
      targetType: 'test', targetId: uuidv7(), occurredAt: new Date() }))));
    const { step, pages } = recorder();
    await catchup([step], 2).run(gymA);
    expect(pages).toEqual([ids.slice(0, 2), ids.slice(2, 4), ids.slice(4, 6), ids.slice(6)]);
    // All of them are within the next run's overlap, and it reads past them too.
    pages.length = 0;
    await age(gymA, 2);
    await catchup([step], 2).run(gymA);
    expect(pages.flat()).toEqual(ids);
  });

  it('reads a page through the created_at index, starting at its first row', async () => {
    const other = uuidv7();
    await factory('gyms', other);
    await database.forGym(other, tx => tx.insert(auditEvents).values(Array.from({ length: 2000 }, (_, index) => ({ gymId: other, actorKind: 'system',
      action, targetType: 'test', targetId: uuidv7(), occurredAt: new Date(), createdAt: sql`now() - make_interval(mins => ${index})` }))));
    const maintenance = openConnection(database.maintenanceUrl, 1);
    try { await maintenance.sql`analyze audit_events`; } finally { await maintenance.close(); }
    const plan = await database.forGym(other, async tx => {
      // eslint-disable-next-line database/system-tables -- Explain the gym-scoped production query under forced RLS.
      const [times] = await tx.execute<{ from: string; until: string }>(sql`select (now() - interval '10 minutes 30 seconds')::text as "from", now()::text as until`);
      // eslint-disable-next-line database/system-tables -- Explain the gym-scoped production query under forced RLS.
      return tx.execute(sql`explain (analyze, costs off, timing off) ${auditPage(tx, other, { at: times!.from, id: uuidv7() }, times!.until, 500).getSQL()}`);
    });
    const text = plan.map(row => row['QUERY PLAN']).join('\n');
    expect(text).toContain('audit_events_gym_created_idx');
    expect(text).toMatch(/Index Cond: .*ROW\(created_at, id\) >/);
    expect(text).toMatch(/actual rows=11(?:\.00)? /);
    expect(text).not.toContain('Rows Removed by Filter');
    expect(text).not.toContain('Sort');
  });

  it('applies a row whose transaction began before the mark and committed after it', async () => {
    const { step, pages } = recorder(), late = uuidv7();
    const slow = openConnection(database.appUrl, 1);
    try {
      await slow.sql.begin(async tx => {
        await tx`select set_config('app.gym_id', ${gymA}, true)`;
        await tx`insert into audit_events (id, gym_id, actor_kind, action, target_type, target_id, occurred_at)
          values (${late}, ${gymA}, 'system', ${action}, 'test', ${uuidv7()}, now())`;
        await catchup([step]).run(gymA);
        expect(pages).toEqual([]);
      });
    } finally { await slow.close(); }
    const [behind] = await database.forGym(gymA, tx => tx.select({ behind: sql<boolean>`${auditEvents.createdAt} < ${auditCatchupMarks.readCreatedAt}` })
      .from(auditEvents).innerJoin(auditCatchupMarks, eq(auditCatchupMarks.gymId, auditEvents.gymId)));
    expect(behind).toEqual({ behind: true });
    await age(gymA, 2);
    await catchup([step]).run(gymA);
    expect(pages).toEqual([[late]]);
  });

  it('never marks past its own start, so a row committed while a long run reads on is still in the next overlap', async () => {
    await audit(gymA, 30); await audit(gymA, 20);
    let firstPage: string | undefined;
    const step: AuditCatchupStep = { key: 'long', actions: [action], async apply(tx) {
      const [row] = await tx.select({ now: sql<string>`clock_timestamp()::text` }).from(auditEvents).limit(1);
      firstPage ??= row!.now;
    } };
    await catchup([step], 1).run(gymA);
    expect(await database.forGym(gymA, tx => tx.select({ early: sql<boolean>`${auditCatchupMarks.readCreatedAt} < ${firstPage}::timestamptz`,
      id: auditCatchupMarks.readId }).from(auditCatchupMarks))).toEqual([{ early: true, id: 'ffffffff-ffff-ffff-ffff-ffffffffffff' }]);
  });

  it.each([
    ['is empty', () => []],
    ['holds an unset name', () => [action, undefined as unknown as string]],
    ['holds an empty name', () => [action, '']],
    ['reads a name not yet set', (): string[] => { throw new ReferenceError('Cannot access \'action\' before initialization'); }],
  ])('fails a step whose action list %s, keeps its mark and runs the others', async (_kind, actions) => {
    const id = await audit(gymA, 5_000), broken = recorder('broken'), real = recorder('broken'), other = recorder('other');
    const step: AuditCatchupStep = { key: 'broken', get actions() { return actions(); }, apply: broken.step.apply };
    const failed = { event: 'audit_catchup.step_failed', gymId: gymA, step: 'broken' };
    expect(await logged(() => expect(catchup([step, other.step]).run(gymA)).rejects.toThrow('Audit catch-up steps failed: broken')))
      .toMatchObject([failed]);
    expect((await marks(gymA)).map(mark => mark.step)).toEqual(['other']);
    expect(other.pages).toEqual([[id]]);
    // A mark another process left fresh doesn't make it count as caught up, and stays where it was.
    await catchup([real.step]).run(gymA);
    expect(real.pages).toEqual([[id]]);
    const before = await marks(gymA), engine = catchup([step]);
    expect(await logged(async () => { expect(await engine.ensureCaughtUp(gymA)).toEqual(['broken']); })).toMatchObject([failed]);
    expect(await engine.ensureCaughtUp(gymA)).toEqual(['broken']);
    expect(await marks(gymA)).toEqual(before);
    expect(broken.pages).toEqual([]);
  });

  it('reads and writes only its own gym', async () => {
    const mine = await audit(gymA, 60), { step, pages } = recorder();
    await audit(gymB, 60);
    const writer: AuditCatchupStep = { key: 'writer', actions: [action], async apply(tx) { await tx.update(households).set({ name: 'Caught up' }); } };
    for (const gymId of [gymA, gymB]) await factory('households', gymId, { name: 'Before' });
    await catchup([step, writer]).run(gymA);
    expect(pages).toEqual([[mine]]);
    expect(await marks(gymB)).toEqual([]);
    const names = (gymId: string) => database.forGym(gymId, tx => tx.select({ name: households.name }).from(households));
    expect(await names(gymA)).toEqual([{ name: 'Caught up' }]);
    expect(await names(gymB)).toEqual([{ name: 'Before' }]);
  });
});

describe('failures and concurrent runs', () => {
  it('keeps the mark of a step whose page throws, runs the other steps, then fails', async () => {
    const ids = [await audit(gymA, 60), await audit(gymA, 50), await audit(gymA, 40)];
    let broken = true;
    const applied: string[] = [];
    const failing: AuditCatchupStep = { key: 'a_failing', actions: [action], async apply(tx, gymId, rows) {
      await tx.insert(households).values({ gymId, name: rows[0]!.id });
      if (broken && rows[0]!.id === ids[1]) throw new Error('page failed');
      applied.push(rows[0]!.id);
    } };
    const neverStarted: AuditCatchupStep = { key: 'b_first_page', actions: [action], async apply() { if (broken) throw new Error('first page failed'); } };
    const { step, pages } = recorder('c_recorded');
    const lines = await logged(() => expect(catchup([failing, neverStarted, step], 1).run(gymA))
      .rejects.toThrow('Audit catch-up steps failed: a_failing, b_first_page'));
    expect(lines).toMatchObject([{ event: 'audit_catchup.step_failed', gymId: gymA, step: 'a_failing' },
      { event: 'audit_catchup.step_failed', gymId: gymA, step: 'b_first_page' }]);
    expect(pages.flat()).toEqual(ids);
    // The first page stays applied and marked; the failed page left neither its writes nor a mark.
    expect((await marks(gymA)).map(mark => [mark.step, mark.id])).toEqual([['a_failing', ids[0]], ['c_recorded', 'ffffffff-ffff-ffff-ffff-ffffffffffff']]);
    expect(await database.forGym(gymA, tx => tx.select({ name: households.name }).from(households))).toEqual([{ name: ids[0] }]);
    broken = false; applied.length = 0;
    await catchup([failing, neverStarted, step], 1).run(gymA);
    expect(applied).toEqual(ids);
    expect((await marks(gymA)).map(mark => mark.step)).toEqual(['a_failing', 'b_first_page', 'c_recorded']);
  });

  it('applies pages of two runs one after the other, and neither moves the mark back', async () => {
    const ids: string[] = [];
    for (const minutes of [170, 150, 130, 110, 90, 70, 50, 30]) ids.push(await audit(gymA, minutes));
    let inside = 0, most = 0;
    const applied: string[] = [];
    const step: AuditCatchupStep = { key: 'shared', actions: [action], async apply(tx, _gymId, rows) {
      most = Math.max(most, ++inside);
      // eslint-disable-next-line database/system-tables -- Holds the page open while the other run waits.
      await tx.execute(sql`select pg_sleep(0.05)`);
      applied.push(...rows.map(row => row.id));
      inside--;
    } };
    await Promise.all([catchup([step], 4).run(gymA), catchup([step], 4).run(gymA)]);
    expect(most).toBe(1);
    expect([...new Set(applied)]).toEqual(ids);
    // A run skips what the other one read more than 10 minutes before the mark.
    expect(applied.length).toBeLessThan(2 * ids.length);

    // A run that started later and ended first leaves its mark past this run's start, and it stays.
    await age(gymA, 25);
    await audit(gymA, 1);
    let ahead: Awaited<ReturnType<typeof marks>> | undefined;
    const overtaken: AuditCatchupStep = { ...step, async apply() { applied.length = 0; } };
    const scope = (async (gymId: string, fn: Parameters<typeof database.forGym>[1]) => {
      const result = await database.forGym(gymId, fn);
      if (!ahead && applied.length === 0) {
        await database.forGym(gymA, tx => tx.update(auditCatchupMarks).set({ readCreatedAt: sql`clock_timestamp()` }));
        ahead = await marks(gymA);
      }
      return result;
    }) as typeof database.forGym;
    await createAuditCatchup({ steps: () => [overtaken], scope, pageSize: 1 }).run(gymA);
    expect(ahead).toHaveLength(1);
    expect(await marks(gymA)).toEqual(ahead);
  });
});

describe('a mark later than the database clock', () => {
  const setAhead = () => database.forGym(gymA, tx => tx.update(auditCatchupMarks).set({ readCreatedAt: sql`now() + interval '1 hour'` }));
  const ahead = () => database.forGym(gymA, tx => tx.select({ ahead: sql<boolean>`${auditCatchupMarks.readCreatedAt} > clock_timestamp()` }).from(auditCatchupMarks));

  it('counts as old, and the step reads again from before anything written meanwhile, in order', async () => {
    const ids = [await audit(gymA, 5_000), await audit(gymA, 300)], { step, pages } = recorder(), engine = catchup([step], 2);
    await engine.ensureCaughtUp(gymA);
    expect(pages).toEqual([ids]);
    await setAhead();
    ids.push(await audit(gymA, 200), await audit(gymA, 30), await audit(gymA, 0));
    pages.length = 0;
    expect(await engine.ensureCaughtUp(gymA)).toEqual([]);
    expect(pages).toEqual([ids.slice(0, 2), ids.slice(2, 4), ids.slice(4)]);
    expect(await ahead()).toEqual([{ ahead: false }]);
    // Then the marks are fresh again.
    await engine.ensureCaughtUp(gymA);
    expect(pages).toHaveLength(3);
  });

  it('doesn\'t skip the scheduled run', async () => {
    const { step, pages } = recorder(), engine = catchup([step]);
    await engine.run(gymA);
    await setAhead();
    const id = await audit(gymA, 30);
    await engine.run(gymA);
    expect(pages).toEqual([[id]]);
    expect(await ahead()).toEqual([{ ahead: false }]);
  });

  it('written while another run reads on doesn\'t make that run skip rows', async () => {
    const ids = [await audit(gymA, 300), await audit(gymA, 200), await audit(gymA, 100)], { step, pages } = recorder();
    let pagesRead = 0;
    const scope = (async (gymId: string, fn: Parameters<typeof database.forGym>[1]) => {
      const result = await database.forGym(gymId, fn);
      // The run's marks query comes first, then its first page.
      if (++pagesRead === 2) await setAhead();
      return result;
    }) as typeof database.forGym;
    await createAuditCatchup({ steps: () => [step], scope, pageSize: 1 }).run(gymA);
    expect(pages.flat()).toEqual(ids);
    expect(await ahead()).toEqual([{ ahead: false }]);
  });
});

describe('when the steps run', () => {
  it('skips a scheduled run while every mark is under a minute old', async () => {
    await audit(gymA, 60);
    const one = recorder('one'), two = recorder('two');
    await catchup([one.step]).run(gymA);
    await audit(gymA, 0);
    await catchup([one.step]).run(gymA);
    expect(one.pages).toHaveLength(1);
    // A step with no mark runs them.
    await catchup([one.step, two.step]).run(gymA);
    expect([one.pages.length, two.pages.length]).toEqual([2, 1]);
  });

  it('ensures with every step at a process\'s first call for a gym, then only with the steps whose mark is missing or over 20 minutes old', async () => {
    await audit(gymA, 1);
    const one = recorder('one'), two = recorder('two'), both = catchup([one.step, two.step]);
    const runs = () => [one.pages.length, two.pages.length];
    await catchup([one.step]).ensureCaughtUp(gymA);
    expect(runs()).toEqual([1, 0]);
    await both.ensureCaughtUp(gymA);
    expect(runs()).toEqual([2, 1]);
    await age(gymA, 19);
    await both.ensureCaughtUp(gymA);
    expect(runs()).toEqual([2, 1]);
    await age(gymA, 21, 'two');
    await both.ensureCaughtUp(gymA);
    expect(runs()).toEqual([2, 2]);
    await database.forGym(gymA, tx => tx.delete(auditCatchupMarks).where(eq(auditCatchupMarks.step, 'one')));
    await both.ensureCaughtUp(gymA);
    expect(runs()).toEqual([3, 2]);
    // Another gym's marks and first call don't count.
    await audit(gymB, 1);
    await both.ensureCaughtUp(gymB);
    expect(runs()).toEqual([4, 3]);
  });

  it('reads what an older release wrote behind fresh marks at a new process\'s first call, then runs one query a call', async () => {
    const { step, pages } = recorder(), steps = () => [step];
    await createAuditCatchup({ steps, scope: database.forGym }).ensureCaughtUp(gymA);
    const id = await audit(gymA, 0);
    // The app makes an engine for each call: one with the same steps and scope is the same process.
    await createAuditCatchup({ steps, scope: database.forGym }).ensureCaughtUp(gymA);
    expect(pages).toEqual([]);
    // Nor does the scheduled run of a new process count as its first call.
    let queries = 0;
    const scope = ((gymId: string, fn: Parameters<typeof database.forGym>[1]) => database.forGym(gymId, tx => fn(new Proxy(tx, {
      get(target, name) {
        const value: unknown = Reflect.get(target, name, target);
        if (typeof value !== 'function') return value;
        if (['select', 'insert', 'update', 'delete', 'execute'].includes(String(name))) queries++;
        return (value as (...values: unknown[]) => unknown).bind(target);
      },
    })))) as typeof database.forGym;
    const upgraded = createAuditCatchup({ steps, scope });
    await upgraded.run(gymA);
    expect(pages).toEqual([]);
    await upgraded.ensureCaughtUp(gymA);
    expect(pages).toEqual([[id]]);
    queries = 0;
    expect(await upgraded.ensureCaughtUp(gymA)).toEqual([]);
    expect([pages.length, queries]).toEqual([1, 1]);
  });

  it('makes two first calls at once both wait for one run', async () => {
    await audit(gymA, 1);
    const gate = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>(), ended: string[] = [];
    let runs = 0;
    const slow: AuditCatchupStep = { key: 'slow', actions: [action], async apply() { runs++; reached.resolve(); await gate.promise; } };
    const engine = catchup([slow]);
    const first = engine.ensureCaughtUp(gymA).then(failed => { ended.push('first'); return failed; });
    const second = engine.ensureCaughtUp(gymA).then(failed => { ended.push('second'); return failed; });
    await reached.promise;
    const third = engine.ensureCaughtUp(gymA).then(failed => { ended.push('third'); return failed; });
    // Another gym's call doesn't wait for this one's.
    expect(await engine.ensureCaughtUp(gymB)).toEqual([]);
    expect(ended).toEqual([]);
    gate.resolve();
    expect(await Promise.all([first, second, third])).toEqual([[], [], []]);
    expect(runs).toBe(1);
  });

  it('waits a minute before it runs a failed step again, names it meanwhile, and leaves the working one alone', async () => {
    await audit(gymA, 1);
    let broken = true, tries = 0, time = 0;
    const failing: AuditCatchupStep = { key: 'failing', actions: [action], async apply() { tries++; if (broken) throw new Error('step failed'); } };
    const working = recorder('working');
    // An earlier process left both marks fresh.
    await catchup([recorder('failing').step, recorder('working').step]).ensureCaughtUp(gymA);
    const engine = createAuditCatchup({ steps: () => [failing, working.step], scope: database.forGym, now: () => time });
    const call = async () => {
      let failed: readonly string[] = [];
      const lines = await logged(async () => { failed = await engine.ensureCaughtUp(gymA); });
      return { failed, logged: lines.length, tries, working: working.pages.length };
    };
    expect(await call()).toEqual({ failed: ['failing'], logged: 1, tries: 1, working: 1 });
    time = 59_999;
    expect(await call()).toEqual({ failed: ['failing'], logged: 0, tries: 1, working: 1 });
    time = 60_000;
    expect(await call()).toEqual({ failed: ['failing'], logged: 1, tries: 2, working: 1 });
    time = 119_999;
    broken = false;
    expect(await call()).toEqual({ failed: ['failing'], logged: 0, tries: 2, working: 1 });
    time = 120_000;
    expect(await call()).toEqual({ failed: [], logged: 0, tries: 3, working: 1 });
    expect(await call()).toEqual({ failed: [], logged: 0, tries: 3, working: 1 });

    // The scheduled run never waits; its failure counts too, and so does its success.
    broken = true;
    await age(gymA, 2);
    await logged(() => expect(engine.run(gymA)).rejects.toThrow('Audit catch-up steps failed: failing'));
    expect(await call()).toEqual({ failed: ['failing'], logged: 0, tries: 4, working: 2 });
    broken = false;
    await age(gymA, 2);
    await engine.run(gymA);
    expect(await call()).toEqual({ failed: [], logged: 0, tries: 5, working: 3 });
  });

  it('lets a web request go on after its time limit while the steps finish, and makes a job wait', async () => {
    await audit(gymA, 1);
    const gate = Promise.withResolvers<void>(), quick = recorder('a_quick'), after = recorder('c_after');
    const slow: AuditCatchupStep = { key: 'b_slow', actions: [action], apply: () => gate.promise };
    const engine = createAuditCatchup({ steps: () => [quick.step, slow, after.step], scope: database.forGym, requestWaitMs: 500 });
    let cut: readonly string[] = [];
    const lines = await logged(async () => { cut = await engine.ensureCaughtUp(gymA); });
    expect(cut).toEqual(['b_slow', 'c_after']);
    expect(lines).toMatchObject([{ level: 'warn', event: 'audit_catchup.request_went_on', gymId: gymA, steps: 'b_slow, c_after' }]);
    // A request during the run waits its own limit, and a job until the run ends.
    let jobEnded = false;
    const job = inBackground(() => engine.ensureCaughtUp(gymA)).then(failed => { jobEnded = true; return failed; });
    await logged(async () => { expect(await engine.ensureCaughtUp(gymA)).toEqual(['b_slow', 'c_after']); });
    expect(jobEnded).toBe(false);
    gate.resolve();
    expect(await job).toEqual([]);
    expect([quick.pages.length, after.pages.length]).toEqual([1, 1]);
    expect(await engine.ensureCaughtUp(gymA)).toEqual([]);
    // What the first call returned doesn't change afterwards.
    expect(cut).toEqual(['b_slow', 'c_after']);
  });

  it('names the steps that failed without throwing, every one for an unreadable mark, and refuses to run inside a transaction', async () => {
    await audit(gymA, 1);
    const failing: AuditCatchupStep = { key: 'failing', actions: [action], async apply() { throw new Error('step failed'); } }, after = recorder('then');
    const steps = [failing, after.step];
    const returned: (readonly string[])[] = [];
    expect(await logged(async () => { returned.push(await catchup(steps).ensureCaughtUp(gymA)); }))
      .toMatchObject([{ event: 'audit_catchup.step_failed', step: 'failing' }]);
    expect(after.pages).toHaveLength(1);
    returned.push(await catchup([after.step]).ensureCaughtUp(gymA));
    const unreachable = createAuditCatchup({ steps: () => steps, scope: () => Promise.reject(new Error('database unavailable')) });
    expect(await logged(async () => { returned.push(await unreachable.ensureCaughtUp(gymA)); }))
      .toMatchObject([{ event: 'audit_catchup.marks_failed', gymId: gymA }]);
    expect(returned).toEqual([['failing'], [], ['failing', 'then']]);
    await expect(database.forGym(gymA, () => catchup(steps).ensureCaughtUp(gymA))).rejects.toThrow('cannot run inside a transaction');
  });

  it('catches the job\'s gym up before its handler, keeping the registration', async () => {
    const calls: string[] = [], handler = vi.fn(async () => { calls.push('handler'); });
    const [job] = caughtUpFirst([{ id: 'test.job', cron: '0 * * * *', lane: 'batch', handler }], async gymId => { calls.push(gymId); });
    const context = { gymId: gymA, jobId: uuidv7(), timezone: 'UTC', attempt: 1, clock: new TestClock(new Date()) };
    await job!.handler({ value: 1 }, context);
    expect(job).toMatchObject({ id: 'test.job', cron: '0 * * * *', lane: 'batch' });
    expect(calls).toEqual([gymA, 'handler']);
    expect(handler).toHaveBeenCalledWith({ value: 1 }, context);
  });
});
