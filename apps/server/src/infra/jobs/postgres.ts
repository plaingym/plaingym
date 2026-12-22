// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { and, asc, eq, inArray, isNull, lt, ne, notInArray, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { advisoryLockNamespace, advisoryLocks, forGym, forSystem, isConnectionError, jobs, jobScheduleCursors, uuidv7, withStatementTimeout, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { assertNoTransaction, isInTransaction } from '@plaingym/shared/transaction';
import type { JobStatsQuery, JobStats } from '../../core/interfaces/job-stats.js';
import type { Id } from '@plaingym/shared/contracts';
import { instantSchema, idSchema } from '@plaingym/shared/contracts';
import { inBackground } from '../../core/background.js';
import { clock as systemClock } from '../../core/clock.js';
import { withDefaultLocale } from '../../core/context-locale.js';
import { describeError, logError, logWarn } from '../../core/log.js';
import type { Jobs, JobOptions, JobHandler, HandleOptions, JobContext, JobRecovery, FailedJob } from './index.js';
import { assertJobTransaction, type JobTransaction } from './transaction.js';
import { cronOccurrences, occurrenceKey, validateCron } from './cron.js';
import { assertStoredTimezone } from './timezone.js';
import { JobDeferred } from './deferred.js';

type Scope = { forGym: typeof forGym; forSystem: typeof forSystem };
type Row = typeof jobs.$inferSelect;
type Tx = Parameters<Parameters<typeof forSystem>[0]>[0];
type Gym = Pick<JobOptions, 'gymId' | 'timezone'>;
const unacknowledgedFailure = sql`${jobs.status} = 'failed' and ${jobs.acknowledgedAt} is null`;
/**
 * When a finished row finished. The queue sets `finished_at` when a job succeeds or finally fails and keeps `run_at`
 * as the time it was due, so `run_at <= finished_at`. Rows finished before the column existed, or by an older release
 * after a rollback, have only `run_at`, which that release set to the finish time. The later of the two covers both,
 * and also a row an older release retried and finished again, whose `finished_at` still holds the earlier finish.
 * Without the column (`finishedAtColumn: false`) it is `run_at`.
 */
const finishedTime = (column: boolean) => column ? sql`greatest(${jobs.finishedAt}, ${jobs.runAt})` : sql`${jobs.runAt}`;
/**
 * The failed jobs version: one digest of each job's ID, failure time and failure count, in ID order, or `none` for
 * no rows. Every failure records the time it failed (`finishedTime`) and adds one to `failure_count`, which a retry
 * never resets, so a job retried in place that fails again changes the version even when both failures record the
 * same time. The time is in microseconds since the epoch, so the session's time zone doesn't change it. The stats read
 * and the acknowledgment both compute it with this fragment, so a version from the tile matches only the same failures.
 */
const failedVersionOf = (id: SQLWrapper, failedAt: SQLWrapper, failureCount: SQLWrapper, filter?: SQL) =>
  sql<string>`coalesce(md5(string_agg(${id}::text || ':' || (extract(epoch from ${failedAt}) * 1000000)::bigint::text || ':' || ${failureCount}::text, ',' order by ${id})${filter ? sql` filter (where ${filter})` : sql``}), 'none')`;
/** Every update that fails a job adds one, so successive failures of one job never look alike. */
const nextFailure = sql`${jobs.failureCount} + 1`;
type Envelope = { version: 1; timezone: string; value: unknown; schedule?: { expression: string; at: string }; deferrals?: number };
export type SystemJobContext = Omit<JobContext, 'gymId'> & { readonly gymId: null };
export type SystemJobHandler = (payload: unknown, context: SystemJobContext) => Promise<void>;
export type SystemJobOptions = Omit<JobOptions, 'gymId'>;
/** Install-level pruning of finished job rows, once per UTC day. */
export interface JobRetentionOptions {
  /** Job names whose rows are kept for good, because their idempotency keys must stay unique forever. */
  readonly keep: readonly string[];
  readonly succeededDays?: number;
  readonly failedDays?: number;
  readonly batchSize?: number;
}
/** Long batch work runs in its own per-gym lane, so the gym's other jobs never wait behind it. */
export interface BatchLaneOptions {
  /** Batch jobs one gym runs at once. Default one. */
  readonly perGymConcurrency?: number;
}
/**
 * Member notices run in their own per-gym lane, so a slow mailer holding one never delays the gym's other jobs and
 * the gym's long batch work never holds its notices' lane (they still share the worker's batch and notice slots).
 */
export interface NoticeLaneOptions {
  /** Notice jobs one gym runs at once. Default one. */
  readonly perGymConcurrency?: number;
}
export interface PostgresJobsOptions {
  /** Install policy checked before a gym job executes, including already queued work. */
  readonly eligibleGym?: (gymId: string) => Promise<boolean | 'skip' | 'defer'>;
  readonly database?: Scope;
  readonly clock?: Clock;
  readonly perGymConcurrency?: number;
  readonly leaseMs?: number;
  readonly retryBaseMs?: number;
  /** Provided by tenancy; this module never reads gym configuration tables. */
  readonly listGyms?: () => Promise<readonly Gym[]>;
  readonly maxScheduledPerTick?: number;
  /** Registers the daily `jobs.retention` install job; without it every row is kept. */
  readonly retention?: JobRetentionOptions;
  /** Tunes the batch lane; jobs registered with `{ lane: 'batch' }` run in it with or without this option. */
  readonly batch?: BatchLaneOptions;
  /** Tunes the notices lane; jobs registered with `{ lane: 'notices' }` run in it with or without this option. */
  readonly notices?: NoticeLaneOptions;
  /**
   * Whether `jobs.failure_count` exists. Default true. False makes enqueueing name only the columns it sets, which a
   * restore resume uses whatever the restored schema (a newer release can resume before its normal migration), and
   * `failInterrupted` then leaves the counter out unless told otherwise. Such a queue can only enqueue and fail
   * interrupted jobs: its claim names every column, so `start()` and `runNext()` throw before touching the database.
   */
  readonly failureCountColumn?: boolean;
  /**
   * Whether `jobs.finished_at` exists. Default true. False makes enqueueing name only the columns it sets, every write
   * that finishes a job record the time in `run_at` as releases before the column did, and every read of a finished
   * row's time use `run_at`, for a restore resume on a restored schema without the column. Never set it false on a
   * schema that has the column: `PostgresJobStatsQuery` always reads it, so that queue's failed versions wouldn't match.
   * Such a queue can only enqueue and fail interrupted jobs: its claim names every column, so `start()` and `runNext()`
   * throw before touching the database.
   */
  readonly finishedAtColumn?: boolean;
}
export interface WorkerOptions {
  readonly concurrency?: number;
  /**
   * Batch-lane jobs this process runs at once, at most (and by default) one less than `concurrency`, at least one; a
   * larger value throws. With two or more slots, batch and notice jobs together take at most one less than
   * `concurrency`, so the default lane keeps a slot; with three or more, each also leaves one slot to the other, so at
   * most two less than `concurrency` run whatever this cap allows.
   */
  readonly batchConcurrency?: number;
  /** Notices-lane jobs this process runs at once, bounded like `batchConcurrency`. */
  readonly noticeConcurrency?: number;
  readonly pollMs?: number;
  readonly onError?: (error: unknown) => void;
  /** Checked before each poll, e.g. while a restore holds the install. */
  readonly paused?: () => Promise<boolean>;
  /** Wraps each job execution, e.g. in a restore-gate activity lease. */
  readonly around?: (execute: () => Promise<void>) => Promise<void>;
}
export interface JobWorker { stop(): Promise<void> }
export const retentionJob = 'jobs.retention';
export const defaultSucceededRetentionDays = 14;
const hour = 3_600_000;
const day = 86_400_000;
/**
 * How long past the limits of its update and its commit a connected renewal that hasn't settled is waited for before
 * it is abandoned (`#abandonAt`, which drops it sooner when the lease is nearly over).
 */
const abandonMargin = 250;
/** How far the database's clock may differ from the worker's before a renewal logs `jobs.clock_skew`. */
const skewLimitMs = 10_000;
/** The shortest time, on the worker's clock, between two `jobs.clock_skew` warnings from one worker. */
const skewWarnEveryMs = 600_000;
/**
 * How far the database's time `database` lies outside the worker's times `before` and `after` around the call that
 * read it: negative when the database's clock is behind the worker's, positive when ahead, 0 when within them.
 */
