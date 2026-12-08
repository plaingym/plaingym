// SPDX-License-Identifier: AGPL-3.0-only
// eslint-disable-next-line database/system-tables -- Reviewed expressions over two gym-owned tables, used inside forGym only: instants compare in SQL, since JavaScript dates drop the microseconds.
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { auditCatchupMarks, auditEvents, forGym, type Transaction } from '@plaingym/db';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { logError } from './log.js';
import type { JobRegistration } from './registry.js';

/** One of a step's audit rows. */
export type CatchupAuditRow = Pick<typeof auditEvents.$inferSelect,
  'id' | 'action' | 'targetType' | 'targetId' | 'before' | 'after' | 'occurredAt'>;
/**
 * Brings one kind of state up to date with the audit rows an earlier release wrote without it. `apply` runs inside the
 * page's transaction, with the page's rows of `actions` in `created_at` and then ID order (never none). It can get a row
 * again, and rows the running release wrote, so it must change nothing that is already there, except to blank what an
 * erasure left. It writes no audit row, queues no job and calls no provider. A step with no actions doesn't run and gets
 * no mark, so once it has some it still reads the gym's whole history.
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

/** The gym's next audit rows after `from`, up to the instant `until`. */
export function auditPage(tx: Transaction, gymId: string, from: Position, until: string, limit: number) {
  return tx.select({ at: sql<string>`${auditEvents.createdAt}::text`, id: auditEvents.id, action: auditEvents.action }).from(auditEvents)
    .where(and(eq(auditEvents.gymId, gymId),
      sql`(${auditEvents.createdAt}, ${auditEvents.id}) > (${from.at}::timestamptz, ${from.id}::uuid)`,
      lte(auditEvents.createdAt, sql`${until}::timestamptz`)))
    .orderBy(auditEvents.createdAt, auditEvents.id).limit(limit);
}

/** `steps` is read on each call, so a module that imports this one's callers can still define a step. */
export function createAuditCatchup(options: { steps: () => readonly AuditCatchupStep[]; scope?: typeof forGym; pageSize?: number }) {
  const { scope = forGym, pageSize = catchupPageSize } = options;
  const activeSteps = () => options.steps().filter(step => step.actions.length > 0);

  /**
   * Reads every audit row created up to the run's start, one page per transaction. A run's marks never pass its start, so
   * a row it couldn't see yet is always within the overlap of the next run, however long this one takes. Each page starts
   * at the later of this run's place and the mark less the overlap: a run beside another one skips what that one read.
   */
  async function runStep(gymId: string, step: AuditCatchupStep): Promise<void> {
    const mine = and(eq(auditCatchupMarks.gymId, gymId), eq(auditCatchupMarks.step, step.key));
    let place = beginning, until: string | undefined;
    for (let done = false; !done;) {
      await scope(gymId, async tx => {
        // A first page that fails takes its new mark back with it.
        if (!until) await tx.insert(auditCatchupMarks).values({ gymId, step: step.key,
          readCreatedAt: sql`${beginning.at}::timestamptz`, readId: beginning.id }).onConflictDoNothing();
        const [mark] = await tx.select({
          now: sql<string>`now()::text`,
          at: sql<string>`greatest(${overlapped}, ${place.at}::timestamptz)::text`,
          id: sql<string>`case when ${place.at}::timestamptz >= ${overlapped} then ${place.id} else ${firstId} end`,
        }).from(auditCatchupMarks).where(mine).for('update');
        if (!mark) throw new Error('Audit catch-up mark is missing');
        until ??= mark.now;
        const page = await auditPage(tx, gymId, mark, until, pageSize);
        const ids = page.filter(row => step.actions.includes(row.action)).map(row => row.id);
        if (ids.length) await step.apply(tx, gymId, await tx.select({ id: auditEvents.id, action: auditEvents.action,
          targetType: auditEvents.targetType, targetId: auditEvents.targetId, before: auditEvents.before, after: auditEvents.after,
          occurredAt: auditEvents.occurredAt }).from(auditEvents).where(and(eq(auditEvents.gymId, gymId), inArray(auditEvents.id, ids)))
          .orderBy(auditEvents.createdAt, auditEvents.id));
        done = page.length < pageSize;
        place = done ? { at: until, id: lastId } : page.at(-1)!;
        await tx.update(auditCatchupMarks).set({ readCreatedAt: sql`${place.at}::timestamptz`, readId: place.id }).where(and(mine,
          sql`(${auditCatchupMarks.readCreatedAt}, ${auditCatchupMarks.readId}) < (${place.at}::timestamptz, ${place.id}::uuid)`));
      });
    }
  }
  async function marksWithin(gymId: string, steps: readonly AuditCatchupStep[], seconds: number): Promise<boolean> {
    const fresh = await scope(gymId, tx => tx.select({ step: auditCatchupMarks.step }).from(auditCatchupMarks).where(and(
      eq(auditCatchupMarks.gymId, gymId), inArray(auditCatchupMarks.step, steps.map(step => step.key)),
      sql`${auditCatchupMarks.readCreatedAt} > now() - make_interval(secs => ${seconds})`)));
    return fresh.length === steps.length;
  }
  /** Runs the steps in order, each whatever happened to the others, and returns the keys of those that failed. */
  async function runSteps(gymId: string, steps: readonly AuditCatchupStep[]): Promise<string[]> {
    const failed: string[] = [];
    for (const step of steps) {
      try { await runStep(gymId, step); }
      catch (error) { failed.push(step.key); logError('audit_catchup.step_failed', { gymId, step: step.key }, error); }
    }
    return failed;
  }
  return {
    /** The scheduled run: every step, unless all ran within the last minute. Throws once they have run if one failed. */
    async run(gymId: string): Promise<void> {
      const steps = activeSteps();
      if (!steps.length || await marksWithin(gymId, steps, jobAgeSeconds)) return;
      const failed = await runSteps(gymId, steps);
      if (failed.length) throw new Error(`Audit catch-up steps failed: ${failed.join(', ')}`);
    },
    /**
     * Runs the steps when a mark is missing or over 20 minutes old. A failure is logged, not thrown: it returns the keys of
     * the steps that failed, every step's when the marks can't be read.
     */
    async ensureCaughtUp(gymId: string): Promise<readonly string[]> {
      assertNoTransaction('Audit catch-up');
      const steps = activeSteps();
      if (!steps.length) return [];
      try { if (await marksWithin(gymId, steps, ensureAgeSeconds)) return []; }
      catch (error) { logError('audit_catchup.marks_failed', { gymId }, error); return steps.map(step => step.key); }
      return runSteps(gymId, steps);
    },
  };
}

/** The same jobs, each catching its gym up before its handler runs. */
export function caughtUpFirst(jobs: readonly JobRegistration[], caughtUp: EnsureCaughtUp): readonly JobRegistration[] {
  return jobs.map(job => ({ ...job, async handler(payload, context) {
    await caughtUp(context.gymId);
    await job.handler(payload, context);
  } }));
}
