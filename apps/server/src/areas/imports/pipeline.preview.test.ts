// SPDX-License-Identifier: AGPL-3.0-only
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { importRuns, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { ImportPlanRequest, ImportPreviewRow } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakePayments } from '../../infra/payments/index.js';
import { FakeUploads, type Uploads } from '../../infra/storage/index.js';
import { LocalUploads } from '../../infra/storage/local.js';
import { createImportPipeline, IMPORT_CHUNK_SIZE, PREVIEW_FILE_ROWS, PREVIEW_LIFETIME } from './pipeline.js';
import { createImportRetention, UPLOAD_RETENTION_MS } from './retention.js';
import { autoMatch, parseCsv } from './pipeline.csv.js';
import { MapperRegistry, type CsvMapper, type PlannedRow } from './mappers/registry.js';
import { peopleMapper } from './mappers/people.js';
import { PreviewBudget, PREVIEW_LEASE_MS, PREVIEW_LEASE_INTERVAL_MS } from './pipeline.budget.js';
import { PipelineStore } from './pipeline.store.js';

const database = useTestDatabase(), factory = createFactories(database);
const clock = new TestClock('2099-10-22T12:00:00Z'), gymA = uuidv7(), gymB = uuidv7();
const duplicate = uuidv7(), actorA = { gymId: gymA, actor: { kind: 'system' } } as const, actorB = { gymId: gymB, actor: { kind: 'system' } } as const;
let directory: string | undefined;
beforeAll(async () => { await factory('gyms', gymA); await factory('gyms', gymB); });
afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

/** Every seventh row has an issue, every eleventh a duplicate, every fifth is skipped: all four actions appear. */
function expectedRow(index: number, field: string): ImportPreviewRow {
  const base = { rowNumber: index + 2, values: { name: `P${index}`, field }, duplicateIds: index % 11 === 0 ? [duplicate] : [] };
  if (index % 7 === 0) return { ...base, action: 'error' };
  if (index % 11 === 0) return { ...base, action: 'error' };
  return { ...base, action: index % 5 === 0 ? 'skip' : 'create' };
}
function fixtureMapper(calls: { analyze: number }): CsvMapper {
  return { id: 'people', available: true, async commit() { return 0; },
    async analyze(_tx, rows, plan): Promise<PlannedRow[]> {
      calls.analyze++;
      return rows.map((row) => {
        const index = row.rowNumber - 2, planned = expectedRow(index, plan.mapping[0]!.targetField);
        return { ...planned, action: index % 7 === 0 ? 'error' : index % 11 === 0 ? 'create' : planned.action,
          issues: index % 7 === 0 ? [{ rowNumber: row.rowNumber, column: null, code: 'invalid_value', message: 'Invalid' }] : [] };
      });
    } };
}
interface Setup {
  /** Another gym's storage instead of FakeUploads. */
  readonly uploads?: (gymId: string) => Uploads;
  /** Keys reserved by a writer that crashed: `put` answers that keys are immutable, and nothing can be read from them. */
  readonly reserved?: (key: string) => boolean;
  readonly jobs?: FakeJobs;
  readonly budget?: PreviewBudget;
}
function setup(mappers = new MapperRegistry([fixtureMapper({ analyze: 0 })]), clk = clock, options: Setup = {}) {
  const stores = new Map<string, Uploads>(), fail = new Set<string>(), calls: string[] = [];
  const reserved = options.reserved ?? (() => false);
  const uploadsFor = async (gymId: string): Promise<Uploads> => {
    if (!stores.has(gymId)) stores.set(gymId, options.uploads?.(gymId) ?? new FakeUploads(gymId, clk));
    const store = stores.get(gymId)!, count = (name: string) => { calls.push(name); };
    // A test can make a key unreadable to prove the pipeline never reads it; every call is counted.
    return {
      async put(key, body, type) { count('put'); if (reserved(key)) throw new Error('Upload keys are immutable'); return store.put(key, body, type); },
      async head(key) { count('head'); return reserved(key) ? null : store.head(key); },
      async list(prefix) { count('list'); return store.list(prefix); },
      async signedUrl(key, seconds) { count('signedUrl'); return store.signedUrl(key, seconds); },
      async markDeleted(key, options) { count('markDeleted'); return store.markDeleted(key, options); },
      async sweep(sweep) { count('sweep'); return store.sweep(sweep); },
      async get(key, options) { count('get'); if (fail.has(key)) throw new Error('unexpected read of ' + key); return reserved(key) ? null : store.get(key, options); },
    };
  };
  const jobs = options.jobs ?? new FakeJobs(clk);
  const pipeline = createImportPipeline({ uploadsFor, jobs, scope: database.forGym, clock: clk, mappers,
    ...(options.budget ? { previewBudget: options.budget } : {}) });
  return { pipeline, uploadsFor, fail, calls, jobs };
}
const csv = (count: number) => 'Name,Email\r\n' + Array.from({ length: count }, (_, i) => `P${i},p${i}@example.test\r\n`).join('');
const planFor = (uploadId: string, column = 'Name', field: 'firstName' | 'email' = 'firstName'): ImportPlanRequest =>
  ({ uploadId, mapper: 'people', mapping: [{ sourceColumn: column, targetField: field }], duplicatePolicy: 'error' });
// Cache assertions count summaries and rows; upload-root assertions also include ticket/lease files.
const liveKeys = async (uploads: Uploads, prefix: string) => (await uploads.list(prefix))
  .filter((info) => !info.deletedAt && !(prefix.endsWith('/preview/') && info.key.startsWith(prefix + 'requests/'))).map((info) => info.key);
const previewPrefix = (gymId: string, uploadId: string) => `${gymId}/imports/uploads/${uploadId}/preview/`;
const bucket = (clk = clock) => Math.floor(clk.now().getTime() / PREVIEW_LIFETIME);

