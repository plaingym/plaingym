// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Reviewed expressions over two gym-owned tables, used inside forGym only: instants compare in SQL, since JavaScript dates drop the microseconds.
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, forGym, type Transaction } from '@plaingym/db';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { isInBackground } from './background.js';
import { logError, logWarn } from './log.js';
import type { JobRegistration } from './registry.js';

/** One of a step's audit rows. */
export type CatchupAuditRow = Pick<typeof auditEvents.$inferSelect,
  'id' | 'action' | 'targetType' | 'targetId' | 'before' | 'after' | 'occurredAt'>;
/**
 * Brings one kind of state up to date with the audit rows an earlier release wrote without it. `apply` runs inside the
 * page's transaction, with the page's rows of `actions` in `created_at` and then ID order (never none). It can get a row
 * again, and rows the running release wrote, so it must change nothing that is already there, except to blank what an
 * erasure left or to make a correction the step's own README describes; running it again then changes nothing more. It
 * writes no audit row, queues no job and calls no provider. A step whose `actions` are empty or hold an unset name fails
 * before it reads anything, so its mark stays where it was.
 *
 * That order is the reading order, not always the order things happened in: some writers set `created_at` from the app's
 * clock and others leave the database's transaction start, so one transaction's rows can come reversed, even on two
 * pages. A step whose result depends on order compares `occurredAt`, then ID (the customer creations step compares
 * `createdAt` and ID instead; see `areas/billing/customers.README.md`).
 */
export interface AuditCatchupStep {
  /** Names the step's mark: changing it makes the step read every gym's whole history again. */
  readonly key: string;
  readonly actions: readonly string[];
  apply(tx: Transaction, gymId: string, rows: readonly CatchupAuditRow[]): Promise<void>;
}
/**
 * Catches the gym up before its caller acts. Called outside any transaction; a failed step never throws, so a caller that
 * ignores the result goes on.
 */
export type EnsureCaughtUp = (gymId: string) => Promise<unknown>;

/** Audit rows one transaction reads, whether or not they are the step's. */
export const catchupPageSize = 500;
/** `ensureCaughtUp` runs the steps once a mark is older than this: the 15-minute job, plus time for it to start. */
const ensureAgeSeconds = 20 * 60;
/** A scheduled run does nothing while every mark is younger than this, so a backlog of missed runs costs one. */
const jobAgeSeconds = 60;
/** How long `ensureCaughtUp` leaves a failed step alone, so a step that keeps failing doesn't run before every job. */
const failureWaitMs = 60_000;

/** A place in a gym's audit rows, as PostgreSQL text so no microsecond is lost. */
interface Position { readonly at: string; readonly id: string }
const firstId = '00000000-0000-0000-0000-000000000000', lastId = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
const beginning: Position = { at: '-infinity', id: firstId };
/**
 * `created_at` is when the row's transaction began or, from writers that set it, the app's time during it, so a row can
 * appear behind a mark once that transaction commits. Every read starts this far before the mark, which also covers an
 * app clock a little behind the database's.
 */
const overlapped = sql`${auditCatchupMarks.readCreatedAt} - interval '10 minutes'`;
/**
 * The mark was written while the database clock was ahead. Not `now()`: another run's mark can be later than the start of
 * a transaction that waited for it.
 */
const aheadOfClock = sql`${auditCatchupMarks.readCreatedAt} > clock_timestamp()`;

/** The gym's next audit rows after `from`, up to the instant `until`. */
export function auditPage(tx: Transaction, gymId: string, from: Position, until: string, limit: number) {
  return tx.select({ at: sql<string>`${auditEvents.createdAt}::text`, id: auditEvents.id, action: auditEvents.action }).from(auditEvents)
    .where(and(eq(auditEvents.gymId, gymId),
      sql`(${auditEvents.createdAt}, ${auditEvents.id}) > (${from.at}::timestamptz, ${from.id}::uuid)`,
      lte(auditEvents.createdAt, sql`${until}::timestamptz`)))
    .orderBy(auditEvents.createdAt, auditEvents.id).limit(limit);
}

