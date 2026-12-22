// SPDX-License-Identifier: AGPL-3.0-only
import type { Clock } from '@plaingym/shared';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { inBackground } from '../../core/background.js';
import { clock as systemClock } from '../../core/clock.js';
import { withDefaultLocale } from '../../core/context-locale.js';
import { describeError } from '../../core/log.js';
import { assertJobTransaction, jobTransactionStates, type JobTransaction } from './transaction.js';
import { assertStoredTimezone } from './timezone.js';
import { JobDeferred } from './deferred.js';

export { JobDeferred } from './deferred.js';
export { assertJobTransaction, withJobSavepoint, withJobTransaction, type JobTransaction } from './transaction.js';
export { resetFailedJobs } from './recovery.js';
export interface JobOptions {
  readonly gymId: string;
  readonly timezone: string;
  readonly runAt?: Date;
  readonly idempotencyKey?: string;
  readonly maxAttempts?: number;
}
export interface JobContext {
  readonly jobId: string;
  readonly gymId: string;
  readonly timezone: string;
  readonly attempt: number;
  readonly clock: Clock;
}
export type JobHandler = (payload: unknown, context: JobContext) => Promise<void>;
/**
 * `batch` runs long batch work in the gym's batch lane, and `notices` member notices in the gym's notices lane, each
 * apart from the gym's other jobs.
 */
export type JobLane = 'batch' | 'notices';
export interface HandleOptions {
  readonly lane?: JobLane;
}
export interface Jobs {
  enqueue(name: string, payload: unknown, options: JobOptions, transaction?: JobTransaction): Promise<{ jobId: string }>;
  handle(name: string, handler: JobHandler, options?: HandleOptions): void;
  schedule(name: string, cron: string, handler: JobHandler, options?: HandleOptions): void;
}
/** A job that used up its attempts, found by the caller's own idempotency key. */
export interface FailedJob {
  readonly jobId: string;
  readonly idempotencyKey: string;
  readonly failedAt: Date;
  /** The `code` of the error its last attempt threw, when it had one the queue stores (`describeError`). */
  readonly errorCode?: string;
}
/** Gym-scoped recovery of exhausted jobs; producers never read or change queue rows directly. */
export interface JobRecovery {
  /** Retained caller keys, including pending and completed jobs, for resolving recovery markers after retention. */
  existingJobs?(name: string, idempotencyKeys: readonly string[], options: { gymId: string }): Promise<string[]>;
  /** Caller keys of this gym's jobs with this name that still wait or run (not succeeded or failed); refuses transaction I/O. */
  unfinishedJobs?(name: string, idempotencyKeys: readonly string[], options: { gymId: string }): Promise<string[]>;
  /** This gym's jobs with this name that still wait or run, whatever their keys, with their payloads; refuses transaction I/O. */
  unfinishedPayloads?(name: string, options: { gymId: string }): Promise<{ jobId: string; payload: unknown }[]>;
  /** The gym's failed jobs with these keys; an active caller transaction can share its snapshot. */
  failedJobs(name: string, idempotencyKeys: readonly string[], options: { gymId: string }, transaction?: JobTransaction): Promise<FailedJob[]>;
  /** Resets one failed job to pending; an active caller transaction commits the reset with application writes. */
  retryFailed(jobId: string, options: { gymId: string; runAt: Date }, transaction?: JobTransaction): Promise<boolean>;
  /** Marks one retained failed job so it no longer counts in job statistics. */
  acknowledgeFailed?(jobId: string, options: { gymId: string; at: Date }, transaction?: JobTransaction): Promise<boolean>;
}
export interface FakeJob {
  id: string;
  name: string;
  payload: unknown;
  options: JobOptions;
  runAt: Date;
  attempt: number;
  status: 'queued' | 'running' | 'completed' | 'failed';
  acknowledgedAt?: Date;
  errorCode?: string;
}