describe('stored import previews', () => {
  it('previews 200 new Stripe payment methods within the deadline without looking them up', async () => {
    const provider = new FakePayments(gymA, clock), uploads = new FakeUploads(gymA, clock);
    const lookup = vi.spyOn(provider, 'readBankAccountForImport').mockImplementation(async () => {
      await delay(100);
      return null;
    });
    const pipeline = createImportPipeline({ uploadsFor: async () => uploads, jobs: new FakeJobs(clock), scope: database.forGym,
      clock, paymentsFor: async () => provider, previewBudget: new PreviewBudget(1), previewTimeoutMs: 1000 });
    const source = 'First Name,Last Name,Stripe Customer ID,Stripe Payment Method ID\n'
      + Array.from({ length: 200 }, (_, i) => `First${i},Family,cus_Preview${i},pm_Preview${i}\n`).join('');
    const upload = await pipeline.upload(actorA, new File([source], 'people.csv'));
    const plan = { ...planFor(upload.id), mapping: autoMatch(parseCsv(source).columns) };
    const page = { limit: 10, offset: 0 };
    const ticket = await pipeline.requestPreview(actorA, plan, page, 'UTC');
    if (!('id' in ticket)) throw new Error('A new upload should start a new preview');
    await expect.poll(() => pipeline.getPreview(gymA, upload.id, ticket.id, page))
      .toMatchObject({ status: 'ready', preview: { summary: { totalRows: 200, create: 200, errors: 0 } } });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('starts without waiting, coalesces across pipeline instances, and bounds the shared queue across gyms', async () => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), calls = { analyze: 0 };
    const base = fixtureMapper(calls), mapper: CsvMapper = { ...base, async analyze(...args) {
      entered.resolve(); await release.promise; return base.analyze(...args);
    } };
    const budget = new PreviewBudget(1, 1), mappers = new MapperRegistry([mapper]);
    const { pipeline, uploadsFor, calls: storageCalls } = setup(mappers, clock, { budget });
    const peer = createImportPipeline({ uploadsFor, jobs: new FakeJobs(clock), clock, scope: database.forGym, mappers, previewBudget: budget });
    const a = await pipeline.upload(actorA, new File([csv(1)], 'a.csv'));
    const b = await pipeline.upload(actorB, new File([csv(1)], 'b.csv'));
    const c = await pipeline.upload(actorB, new File([csv(1)], 'c.csv'));
    const page = { limit: 10, offset: 0 };
    const first = await pipeline.requestPreview(actorA, planFor(a.id), page, 'UTC');
    expect(['queued', 'computing']).toContain(first.status);
    if (first.status !== 'queued' && first.status !== 'computing') throw new Error('Expected pending preview');
    await entered.promise;
    try {
      const duplicate = await peer.requestPreview(actorA, planFor(a.id), page, 'UTC');
      expect(duplicate).toMatchObject({ id: first.id, status: 'computing' });
      const next = await peer.requestPreview(actorB, planFor(b.id), page, 'UTC');
      expect(next.status).toBe('queued');
      if (next.status !== 'queued') throw new Error('Expected queued preview');
      const noRevision = vi.fn(() => { throw new Error('Queued polls must not read the revision'); });
      const polling = createImportPipeline({ uploadsFor, jobs: new FakeJobs(clock), clock, scope: noRevision, mappers, previewBudget: budget });
      storageCalls.length = 0;
      expect(await polling.getPreview(gymB, b.id, next.id, page)).toMatchObject({ status: 'queued' });
      expect(noRevision).not.toHaveBeenCalled(); expect(storageCalls).toEqual([]);
      expect(await peer.getPreview(gymA, a.id, first.id, page)).toMatchObject({ status: 'computing' });
      await expect(peer.requestPreview(actorB, planFor(c.id), page, 'UTC')).rejects.toMatchObject({ code: 'unavailable', status: 503 });
      // Even a full queue must return the existing task rather than reserve another slot.
      expect(await pipeline.requestPreview(actorA, planFor(a.id), page, 'UTC')).toMatchObject({ id: first.id });
      expect(calls.analyze).toBe(0);
      await expect(peer.getPreview(gymB, a.id, first.id, page)).rejects.toMatchObject({ code: 'not_found' });
    } finally { release.resolve(); }
    await expect.poll(async () => (await peer.getPreview(gymA, a.id, first.id, page)).status).toBe('ready');
    await expect.poll(() => calls.analyze).toBe(2);
    expect(await peer.requestPreview(actorA, planFor(a.id), page, 'UTC')).toMatchObject({ status: 'ready', preview: { summary: { totalRows: 1 } } });
    // Polling is storage-backed: a reader without this process's budget/task map sees the result too.
    const restarted = createImportPipeline({ uploadsFor, jobs: new FakeJobs(clock), clock, scope: database.forGym, mappers, previewBudget: new PreviewBudget(1) });
    expect(await restarted.getPreview(gymA, a.id, first.id, page)).toMatchObject({ status: 'ready' });
  });

  it('coalesces synchronous callers with tickets and starts the deadline after the computing marker write', async () => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), calls = { analyze: 0 };
    const base = fixtureMapper(calls), mapper: CsvMapper = { ...base, async analyze(...args) {
      entered.resolve(); await release.promise; return base.analyze(...args);
    } };
    const now = vi.spyOn(performance, 'now').mockReturnValue(0), stores = new Map<string, FakeUploads>();
    class SlowMarkerUploads extends FakeUploads {
      override async put(...args: Parameters<FakeUploads['put']>) {
        // Advancing monotonic time during onStart would exhaust a deadline started before the write.
        if (args[0].endsWith('/computing.json')) now.mockReturnValue(10_000);
        return super.put(...args);
      }
    }
    const uploadsFor = async (gymId: string) => {
      if (!stores.has(gymId)) stores.set(gymId, new SlowMarkerUploads(gymId, clock));
      return stores.get(gymId)!;
    };
    const pipeline = createImportPipeline({ uploadsFor, jobs: new FakeJobs(clock), clock, scope: database.forGym,
      mappers: new MapperRegistry([mapper]), previewBudget: new PreviewBudget(1), previewTimeoutMs: 1000 });
    const upload = await pipeline.upload(actorA, new File([csv(1)], 'sync.csv')), page = { limit: 10, offset: 0 };
    const sync = pipeline.preview(actorA, planFor(upload.id), page, 'UTC');
    try {
      await entered.promise;
      const ticket = await pipeline.requestPreview(actorA, planFor(upload.id), page, 'UTC');
      expect(ticket.status).toBe('computing');
      if (ticket.status !== 'computing') throw new Error('Expected computing ticket');
      expect(await pipeline.getPreview(gymA, upload.id, ticket.id, page)).toMatchObject({ status: 'computing' });
    } finally { release.resolve(); }
    try { expect((await sync).summary.totalRows).toBe(1); expect(calls.analyze).toBe(1); }
    finally { now.mockRestore(); }
  });

  it('renews an immutable lease and fails a lost computation after its last renewal', async () => {
    const time = new TestClock(clock.now()), { pipeline, uploadsFor } = setup(undefined, time);
    const upload = await pipeline.upload(actorA, new File([csv(1)], 'lost.csv')), id = uuidv7(), page = { limit: 10, offset: 0 };
    const prefix = `${gymA}/imports/uploads/${upload.id}/preview-requests/${id}`, store = new PipelineStore(uploadsFor);
    await store.put(gymA, `${prefix}/meta.json`, { prefix: 'unused', revision: '0.0.0.0', leased: true });
    await store.put(gymA, `${prefix}/computing.json`, {});
    await store.renewLease(gymA, prefix, time.now().getTime());
    // Same bucket is safe to renew without attempting to overwrite an immutable key.
    await store.renewLease(gymA, prefix, time.now().getTime());
    time.advance(PREVIEW_LEASE_MS - PREVIEW_LEASE_INTERVAL_MS);
    await store.renewLease(gymA, prefix, time.now().getTime());
    time.advance(PREVIEW_LEASE_INTERVAL_MS);
    expect(await pipeline.getPreview(gymA, upload.id, id, page)).toMatchObject({ status: 'computing' });
    time.advance(PREVIEW_LEASE_MS - PREVIEW_LEASE_INTERVAL_MS);
    expect(await pipeline.getPreview(gymA, upload.id, id, page)).toMatchObject({ status: 'failed' });
  });

  it('stops renewing when saving the result fails, so the ticket fails after its lease', async () => {
    const time = new TestClock(clock.now()), budget = new PreviewBudget(1);
    const { pipeline, uploadsFor } = setup(undefined, time, { budget, reserved: key => key.endsWith('/result.json') });
    const upload = await pipeline.upload(actorA, new File([csv(1)], 'result-failure.csv')), page = { limit: 10, offset: 0 };
    const ticket = await pipeline.requestPreview(actorA, planFor(upload.id), page, 'UTC');
    if (ticket.status !== 'queued' && ticket.status !== 'computing') throw new Error('Expected pending ticket');
    await expect.poll(() => budget.pending.size).toBe(0);
    const reader = createImportPipeline({ uploadsFor, jobs: new FakeJobs(time), clock: time, scope: database.forGym, previewBudget: new PreviewBudget(1) });
    expect(await reader.getPreview(gymA, upload.id, ticket.id, page)).toMatchObject({ status: 'computing' });
    time.advance(PREVIEW_LEASE_MS);
    expect(await reader.getPreview(gymA, upload.id, ticket.id, page)).toMatchObject({ status: 'failed' });
  });

  it('automatically renews queued and computing tickets beyond their initial leases', async () => {
    const time = new TestClock(clock.now()), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const base = fixtureMapper({ analyze: 0 }), mapper: CsvMapper = { ...base, async analyze(...args) {
      entered.resolve(); await release.promise; return base.analyze(...args);
    } };
    const timers = vi.spyOn(globalThis, 'setTimeout'), renewals = vi.spyOn(PipelineStore.prototype, 'renewLease');
    const budget = new PreviewBudget(1), { pipeline, uploadsFor } = setup(new MapperRegistry([mapper]), time, { budget });
    const reader = createImportPipeline({ uploadsFor, jobs: new FakeJobs(time), clock: time, scope: database.forGym, previewBudget: new PreviewBudget(1) });
    const a = await pipeline.upload(actorA, new File([csv(1)], 'active.csv'));
    const b = await pipeline.upload(actorB, new File([csv(1)], 'queued.csv')), page = { limit: 10, offset: 0 };
    const first = await pipeline.requestPreview(actorA, planFor(a.id), page, 'UTC');
    await entered.promise;
    const next = await pipeline.requestPreview(actorB, planFor(b.id), page, 'UTC');
    if (first.status !== 'queued' && first.status !== 'computing' || next.status !== 'queued') throw new Error('Expected pending tickets');
    try {
      expect(renewals).toHaveBeenCalledTimes(2);
      time.advance(PREVIEW_LEASE_MS - PREVIEW_LEASE_INTERVAL_MS);
      // Fire the real heartbeat callbacks without waiting ten wall-clock seconds or advancing database timers.
      const heartbeats = timers.mock.calls.flatMap(([callback, delay], index) => delay === PREVIEW_LEASE_INTERVAL_MS
        ? [{ callback, timer: timers.mock.results[index]!.value as ReturnType<typeof setTimeout> }] : []);
      expect(heartbeats).toHaveLength(2);
      for (const heartbeat of heartbeats) { clearTimeout(heartbeat.timer); (heartbeat.callback as () => void)(); }
      await expect.poll(() => renewals.mock.results.filter(result => result.type === 'return').length).toBe(4);
      await Promise.all(renewals.mock.results.map(result => result.value));
      time.advance(PREVIEW_LEASE_INTERVAL_MS);
      expect(await reader.getPreview(gymA, a.id, first.id, page)).toMatchObject({ status: 'computing' });
      expect(await reader.getPreview(gymB, b.id, next.id, page)).toMatchObject({ status: 'queued' });
    } finally {
      release.resolve(); timers.mockRestore(); renewals.mockRestore();
      await expect.poll(() => budget.pending.size).toBe(0);
    }
  });

  it('polls safe failures, permits retry, and expires abandoned tickets', async () => {
    const time = new TestClock(clock.now()), base = fixtureMapper({ analyze: 0 });
    let fail = true;
    const mapper: CsvMapper = { ...base, async analyze(...args) {
      if (fail) throw new Error('private database detail');
      return base.analyze(...args);
    } };
    const budget = new PreviewBudget(1, 1), { pipeline, uploadsFor } = setup(new MapperRegistry([mapper]), time, { budget });
    const upload = await pipeline.upload(actorA, new File([csv(1)], 'failure.csv')), page = { limit: 10, offset: 0 };
    const first = await pipeline.requestPreview(actorA, planFor(upload.id), page, 'UTC');
    if (first.status !== 'queued' && first.status !== 'computing') throw new Error('Expected pending preview');
    await expect.poll(async () => (await pipeline.getPreview(gymA, upload.id, first.id, page)).status).toBe('failed');
    expect(JSON.stringify(await pipeline.getPreview(gymA, upload.id, first.id, page))).not.toContain('private database detail');
    fail = false;
    const retry = await pipeline.requestPreview(actorA, planFor(upload.id), page, 'UTC');
    if (retry.status !== 'queued' && retry.status !== 'computing') throw new Error('Expected pending retry');
    expect(retry.id).not.toBe(first.id);
    await expect.poll(async () => (await pipeline.getPreview(gymA, upload.id, retry.id, page)).status).toBe('ready');
    const lostId = uuidv7();
    await (await uploadsFor(gymA)).put(`${gymA}/imports/uploads/${upload.id}/preview-requests/${lostId}/meta.json`,
      new TextEncoder().encode(JSON.stringify({ prefix: 'unused', revision: '0.0.0.0', expiresAt: time.now().toISOString() })), 'application/json');
    expect(await pipeline.getPreview(gymA, upload.id, lostId, page)).toMatchObject({ status: 'failed' });
    time.advance(24 * 60 * 60 * 1000);
    await expect(pipeline.getPreview(gymA, upload.id, retry.id, page)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('aborts a stuck source read and lets a queued preview proceed', async () => {
    const entered = Promise.withResolvers<void>(), cancelled = vi.fn(), stores = new Map<string, FakeUploads>();
    let blockedKey = '';
    class InterruptibleUploads extends FakeUploads {
      override async get(key: string, options?: { signal?: AbortSignal }) {
        if (key !== blockedKey) return super.get(key, options);
        expect(options?.signal).toBeDefined(); entered.resolve();
        return new Promise<never>((_resolve, reject) => {
          options!.signal!.addEventListener('abort', () => { cancelled(); reject(options!.signal!.reason); }, { once: true });
        });
      }
    }
    const uploadsFor = async (gymId: string) => {
      if (!stores.has(gymId)) stores.set(gymId, new InterruptibleUploads(gymId, clock));
      return stores.get(gymId)!;
    };
    // Only the stuck preview has the short deadline; the ones that must finish share its budget without it.
    const shared = { uploadsFor, jobs: new FakeJobs(clock), scope: database.forGym, clock, previewBudget: new PreviewBudget(1),
      mappers: new MapperRegistry([fixtureMapper({ analyze: 0 })]) };
    const pipeline = createImportPipeline({ ...shared, previewTimeoutMs: 50 }), patient = createImportPipeline(shared);
    const a = await pipeline.upload(actorA, new File([csv(1)], 'a.csv'));
    const b = await pipeline.upload(actorB, new File([csv(1)], 'b.csv'));
    blockedKey = `${gymA}/imports/uploads/${a.id}/source.csv`;
    const failed = await pipeline.requestPreview(actorA, planFor(a.id), { limit: 10, offset: 0 }, 'UTC');
    if (failed.status !== 'queued' && failed.status !== 'computing') throw new Error('Expected pending preview');
    await entered.promise;
    const next = patient.preview(actorB, planFor(b.id), { limit: 10, offset: 0 }, 'UTC');
    await expect.poll(async () => (await pipeline.getPreview(gymA, a.id, failed.id, { limit: 10, offset: 0 })).status, { timeout: 10_000 }).toBe('failed');
    expect(await pipeline.getPreview(gymA, a.id, failed.id, { limit: 10, offset: 0 })).toMatchObject({ message: expect.stringContaining('took too long') });
    expect(cancelled).toHaveBeenCalledOnce(); expect((await next).summary.totalRows).toBe(1);
    blockedKey = '';
    expect((await patient.preview(actorA, planFor(a.id), { limit: 10, offset: 0 }, 'UTC')).summary.totalRows).toBe(1);
  });

  it('computes small previews for different gyms concurrently', async () => {
    const both = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const base = fixtureMapper({ analyze: 0 }); let entered = 0;
    const mapper: CsvMapper = { ...base, async analyze(...args) {
      if (++entered === 2) both.resolve();
      await release.promise; return base.analyze(...args);
    } };
    const { pipeline } = setup(new MapperRegistry([mapper]));
    const a = await pipeline.upload(actorA, new File([csv(1)], 'a.csv'));
    const b = await pipeline.upload(actorB, new File([csv(1)], 'b.csv'));
    const requests = Promise.all([pipeline.preview(actorA, planFor(a.id), { limit: 10, offset: 0 }, 'UTC'),
      pipeline.preview(actorB, planFor(b.id), { limit: 10, offset: 0 }, 'UTC')]);
    try { await both.promise; expect(entered).toBe(2); }
    finally { release.resolve(); }
    expect(await requests).toHaveLength(2);
  });
  it('pages identically to analyzing the whole file, across stored file boundaries', async () => {
    const calls = { analyze: 0 }, { pipeline, uploadsFor } = setup(new MapperRegistry([fixtureMapper(calls)]));
    const rows = 2 * PREVIEW_FILE_ROWS + 100, upload = await pipeline.upload(actorA, new File([csv(rows)], 'people.csv')), plan = planFor(upload.id);
    const expected = Array.from({ length: rows }, (_, index) => expectedRow(index, 'firstName'));
    const summary = { totalRows: rows, create: 0, update: 0, skip: 0, errors: 0 };
    for (const row of expected) { if (row.action === 'error') summary.errors++; else summary[row.action as 'create' | 'skip']++; }
    expect(summary.errors).toBeGreaterThan(0); expect(summary.skip).toBeGreaterThan(0);
    const pages = [[0, 50], [4950, 100], [4990, 20], [5000, 100], [9999, 100], [10050, 100], [10099, 1], [10100, 50], [20000, 100], [0, 100]] as const;
    for (const [offset, limit] of pages) {
      const preview = await pipeline.preview(actorA, plan, { limit, offset }, 'UTC');
      expect(preview.data, `offset ${offset} limit ${limit}`).toEqual(expected.slice(offset, offset + limit));
      expect(preview.pagination).toEqual({ limit, offset, total: rows });
      expect(preview.summary).toEqual(summary);
    }
    expect(calls.analyze).toBe(Math.ceil(rows / IMPORT_CHUNK_SIZE));
    // Three row files (5,000, 5,000 and 100 rows) and the summary.
    expect(await liveKeys(await uploadsFor(gymA), previewPrefix(gymA, upload.id))).toHaveLength(4);
  });
  it('matches the people mapper analyzing the file chunk by chunk', async () => {
    const { pipeline } = setup(new MapperRegistry([peopleMapper]));
    await factory('members', gymA, { firstName: 'Existing', lastName: 'Member', email: 'existing@example.test' });
    const lines = Array.from({ length: 230 }, (_, i) => i === 3 ? 'Existing,Member,existing@example.test' : i === 9 ? 'Bad,Email,not-an-email'
      : i === 12 ? 'Twin,One,twin@example.test' : i === 13 ? 'Twin,Two,twin@example.test' : `First${i},Last${i},person${i}@example.test`);
    const text = 'First Name,Last Name,Email\r\n' + lines.join('\r\n') + '\r\n';
    const upload = await pipeline.upload(actorA, new File([text], 'people.csv'));
    const plan: ImportPlanRequest = { uploadId: upload.id, mapper: 'people', duplicatePolicy: 'skip', mapping: upload.suggestedMapping! };
    const { parseCsv } = await import('./pipeline.csv.js'), document = parseCsv(text);
    const context = { ...actorA, clock, runId: uuidv7(), timezone: 'UTC', sourceRows: document.rows };
    const direct: ImportPreviewRow[] = [];
    for (let i = 0; i < document.rows.length; i += IMPORT_CHUNK_SIZE) {
      const planned = await database.forGym(gymA, (tx) => peopleMapper.analyze(tx, document.rows.slice(i, i + IMPORT_CHUNK_SIZE), plan, context));
      // Duplicate policy 'skip' turns rows that matched an existing member into skips, as execution does.
      for (const { issues, ...row } of planned) direct.push(row.duplicateIds.length && !issues.length ? { ...row, action: 'skip' } : row);
    }
    expect(direct.some((row) => row.action === 'skip')).toBe(true); expect(direct.some((row) => row.action === 'error')).toBe(true);
    const stored: ImportPreviewRow[] = [];
    for (let offset = 0; offset < 230; offset += 75) stored.push(...(await pipeline.preview(actorA, plan, { limit: 75, offset }, 'UTC')).data);
    expect(stored).toEqual(direct);
  });
  it('analyzes once per plan: later pages and concurrent requests read the stored preview', async () => {
    const calls = { analyze: 0 }, { pipeline, uploadsFor } = setup(new MapperRegistry([fixtureMapper(calls)]));
    const upload = await pipeline.upload(actorA, new File([csv(300)], 'people.csv')), plan = planFor(upload.id);
    await Promise.all([pipeline.preview(actorA, plan, { limit: 50, offset: 0 }, 'UTC'), pipeline.preview(actorA, plan, { limit: 50, offset: 50 }, 'UTC')]);
    expect(calls.analyze).toBe(3);
    await pipeline.preview(actorA, plan, { limit: 100, offset: 200 }, 'UTC');
    expect(calls.analyze).toBe(3);
    const keys = await liveKeys(await uploadsFor(gymA), previewPrefix(gymA, upload.id));
    expect(keys).toHaveLength(2); // one row file and the summary
    expect(keys.filter((key) => key.endsWith(`/${bucket()}/summary.json`))).toHaveLength(1);
  });
  it('serves a warm page from at most three storage calls and no listing, whatever else the gym has stored', async () => {
    directory = await mkdtemp(join(tmpdir(), 'preview-local-'));
    const root = directory, calls = { analyze: 0 };
    const local = (gymId: string) => new LocalUploads({ gymId, root, signingKey: new Uint8Array(32).fill(7), downloadUrl: 'https://gym.test/uploads/download', clock });
    const { pipeline, uploadsFor, calls: storage } = setup(new MapperRegistry([fixtureMapper(calls)]), clock, { uploads: local });
    const uploads = await uploadsFor(gymA);
    // 2,000 records the preview has nothing to do with, half of them tombstones.
    for (let batch = 0; batch < 2000; batch += 50) await Promise.all(Array.from({ length: 50 }, async (_, offset) => {
      const i = batch + offset, key = `${gymA}/other/${String(i).padStart(4, '0')}.bin`;
      await uploads.put(key, new Uint8Array([i % 256]), 'application/octet-stream');
      if (i % 2) await uploads.markDeleted(key);
    }));
    // Halfway through a bucket, so the next bucket starts while the preview is still fresh.
    clock.advance(PREVIEW_LIFETIME - (clock.now().getTime() % PREVIEW_LIFETIME) + PREVIEW_LIFETIME / 2);
    const upload = await pipeline.upload(actorA, new File([csv(300)], 'people.csv')), plan = planFor(upload.id);
    storage.length = 0;
    expect((await pipeline.preview(actorA, plan, { limit: 100, offset: 0 }, 'UTC')).data).toHaveLength(100);
    expect(storage).not.toContain('list');
    for (const offset of [0, 100, 200]) {
      storage.length = 0;
      const preview = await pipeline.preview(actorA, plan, { limit: 100, offset }, 'UTC');
      expect(preview.data).toEqual(Array.from({ length: 100 }, (_, i) => expectedRow(offset + i, 'firstName')));
      expect(storage, `offset ${offset}`).not.toContain('list');
      expect(storage.length, `offset ${offset}`).toBeLessThanOrEqual(3);
    }
    // In the next bucket: the summary this process remembers, or for a process that never saw it, the previous bucket's.
    clock.advance(PREVIEW_LIFETIME / 2);
    storage.length = 0;
    expect((await pipeline.preview(actorA, plan, { limit: 50, offset: 250 }, 'UTC')).data).toHaveLength(50);
    expect(storage).not.toContain('list'); expect(storage.length).toBeLessThanOrEqual(3);
    // Another process checks the metadata (head and get), probes both buckets and reads the one row file.
    const other = setup(new MapperRegistry([fixtureMapper(calls)]), clock, { uploads: local });
    expect((await other.pipeline.preview(actorA, plan, { limit: 50, offset: 250 }, 'UTC')).data).toHaveLength(50);
    expect(other.calls).toEqual(['head', 'get', 'get', 'get', 'get']);
    expect(calls.analyze).toBe(3);
  }, 90_000);
  it('stores no issues, and recomputes when the mapping, duplicate policy or timezone changes or the preview ages out', async () => {
    const calls = { analyze: 0 }, { pipeline, uploadsFor } = setup(new MapperRegistry([fixtureMapper(calls)]));
    const upload = await pipeline.upload(actorA, new File([csv(120)], 'people.csv')), page = { limit: 5, offset: 0 };
    const first = await pipeline.preview(actorA, planFor(upload.id), page, 'UTC');
    expect(calls.analyze).toBe(2);
    expect(JSON.stringify(first)).not.toContain('Invalid');
    const prefix = previewPrefix(gymA, upload.id), uploads = await uploadsFor(gymA);
    for (const key of await liveKeys(uploads, prefix)) expect(new TextDecoder().decode(await new Response(await uploads.get(key)).arrayBuffer())).not.toContain('Invalid');
    // A changed mapping is analyzed again and shows its own values.
    const email = await pipeline.preview(actorA, planFor(upload.id, 'Email', 'email'), page, 'UTC');
    expect(calls.analyze).toBe(4);
    expect(email.data[0]!.values.field).toBe('email'); expect(first.data[0]!.values.field).toBe('firstName');
    // Each plan keeps its own stored preview while it is fresh: going back is served from storage.
    expect((await pipeline.preview(actorA, planFor(upload.id), page, 'UTC')).data).toEqual(first.data);
    expect(calls.analyze).toBe(4);
    await pipeline.preview(actorA, { ...planFor(upload.id), duplicatePolicy: 'skip' }, page, 'UTC');
    expect(calls.analyze).toBe(6);
    await pipeline.preview(actorA, { ...planFor(upload.id), duplicatePolicy: 'skip' }, page, 'America/Vancouver');
    expect(calls.analyze).toBe(8);
    expect(await liveKeys(uploads, prefix)).toHaveLength(8);
    // The same request is served from storage until the preview is five minutes old.
    clock.advance(PREVIEW_LIFETIME - 1);
    await pipeline.preview(actorA, { ...planFor(upload.id), duplicatePolicy: 'skip' }, { limit: 5, offset: 5 }, 'America/Vancouver');
    expect(calls.analyze).toBe(8);
    clock.advance(1);
    await pipeline.preview(actorA, { ...planFor(upload.id), duplicatePolicy: 'skip' }, page, 'America/Vancouver');
    expect(calls.analyze).toBe(10);
  });
  it('marks the previous bucket\'s files deleted once a newer preview of the plan is stored', async () => {
    const calls = { analyze: 0 }, { pipeline, uploadsFor } = setup(new MapperRegistry([fixtureMapper(calls)]));
    const upload = await pipeline.upload(actorA, new File([csv(PREVIEW_FILE_ROWS + 10)], 'people.csv')), plan = planFor(upload.id);
    const other = planFor(upload.id, 'Email', 'email'), uploads = await uploadsFor(gymA), prefix = previewPrefix(gymA, upload.id);
    await pipeline.preview(actorA, plan, { limit: 10, offset: 0 }, 'UTC');
    await pipeline.preview(actorA, other, { limit: 10, offset: 0 }, 'UTC');
    const before = await liveKeys(uploads, prefix);
    expect(before).toHaveLength(6); // two plans, each two row files and a summary
    clock.advance(PREVIEW_LIFETIME);
    await pipeline.preview(actorA, plan, { limit: 10, offset: 0 }, 'UTC');
    const after = await liveKeys(uploads, prefix), planKeys = before.filter((key) => !after.includes(key));
    // The plan's old summary and both its row files are tombstones; the other plan's preview waits for retention.
    expect(planKeys).toHaveLength(3);
    for (const key of planKeys) expect((await uploads.head(key))?.deletedAt).toBeInstanceOf(Date);
    expect(after).toHaveLength(6);
  });
  it('queues previews that fill the budget without destroying either plan', async () => {
    const calls = { analyze: 0 }, base = fixtureMapper(calls), plans: string[] = [];
    let active = 0, most = 0;
    const tracked: CsvMapper = { ...base, async analyze(tx, rows, plan, context) {
      active++; most = Math.max(most, active); plans.push(plan.mapping[0]!.targetField);
      try { await new Promise<void>((resolve) => setImmediate(resolve)); return await base.analyze(tx, rows, plan, context); } finally { active--; }
    } };
    const { pipeline } = setup(new MapperRegistry([tracked]), clock, { budget: new PreviewBudget(1) });
    const upload = await pipeline.upload(actorA, new File([csv(120)], 'people.csv'));
    const [name, email] = await Promise.all([pipeline.preview(actorA, planFor(upload.id), { limit: 5, offset: 0 }, 'UTC'),
      pipeline.preview(actorA, planFor(upload.id, 'Email', 'email'), { limit: 5, offset: 0 }, 'UTC')]);
    expect(name.data[0]!.values.field).toBe('firstName'); expect(email.data[0]!.values.field).toBe('email');
    expect(calls.analyze).toBe(4);
    // Each file fills this budget, so only one computation is admitted.
    // Either plan may reach its computation first; its two chunks run before the other plan's.
    expect(most).toBe(1); expect(plans[0]).toBe(plans[1]); expect(plans[2]).toBe(plans[3]); expect(plans[0]).not.toBe(plans[2]);
    expect((await pipeline.preview(actorA, planFor(upload.id), { limit: 100, offset: 50 }, 'UTC')).data).toHaveLength(70);
    expect((await pipeline.preview(actorA, planFor(upload.id, 'Email', 'email'), { limit: 100, offset: 50 }, 'UTC')).data).toHaveLength(70);
    expect(calls.analyze).toBe(4);
  });
  it('serves a preview that took longer than its lifetime to compute for a full lifetime', async () => {
    const calls = { analyze: 0 }, base = fixtureMapper(calls);
    const slow: CsvMapper = { ...base, async analyze(tx, rows, plan, context) { clock.advance(PREVIEW_LIFETIME); return base.analyze(tx, rows, plan, context); } };
    const { pipeline } = setup(new MapperRegistry([slow]));
    const upload = await pipeline.upload(actorA, new File([csv(250)], 'people.csv'));
    const preview = await pipeline.preview(actorA, planFor(upload.id), { limit: 10, offset: 0 }, 'UTC');
    expect(preview.data).toHaveLength(10);
    await pipeline.preview(actorA, planFor(upload.id), { limit: 10, offset: 100 }, 'UTC');
    clock.advance(PREVIEW_LIFETIME - 1);
    await pipeline.preview(actorA, planFor(upload.id), { limit: 10, offset: 200 }, 'UTC');
    expect(calls.analyze).toBe(3);
  });
  it('removes the rows of a computation past its deadline', async () => {
    const calls = { analyze: 0 }, base = fixtureMapper(calls), now = vi.spyOn(performance, 'now');
    const slow: CsvMapper = { ...base, async analyze(tx, rows, plan, context) {
      if (calls.analyze === 50) now.mockReturnValue(Number.MAX_SAFE_INTEGER);
      return base.analyze(tx, rows, plan, context);
    } };
    const { pipeline, uploadsFor } = setup(new MapperRegistry([slow]));
    const upload = await pipeline.upload(actorA, new File([csv(PREVIEW_FILE_ROWS + 100)], 'people.csv')), uploads = await uploadsFor(gymA);
    try {
      await expect(pipeline.preview(actorA, planFor(upload.id), { limit: 10, offset: 0 }, 'UTC')).rejects.toMatchObject({ code: 'unavailable' });
    } finally { now.mockRestore(); }
    expect((await uploads.list(previewPrefix(gymA, upload.id))).filter(info => info.key.includes('/pages/')).map(info => !!info.deletedAt)).toEqual([true]);
  });
  it('answers a preview another process stored, even when this pass\'s deadline ends during the write', async () => {
    let deadline: AbortSignal | undefined, lost = false;
    class Racing extends FakeUploads {
      override async get(...[key, options]: Parameters<FakeUploads['get']>) { deadline ??= options?.signal; return super.get(key, options); }
      override async put(...[key, body, type]: Parameters<FakeUploads['put']>) {
        if (lost || !key.endsWith('/summary.json')) return super.put(key, body, type);
        lost = true; await super.put(key, body, type); await once(deadline!, 'abort');
        throw new Error('Upload keys are immutable');
      }
    }
    const pipeline = createImportPipeline({ uploadsFor: async () => racing, jobs: new FakeJobs(clock), scope: database.forGym, clock,
      mappers: new MapperRegistry([fixtureMapper({ analyze: 0 })]), previewBudget: new PreviewBudget(), previewTimeoutMs: 1_000 });
    const racing = new Racing(gymA, clock), upload = await pipeline.upload(actorA, new File([csv(3)], 'people.csv'));
    const preview = await pipeline.preview(actorA, planFor(upload.id), { limit: 10, offset: 0 }, 'UTC');
    expect(lost).toBe(true); expect(preview.summary.totalRows).toBe(3);
  });
  it('removes the rows of a failed computation', async () => {
    const calls = { analyze: 0 }, base = fixtureMapper(calls);
    const flaky: CsvMapper = { ...base, async analyze(tx, rows, plan, context) {
      if (calls.analyze === 50) { calls.analyze++; throw new Error('database timeout'); }
      return base.analyze(tx, rows, plan, context);
    } };
    const { pipeline, uploadsFor } = setup(new MapperRegistry([flaky]));
    const upload = await pipeline.upload(actorA, new File([csv(PREVIEW_FILE_ROWS + 100)], 'people.csv')), uploads = await uploadsFor(gymA);
    await expect(pipeline.preview(actorA, planFor(upload.id), { limit: 10, offset: 0 }, 'UTC')).rejects.toThrow('database timeout');
    // The first row file was written before the failure; it is a tombstone now.
    expect((await uploads.list(previewPrefix(gymA, upload.id))).filter(info => info.key.includes('/pages/')).map(info => !!info.deletedAt)).toEqual([true]);
    // The next request computes again and is stored.
    expect((await pipeline.preview(actorA, planFor(upload.id), { limit: 10, offset: 0 }, 'UTC')).data).toHaveLength(10);
    expect(await liveKeys(uploads, previewPrefix(gymA, upload.id))).toHaveLength(3);
  });
  it('never lets a crashed writer block previews: orphaned rows, or a summary key it reserved and never wrote', async () => {
    const calls = { analyze: 0 }, crashed = bucket();
    const { pipeline, uploadsFor } = setup(new MapperRegistry([fixtureMapper(calls)]), clock,
      { reserved: (key) => key.endsWith(`/${crashed}/summary.json`) });
    const upload = await pipeline.upload(actorA, new File([csv(150)], 'people.csv')), plan = planFor(upload.id), uploads = await uploadsFor(gymA);
    // Rows a crashed writer left under its own generation.
    const plans = previewPrefix(gymA, upload.id);
    await uploads.put(`${plans}crashed/pages/${uuidv7()}/rows-0000.json`, new TextEncoder().encode('[]'), 'application/json');
    const expected = (offset: number) => Array.from({ length: 10 }, (_, i) => expectedRow(offset + i, 'firstName'));
    expect((await pipeline.preview(actorA, plan, { limit: 10, offset: 0 }, 'UTC')).data).toEqual(expected(0));
    expect((await pipeline.preview(actorA, plan, { limit: 10, offset: 140 }, 'UTC')).data).toHaveLength(10);
    // One pass: this process remembers the preview it couldn't store, and its one row file stays until retention.
    expect(calls.analyze).toBe(2);
    const own = (await liveKeys(uploads, plans)).filter((key) => !key.startsWith(`${plans}crashed/`));
    expect(own).toHaveLength(1); expect(own[0]).toMatch(/\/pages\/[^/]+\/rows-0000\.json$/);
    // The next bucket is free again.
    clock.advance(PREVIEW_LIFETIME);
    await pipeline.preview(actorA, plan, { limit: 10, offset: 0 }, 'UTC');
    expect((await pipeline.preview(actorA, plan, { limit: 10, offset: 20 }, 'UTC')).data).toEqual(expected(20));
    expect(calls.analyze).toBe(4);
    expect((await liveKeys(uploads, plans)).filter((key) => key.endsWith('/summary.json'))).toHaveLength(1);
  });
  it('makes every stored preview stale when a real import of any upload starts or completes, but not a dry run', async () => {
    const calls = { analyze: 0 }, base = fixtureMapper(calls);
    let gate: { reached: () => void; released: Promise<void> } | undefined;
    const gated: CsvMapper = { ...base, async analyze(tx, rows, plan, context) {
      if (gate) { gate.reached(); await gate.released; }
      return base.analyze(tx, rows, plan, context);
    } };
    const { pipeline } = setup(new MapperRegistry([gated]));
    const people = await pipeline.upload(actorA, new File([csv(30)], 'people.csv'));
    const other = await pipeline.upload(actorA, new File([csv(40)], 'memberships.csv')), plan = planFor(other.id), page = { limit: 10, offset: 0 };
    // The memberships preview is one 40-row chunk: one analysis when it is computed, none when it is served.
    const analyses = async (request: Promise<unknown>) => { const before = calls.analyze; await request; return calls.analyze - before; };
    expect(await analyses(pipeline.preview(actorA, plan, page, 'UTC'))).toBe(1);
    await pipeline.start(actorA, { ...planFor(people.id), dryRun: true }, 'UTC');
    expect(await analyses(pipeline.preview(actorA, plan, page, 'UTC'))).toBe(0);
    // A real import of the people upload changes the members the memberships preview compared with.
    const job = await pipeline.start(actorA, { ...planFor(people.id), dryRun: false }, 'UTC');
    expect(await analyses(pipeline.preview(actorA, plan, page, 'UTC'))).toBe(1);
    expect(await analyses(pipeline.preview(actorA, plan, page, 'UTC'))).toBe(0);
    // So does its completion: the preview computed while it ran is not served after.
    await pipeline.run(gymA, job.id);
    expect((await database.forGym(gymA, (tx) => tx.select().from(importRuns).where(eq(importRuns.id, job.id))))[0]!.completedAt).toBeInstanceOf(Date);
    expect(await analyses(pipeline.preview(actorA, plan, page, 'UTC'))).toBe(1);
    // A run that starts while a preview is computing makes that preview stale: it is served to its own request only.
    let release!: () => void, reached!: () => void;
    const atMapper = new Promise<void>((resolve) => { reached = resolve; });
    gate = { reached, released: new Promise<void>((resolve) => { release = resolve; }) };
    const computing = pipeline.preview(actorA, plan, page, 'Europe/Paris');
    await atMapper;
    await pipeline.start(actorA, { ...planFor(people.id), dryRun: false }, 'UTC');
    release();
    expect((await computing).data).toHaveLength(10);
    gate = undefined;
    expect(await analyses(pipeline.preview(actorA, plan, page, 'Europe/Paris'))).toBe(1);
  });
  it('starts without touching storage after the run is committed and queued', async () => {
    const jobs = new FakeJobs(clock), { pipeline, calls } = setup(undefined, clock, { jobs });
    const upload = await pipeline.upload(actorA, new File([csv(150)], 'people.csv'));
    await pipeline.preview(actorA, planFor(upload.id), { limit: 10, offset: 0 }, 'UTC');
    let queued = -1;
    const enqueue = jobs.enqueue.bind(jobs);
    vi.spyOn(jobs, 'enqueue').mockImplementation(async (...args) => { const job = await enqueue(...args); queued = calls.length; return job; });
    const job = await pipeline.start(actorA, { ...planFor(upload.id), dryRun: false }, 'UTC');
    expect(queued).toBeGreaterThan(0);
    expect(calls.slice(queued)).toEqual([]);
    expect((await database.forGym(gymA, (tx) => tx.select().from(importRuns).where(eq(importRuns.id, job.id))))[0]).toMatchObject({ status: 'pending', dryRun: false });
  });
  it('refuses to run chunks against a file whose row count differs from the run', async () => {
    const { pipeline } = setup(), upload = await pipeline.upload(actorA, new File([csv(3)], 'people.csv'));
    const job = await pipeline.start(actorA, { ...planFor(upload.id), dryRun: true }, 'UTC');
    await database.forGym(gymA, (tx) => tx.update(importRuns).set({ totalRows: 5 }).where(eq(importRuns.id, job.id)));
    await expect(pipeline.run(gymA, job.id)).rejects.toThrow('Upload does not match the run');
  });
  it('removes a stored preview with its upload, and a late preview does not extend the upload', async () => {
    const { pipeline, uploadsFor } = setup(), retention = createImportRetention({ uploadsFor, clock, scope: database.forGym });
    const upload = await pipeline.upload(actorA, new File([csv(150)], 'people.csv'));
    clock.advance(UPLOAD_RETENTION_MS - 60_000);
    await pipeline.preview(actorA, planFor(upload.id), { limit: 50, offset: 0 }, 'UTC');
    const uploads = await uploadsFor(gymA), prefix = `${gymA}/imports/uploads/${upload.id}/`;
    expect(await liveKeys(uploads, previewPrefix(gymA, upload.id))).toHaveLength(2);
    expect((await liveKeys(uploads, prefix)).some(key => key.includes('/preview/requests/'))).toBe(true);
    expect(await retention.expire(gymA)).toBe(0);
    clock.advance(60_000);
    expect(await retention.expire(gymA)).toBe(1);
    expect(await liveKeys(uploads, prefix)).toEqual([]);
    expect((await uploads.list(prefix)).filter((info) => info.key.includes('/preview/')).every((info) => info.deletedAt)).toBe(true);
    await expect(pipeline.preview(actorA, planFor(upload.id), { limit: 50, offset: 0 }, 'UTC')).rejects.toMatchObject({ code: 'not_found' });
  });
  it('refuses to preview an upload marked deleted before it expires, as a restore does', async () => {
    const { pipeline, uploadsFor } = setup(), upload = await pipeline.upload(actorA, new File([csv(20)], 'people.csv'));
    await pipeline.preview(actorA, planFor(upload.id), { limit: 10, offset: 0 }, 'UTC');
    const uploads = await uploadsFor(gymA);
    for (const file of ['meta.json', 'source.csv']) await uploads.markDeleted(`${gymA}/imports/uploads/${upload.id}/${file}`);
    await expect(pipeline.preview(actorA, planFor(upload.id), { limit: 10, offset: 0 }, 'UTC')).rejects.toMatchObject({ code: 'not_found' });
  });
  it('never serves one gym a preview stored for another', async () => {
    const calls = { analyze: 0 }, { pipeline, uploadsFor } = setup(new MapperRegistry([fixtureMapper(calls)]));
    const upload = await pipeline.upload(actorA, new File([csv(40)], 'people.csv')), plan = planFor(upload.id);
    await pipeline.preview(actorA, plan, { limit: 50, offset: 0 }, 'UTC');
    const stored = await liveKeys(await uploadsFor(gymA), `${gymA}/imports/`);
    expect(stored.some((key) => key.includes('/preview/'))).toBe(true);
    // Gym B names gym A's upload: it is not found, and nothing is read from or written to either gym's preview.
    const before = calls.analyze;
    await expect(pipeline.preview(actorB, plan, { limit: 50, offset: 0 }, 'UTC')).rejects.toMatchObject({ code: 'not_found' });
    await expect(pipeline.start(actorB, { ...plan, dryRun: true }, 'UTC')).rejects.toMatchObject({ code: 'not_found' });
    expect(calls.analyze).toBe(before);
    expect(await liveKeys(await uploadsFor(gymB), `${gymB}/imports/`)).toEqual([]);
    // Storage is gym-scoped too: gym B's handle cannot read gym A's stored preview key directly.
    const previewKey = stored.find((key) => key.endsWith('/summary.json'))!;
    expect(previewKey).toMatch(new RegExp('^' + gymA + '/imports/uploads/' + upload.id + '/preview/'));
    await expect((await uploadsFor(gymB)).get(previewKey)).rejects.toThrow('another gym');
    expect(await (await uploadsFor(gymA)).head(previewKey)).not.toBeNull();
    // A real import in gym B leaves gym A's preview fresh; gym B's own upload gets its own preview, never gym A's rows.
    const other = await pipeline.upload(actorB, new File(['Name,Email\r\nBee,b@example.test\r\n'], 'people.csv'));
    await pipeline.start(actorB, { ...planFor(other.id), dryRun: false }, 'UTC');
    await pipeline.preview(actorA, plan, { limit: 50, offset: 0 }, 'UTC');
    expect(calls.analyze).toBe(before);
    const preview = await pipeline.preview(actorB, planFor(other.id), { limit: 50, offset: 0 }, 'UTC');
    expect(preview.summary.totalRows).toBe(1); expect(preview.data).toHaveLength(1);
    expect((await liveKeys(await uploadsFor(gymA), `${gymA}/imports/`)).filter((key) => key.includes('/preview/'))).toEqual(stored.filter((key) => key.includes('/preview/')));
  });
  it('starts from the upload metadata without reading the CSV', async () => {
    const { pipeline, uploadsFor, fail } = setup();
    const upload = await pipeline.upload(actorA, new File([csv(230)], 'people.csv'));
    fail.add(`${gymA}/imports/uploads/${upload.id}/source.csv`);
    const job = await pipeline.start(actorA, { ...planFor(upload.id), dryRun: true }, 'UTC');
    expect(job).toMatchObject({ totalRows: 230, status: 'pending' });
    expect(upload.rowCount).toBe(230);
    await expect(pipeline.start(actorA, { ...planFor(upload.id, 'Nope'), dryRun: true }, 'UTC')).rejects.toMatchObject({ code: 'invalid_request' });
    // A source that is gone is still reported before a run is created.
    const gone = await pipeline.upload(actorA, new File([csv(3)], 'gone.csv'));
    await (await uploadsFor(gymA)).markDeleted(`${gymA}/imports/uploads/${gone.id}/source.csv`);
    await expect(pipeline.start(actorA, { ...planFor(gone.id), dryRun: true }, 'UTC')).rejects.toMatchObject({ code: 'not_found' });
  });
  it('keeps every chunk\'s planned rows out of its transaction\'s result', async () => {
    const returned: PlannedRow[][] = [], results: unknown[] = [], base = fixtureMapper({ analyze: 0 });
    const mapper: CsvMapper = { ...base, async analyze(tx, rows, plan, context) {
      const planned = await base.analyze(tx, rows, plan, context); returned.push(planned); return planned;
    } };
    const scope: typeof database.forGym = (gymId, fn) => database.forGym(gymId, async (tx) => {
      const value = await fn(tx); results.push(value); return value;
    });
    const uploads = new FakeUploads(gymA, clock), pipeline = createImportPipeline({ uploadsFor: async () => uploads,
      jobs: new FakeJobs(clock), scope, clock, mappers: new MapperRegistry([mapper]) });
    const upload = await pipeline.upload(actorA, new File([csv(250)], 'people.csv'));
    const preview = await pipeline.preview(actorA, planFor(upload.id), { limit: 10, offset: 0 }, 'UTC');
    expect(preview.summary.totalRows).toBe(250);
    expect(returned).toHaveLength(3);
    expect(results.length).toBeGreaterThan(0);
    expect(results.filter((value) => returned.includes(value as PlannedRow[]))).toEqual([]);
  });
});