/** What this process knows of a gym's catch-up. */
interface GymState {
  /** Set once the process's first `ensureCaughtUp` for the gym has run the steps; until then no mark counts as fresh. */
  ran: boolean;
  /** When each step whose last run in this process failed did so. */
  readonly failedAt: Map<string, number>;
  /** The `ensureCaughtUp` run going on, and the steps it hasn't caught up. */
  running?: { readonly open: ReadonlySet<string>; readonly ended: Promise<void> } | undefined;
}
type Steps = () => readonly AuditCatchupStep[];
/** Kept for each `steps` function and scope, not each engine: the app makes an engine for every call. */
const gymStates = new WeakMap<Steps, WeakMap<typeof forGym, Map<string, GymState>>>();
function statesOf(steps: Steps, scope: typeof forGym): Map<string, GymState> {
  let scopes = gymStates.get(steps);
  if (!scopes) gymStates.set(steps, scopes = new WeakMap());
  let states = scopes.get(scope);
  if (!states) scopes.set(scope, states = new Map());
  return states;
}

/**
 * The step's audit actions. Throws for a list that would match nothing, or not all it should: one that is empty or holds a
 * name that wasn't set yet when the list was made.
 */
function actionsOf(step: AuditCatchupStep): readonly string[] {
  const actions: readonly unknown[] = step.actions;
  if (!actions.length || actions.some(action => typeof action !== 'string' || !action))
    throw new Error(`Audit catch-up step ${step.key} has no audit actions or an unset one`);
  return step.actions;
}

/**
 * `steps` is read on each call. Tests pass `now`, a clock that never goes back, in milliseconds, and how long a web request
 * waits.
 */