function clockSkew(before: number, after: number, database: number): number {
  return database < before ? database - before : database > after ? database - after : 0;
}
function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}
function envelope(value: unknown): Envelope {
  if (typeof value !== 'object' || value === null || !('version' in value) || value.version !== 1
    || !('timezone' in value) || typeof value.timezone !== 'string' || !('value' in value))
    throw new Error('Invalid job envelope');
  return value as Envelope;
}
/** `name in (...)`, or false for no names. */
const nameIn = (names: Iterable<string>) => {
  const list = [...names];
  return list.length ? sql`(${jobs.name} in (${sql.join(list.map((name) => sql`${name}`), sql`, `)}))` : sql`false`;
};
/** The code in a job's `last_error`, which is JSON for an error its handler threw and plain words for any other failure. */
function storedErrorCode(lastError: string | null): { errorCode?: string } {
  if (!lastError?.startsWith('{')) return {};
  try {
    const { code } = JSON.parse(lastError) as { code?: unknown };
    return typeof code === 'string' ? { errorCode: code } : {};
  } catch { return {}; }
}
// Schema keys are (gym_id, idempotency_key); namespace caller keys by job name.
const hashKey = (name: string, key: string) => createHash('sha256').update(JSON.stringify([name, key])).digest('hex');

/** One lease renewal call, with real times from `performance.now()`. */
type Renewal = {
  result: Promise<boolean | { failed: unknown }>;
  startedAt: number;
  connectedAt: number | null;
  settled: boolean;
  onConnected?: (() => void) | undefined;
  onSettled?: (() => void) | undefined;
};
/** A claimed row, and the real time from `performance.now()` at which its claim read the time its lease starts from. */
type Claim = { row: Row; claimedAt: number };