export class FakeJobs implements Jobs, JobRecovery {
  readonly #jobs: FakeJob[] = [];
  readonly #handlers = new Map<string, JobHandler>();
  readonly #schedules = new Map<string, string>();
  readonly #batch = new Set<string>();
  readonly #keys = new Map<string, string>();
  readonly #pending = new WeakMap<JobTransaction, { jobs: FakeJob[]; keys: Map<string, string> }>();
  readonly #resets = new WeakMap<JobTransaction, Set<string>>();
  // Reserve staged recovery writes until commit or rollback. The owner can reset a staged acknowledgment.
  readonly #recoveryReservations = new Map<string, JobTransaction>();
  readonly #reservations = new Map<string, { transaction: JobTransaction; settled: Promise<void> }>();
  constructor(readonly clock: Clock = systemClock, readonly perGymConcurrency = 1) {
    if (!Number.isSafeInteger(perGymConcurrency) || perGymConcurrency < 1) throw new Error('Invalid concurrency cap');
  }
  get jobs(): readonly FakeJob[] {
    return structuredClone(this.#jobs);
  }
  get schedules(): ReadonlyMap<string, string> {
    return new Map(this.#schedules);
  }
  /** Names registered for the batch lane. The fake keeps one cap for every job, so it only records them. */
  get batchJobs(): ReadonlySet<string> {
    return new Set(this.#batch);
  }
  handle(name: string, handler: JobHandler, options: HandleOptions = {}): void {
    if (!name || this.#handlers.has(name)) throw new Error(`Duplicate or empty job handler: ${name}`);
    this.#handlers.set(name, handler);
    if (options.lane === 'batch') this.#batch.add(name);
  }
  schedule(name: string, cron: string, handler: JobHandler, options: HandleOptions = {}): void {
    if (cron.trim().split(/\s+/).length !== 5) throw new Error('Expected a five-field cron expression');
    this.handle(name, handler, options);
    this.#schedules.set(name, cron);
  }
  async enqueue(name: string, payload: unknown, options: JobOptions, transaction?: JobTransaction): Promise<{ jobId: string }> {
    if (transaction) assertJobTransaction(transaction, options.gymId);
    else assertNoTransaction('jobs.enqueue');
    if (!name || !options.gymId) throw new Error('Job name and gym are required');
    assertStoredTimezone(options.timezone);
    if (
      options.maxAttempts !== undefined &&
      (!Number.isSafeInteger(options.maxAttempts) || options.maxAttempts < 1)
    ) {
      throw new Error('maxAttempts must be a positive integer');
    }
    const runAt = options.runAt ?? this.clock.now();
    if (!Number.isFinite(runAt.getTime())) throw new Error('Invalid job time');
    const key =
      options.idempotencyKey === undefined
        ? undefined
        : JSON.stringify([options.gymId, name, options.idempotencyKey]);
    // Match the unique index: another transaction's key waits for its commit or rollback.
    if (key !== undefined) {
      let reservation = this.#reservations.get(key);
      while (reservation && reservation.transaction !== transaction) {
        await reservation.settled;
        if (this.#reservations.get(key) === reservation) this.#reservations.delete(key);
        reservation = this.#reservations.get(key);
      }
      if (transaction) assertJobTransaction(transaction, options.gymId);
    }
    let pending = transaction ? this.#pending.get(transaction) : undefined;
    if (transaction && !pending) {
      pending = { jobs: [], keys: new Map() };
      this.#pending.set(transaction, pending);
      const staged = pending;
      jobTransactionStates.get(transaction)!.committed.push(() => {
        this.#jobs.push(...staged.jobs);
        for (const [key, id] of staged.keys) this.#keys.set(key, id);
      });
    }
    const existing = key === undefined ? undefined : pending?.keys.get(key) ?? this.#keys.get(key);
    if (existing) return { jobId: existing };
    if (key !== undefined && transaction) {
      const reservation = { transaction, settled: jobTransactionStates.get(transaction)!.settled };
      this.#reservations.set(key, reservation);
      void reservation.settled.then(() => {
        if (this.#reservations.get(key) === reservation) this.#reservations.delete(key);
      });
    }
    // A UUID, as the real queue's IDs are: callers store them in uuid columns.
    const id = crypto.randomUUID();
    (pending?.jobs ?? this.#jobs).push({
      id,
      name,
      payload: structuredClone(payload),
      options: structuredClone(options),
      runAt: new Date(runAt),
      attempt: 0,
      status: 'queued',
    });
    if (key !== undefined) (pending?.keys ?? this.#keys).set(key, id);
    return { jobId: id };
  }
  /** Explicitly fires a scheduled occurrence; the fake does not interpret cron time. */
  async triggerSchedule(
    name: string,
    gyms: readonly Pick<JobOptions, 'gymId' | 'timezone'>[],
    occurrence: string,
  ): Promise<void> {
    assertNoTransaction('jobs.triggerSchedule');
    if (!this.#schedules.has(name)) throw new Error(`Unknown schedule: ${name}`);
    for (const gym of gyms) await this.enqueue(name, {}, { ...gym, idempotencyKey: occurrence });
  }
  async existingJobs(name: string, idempotencyKeys: readonly string[], options: { gymId: string }): Promise<string[]> {
    assertNoTransaction('jobs.existingJobs');
    return this.#jobs.filter(job => job.name === name && job.options.gymId === options.gymId
      && job.options.idempotencyKey !== undefined && idempotencyKeys.includes(job.options.idempotencyKey))
      .map(job => job.options.idempotencyKey!);
  }
  async unfinishedJobs(name: string, idempotencyKeys: readonly string[], options: { gymId: string }): Promise<string[]> {
    assertNoTransaction('jobs.unfinishedJobs');
    return this.#jobs.filter(job => job.name === name && job.options.gymId === options.gymId
      && (job.status === 'queued' || job.status === 'running')
      && job.options.idempotencyKey !== undefined && idempotencyKeys.includes(job.options.idempotencyKey))
      .map(job => job.options.idempotencyKey!);
  }
  async unfinishedPayloads(name: string, options: { gymId: string }): Promise<{ jobId: string; payload: unknown }[]> {
    assertNoTransaction('jobs.unfinishedPayloads');
    return this.#jobs.filter(job => job.name === name && job.options.gymId === options.gymId
      && (job.status === 'queued' || job.status === 'running'))
      .map(job => ({ jobId: job.id, payload: job.payload }));
  }
  async failedJobs(name: string, idempotencyKeys: readonly string[], options: { gymId: string }, transaction?: JobTransaction): Promise<FailedJob[]> {
    if (transaction) assertJobTransaction(transaction, options.gymId);
    else assertNoTransaction('jobs.failedJobs');
    return this.#jobs.filter((job) => job.name === name && job.options.gymId === options.gymId && job.status === 'failed'
      && (!transaction || !this.#resets.get(transaction)?.has(job.id))
      && job.options.idempotencyKey !== undefined && idempotencyKeys.includes(job.options.idempotencyKey))
      .map((job) => ({ jobId: job.id, idempotencyKey: job.options.idempotencyKey!, failedAt: new Date(job.runAt),
        ...(job.errorCode === undefined ? {} : { errorCode: job.errorCode }) }));
  }
  async retryFailed(jobId: string, options: { gymId: string; runAt: Date }, transaction?: JobTransaction): Promise<boolean> {
    if (transaction) assertJobTransaction(transaction, options.gymId);
    else assertNoTransaction('jobs.retryFailed');
    const job = this.#jobs.find((item) => item.id === jobId && item.options.gymId === options.gymId && item.status === 'failed');
    const reserved = this.#recoveryReservations.get(jobId);
    if (!job || (reserved && reserved !== transaction) || (transaction && this.#resets.get(transaction)?.has(jobId)))
      return false;
    const runAt = new Date(options.runAt);
    const reset = () => {
      Object.assign(job, { status: 'queued', attempt: 0, runAt });
      delete job.acknowledgedAt;
      delete job.errorCode;
    };
    if (transaction) {
      let resets = this.#resets.get(transaction);
      if (!resets) { resets = new Set(); this.#resets.set(transaction, resets); }
      resets.add(jobId);
      this.#stageRecovery(jobId, transaction, reset);
    }
    else reset();
    return true;
  }
  async acknowledgeFailed(jobId: string, options: { gymId: string; at: Date }, transaction?: JobTransaction): Promise<boolean> {
    if (transaction) assertJobTransaction(transaction, options.gymId);
    else assertNoTransaction('jobs.acknowledgeFailed');
    if (!Number.isFinite(options.at.getTime())) throw new Error('Invalid job time');
    const job = this.#jobs.find(item => item.id === jobId && item.options.gymId === options.gymId && item.status === 'failed');
    if (!job || job.acknowledgedAt || this.#recoveryReservations.has(jobId)) return false;
    const at = new Date(options.at);
    const acknowledge = () => { job.acknowledgedAt = at; };
    if (transaction) this.#stageRecovery(jobId, transaction, acknowledge);
    else acknowledge();
    return true;
  }
  #stageRecovery(jobId: string, transaction: JobTransaction, update: () => void): void {
    const state = jobTransactionStates.get(transaction)!;
    state.committed.push(update);
    if (this.#recoveryReservations.has(jobId)) return;
    this.#recoveryReservations.set(jobId, transaction);
    void state.settled.then(() => this.#recoveryReservations.delete(jobId));
  }
  async runNext(): Promise<boolean> {
    assertNoTransaction('jobs.runNext');
    const running = new Map<string, number>();
    for (const item of this.#jobs) {
      if (item.status === 'running') running.set(item.options.gymId, (running.get(item.options.gymId) ?? 0) + 1);
    }
    const job = this.#jobs.find((item) => item.status === 'queued' && item.runAt <= this.clock.now()
      && (running.get(item.options.gymId) ?? 0) < this.perGymConcurrency);
    if (!job) return false;
    const handler = this.#handlers.get(job.name);
    if (!handler) throw new Error(`No handler for ${job.name}`);
    job.status = 'running';
    job.attempt++;
    try {
      // As in the real queue, each job starts in English, never in the language of the request that ran the queue.
      await inBackground(() => withDefaultLocale(() => handler(structuredClone(job.payload), {
        jobId: job.id,
        gymId: job.options.gymId,
        timezone: job.options.timezone,
        attempt: job.attempt,
        clock: this.clock,
      })));
      job.status = 'completed';
    } catch (error) {
      if (error instanceof JobDeferred) {
        job.attempt--;
        job.status = 'queued';
        job.runAt = new Date(this.clock.now().getTime() + 60_000);
        return true;
      }
      // As in the real queue, a failed job's run time records when it failed.
      const final = job.attempt >= (job.options.maxAttempts ?? 3);
      job.status = final ? 'failed' : 'queued';
      const { code } = describeError(error);
      if (final && typeof code === 'string') job.errorCode = code;
      job.runAt = new Date(this.clock.now().getTime() + (final ? 0 : 1000 * 2 ** (job.attempt - 1)));
    }
    return true;
  }
}

export { PostgresJobs, PostgresJobStatsQuery, retentionJob, defaultSucceededRetentionDays, startJobsWorker } from './postgres.js';
export type { BatchLaneOptions, NoticeLaneOptions, JobRetentionOptions, PostgresJobsOptions, WorkerOptions, JobWorker, SystemJobContext, SystemJobHandler, SystemJobOptions } from './postgres.js';