export function createAuditCatchup(options: { steps: Steps; scope?: typeof forGym; pageSize?: number; now?: () => number; requestWaitMs?: number }) {
  const { scope = forGym, pageSize = catchupPageSize, now = () => performance.now(), requestWaitMs = 5_000 } = options;
  const states = statesOf(options.steps, scope);
  function gymState(gymId: string): GymState {
    let state = states.get(gymId);
    if (!state) states.set(gymId, state = { ran: false, failedAt: new Map() });
    return state;
  }

  /**
   * Reads every audit row created up to the run's start, one page per transaction. A run's marks never pass its start, so
   * a row it couldn't see yet is always within the overlap of the next run, however long this one takes. Each page starts
   * at the later of this run's place and the mark less the overlap: a run beside another one skips what that one read. A
   * mark ahead of the clock says nothing about what was read, so the page starts at this run's place, at first the
   * beginning of the gym's history, and takes the mark back there.
   */
  async function runStep(gymId: string, step: AuditCatchupStep): Promise<void> {
    const actions = actionsOf(step), mine = and(eq(auditCatchupMarks.gymId, gymId), eq(auditCatchupMarks.step, step.key));
    let place = beginning, until: string | undefined;
    for (let done = false; !done;) {
      await scope(gymId, async tx => {
        // A first page that fails takes its new mark back with it.
        if (!until) await tx.insert(auditCatchupMarks).values({ gymId, step: step.key,
          readCreatedAt: sql`${beginning.at}::timestamptz`, readId: beginning.id }).onConflictDoNothing();
        const [mark] = await tx.select({
          now: sql<string>`now()::text`,
          ahead: sql<boolean>`${aheadOfClock}`,
          at: sql<string>`greatest(${overlapped}, ${place.at}::timestamptz)::text`,
          id: sql<string>`case when ${place.at}::timestamptz >= ${overlapped} then ${place.id} else ${firstId} end`,
        }).from(auditCatchupMarks).where(mine).for('update');
        if (!mark) throw new Error('Audit catch-up mark is missing');
        until ??= mark.now;
        const page = await auditPage(tx, gymId, mark.ahead ? place : mark, until, pageSize);
        const ids = page.filter(row => actions.includes(row.action)).map(row => row.id);
        if (ids.length) await step.apply(tx, gymId, await tx.select({ id: auditEvents.id, action: auditEvents.action,
          targetType: auditEvents.targetType, targetId: auditEvents.targetId, before: auditEvents.before, after: auditEvents.after,
          occurredAt: auditEvents.occurredAt }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId), inArray(auditEvents.id, ids)))
          .orderBy(auditEvents.createdAt, auditEvents.id));
        done = page.length < pageSize;
        place = done ? { at: until, id: lastId } : page.at(-1)!;
        await tx.update(auditCatchupMarks).set({ readCreatedAt: sql`${place.at}::timestamptz`, readId: place.id }).where(mark.ahead ? mine : and(mine,
          sql`(${auditCatchupMarks.readCreatedAt}, ${auditCatchupMarks.readId}) < (${place.at}::timestamptz, ${place.id}::uuid)`));
      });
    }
  }
  /** The keys of the steps whose mark is younger than `seconds`. */
  async function freshMarks(gymId: string, steps: readonly AuditCatchupStep[], seconds: number): Promise<ReadonlySet<string>> {
    const fresh = await scope(gymId, tx => tx.select({ step: auditCatchupMarks.step }).from(auditCatchupMarks).where(and(
      eq(auditCatchupMarks.gymId, gymId), inArray(auditCatchupMarks.step, steps.map(step => step.key)),
      sql`${auditCatchupMarks.readCreatedAt} > now() - make_interval(secs => ${seconds}) and not ${aheadOfClock}`)));
    return new Set(fresh.map(mark => mark.step));
  }
  /** Runs the steps in order, each whatever happened to the others, and takes those that succeed out of `open`. */
  async function runSteps(gymId: string, steps: readonly AuditCatchupStep[], open: Set<string>): Promise<void> {
    const { failedAt } = gymState(gymId);
    for (const step of steps) {
      try { await runStep(gymId, step); failedAt.delete(step.key); open.delete(step.key); }
      catch (error) { failedAt.set(step.key, now()); logError('audit_catchup.step_failed', { gymId, step: step.key }, error); }
    }
  }
  /** Leaves in `open` the steps that aren't caught up once it ends: those that failed, or wait after a failure. Never throws. */
  async function catchUp(gymId: string, steps: readonly AuditCatchupStep[], open: Set<string>): Promise<void> {
    const gym = gymState(gymId);
    let fresh: ReadonlySet<string>;
    try { fresh = await freshMarks(gymId, steps, ensureAgeSeconds); }
    catch (error) { logError('audit_catchup.marks_failed', { gymId }, error); return; }
    // A failed step can leave a fresh mark: its earlier one, or one from the pages before the failure.
    if (gym.ran) for (const step of steps) if (fresh.has(step.key) && !gym.failedAt.has(step.key)) open.delete(step.key);
    const waits = (step: AuditCatchupStep) => now() - (gym.failedAt.get(step.key) ?? -Infinity) < failureWaitMs;
    await runSteps(gymId, steps.filter(step => open.has(step.key) && !waits(step)), open);
    gym.ran = true;
  }
  return {
    /** The scheduled run: every step, unless all ran within the last minute. Throws once they have run if one failed. */
    async run(gymId: string): Promise<void> {
      const steps = options.steps();
      if (!steps.length || (await freshMarks(gymId, steps, jobAgeSeconds)).size === steps.length) return;
      const failed = new Set(steps.map(step => step.key));
      await runSteps(gymId, steps, failed);
      if (failed.size) throw new Error(`Audit catch-up steps failed: ${[...failed].join(', ')}`);
    },
    /**
     * Runs every step at the process's first call for the gym, since an older release may have written behind fresh marks,
     * then only those whose mark is missing or over 20 minutes old. Calls at the same time share one run. A failure is
     * logged, not thrown, and the step isn't tried again for a minute. Returns the keys of the steps that aren't caught up:
     * failed, waiting after a failure or, in a web request that stopped waiting after 5 seconds, not finished yet (every
     * step's when the marks can't be read).
     */
    async ensureCaughtUp(gymId: string): Promise<readonly string[]> {
      assertNoTransaction('Audit catch-up');
      const steps = options.steps();
      if (!steps.length) return [];
      const gym = gymState(gymId);
      if (!gym.running) {
        const open = new Set(steps.map(step => step.key));
        gym.running = { open, ended: catchUp(gymId, steps, open).finally(() => { gym.running = undefined; }) };
      }
      const { open, ended } = gym.running;
      if (isInBackground()) await ended;
      else if (!await endsWithin(ended, requestWaitMs))
        logWarn('audit_catchup.request_went_on', { gymId, steps: [...open].join(', ') });
      return [...open];
    },
  };
}

/** Whether `work` ends within `ms`; it goes on either way. */
async function endsWithin(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); })]);
  } finally { clearTimeout(timer); }
}

/** The same jobs, each catching its gym up before its handler runs. */
export function caughtUpFirst(jobs: readonly JobRegistration[], caughtUp: EnsureCaughtUp): readonly JobRegistration[] {
  return jobs.map(job => ({ ...job, async handler(payload, context) {
    await caughtUp(context.gymId);
    await job.handler(payload, context);
  } }));
}