export class PostgresJobs implements Jobs, JobRecovery {
  readonly #eligibleGym: PostgresJobsOptions['eligibleGym'];
  readonly #database: Scope;
  readonly clock: Clock;
  readonly #cap: number;
  readonly #leaseMs: number;
  /** The heartbeat's renewal interval, a third of the lease. */
  readonly #tick: number;
  /** How long one renewal may take once it holds a connection, half a tick. */
  readonly #renewLimit: number;
  /** How long one renewal may wait for a connection, a tick. */
  readonly #acquireLimit: number;
  /** The wait before retrying a failed renewal, a tenth of a tick. */
  readonly #retryWait: number;
  readonly #retryBaseMs: number;
  readonly #listGyms: PostgresJobsOptions['listGyms'];
  readonly #maxScheduled: number;
  readonly #retention: Required<JobRetentionOptions> | undefined;
  readonly #batch: Set<string>;
  readonly #batchCap: number;
  readonly #notices: Set<string>;
  readonly #noticeCap: number;
  readonly #failureCountColumn: boolean;
  readonly #finishedAtColumn: boolean;
  readonly #finishedTime: SQL;
  readonly #handlers = new Map<string, JobHandler>();
  readonly #systemHandlers = new Map<string, SystemJobHandler>();
  readonly #schedules = new Map<string, string>();
  #retentionDay: string | undefined;
  /** When, on the worker's clock, this worker last logged `jobs.clock_skew`. */
  #skewWarnedAt: number | undefined;
  #started = false;
  constructor(options: PostgresJobsOptions = {}) {
    this.#eligibleGym = options.eligibleGym;
    this.#database = options.database ?? { forGym, forSystem };
    this.clock = options.clock ?? systemClock;
    this.#cap = positive(options.perGymConcurrency ?? 1, 'perGymConcurrency');
    this.#leaseMs = positive(options.leaseMs ?? 30_000, 'leaseMs');
    this.#tick = Math.max(1, Math.floor(this.#leaseMs / 3));
    this.#renewLimit = Math.max(1, Math.floor(this.#tick / 2));
    this.#acquireLimit = this.#tick;
    this.#retryWait = Math.max(1, Math.floor(this.#tick / 10));
    this.#retryBaseMs = positive(options.retryBaseMs ?? 1000, 'retryBaseMs');
    this.#maxScheduled = positive(options.maxScheduledPerTick ?? 100, 'maxScheduledPerTick');
    this.#listGyms = options.listGyms;
    this.#batch = new Set();
    this.#batchCap = positive(options.batch?.perGymConcurrency ?? 1, 'batch.perGymConcurrency');
    this.#notices = new Set();
    this.#noticeCap = positive(options.notices?.perGymConcurrency ?? 1, 'notices.perGymConcurrency');
    this.#failureCountColumn = options.failureCountColumn ?? true;
    this.#finishedAtColumn = options.finishedAtColumn ?? true;
    this.#finishedTime = finishedTime(this.#finishedAtColumn);
    if (options.retention) {
      const { keep, succeededDays = defaultSucceededRetentionDays, failedDays = 90, batchSize = 1000 } = options.retention;
      this.#retention = { keep: [...keep], succeededDays: positive(succeededDays, 'succeededDays'),
        failedDays: positive(failedDays, 'failedDays'), batchSize: positive(batchSize, 'batchSize') };
      this.handleSystem(retentionJob, async () => { await this.prune(); });
    }
  }
  /** The columns a write that finishes a job sets for its finish time; `run_at` keeps the time it was due. */
  #finish(at: Date | typeof jobs.lockedUntil) {
    return this.#finishedAtColumn ? { finishedAt: at } : { runAt: at };
  }
  /** The columns a write that makes a job pending again sets: its new due time and no finish time. */
  #pending(runAt: Date) {
    return this.#finishedAtColumn ? { runAt, finishedAt: null } : { runAt };
  }
  handle(name: string, handler: JobHandler, options: HandleOptions = {}): void {
    if (!name || this.#handlers.has(name)) throw new Error(`Duplicate or empty job handler: ${name}`);
    this.#handlers.set(name, handler);
    if (options.lane === 'batch') this.#batch.add(name);
    if (options.lane === 'notices') this.#notices.add(name);
  }
  handleSystem(name: string, handler: SystemJobHandler): void {
    if (!name || this.#systemHandlers.has(name)) throw new Error(`Duplicate or empty system handler: ${name}`);
    this.#systemHandlers.set(name, handler);
  }
  schedule(name: string, cron: string, handler: JobHandler, options: HandleOptions = {}): void {
    validateCron(cron);
    this.handle(name, handler, options);
    this.#schedules.set(name, cron);
  }
  async enqueue(name: string, payload: unknown, options: JobOptions, transaction?: JobTransaction): Promise<{ jobId: string }> {
    if (transaction) {
      assertJobTransaction(transaction, options.gymId);
      const [context] = await transaction.tx.execute<{ gymId: string; system: string | null }>(sql`
        select current_setting('app.gym_id', true) as "gymId", current_setting('app.system', true) as system`);
      if (context?.gymId !== options.gymId || context.system === 'on') throw new Error('Job transaction has the wrong database scope');
    } else assertNoTransaction('jobs.enqueue');
    idSchema.parse(options.gymId);
    return this.#enqueue(name, payload, options, options.gymId, undefined, transaction?.tx);
  }
  /**
   * Install jobs have an explicit null gym context and a separate handler registry. With `transaction`, a caller's
   * `forSystem` transaction, the job commits with that transaction's writes.
   */
  async enqueueSystem(name: string, payload: unknown, options: SystemJobOptions, transaction?: Transaction): Promise<{ jobId: string }> {
    if (transaction) {
      const [context] = await transaction.execute<{ gymId: string | null; system: string | null }>(sql`
        select current_setting('app.gym_id', true) as "gymId", current_setting('app.system', true) as system`);
      if (!isInTransaction() || context?.gymId || context?.system !== 'on') throw new Error('Install job transaction has the wrong database scope');
    } else assertNoTransaction('jobs.enqueue');
    return this.#enqueue(name, payload, options, null, undefined, transaction);
  }
  /** Internal install orchestration can recover progress while its tenant reservation is being replaced. */
  async pendingSystemPayloads(name: string): Promise<readonly unknown[]> {
    const rows = await this.#database.forSystem(tx => tx.select({ payload: jobs.payload }).from(jobs)
      .where(and(isNull(jobs.gymId), eq(jobs.name, name), inArray(jobs.status, ['pending', 'running']))));
    return rows.map(row => envelope(row.payload).value);
  }
  async #enqueue(name: string, payload: unknown, options: SystemJobOptions, gymId: string | null,
    schedule?: Envelope['schedule'] & { name: string }, transaction?: Tx): Promise<{ jobId: string }> {
    if (!name) throw new Error('Job name is required');
    assertStoredTimezone(options.timezone);
    const maxAttempts = positive(options.maxAttempts ?? 3, 'maxAttempts');
    const now = this.clock.now(), runAt = options.runAt ?? now;
    if (!Number.isFinite(runAt.getTime())) throw new Error('Invalid job time');
    const id = uuidv7();
    const idempotencyKey = options.idempotencyKey === undefined ? `unique:${id}` : hashKey(name, options.idempotencyKey);
    const body: Envelope = { version: 1, timezone: options.timezone, value: payload,
      ...(schedule ? { schedule: { expression: schedule.expression, at: schedule.at } } : {}) };
    // Validate JSON before opening a transaction, including cycles and BigInts.
    const encoded = JSON.stringify(body);
    if (!Object.hasOwn(JSON.parse(encoded) as object, 'value')) throw new Error('Job payload must be JSON');
    const insert = async (tx: Tx) => {
      // An occurrence and its schedule's cursor commit together, so a crash neither skips nor repeats it.
      if (schedule && gymId) await tx.update(jobScheduleCursors).set({ lastOccurrence: new Date(schedule.at) }).where(and(
        eq(jobScheduleCursors.gymId, gymId), eq(jobScheduleCursors.name, schedule.name), eq(jobScheduleCursors.expression, schedule.expression),
        eq(jobScheduleCursors.timezone, options.timezone), lt(jobScheduleCursors.lastOccurrence, new Date(schedule.at))));
      for (let attempt = 0; attempt < 2; attempt++) {
        // Drizzle names every schema column in an insert, so a database without the failure counter or the finish
        // time gets one that names only the columns set here; the rest take their database defaults either way.
        const [row] = this.#failureCountColumn && this.#finishedAtColumn
          ? await tx.insert(jobs).values({ id, gymId, name, payload: JSON.parse(encoded) as unknown,
            runAt, maxAttempts, idempotencyKey, createdAt: now }).onConflictDoNothing().returning({ id: jobs.id })
          : await tx.execute<{ id: string }>(sql`insert into ${jobs}
              (id, gym_id, name, payload, run_at, max_attempts, idempotency_key, created_at)
            values (${id}::uuid, ${gymId}::uuid, ${name}, ${encoded}::jsonb, ${runAt.toISOString()}::timestamptz,
              ${maxAttempts}::integer, ${idempotencyKey}, ${now.toISOString()}::timestamptz)
            on conflict do nothing returning id`);
        if (row) return { jobId: row.id };
        const [existing] = await tx.select({ id: jobs.id }).from(jobs).where(and(
          sql`${jobs.gymId} is not distinct from ${gymId}::uuid`, eq(jobs.idempotencyKey, idempotencyKey)));
        if (existing) return { jobId: existing.id };
        // Retention can delete the conflicting row between INSERT and SELECT at READ COMMITTED.
      }
      throw new Error('Idempotent job disappeared');
    };
    if (transaction) return insert(transaction);
    return gymId === null ? this.#database.forSystem(insert) : this.#database.forGym(gymId, insert);
  }
  /**
   * `batch: false` leaves batch-lane jobs for later, and `notices: false` notices-lane jobs, when this process has no
   * slot free for that lane.
   */
  async #claim({ batch, notices }: { batch: boolean; notices: boolean } = { batch: true, notices: true }): Promise<Claim | undefined> {
    assertNoTransaction('jobs.claim');
    return this.#database.forSystem(async (tx) => {
      // Read once the connection is ours, as a renewal does, so a slow wait for one never shortens the new lease. The
      // heartbeat counts the lease in real time from the same moment, not from when this transaction commits.
      const now = this.clock.now(), claimedAt = performance.now();
      // Serialize only the short cap check + claim across processes. A second worker
      // skips this tick rather than waiting with a pooled connection held.
      const lock = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(${advisoryLockNamespace}::int, ${advisoryLocks.jobClaims}::int) as acquired`);
      if (!lock[0]?.acquired) return undefined;
      await tx.update(jobs).set({ status: 'failed', lockedUntil: null, lockToken: null, ...this.#finish(jobs.lockedUntil),
        failureCount: nextFailure, lastError: 'Lease expired after final attempt' }).where(sql`${jobs.status} = 'running'
          and ${jobs.lockedUntil} <= ${now.toISOString()} and ${jobs.attempts} >= ${jobs.maxAttempts}`);
      const accepted = sql`((${jobs.gymId} is not null and ${nameIn(this.#handlers.keys())})
        or (${jobs.gymId} is null and ${nameIn(this.#systemHandlers.keys())}))`;
      const inBatch = nameIn(this.#batch), inNotices = nameIn(this.#notices);
      // Count live leases per gym once, then skip each gym's lanes at their cap. Install jobs share the null-gym bucket.
      const busy = tx.$with('busy').as(tx.select({ gymId: jobs.gymId,
        defaultFull: sql<boolean>`count(*) filter (where not ${inBatch} and not ${inNotices}) >= ${this.#cap}`.as('default_full'),
        batchFull: sql<boolean>`count(*) filter (where ${inBatch}) >= ${this.#batchCap}`.as('batch_full'),
        noticesFull: sql<boolean>`count(*) filter (where ${inNotices}) >= ${this.#noticeCap}`.as('notices_full') }).from(jobs)
        .where(sql`${jobs.status} = 'running' and ${jobs.lockedUntil} > ${now.toISOString()}`).groupBy(jobs.gymId));
      const [candidate] = await tx.with(busy).select().from(jobs).where(sql`${accepted}
        and ${jobs.attempts} < ${jobs.maxAttempts}
        and ((${jobs.status} = 'pending' and ${jobs.runAt} <= ${now.toISOString()})
          or (${jobs.status} = 'running' and ${jobs.lockedUntil} <= ${now.toISOString()}))
        and not exists (select 1 from ${busy} where ${busy.gymId} is not distinct from ${jobs.gymId}
          and case when ${inBatch} then ${busy.batchFull} when ${inNotices} then ${busy.noticesFull} else ${busy.defaultFull} end)
        ${batch ? sql`` : sql`and not ${inBatch}`}
        ${notices ? sql`` : sql`and not ${inNotices}`}`)
        .orderBy(asc(jobs.runAt), asc(jobs.id)).limit(1).for('update', { of: jobs, skipLocked: true });
      if (!candidate) return undefined;
      const [claimed] = await tx.update(jobs).set({ status: 'running', attempts: candidate.attempts + 1,
        lockedUntil: new Date(now.getTime() + this.#leaseMs), lockToken: uuidv7(), lastError: null })
        .where(eq(jobs.id, candidate.id)).returning();
      return claimed && { row: claimed, claimedAt };
    });
  }
  /** Extends this worker's live lease; `false` when no row matched: the lease expired or another worker holds it. */
  async #renew(row: Row, connected?: () => void): Promise<boolean> {
    let skew: { ms: number; at: number } | undefined;
    const matched = await this.#database.forSystem(async (tx) => {
      connected?.();
      // Read once the connection is ours, so a slow wait for one never extends the lease from a stale time. No renewal
      // leaves less than a full lease from the time it read. It leaves no more than the later of two leases from that
      // time and a lease from when the database received the update (`statement_timestamp()`), so an end written while
      // the clock ran ahead comes back with the next renewal, and a call whose update runs only after a newer call's
      // commit (an abandoned one, or one held up on its way to the database for longer than a lease) keeps the newer
      // lease: that lease was read before the held update arrived, so with the two clocks in step it ends within a lease
      // of the arrival.
      const now = this.clock.now(), until = new Date(now.getTime() + this.#leaseMs);
      const cap = new Date(now.getTime() + 2 * this.#leaseMs);
      const renewed = await tx.update(jobs).set({ lockedUntil: sql`least(greatest(${jobs.lockedUntil},
        ${until.toISOString()}::timestamptz), greatest(${cap.toISOString()}::timestamptz,
        statement_timestamp() + ${this.#leaseMs}::integer * interval '1 millisecond'))` }).where(and(
        eq(jobs.id, row.id), eq(jobs.lockToken, row.lockToken!), eq(jobs.status, 'running'), sql`${jobs.lockedUntil} > ${now.toISOString()}`))
        .returning({ id: jobs.id, databaseMs: sql<number>`(extract(epoch from statement_timestamp()) * 1000)::float8` });
      const databaseMs = renewed[0]?.databaseMs;
      if (databaseMs !== undefined) skew = this.#readSkew(now.getTime(), databaseMs);
      return renewed.length > 0;
    });
    // Logged once the renewal has committed, so the warning never holds the row lock or follows a failed commit.
    if (skew) this.#warnSkew(skew);
    return matched;
  }
  /**
   * How far the database's time for a renewal (`statement_timestamp()`) lies outside the worker's clock read before the
   * update (`before`) and just after it returned (`at`); `undefined` when the clock can't be read. Never throws.
   */
  #readSkew(before: number, databaseMs: number): { ms: number; at: number } | undefined {
    try {
      const at = this.clock.now().getTime();
      return { ms: clockSkew(before, at, Number(databaseMs)), at };
    } catch { return undefined; }
  }
  /**
   * Logs `jobs.clock_skew` when a renewal's skew is more than `skewLimitMs`, at most once per `skewWarnEveryMs` of the
   * worker's clock. A database clock ahead of the worker's lengthens the lease a renewal can leave. The check never
   * throws, so it never changes the renewal.
   */
  #warnSkew(skew: { ms: number; at: number }): void {
    try {
      if (!(Math.abs(skew.ms) > skewLimitMs)) return;
      if (this.#skewWarnedAt !== undefined && Math.abs(skew.at - this.#skewWarnedAt) < skewWarnEveryMs) return;
      this.#skewWarnedAt = skew.at;
      logWarn('jobs.clock_skew', { skewMs: Math.sign(skew.ms) * Math.round(Math.abs(skew.ms) / 1000) * 1000 });
    } catch { /* A failed check leaves the renewal as it was. */ }
  }
  /**
   * Starts one renewal call, limited in the database to `#renewLimit` by a statement timeout. The record notes in real
   * time when the call started and when it got its connection; its result never rejects.
   */
  #startRenewal(row: Row): Renewal {
    const record: Renewal = { result: Promise.resolve(false), startedAt: performance.now(), connectedAt: null, settled: false };
    record.result = withStatementTimeout(this.#renewLimit, () => this.#renew(row, () => {
      record.connectedAt = performance.now();
      record.onConnected?.();
    })).then((renewed) => renewed, (error: unknown) => ({ failed: error }))
      .finally(() => { record.settled = true; record.onSettled?.(); });
    return record;
  }
  /**
   * When a call that hasn't settled is abandoned. One that has its connection is abandoned `abandonMargin` after its
   * whole transaction could have ended: the statement timeout limits its update and then its commit to `#renewLimit`
   * each, so no second call starts while this one may still be in the database (a slow commit holds the row lock a
   * second call would wait on, with a second connection), and a hung socket is retried after that. A call that
   * connected late in its connection wait would leave its retry no time before the lease ends (`renewedAt` plus
   * `#leaseMs`), so it is abandoned sooner: in time for a retry after `#retryWait` to have its whole `#renewLimit`
   * inside the lease, though never sooner than `abandonMargin` after its update's limit. Only then, near the lease's
   * end, may a second call start while this one could still be committing. One that never got a connection (queued
   * in a full pool, or stuck setting up its transaction on a dead socket, which looks the same from here) is
   * abandoned once its connection wait and its limit have passed, so a dead socket is retried on another connection;
   * but not while `stranded`, an earlier call of the same run abandoned the same way, is still unsettled (the
   * heartbeat clears it once a later call has had a connection). A full pool's queue then holds at most two of a
   * job's calls, and the pool serves it in order, so a third could connect no sooner.
   */
  #abandonAt(record: Renewal, stranded: Renewal | null, renewedAt: number): number {
    if (record.connectedAt !== null) {
      const inTime = renewedAt + this.#leaseMs - this.#renewLimit - this.#retryWait;
      return Math.min(record.connectedAt + 2 * this.#renewLimit + abandonMargin,
        Math.max(record.connectedAt + this.#renewLimit + abandonMargin, inTime));
    }
    return stranded && !stranded.settled ? Infinity : record.startedAt + this.#acquireLimit + this.#renewLimit;
  }
  /**
   * Waits for a renewal call in real time: up to `#acquireLimit` from its start while it waits for a connection, up to
   * `#renewLimit` once it has one, and, once that time has passed, until the call is abandoned (`#abandonAt`, from the
   * lease `renewedAt` began; for a call kept while `stranded` is unsettled, until it connects or `woken` answers). A
   * deadline answers `late`, an abort `'aborted'`, and `woken` (the heartbeat's, once an abandoned call settles, the
   * only way `renewedAt` moves during the wait) `'woken'`; the call itself goes on either way, and the heartbeat waits
   * for it again next time.
   */
  async #boundedRenew(record: Renewal, stranded: Renewal | null, renewedAt: number, signal: AbortSignal,
    woken: Promise<'woken'>): Promise<boolean | 'aborted' | 'woken' | { failed: unknown } | { late: Error }> {
    if (signal.aborted) return 'aborted';
    let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined, done = false;
    try {
      return await Promise.race([
        record.result,
        new Promise<{ late: Error }>((resolve) => {
          const arm = () => {
            clearTimeout(timer);
            if (done) return;
            const now = performance.now();
            let at = record.connectedAt === null ? record.startedAt + this.#acquireLimit : record.connectedAt + this.#renewLimit;
            if (at <= now) at = this.#abandonAt(record, stranded, renewedAt);
            // A call kept while `stranded` is unsettled is waited for until it connects (`arm` runs again then), it
            // settles, or `stranded` settles (`woken` answers, and the heartbeat waits again with `stranded` settled).
            if (at === Infinity) return;
            timer = setTimeout(() => resolve({ late: new Error(record.connectedAt === null
              ? 'Lease renewal could not get a connection' : 'Lease renewal timed out') }), Math.max(0, at - now));
          };
          record.onConnected = arm;
          arm();
        }),
        woken,
        new Promise<'aborted'>((resolve) => {
          onAbort = () => resolve('aborted');
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      done = true;
      clearTimeout(timer);
      record.onConnected = undefined;
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  async #execute({ row, claimedAt }: Claim): Promise<void> {
    const heartbeatAbort = new AbortController();
    const heartbeat = (async () => {
      // Real time, not the injected clock: the loop waits in real time while the lease is written with the clock.
      // Ticks count from when the claim read its time, then from when the last renewal that worked got its
      // connection. A renewal that fails or runs out of time (a dropped connection, a saturated pool, a hung socket)
      // is retried after `#retryWait`, sooner when the lease is nearly over; only a lost lease or the handler's end
      // stops the loop. The loop waits on one call at a time: a retry waits again for a call that hasn't settled until
      // it is abandoned (`#abandonAt`). An abandoned call that never got a connection may still get one later, so it
      // is kept as `stranded`, and while it is unsettled, and no later call has had a connection, no other call
      // without a connection is abandoned: at most two of the run's calls wait in the pool's queue. An abandoned call
      // that settles later is still heard: a renewal moves the lease the loop counts from, and a lost lease stops it.
      const { signal } = heartbeatAbort;
      let renewedAt = claimedAt, failing = false, reported = false, lost = false, ended = false;
      let current: Renewal | null = null, stranded: Renewal | null = null;
      const idle = () => {};
      /** Ends the loop's current wait early; set by each wait. */
      let wakeUp = idle;
      const report = (error: unknown) => {
        failing = true;
        if (reported) return;
        reported = true;
        logError('jobs.heartbeat_failed', { jobId: row.id, gymId: row.gymId }, error);
      };
      const lose = () => {
        if (lost) return;
        lost = true;
        logError('jobs.lease_lost', { jobId: row.id, gymId: row.gymId });
      };
      /** Drops a call that hasn't settled, and listens once for what it answers. */
      const abandon = (record: Renewal) => {
        if (record.connectedAt === null) stranded = record;
        void record.result.then((result) => {
          if (ended) return;
          if (result === true) {
            const at = record.connectedAt ?? record.startedAt;
            if (at > renewedAt) { renewedAt = at; failing = false; }
          } else if (result === false) lose();
          wakeUp();
        });
      };
      /**
       * Waits `ms` in real time, until the handler ends, or until woken: by an abandoned call that settles, or by the
       * call kept from an earlier try (`current`) settling. True when woken.
       */
      const pause = (ms: number) => new Promise<boolean>((resolve) => {
        const kept = current;
        const timer = setTimeout(() => end(false), ms);
        const end = (woken: boolean) => {
          clearTimeout(timer);
          signal.removeEventListener('abort', aborted);
          wakeUp = idle;
          if (kept) kept.onSettled = undefined;
          resolve(woken);
        };
        const aborted = () => end(false);
        wakeUp = () => end(true);
        if (kept && !kept.settled) kept.onSettled = wakeUp;
        signal.addEventListener('abort', aborted, { once: true });
      });
      let skipWait = false;
      /** When the retry is due, fixed once per retry so a wake that leaves the heartbeat failing doesn't delay it. */
      let retryAt: number | null = null;
      try {
        while (!signal.aborted) {
          // An abandoned call can report a lost lease between waits, when nothing is listening to wake.
          if (lost) return;
          if (!skipWait) {
            const now = performance.now(), left = renewedAt + this.#leaseMs - now;
            const wait = failing ? (retryAt ??= now + (left > 0 ? Math.min(this.#retryWait, left) : this.#retryWait)) - now
              : renewedAt + this.#tick - now;
            // Woken by an abandoned call: wait again from what it answered. Woken by the kept call: read its answer.
            if (wait > 0 && await pause(wait) && !lost && !current?.settled) continue;
          }
          retryAt = null;
          skipWait = false;
          if (lost) return;
          if (signal.aborted) break;
          if (current && !current.settled && performance.now() >= this.#abandonAt(current, stranded, renewedAt)) {
            abandon(current);
            current = null;
          }
          const record: Renewal = current ??= this.#startRenewal(row);
          const woken = new Promise<'woken'>((resolve) => { wakeUp = () => resolve('woken'); });
          let result = await this.#boundedRenew(record, stranded, renewedAt, signal, woken);
          wakeUp = idle;
          if (lost) return;
          if (result === 'aborted') break;
          // A later call got a connection while `stranded` had none, so `stranded` isn't queued for the pool (it holds
          // a dead socket) and no longer keeps the next call without a connection from being abandoned.
          // (`abandon` sets `stranded`, which the compiler can't see from here.)
          if (record.connectedAt !== null && (stranded as Renewal | null)?.connectedAt === null) stranded = null;
          if (result === 'woken') {
            // An abandoned call settled. If it renewed the lease after this call started, this call is a retry that
            // is no longer needed now, so the loop waits for the next tick (and reads this call's answer if it comes
            // first); otherwise it waits for this call again at once, `stranded` perhaps settled.
            if (!record.settled) { skipWait = renewedAt <= record.startedAt; continue; }
            result = await record.result;
          }
          if (typeof result === 'object' && 'late' in result) { report(result.late); continue; }
          current = null;
          if (result === true) {
            renewedAt = Math.max(renewedAt, record.connectedAt ?? record.startedAt);
            failing = false;
          } else if (result === false) { lose(); return; }
          else report(result.failed);
        }
        // The handler has ended. A call in flight that may be about to extend a nearly expired lease gets up to
        // `#renewLimit` to settle, so the lease-fenced acknowledgement can still match; any other call is abandoned,
        // as is one whose lease has already run out (in real time), since it can no longer match. What the wait sees
        // is logged as the loop logs it. Calls abandoned earlier are no longer heard once the heartbeat has ended.
        const pending = current as Renewal | null;
        const leaseLeft = renewedAt + this.#leaseMs - performance.now();
        if (pending && !pending.settled && leaseLeft > 0 && leaseLeft < this.#renewLimit
          && performance.now() < this.#abandonAt(pending, stranded, renewedAt)) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let result: Awaited<Renewal['result']> | 'late';
          try {
            result = await Promise.race([pending.result,
              new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), this.#renewLimit); })]);
          } finally { clearTimeout(timer); }
          if (result === false) lose();
          else if (result === 'late') report(new Error('Lease renewal did not settle before the acknowledgement'));
          else if (result !== true) report(result.failed);
        }
      } finally { ended = true; wakeUp = idle; }
    })();
    // Keep a rejection observed immediately; acknowledgement remains lease-fenced.
    const heartbeatResult = heartbeat.catch(() => undefined);
    let failure: unknown, failed = false, deferred = false, policyFailed = false;
    let body: Envelope | undefined;
    try {
      body = envelope(row.payload);
      const context = { jobId: row.id, timezone: body.timezone, attempt: row.attempts, clock: this.clock }, value = body.value;
      // Each job starts in English, never in the language of whatever request or job woke the worker.
      if (row.gymId === null) await inBackground(() => withDefaultLocale(() => this.#systemHandlers.get(row.name)!(value, { ...context, gymId: null })));
      else {
        let policy: boolean | 'skip' | 'defer' = 'defer';
        try { policy = this.#eligibleGym ? await this.#eligibleGym(row.gymId) : true; }
        catch (error) {
          // A deferred job never counts as failed, so log the error to keep a lasting policy failure visible.
          policyFailed = true; failure = error;
          logError('jobs.policy_error', { jobId: row.id, gymId: row.gymId }, error);
        }
        deferred = policy === 'defer';
        const gymId = row.gymId;
        if (policy === true) await inBackground(() => withDefaultLocale(() => this.#handlers.get(row.name)!(value, { ...context, gymId })));
      }
    } catch (error) { failed = true; failure = error; deferred = error instanceof JobDeferred; }
    finally { heartbeatAbort.abort(); await heartbeatResult; }
    const now = this.clock.now();
    const final = row.attempts >= row.maxAttempts;
    const backoff = Math.min(day, this.#retryBaseMs * 2 ** Math.min(row.attempts - 1, 30));
    const deferrals = body?.deferrals ?? 0;
    // Deferrals have their own persisted backoff; handler attempts remain untouched.
    const deferBackoff = Math.min(hour, Math.max(60_000, this.#retryBaseMs) * 2 ** Math.min(deferrals, 30));
    await this.#database.forSystem(async (tx) => {
      await tx.update(jobs).set({
        status: deferred ? 'pending' : failed ? (final ? 'failed' : 'pending') : 'succeeded',
        ...(deferred ? { attempts: row.attempts - 1 } : {}),
        ...(!deferred && failed && final ? { failureCount: nextFailure } : {}),
        ...(body && (deferred || deferrals > 0) ? { payload: { ...body, deferrals: deferred ? Math.min(deferrals + 1, 30) : 0 } } : {}),
        // A finished row keeps its due time and records when it finished: retention and failed-job lookups read it.
        ...deferred ? this.#pending(new Date(now.getTime() + deferBackoff))
          : failed && !final ? this.#pending(new Date(now.getTime() + backoff)) : this.#finish(now),
        lastError: failed || policyFailed ? (({ name, code }) => JSON.stringify({ name, code }))(describeError(failure)) : null,
        lockedUntil: null, lockToken: null,
      }).where(and(eq(jobs.id, row.id), eq(jobs.status, 'running'), eq(jobs.lockToken, row.lockToken!),
        sql`${jobs.lockedUntil} > ${now.toISOString()}`));
    });
  }
  /** Runs one due job; useful for deterministic command-line drains and tests. */
  async runNext(): Promise<boolean> {
    this.#assertCanClaim();
    const claim = await this.#claim();
    if (!claim) return false;
    await this.#execute(claim);
    return true;
  }
  /** Caller keys retained for this gym and name, regardless of queue status. */
  async existingJobs(name: string, idempotencyKeys: readonly string[], options: { gymId: string }): Promise<string[]> {
    assertNoTransaction('jobs.existingJobs');
    idSchema.parse(options.gymId);
    if (!idempotencyKeys.length) return [];
    const keys = new Map(idempotencyKeys.map(key => [hashKey(name, key), key]));
    const rows = await this.#database.forGym(options.gymId, tx => tx.select({ key: jobs.idempotencyKey }).from(jobs)
      .where(and(eq(jobs.name, name), inArray(jobs.idempotencyKey, [...keys.keys()]))));
    return rows.map(row => keys.get(row.key)!);
  }
  /** Caller keys of this gym's jobs with this name that are pending or running. */
  async unfinishedJobs(name: string, idempotencyKeys: readonly string[], options: { gymId: string }): Promise<string[]> {
    assertNoTransaction('jobs.unfinishedJobs');
    idSchema.parse(options.gymId);
    if (!idempotencyKeys.length) return [];
    const keys = new Map(idempotencyKeys.map(key => [hashKey(name, key), key]));
    const rows = await this.#database.forGym(options.gymId, tx => tx.select({ key: jobs.idempotencyKey }).from(jobs)
      .where(and(eq(jobs.name, name), inArray(jobs.idempotencyKey, [...keys.keys()]),
        inArray(jobs.status, ['pending', 'running']))));
    return rows.map(row => keys.get(row.key)!);
  }
  /**
   * Caller keys of this gym's jobs with this name that no worker has taken up: pending with no attempt counted, never
   * failed for good and queued again, and never deferred. Deferring takes the attempt back, so it is read from the payload.
   */
  async unstartedJobs(name: string, idempotencyKeys: readonly string[], options: { gymId: string }): Promise<string[]> {
    assertNoTransaction('jobs.unstartedJobs');
    idSchema.parse(options.gymId);
    if (!idempotencyKeys.length) return [];
    const keys = new Map(idempotencyKeys.map(key => [hashKey(name, key), key]));
    const rows = await this.#database.forGym(options.gymId, tx => tx.select({ key: jobs.idempotencyKey }).from(jobs)
      .where(and(eq(jobs.name, name), inArray(jobs.idempotencyKey, [...keys.keys()]),
        eq(jobs.status, 'pending'), eq(jobs.attempts, 0), eq(jobs.failureCount, 0),
        sql`coalesce((${jobs.payload}->>'deferrals')::int, 0) = 0`)));
    return rows.map(row => keys.get(row.key)!);
  }
  /** The gym's pending or running jobs of this name, with the payload each was queued with. */
  async unfinishedPayloads(name: string, options: { gymId: string }): Promise<{ jobId: string; payload: unknown }[]> {
    assertNoTransaction('jobs.unfinishedPayloads');
    idSchema.parse(options.gymId);
    const rows = await this.#database.forGym(options.gymId, tx => tx.select({ id: jobs.id, payload: jobs.payload }).from(jobs)
      .where(and(eq(jobs.name, name), inArray(jobs.status, ['pending', 'running']))));
    return rows.map(row => ({ jobId: row.id, payload: envelope(row.payload).value }));
  }
  /** Only rows marked failed: an expired final lease counts once a claim marks it failed. */
  async failedJobs(name: string, idempotencyKeys: readonly string[], options: { gymId: string }, transaction?: JobTransaction): Promise<FailedJob[]> {
    if (transaction) assertJobTransaction(transaction, options.gymId);
    else assertNoTransaction('jobs.failedJobs');
    idSchema.parse(options.gymId);
    if (!idempotencyKeys.length) return [];
    const keys = new Map(idempotencyKeys.map((key) => [hashKey(name, key), key]));
    const read = (tx: Tx) => tx.select({ id: jobs.id, key: jobs.idempotencyKey, lastError: jobs.lastError,
      failedAt: sql<Date>`${this.#finishedTime}`.mapWith(jobs.runAt) }).from(jobs).where(and(eq(jobs.name, name),
      inArray(jobs.idempotencyKey, [...keys.keys()]), eq(jobs.status, 'failed')));
    const rows = await (transaction ? read(transaction.tx) : this.#database.forGym(options.gymId, read));
    return rows.map((row) => ({ jobId: row.id, idempotencyKey: keys.get(row.key)!, failedAt: row.failedAt, ...storedErrorCode(row.lastError) }));
  }
  /** Resets one failed job of the gym to pending with fresh attempts, keeping its ID and key; other jobs are left alone. */
  async retryFailed(jobId: string, options: { gymId: string; runAt: Date }, transaction?: JobTransaction): Promise<boolean> {
    if (transaction) assertJobTransaction(transaction, options.gymId);
    else assertNoTransaction('jobs.retryFailed');
    idSchema.parse(options.gymId);
    if (!Number.isFinite(options.runAt.getTime())) throw new Error('Invalid job time');
    const update = (tx: Tx) => tx.update(jobs).set({ status: 'pending', attempts: 0,
      ...this.#pending(options.runAt), lockedUntil: null, lockToken: null, lastError: null, acknowledgedAt: null })
      .where(and(eq(jobs.id, jobId), eq(jobs.status, 'failed'))).returning({ id: jobs.id });
    const reset = await (transaction ? update(transaction.tx) : this.#database.forGym(options.gymId, update));
    return reset.length > 0;
  }
  async acknowledgeFailed(jobId: string, options: { gymId: string; at: Date }, transaction?: JobTransaction): Promise<boolean> {
    if (transaction) assertJobTransaction(transaction, options.gymId);
    else assertNoTransaction('jobs.acknowledgeFailed');
    idSchema.parse(options.gymId);
    if (!Number.isFinite(options.at.getTime())) throw new Error('Invalid job time');
    const update = (tx: Tx) => tx.update(jobs).set({ acknowledgedAt: options.at })
      .where(and(eq(jobs.id, jobId), eq(jobs.status, 'failed'), isNull(jobs.acknowledgedAt))).returning({ id: jobs.id });
    const acknowledged = await (transaction ? update(transaction.tx) : this.#database.forGym(options.gymId, update));
    return acknowledged.length === 1;
  }
  /**
   * Acknowledges exactly the gym's unacknowledged failed jobs that `failedVersion` (from `PostgresJobStatsQuery`) named.
   * It locks them, recomputes the version over the locked rows, and answers `changed`, writing nothing, when the set differs.
   */
  async acknowledgeFailedVersion(options: { gymId: string; failedVersion: string; at: Date },
    transaction?: JobTransaction): Promise<{ acknowledged: number } | 'changed'> {
    if (transaction) assertJobTransaction(transaction, options.gymId);
    else assertNoTransaction('jobs.acknowledgeFailedVersion');
    idSchema.parse(options.gymId);
    if (!options.failedVersion) throw new Error('Missing failed jobs version');
    if (!Number.isFinite(options.at.getTime())) throw new Error('Invalid job time');
    const acknowledge = async (tx: Tx) => {
      // Keep the locked IDs in PostgreSQL so the update can handle more jobs than a parameter list fits.
      const locked = tx.$with('locked').as(tx.select({ id: jobs.id, failedAt: sql`${this.#finishedTime}`.as('failed_at'),
        failureCount: jobs.failureCount })
        .from(jobs).where(and(eq(jobs.gymId, options.gymId), unacknowledgedFailure)).orderBy(asc(jobs.id)).for('update'));
      const observed = tx.$with('observed').as(tx.select({
        version: failedVersionOf(locked.id, locked.failedAt, locked.failureCount).as('version') }).from(locked));
      const updated = tx.$with('updated').as(tx.update(jobs).set({ acknowledgedAt: options.at })
        .where(and(eq(jobs.gymId, options.gymId), unacknowledgedFailure,
          inArray(jobs.id, tx.select({ id: locked.id }).from(locked)),
          sql`(select ${observed.version} from ${observed}) = ${options.failedVersion}`))
        .returning({ id: jobs.id }));
      const [row] = await tx.with(locked, observed, updated).select({ version: observed.version,
        acknowledged: sql<number>`(select count(*)::int from ${updated})` }).from(observed);
      if (!row) throw new Error('Missing failed jobs version');
      return row.version === options.failedVersion ? { acknowledged: row.acknowledged } : 'changed' as const;
    };
    return transaction ? acknowledge(transaction.tx) : this.#database.forGym(options.gymId, acknowledge);
  }
  /**
   * Install-wide: fails and acknowledges every running job with one of these names, in every gym and install
   * jobs alike. Only for a restored database, whose running jobs no worker holds. `countFailure: false` leaves
   * `failure_count` out, for a restored database that doesn't have the column yet (default: the queue's
   * `failureCountColumn`).
   */
  async failInterrupted(names: readonly string[], options: { at: Date; reason: string; countFailure?: boolean }): Promise<number> {
    assertNoTransaction('jobs.failInterrupted');
    if (!names.length) throw new Error('No job names to fail');
    if (!Number.isFinite(options.at.getTime())) throw new Error('Invalid job time');
    const counted = options.countFailure ?? this.#failureCountColumn;
    const failed = await this.#database.forSystem(tx => tx.update(jobs).set({ status: 'failed', acknowledgedAt: options.at,
      ...this.#finish(options.at), ...(counted ? { failureCount: nextFailure } : {}), lastError: options.reason, lockToken: null, lockedUntil: null })
      .where(and(inArray(jobs.name, [...names]), eq(jobs.status, 'running'))));
    return failed.count;
  }
  /** Only schedules without a cursor inherit the occurrence watermark used by earlier releases. */
  async #seed(gym: Gym, missing: readonly (readonly [string, string])[], existing: ReadonlySet<string>, now: Date): Promise<Map<string, Date>> {
    // On first registration the current minute is eligible.
    const initial = new Date(Math.floor(now.getTime() / 60_000) * 60_000 - 1);
    return this.#database.forGym(gym.gymId, async (tx) => {
      const upgrade = missing.filter(([name]) => !existing.has(name));
      const history = upgrade.length ? await tx.select({ name: jobs.name, at: sql<string | null>`max(${jobs.payload}->'schedule'->>'at')` })
        .from(jobs).where(and(sql`${jobs.payload}->>'timezone' = ${gym.timezone}`, or(...upgrade.map(([name, expression]) =>
          and(eq(jobs.name, name), sql`${jobs.payload}->'schedule'->>'expression' = ${expression}`)))))
        .groupBy(jobs.name) : [];
      const latest = new Map(history.map((row) => [row.name, row.at]));
      const saved = await tx.insert(jobScheduleCursors).values(missing.map(([name, expression]) => {
        const at = latest.get(name);
        return { gymId: gym.gymId, name, expression, timezone: gym.timezone, lastOccurrence: at ? new Date(at) : initial };
      })).onConflictDoUpdate({ target: [jobScheduleCursors.gymId, jobScheduleCursors.name], set: {
        expression: sql`excluded.expression`, timezone: sql`excluded.timezone`,
        // A concurrent scheduler may have advanced the same generation already; never move it back.
        lastOccurrence: sql`case when ${jobScheduleCursors.expression} = excluded.expression
          and ${jobScheduleCursors.timezone} = excluded.timezone
          then greatest(${jobScheduleCursors.lastOccurrence}, excluded.last_occurrence) else excluded.last_occurrence end`,
      } }).returning();
      return new Map(saved.map((row) => [row.name, row.lastOccurrence]));
    });
  }
  /** Durable cursors provide catch-up across restarts; occurrence keys collapse competing schedulers. */
  async scheduleDue(): Promise<void> {
    assertNoTransaction('jobs.schedule');
    const now = this.clock.now();
    if (this.#retention) await this.#scheduleRetention(now);
    if (this.#schedules.size === 0) return;
    if (!this.#listGyms) throw new Error('Scheduled jobs require a tenancy listGyms provider');
    const gyms = await this.#listGyms();
    for (let offset = 0; offset < gyms.length; offset += 500) await this.#scheduleGyms(gyms.slice(offset, offset + 500), now);
  }
  async #scheduleGyms(gyms: readonly Gym[], now: Date): Promise<void> {
    // One query reads a batch of gyms' cursors, instead of a scan of job payloads per gym and schedule.
    const cursors = Map.groupBy(await this.#database.forSystem((tx) => tx.select().from(jobScheduleCursors)
      .where(inArray(jobScheduleCursors.gymId, gyms.map((gym) => gym.gymId)))), (row) => row.gymId);
    for (const gym of gyms) await this.#isolate({ gymId: gym.gymId }, async () => {
      assertStoredTimezone(gym.timezone);
      const current = new Map((cursors.get(gym.gymId) ?? []).filter((row) => row.timezone === gym.timezone
        && row.expression === this.#schedules.get(row.name)).map((row) => [row.name, row.lastOccurrence]));
      const missing = [...this.#schedules].filter(([name]) => !current.has(name));
      const existing = new Set((cursors.get(gym.gymId) ?? []).map((row) => row.name));
      // Several missing cursors are seeded in one transaction, before any of the gym's occurrences is enqueued. If that
      // fails, each schedule's own seed below isolates the bad one; with one missing, its own seed is the only attempt.
      if (missing.length > 1) await this.#isolate({ gymId: gym.gymId, stage: 'seed_all' }, async () => {
        for (const [name, at] of await this.#seed(gym, missing, existing, now)) current.set(name, at);
      });
      for (const [name, expression] of this.#schedules) await this.#isolate({ gymId: gym.gymId, schedule: name }, async () => {
        if (!current.has(name)) {
          const seeded = await this.#seed(gym, [[name, expression]], existing, now);
          current.set(name, seeded.get(name)!);
        }
        let count = 0;
        for (const at of cronOccurrences(expression, gym.timezone, current.get(name)!, now)) {
          if (count++ >= this.#maxScheduled) break;
          await this.#enqueue(name, {}, { timezone: gym.timezone, runAt: at,
            idempotencyKey: JSON.stringify(['cron', expression, gym.timezone, occurrenceKey(at, gym.timezone)]) },
          gym.gymId, { name, expression, at: at.toISOString() });
        }
      });
    });
  }
  /** Logs a failure and carries on with the next gym or schedule; a lost database ends the whole tick instead. */
  async #isolate(fields: Record<string, string>, fn: () => Promise<void>): Promise<void> {
    try { await fn(); } catch (error) {
      if (isConnectionError(error)) throw error;
      logError('jobs.schedule_error', fields, error);
    }
  }
  async #scheduleRetention(now: Date): Promise<void> {
    const date = now.toISOString().slice(0, 10);
    if (this.#retentionDay === date) return;
    // Once per UTC day at 03:30, or at once when a process starts later that day.
    await this.#enqueue(retentionJob, {}, { timezone: 'UTC', runAt: new Date(`${date}T03:30:00Z`),
      idempotencyKey: date, maxAttempts: 3 }, null);
    this.#retentionDay = date;
  }
  /**
   * Deletes succeeded jobs that finished more than `succeededDays` ago and failed jobs more than `failedDays` ago, in
   * batches. Pending and running jobs and the `keep` names are never deleted.
   */
  async prune(): Promise<number> {
    assertNoTransaction('jobs.prune');
    if (!this.#retention) throw new Error('Job retention is not configured');
    const { keep, succeededDays, failedDays, batchSize } = this.#retention;
    const now = this.clock.now().getTime();
    const deletable = and(keep.length ? notInArray(jobs.name, [...keep]) : undefined,
      // Until a gym's schedule has a cursor, its newest occurrence rows are the scheduler's only watermark. A failed
      // seed can leave some of a gym's schedules seeded, so one schedule's cursor says nothing about another's.
      sql`(${jobs.payload}->'schedule' is null or exists (select 1 from ${jobScheduleCursors}
        where ${jobScheduleCursors.gymId} = ${jobs.gymId} and ${jobScheduleCursors.name} = ${jobs.name}))`)!;
    let deleted = 0;
    for (const [status, days] of [['succeeded', succeededDays], ['failed', failedDays]] as const) {
      const before = new Date(now - days * day);
      // Continue after the previous batch without locking rows protected from retention. A row finishes at or after
      // its due time, so the due-time bound keeps the claim index's range scan and the finish time makes it exact.
      let after: { runAt: Date; id: string } | undefined;
      for (;;) {
        const batch = await this.#database.forSystem(async (tx) => {
          const rows = await tx.select({ id: jobs.id, runAt: jobs.runAt }).from(jobs)
            .where(and(deletable, eq(jobs.status, status), lt(jobs.runAt, before),
              sql`${this.#finishedTime} < ${before.toISOString()}::timestamptz`, after
              ? sql`(${jobs.runAt}, ${jobs.id}) > (${after.runAt.toISOString()}::timestamptz, ${after.id}::uuid)` : undefined))
            .orderBy(asc(jobs.runAt), asc(jobs.id)).limit(batchSize).for('update', { skipLocked: true });
          if (rows.length) await tx.delete(jobs).where(inArray(jobs.id, rows.map((row) => row.id)));
          return rows;
        });
        deleted += batch.length;
        if (batch.length < batchSize) break;
        after = batch.at(-1);
      }
    }
    return deleted;
  }
  /** A queue without either column can't claim: the claim selects and returns every schema column. */
  #assertCanClaim(): void {
    if (!this.#failureCountColumn || !this.#finishedAtColumn)
      throw new Error('A job queue built with finishedAtColumn or failureCountColumn false can only enqueue and fail interrupted jobs');
  }
  start(options: WorkerOptions = {}): JobWorker {
    this.#assertCanClaim();
    assertNoTransaction('jobs.start');
    if (this.#started) throw new Error('Worker already started');
    const concurrency = positive(options.concurrency ?? 4, 'concurrency');
    // With a single slot, batch work has to share it; otherwise the default lane always keeps one.
    const laneLimit = Math.max(1, concurrency - 1);
    const batchSlots = positive(options.batchConcurrency ?? laneLimit, 'batchConcurrency');
    if (batchSlots > laneLimit) throw new Error('batchConcurrency must not exceed one less than concurrency (at least one)');
    const noticeSlots = positive(options.noticeConcurrency ?? laneLimit, 'noticeConcurrency');
    if (noticeSlots > laneLimit) throw new Error('noticeConcurrency must not exceed one less than concurrency (at least one)');
    const pollMs = positive(options.pollMs ?? 1000, 'pollMs');
    if (this.#schedules.size && !this.#listGyms) throw new Error('Scheduled jobs require a tenancy listGyms provider');
    this.#started = true;
    const abort = new AbortController();
    const running = new Set<Promise<void>>();
    let batchRunning = 0, noticesRunning = 0;
    const report = (error: unknown) => { if (options.onError) options.onError(error); else logError('jobs.worker_error', {}, error); };
    let scheduledMinute: number | undefined;
    const loop = (async () => {
      while (!abort.signal.aborted) {
        try {
          // A paused worker claims and schedules nothing; running jobs finish normally.
          const paused = options.paused ? await options.paused() : false;
          // Cron has minute resolution: schedule once per clock minute, not on every poll. A failed
          // tick waits for the next minute; cursors catch up whatever it missed.
          const minute = Math.floor(this.clock.now().getTime() / 60_000);
          if (!paused && minute !== scheduledMinute) { scheduledMinute = minute; await this.scheduleDue(); }
          while (!paused && !abort.signal.aborted && running.size < concurrency) {
            // Across gyms, batch and notice jobs could otherwise fill every slot and hold up the others' webhooks and
            // promotions: with two or more slots, together they leave one for the default lane. With three or more,
            // each of the two also keeps a slot the other can't take, so one gym's batch work never holds every
            // gym's notices, nor the reverse.
            const budget = concurrency - 1;
            const batchFree = concurrency < 3
              ? concurrency < 2 || batchRunning + noticesRunning < budget
              : batchRunning + Math.max(noticesRunning, 1) < budget;
            const noticesFree = concurrency < 3
              ? batchFree
              : noticesRunning + Math.max(batchRunning, 1) < budget;
            const claim = await this.#claim({ batch: batchFree && batchRunning < batchSlots,
              notices: noticesFree && noticesRunning < noticeSlots });
            if (!claim) break;
            const batch = this.#batch.has(claim.row.name), notice = this.#notices.has(claim.row.name);
            if (batch) batchRunning++;
            if (notice) noticesRunning++;
            const execute = () => this.#execute(claim);
            const task = (options.around ? options.around(execute) : execute()).catch(report).finally(() => {
              running.delete(task);
              if (batch) batchRunning--;
              if (notice) noticesRunning--;
            });
            running.add(task);
          }
        } catch (error) { report(error); }
        try { await delay(pollMs, undefined, { signal: abort.signal }); } catch { break; }
      }
    })();
    return { stop: async () => {
      abort.abort();
      try { await loop; await Promise.all(running); } finally { this.#started = false; }
    } };
  }
}
export function startJobsWorker(queue: PostgresJobs, options?: WorkerOptions): JobWorker { return queue.start(options); }

/** Earliest unexpired running lease in this gym, or null when its uploads can be cleaned after suspension. */
export async function earliestLiveGymJobLease(gymId: string, now: Date, scope: typeof forGym = forGym): Promise<Date | null> {
  assertNoTransaction('jobs.earliestLiveGymJobLease');
  idSchema.parse(gymId);
  const [active] = await scope(gymId, tx => tx.select({ lockedUntil: jobs.lockedUntil }).from(jobs).where(and(
    eq(jobs.gymId, gymId), eq(jobs.status, 'running'), sql`${jobs.lockedUntil} > ${now.toISOString()}`))
    .orderBy(asc(jobs.lockedUntil)).limit(1));
  return active?.lockedUntil ?? null;
}

/** Call after marking the gym `deleting`, before removing its uploads. No transaction spans the wait. */
export async function waitForGymJobs(gymId: string, options: {
  clock: Clock; scope?: typeof forGym; timeoutMs?: number;
  /** Tests can advance their clock instead of waiting in real time. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<void> {
  assertNoTransaction('jobs.waitForGymJobs');
  const sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
  const signal = AbortSignal.timeout(positive(options.timeoutMs ?? 60_000, 'timeoutMs'));
  for (;;) {
    const now = options.clock.now();
    const lease = await earliestLiveGymJobLease(gymId, now, options.scope);
    if (!lease) return;
    // Sleep until the earliest lease ends, checking at least once a second so a finished job does not hold deletion.
    const remaining = lease.getTime() - now.getTime();
    try { await sleep(Math.max(1, Math.min(1000, remaining)), signal); }
    catch { throw new AppError('unavailable', 'Gym jobs are still running; retry deletion'); }
  }
}

/**
 * A gym's jobs with this name that haven't succeeded: pending, running, or failed for good. For the `forSystem`
 * transaction that deletes the gym, whose cascade takes the jobs, so their work can be carried over, and for a sign-in
 * email change, which ends the login's unsent password notices. A row this release can't read is left out and logged,
 * since it must not keep the gym from being deleted.
 */
export async function unfinishedGymJobs(tx: Transaction, gymId: string, name: string): Promise<{ id: string; payload: unknown }[]> {
  const rows = await tx.select({ id: jobs.id, payload: jobs.payload }).from(jobs)
    .where(and(eq(jobs.gymId, gymId), eq(jobs.name, name), ne(jobs.status, 'succeeded'))).orderBy(asc(jobs.id));
  return rows.flatMap(row => {
    try { return [{ id: row.id, payload: envelope(row.payload).value }]; }
    catch (error) { logError('jobs.payload_unreadable', { gymId, jobId: row.id }, error); return []; }
  });
}

/** Gym IDs with a claimed job whose lease is still live. Expiry cleanup skips them and retries on its next run. */
export async function gymsWithLiveJobs(options: { clock: Clock; system?: typeof forSystem }): Promise<ReadonlySet<string>> {
  assertNoTransaction('jobs.gymsWithLiveJobs');
  const system = options.system ?? forSystem;
  const now = options.clock.now();
  const rows = await system(tx => tx.selectDistinct({ gymId: jobs.gymId }).from(jobs).where(and(
    eq(jobs.status, 'running'), sql`${jobs.lockedUntil} > ${now.toISOString()}`, sql`${jobs.gymId} is not null`)));
  return new Set(rows.map(row => row.gymId).filter((gymId): gymId is string => gymId !== null));
}

export class PostgresJobStatsQuery implements JobStatsQuery {
  constructor(readonly database: Pick<Scope, 'forSystem'> = { forSystem }) {}
  async get(gymId: Id): Promise<JobStats> {
    idSchema.parse(gymId);
    return this.database.forSystem(async (tx) => {
      const [row] = await tx.select({
        pending: sql<number>`count(*) filter (where ${jobs.status} = 'pending')::int`,
        running: sql<number>`count(*) filter (where ${jobs.status} = 'running')::int`,
        succeeded: sql<number>`count(*) filter (where ${jobs.status} = 'succeeded')::int`,
        failed: sql<number>`count(*) filter (where ${unacknowledgedFailure})::int`,
        oldest: sql<string | null>`min(${jobs.runAt}) filter (where ${jobs.status} = 'pending')`,
        oldestFailure: sql<string | null>`min(${finishedTime(true)}) filter (where ${unacknowledgedFailure})`,
        failedVersion: failedVersionOf(jobs.id, finishedTime(true), jobs.failureCount, unacknowledgedFailure),
      }).from(jobs).where(eq(jobs.gymId, gymId));
      if (!row) throw new Error('Missing job statistics');
      return { pending: row.pending, running: row.running, succeeded: row.succeeded, failed: row.failed,
        oldestPendingAt: row.oldest === null ? null : instantSchema.parse(new Date(row.oldest).toISOString()),
        oldestFailureAt: row.oldestFailure === null ? null : instantSchema.parse(new Date(row.oldestFailure).toISOString()),
        failedVersion: row.failedVersion };
    });
  }
}
