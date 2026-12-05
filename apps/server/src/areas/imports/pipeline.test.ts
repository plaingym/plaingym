// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { auditEvents, attendances, forGym, importRuns, importChunks, exportRuns, memberTags, staffProfiles, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, canStaff, errorResponse, staffRoles, type StaffRole } from '@plaingym/shared';
import { exportDatasets, exportJobSchema, importJobSchema, importUploadSchema, importPreviewStateSchema, type ImportPlanRequest } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { createLanguageMiddleware, withLocale } from '../../core/language.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { createImportPipeline, IMPORT_CHUNK_SIZE, IMPORT_JOB } from './pipeline.js';
import { createPipelineRoutes } from './pipeline.routes.js';
import { createPipelineJobs } from './pipeline.jobs.js';
import { createExportService } from './export.js';
import { createExportRoutes } from './export.routes.js';
import { createExportJobs } from './export.jobs.js';
import { exportCatalog } from './export.catalog.js';
import { MapperRegistry, type CsvMapper } from './mappers/registry.js';

const database = useTestDatabase(), factory = createFactories(database);
// The injected clock follows fixture creation times; exports include rows that existed when requested.
const clock = new TestClock('2099-10-22T12:00:00Z'), gymA = uuidv7(), gymB = uuidv7();
const actor = { gymId: gymA, actor: { kind: 'system' } } as const;
const stores = new Map<string, FakeUploads>();
const uploadsFor = async (gymId: string) => {
  if (!stores.has(gymId)) stores.set(gymId, new FakeUploads(gymId, clock));
  return stores.get(gymId)!;
};
function fixtureMapper(overrides: Partial<CsvMapper> = {}): CsvMapper {
  return { id: 'people', available: true,
    async analyze(_tx, rows) { return rows.map((row) => ({ rowNumber: row.rowNumber, values: row.values, action: 'create', duplicateIds: [], issues: [] })); },
    async commit(tx, rows, context) {
      await tx.insert(memberTags).values(rows.map((row) => ({ gymId: context.gymId, name: context.runId + ':' + row.rowNumber + ':' + uuidv7(), createdAt: context.clock.now() })));
      return rows.length;
    }, ...overrides };
}
function services(mapper = fixtureMapper(), storage = uploadsFor, scope: typeof forGym = database.forGym) {
  const jobs = new FakeJobs(clock), options = { uploadsFor: storage, jobs, scope, clock, mappers: new MapperRegistry([mapper]) };
  const pipeline = createImportPipeline(options), exports = createExportService(options);
  const registry = createServerRegistry({ routes: [...createPipelineRoutes(pipeline), ...createExportRoutes(exports)],
    jobs: [...createPipelineJobs(pipeline), ...createExportJobs(exports)] });
  registry.registerJobs(jobs, new Set());
  return { pipeline, exports, jobs, registry };
}
const shared = services();
let userId: string;
beforeAll(async () => { await factory('gyms', gymA); await factory('gyms', gymB); userId = (await factory('authUser', gymA)).id; });
async function upload(pipeline: ReturnType<typeof services>['pipeline'], count = 2, gymId = gymA) {
  const file = new File(['First Name,Email\r\n' + Array.from({ length: count }, (_, i) => `Person ${i},person${i}@example.test\r\n`).join('')], 'people.csv');
  return pipeline.upload({ ...actor, gymId }, file);
}
const plan = (uploadId: string): ImportPlanRequest => ({ uploadId, mapper: 'people', mapping: [{ sourceColumn: 'First Name', targetField: 'firstName' }], duplicatePolicy: 'error' });
function server(role: StaffRole, gymId = gymA, principalGym = gymId, registry = shared.registry, language?: MiddlewareHandler<RequestEnvironment>) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => {
    c.set('context', { gym: { gymId, timezone: 'UTC', enabledModules: new Set() }, principal: { kind: 'staff', gymId: principalGym, userId, roles: [role] }, clock, requestId: 'imports-test' });
    await next();
  });
  if (language) app.use('*', language);
  app.onError((error, c) => c.json(errorResponse(error, 'imports-test'), error instanceof AppError ? error.status : 500));
  registry.mount(app, (permission) => async (c, next) => {
    const context = c.get('context'), principal = context.principal;
    if (principal.kind !== 'staff' || principal.gymId !== context.gym.gymId) return c.notFound();
    if (permission.kind !== 'staff' || !canStaff(principal.roles, permission.capability)) return c.json({ error: 'forbidden' }, 403);
    await next();
  }, new Set());
  return app;
}
const post = (app: ReturnType<typeof server>, path: string, body: unknown) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
describe('import pipeline using Postgres and immutable uploads', () => {
  const refusing = () => fixtureMapper({ async commit() { throw new Error('Refused'); } });
  const chunkFailed = 'Não foi possível salvar este lote. Nenhuma linha do lote foi gravada.';
  const problems = async (pipeline: ReturnType<typeof services>['pipeline'], gymId: string, id: string) =>
    (await pipeline.errors(gymId, id, { limit: 10, offset: 0 })).data.map((issue) => issue.message);
  async function portugueseStaff() {
    const userId = (await factory('authUser', gymB)).id;
    await factory('staffProfiles', gymB, { userId, language: 'pt-BR' });
    return { gymId: gymB, actor: { kind: 'user', userId } } as const;
  }
  it('writes a run\'s row problems in the language chosen with the switcher when it was started', async () => {
    const own = services(refusing()), data = await upload(own.pipeline, 1);
    const app = server('owner', gymA, gymA, own.registry, createLanguageMiddleware({ ownLanguage: async () => null }));
    const response = await app.request('/api/imports', { method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'lang=pt-BR' }, body: JSON.stringify({ ...plan(data.id), dryRun: false }) });
    expect(response.status).toBe(200);
    const job = importJobSchema.parse((await response.json() as { data: unknown }).data);
    await own.jobs.runNext();
    expect(await problems(own.pipeline, gymA, job.id)).toEqual([chunkFailed]);
  });
  it('keeps the language a run was started in when it is retried after the profile language changes', async () => {
    const context = await portugueseStaff();
    let attempts = 0;
    // The first attempt writes one chunk's problem, then its worker dies preparing the second.
    const mapper = fixtureMapper({ async commit() { throw new Error('Refused'); },
      async prepare(_rows, _input, prepared) { if (++attempts === 2) throw new Error('worker stopped'); return prepared; } });
    const { pipeline, jobs } = services(mapper);
    const data = await upload(pipeline, IMPORT_CHUNK_SIZE + 1, gymB);
    const job = await withLocale({ language: 'pt-BR', formattingLocale: 'pt-BR' },
      () => pipeline.start(context, { ...plan(data.id), dryRun: false }, 'UTC'));
    await jobs.runNext();
    expect(await pipeline.get(gymB, job.id)).toMatchObject({ status: 'running', processedRows: IMPORT_CHUNK_SIZE });
    await database.forGym(gymB, (tx) => tx.update(staffProfiles).set({ language: 'en' })
      .where(eq(staffProfiles.userId, context.actor.userId)));
    clock.advance(1000);
    await jobs.runNext();
    expect(await pipeline.get(gymB, job.id)).toMatchObject({ status: 'failed', processedRows: IMPORT_CHUNK_SIZE + 1 });
    // One problem per row of both chunks: the second attempt wrote the last one, after the profile changed to English.
    const messages = (await pipeline.errors(gymB, job.id, { limit: 100, offset: IMPORT_CHUNK_SIZE })).data.map((issue) => issue.message);
    expect(messages).toEqual([chunkFailed]);
  });
  it('runs a job queued without a locale in the saved language of the staff member who started it', async () => {
    const context = await portugueseStaff();
    const { pipeline, registry } = services(refusing());
    const data = await upload(pipeline, 1, gymB);
    const job = await withLocale({ language: 'en', formattingLocale: 'en' },
      () => pipeline.start(context, { ...plan(data.id), dryRun: false }, 'UTC'));
    const queued = new FakeJobs(clock);
    registry.registerJobs(queued, new Set());
    await queued.enqueue(IMPORT_JOB, { id: job.id }, { gymId: gymB, timezone: 'UTC' });
    await queued.runNext();
    expect(await problems(pipeline, gymB, job.id)).toEqual([chunkFailed]);
  });
  // A newer release's shape, a language this release doesn't ship, and a malformed formatting locale, read after a rollback.
  it.each([['en'], [{ language: 'xx', formattingLocale: 'en' }], [{ language: 'en', formattingLocale: 'pt_BR' }]])(
    'runs a job whose locale %j it cannot use in the saved language of the staff member who started it', async (locale) => {
    const context = await portugueseStaff();
    const { pipeline, registry } = services(refusing());
    const data = await upload(pipeline, 1, gymB);
    const job = await withLocale({ language: 'en', formattingLocale: 'en' },
      () => pipeline.start(context, { ...plan(data.id), dryRun: false }, 'UTC'));
    const queued = new FakeJobs(clock);
    registry.registerJobs(queued, new Set());
    await queued.enqueue(IMPORT_JOB, { id: job.id, locale }, { gymId: gymB, timezone: 'UTC' });
    await queued.runNext();
    expect(await problems(pipeline, gymB, job.id)).toEqual([chunkFailed]);
  });
  it('commits 5,000 rows in 100-row transactions, allowing a check-in between chunks', async () => {
    const member = await factory('members', gymA);
    let maxChunk = 0, checkinAt = 0;
    const mapper = fixtureMapper({ async commit(tx, rows, context) {
      maxChunk = Math.max(maxChunk, rows.length); return fixtureMapper().commit(tx, rows, context);
    } });
    const before = (await database.forGym(gymA, (tx) => tx.select().from(memberTags))).length;
    const scope: typeof forGym = async (gymId, fn) => {
      const result = await database.forGym(gymId, fn);
      if (!checkinAt) {
        // The first chunk is durably committed and the next transaction has not begun.
        const tags = await database.forGym(gymA, (tx) => tx.select({ id: memberTags.id }).from(memberTags));
        if (tags.length - before === IMPORT_CHUNK_SIZE) {
          checkinAt = tags.length;
          await database.forGym(gymA, (tx) => tx.insert(attendances).values({ gymId: gymA, memberId: member.id, source: 'coach', occurredAt: clock.now() }));
        }
      }
      return result;
    };
    const { pipeline, jobs } = services(mapper, uploadsFor, scope);
    const data = await upload(pipeline, 5000), job = await pipeline.start(actor, { ...plan(data.id), dryRun: false }, 'UTC');
    await jobs.runNext();
    expect(await pipeline.get(gymA, job.id)).toMatchObject({ status: 'succeeded', processedRows: 5000, committedRows: 5000, errorCount: 0 });
    expect(maxChunk).toBe(IMPORT_CHUNK_SIZE); expect(checkinAt - before).toBe(IMPORT_CHUNK_SIZE);
    expect((await database.forGym(gymA, (tx) => tx.select().from(attendances).where(eq(attendances.memberId, member.id))))).toHaveLength(1);
    expect((await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.targetId, job.id))))).toHaveLength(51);
  }, 60_000);
  it('a dry run and preview leave domain data unchanged while recording run progress', async () => {
    const { pipeline, jobs } = services(), data = await upload(pipeline);
    const snapshot = async () => {
      const result: Record<string, unknown> = {};
      for (const [name, dataset] of Object.entries(exportCatalog)) result[name] = await database.forGym(gymA, (tx) => tx.select().from(dataset.table).orderBy(dataset.table.id));
      return result;
    };
    const before = await snapshot();
    expect((await pipeline.preview(actor, plan(data.id), { limit: 50, offset: 0 }, 'UTC')).summary.create).toBe(2);
    const job = await pipeline.start(actor, { ...plan(data.id), dryRun: true }, 'UTC'); await jobs.runNext();
    expect(await pipeline.get(gymA, job.id)).toMatchObject({ status: 'succeeded', committedRows: 0, processedRows: 2 });
    expect(await snapshot()).toEqual(before);
  });
  it('resumes a committed chunk after losing the commit acknowledgement without duplicates under concurrent delivery', async () => {
    const active: { runId?: string } = {};
    let crashed = false;
    const scope: typeof forGym = async (gymId, fn) => {
      if (crashed) throw new Error('simulated worker crash');
      const result = await database.forGym(gymId, fn);
      if (active.runId) {
        const [run] = await database.forGym(gymA, (tx) => tx.select().from(importRuns).where(eq(importRuns.id, active.runId!)));
        if (run?.processedRows === 100) { crashed = true; throw new Error('simulated worker crash'); }
      }
      return result;
    };
    const storage = new FakeUploads(gymA, clock), { pipeline } = services(fixtureMapper(), async () => storage, scope);
    const data = await upload(pipeline, 250), job = await pipeline.start(actor, { ...plan(data.id), dryRun: false }, 'UTC');
    active.runId = job.id;
    await expect(pipeline.run(gymA, job.id)).rejects.toThrow('simulated worker crash');
    // No progress or error files exist. A new process needs only the tables to read progress.
    expect(await storage.list(`${gymA}/imports/runs/${job.id}/`)).toEqual([]);
    const offline = services(fixtureMapper(), async () => { throw new Error('storage offline'); }).pipeline;
    expect(await offline.get(gymA, job.id)).toMatchObject({ status: 'running', processedRows: 100, committedRows: 100 });
    expect((await offline.errors(gymA, job.id, { limit: 50, offset: 0 })).data).toEqual([]);
    const restarted = services(fixtureMapper(), async () => storage).pipeline;
    await Promise.all([restarted.run(gymA, job.id), restarted.run(gymA, job.id)]);
    expect(await restarted.get(gymA, job.id)).toMatchObject({ status: 'succeeded', processedRows: 250, committedRows: 250 });
    const rows = await database.forGym(gymA, (tx) => tx.select().from(memberTags));
    expect(rows.filter((row) => row.name.startsWith(job.id + ':'))).toHaveLength(250);
    const chunks = await database.forGym(gymA, (tx) => tx.select().from(importChunks).where(eq(importChunks.runId, job.id)));
    expect(chunks).toHaveLength(3); expect(chunks.every((chunk) => chunk.completedAt)).toBe(true);
  });
  it('rolls back the entire failed chunk and paginates safe error reports', async () => {
    const { pipeline, jobs } = services(fixtureMapper({ async commit(tx, rows, context) {
      await fixtureMapper().commit(tx, rows, context); throw new Error('private SQL value');
    } }));
    const data = await upload(pipeline, 150), job = await pipeline.start(actor, { ...plan(data.id), dryRun: false }, 'UTC'); await jobs.runNext();
    expect(await pipeline.get(gymA, job.id)).toMatchObject({ status: 'failed', committedRows: 0, processedRows: 150, errorCount: 150 });
    const report = await pipeline.errors(gymA, job.id, { limit: 50, offset: 100 });
    expect(report.data).toHaveLength(50); expect(report.pagination.total).toBe(150); expect(JSON.stringify(report)).not.toContain('private SQL');
    const offline = services(fixtureMapper(), async () => { throw new Error('storage offline'); }).pipeline;
    expect(await offline.errors(gymA, job.id, { limit: 50, offset: 100 })).toEqual(report);
    const rows = await database.forGym(gymA, (tx) => tx.select().from(memberTags));
    expect(rows.some((row) => row.name.startsWith(job.id + ':'))).toBe(false);
  });
  it('retries a worker killed during its chunk transaction, without retaining partial rows', async () => {
    let killed = false;
    const scope: typeof forGym = (gymId, fn) => {
      if (killed) return Promise.reject(new Error('worker stopped'));
      return database.forGym(gymId, fn);
    };
    const mapper = fixtureMapper({ async commit(tx, rows, context) {
      await fixtureMapper().commit(tx, rows, context); killed = true; throw new Error('worker stopped');
    } });
    const { pipeline } = services(mapper, uploadsFor, scope);
    const data = await upload(pipeline, 150), job = await pipeline.start(actor, { ...plan(data.id), dryRun: false }, 'UTC');
    await expect(pipeline.run(gymA, job.id)).rejects.toThrow('worker stopped');
    const restarted = services().pipeline;
    expect(await restarted.get(gymA, job.id)).toMatchObject({ processedRows: 0, committedRows: 0, errorCount: 0 });
    await restarted.run(gymA, job.id);
    expect(await restarted.get(gymA, job.id)).toMatchObject({ status: 'succeeded', processedRows: 150, committedRows: 150 });
    const rows = await database.forGym(gymA, (tx) => tx.select().from(memberTags));
    expect(rows.filter((row) => row.name.startsWith(job.id + ':'))).toHaveLength(150);
  });
  it.each(['skip', 'update', 'error'] as const)('applies duplicate policy %s in preview and execution', async (duplicatePolicy) => {
    const duplicateId = uuidv7();
    const { pipeline, jobs } = services(fixtureMapper({ async analyze(_tx, rows) {
      return rows.map((row) => ({ ...row, action: 'create', duplicateIds: [duplicateId], issues: [] }));
    } }));
    const data = await upload(pipeline, 1), input = { ...plan(data.id), duplicatePolicy };
    const preview = await pipeline.preview(actor, input, { limit: 1, offset: 0 }, 'UTC');
    expect(preview.data[0]!.action).toBe(duplicatePolicy === 'error' ? 'error' : duplicatePolicy);
    const job = await pipeline.start(actor, { ...input, dryRun: false }, 'UTC'); await jobs.runNext();
    expect(await pipeline.get(gymA, job.id)).toMatchObject({ committedRows: duplicatePolicy === 'update' ? 1 : 0, errorCount: duplicatePolicy === 'error' ? 1 : 0 });
  });
  it('stores the uploaded bytes unchanged, byte order mark and line endings included', async () => {
    const { pipeline } = services(), text = '﻿First Name,Email\r\nZoë,zoe@example.test\r\n"Ana\nMaría",ana@example.test\n';
    const bytes = new TextEncoder().encode(text), data = await pipeline.upload(actor, new File([bytes], 'people.csv'));
    expect(data).toMatchObject({ rowCount: 2, columns: ['First Name', 'Email'] });
    const stored = await (await uploadsFor(gymA)).get(`${gymA}/imports/uploads/${data.id}/source.csv`);
    expect(new Uint8Array(await new Response(stored).arrayBuffer())).toEqual(bytes);
    // A body that can't be read is not an invalid CSV.
    const unreadable = new File(['First Name\r\nJo\r\n'], 'people.csv');
    unreadable.arrayBuffer = () => Promise.reject(new Error('Upload body read failed'));
    await expect(pipeline.upload(actor, unreadable)).rejects.toThrow('Upload body read failed');
  });
  it('rejects missing columns, expired uploads and malformed UTF-8', async () => {
    const { pipeline } = services(), data = await upload(pipeline);
    await expect(pipeline.preview(actor, { ...plan(data.id), mapping: [{ sourceColumn: 'nonexistent', targetField: 'email' }] }, { limit: 50, offset: 0 }, 'UTC')).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(pipeline.upload(actor, new File([new Uint8Array([255])], 'bad.csv'))).rejects.toMatchObject({ code: 'invalid_request' });
    const later = createImportPipeline({ uploadsFor, jobs: new FakeJobs(clock), scope: database.forGym, clock: new TestClock('2100-01-01Z') });
    await expect(later.preview(actor, plan(data.id), { limit: 50, offset: 0 }, 'UTC')).rejects.toMatchObject({ code: 'not_found' });
  });
});
describe('full CSV exports', () => {
  it('skips unknown saved datasets after a catalog rollback, including inherited object names', async () => {
    const { exports, jobs } = services(), job = await exports.create(actor, 'UTC');
    // Simulate persisted data written by a release whose catalog is larger than this one.
    const datasets = ['members', 'future_dataset', 'toString', '__proto__', 'households'] as typeof job.datasets;
    await database.forGym(gymA, tx => tx.update(exportRuns).set({ datasets }).where(eq(exportRuns.id, job.id)));
    expect(exportJobSchema.parse(await exports.get(gymA, job.id)).datasets).toEqual(['members', 'households']);
    await jobs.runNext();
    expect(exportJobSchema.parse(await exports.get(gymA, job.id))).toMatchObject({ status: 'succeeded', datasets: ['members', 'households'] });
    expect(await database.forGym(gymA, (tx) => tx.select({ datasets: exportRuns.datasets }).from(exportRuns).where(eq(exportRuns.id, job.id))))
      .toEqual([{ datasets: ['members', 'households'] }]);
    const raw = await new Response(await (await uploadsFor(gymA)).get(`${gymA}/imports/exports/${job.id}/export.zip`)).text();
    for (const name of ['members', 'households']) expect(raw).toContain(name + '.csv');
    for (const name of ['future_dataset', 'toString', '__proto__']) expect(raw).not.toContain(name + '.csv');
    const audits = await database.forGym(gymA, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.targetId, job.id)));
    expect(audits).toMatchObject([{ action: 'exports.requested', after: { datasets: exportDatasets.length } }]);
  });
  it('finishes a pending export with its saved manifest across a catalog upgrade', async () => {
    const { exports, jobs } = services(), job = await exports.create(actor, 'UTC');
    expect(job.datasets).toEqual([...exportDatasets]);
    const datasets = exportDatasets.filter(name => !['announcements', 'announcement_opt_outs', 'leads', 'lead_contacts'].includes(name));
    await database.forGym(gymA, tx => tx.update(exportRuns).set({ datasets }).where(eq(exportRuns.id, job.id)));
    expect(exportJobSchema.parse(await exports.get(gymA, job.id)).datasets).toEqual(datasets);
    await jobs.runNext();
    const finished = exportJobSchema.parse(await exports.get(gymA, job.id));
    expect(finished).toMatchObject({ status: 'succeeded', datasets });
    expect(await database.forGym(gymA, (tx) => tx.select({ datasets: exportRuns.datasets }).from(exportRuns).where(eq(exportRuns.id, job.id))))
      .toEqual([{ datasets }]);
    const storage = await uploadsFor(gymA);
    const raw = await new Response(await storage.get(`${gymA}/imports/exports/${job.id}/export.zip`)).text();
    for (const dataset of datasets) expect(raw).toContain(dataset + '.csv');
    for (const dataset of ['announcements', 'announcement_opt_outs', 'leads', 'lead_contacts']) expect(raw).not.toContain(dataset + '.csv');
  });
  it('fails an export with no dataset this release can write before writing an archive', async () => {
    const { exports, jobs } = services(), job = await exports.create(actor, 'UTC');
    const message = 'This export lists no data this version can export.';
    // Simulate a saved manifest written by a later release whose datasets this one has no selector for.
    await database.forGym(gymA, tx => tx.update(exportRuns).set({ datasets: ['future_dataset', 'toString'] as unknown as typeof job.datasets })
      .where(eq(exportRuns.id, job.id)));
    await jobs.runNext();
    expect(await database.forGym(gymA, (tx) => tx.select().from(exportRuns).where(eq(exportRuns.id, job.id))))
      .toMatchObject([{ status: 'failed', datasets: [], downloadUrl: null, expiresAt: null, completedAt: expect.any(Date) }]);
    const storage = await uploadsFor(gymA);
    expect(await storage.head(`${gymA}/imports/exports/${job.id}/export.zip`)).toBeNull();
    expect(await storage.list(`${gymA}/imports/exports/${job.id}/`)).toEqual([]);
    await expect(exports.get(gymA, job.id)).rejects.toMatchObject({ code: 'conflict', message });
  });
  it('exports all datasets and excludes other gyms, credentials, and nested secret carriers', async () => {
    const b = await factory('members', gymB, { firstName: 'OTHER_GYM_PRIVATE' });
    await factory('members', gymA, { firstName: '=FORMULA', checkinCodeHash: 'c'.repeat(64) });
    await factory('households', gymA, { name: 'Export household', pinHash: 'PIN_SECRET_HASH' });
    await factory('kioskDevices', gymA, { tokenHash: 'd'.repeat(64) });
    await factory('auditEvents', gymA, { after: { config: 'ENCRYPTED_NESTED_SECRET' } });
    await factory('emailOutbox', gymA, { html: 'SECRET_LOGIN_LINK', text: 'SECRET_LOGIN_LINK' });
    const { exports, jobs } = services(), job = await exports.create(actor, 'UTC'); await jobs.runNext();
    const result = await exports.get(gymA, job.id);
    expect(exportJobSchema.safeParse(result).success).toBe(true); expect(result.status).toBe('succeeded');
    const storage = await uploadsFor(gymA), archive = await storage.get(`${gymA}/imports/exports/${job.id}/export.zip`);
    expect((await storage.list(`${gymA}/imports/exports/${job.id}/`)).map((info) => info.key)).toEqual([`${gymA}/imports/exports/${job.id}/export.zip`]);
    const offline = services(fixtureMapper(), async () => { throw new Error('storage offline'); }).exports;
    expect(await offline.get(gymA, job.id)).toEqual(result);
    expect(await database.forGym(gymA, (tx) => tx.select().from(exportRuns).where(eq(exportRuns.id, job.id)))).toHaveLength(1);
    const raw = await new Response(archive).text();
    for (const dataset of exportDatasets) expect(raw).toContain(dataset + '.csv');
    expect(raw).toContain("'=FORMULA");
    for (const forbidden of ['OTHER_GYM_PRIVATE', b.id, gymB, 'c'.repeat(64), 'd'.repeat(64), 'PIN_SECRET_HASH', 'ENCRYPTED_NESTED_SECRET', 'SECRET_LOGIN_LINK', 'pin_hash', 'token_hash', 'checkin_code_hash']) expect(raw).not.toContain(forbidden);
    await expect(exports.get(gymB, job.id)).rejects.toMatchObject({ code: 'not_found' });
    const expired = createExportService({ uploadsFor, jobs: new FakeJobs(clock), scope: database.forGym, clock: new TestClock('2100-01-01Z') });
    await expect(expired.get(gymA, job.id)).rejects.toMatchObject({ code: 'not_found' });
  });
  it('marks archives deleted once their link expires, so a sweep removes the exported data', async () => {
    const time = new TestClock('2099-10-22T12:00:00Z'), storage = new FakeUploads(gymA, time), jobs = new FakeJobs(time);
    const exports = createExportService({ uploadsFor: async () => storage, jobs, scope: database.forGym, clock: time });
    createServerRegistry({ jobs: createExportJobs(exports) }).registerJobs(jobs, new Set());
    expect(jobs.schedules.get('imports.export.expire')).toBe('17 * * * *');
    const job = await exports.create(actor, 'UTC'); await jobs.runNext();
    const archive = `${gymA}/imports/exports/${job.id}/export.zip`;
    // An archive whose run never recorded a result expires a link lifetime after it was written.
    const orphan = `${gymA}/imports/exports/${uuidv7()}/export.zip`;
    await storage.put(orphan, new Uint8Array([1]), 'application/zip');
    time.advance(59 * 60_000);
    expect(await exports.expire(gymA)).toBe(0);
    time.advance(60_001);
    expect(await exports.expire(gymA)).toBe(2);
    expect(await exports.expire(gymA)).toBe(0);
    expect(await storage.sweep({ before: time.now() })).toEqual([archive, orphan].sort());
    expect(await storage.get(archive)).toBeNull();
  });
});
describe('HTTP permissions and gym isolation', () => {
  it.each(['application/json', 'text/plain', 'application/x-www-form-urlencoded'])('rejects %s uploads with the usual 400 response', async (contentType) => {
    const response = await server('owner').request('/api/imports/uploads', {
      method: 'POST', headers: { 'content-type': contentType }, body: JSON.stringify({ file: 'people.csv' }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(errorResponse(new AppError('invalid_request', 'The request must contain a multipart file upload.'), 'imports-test'));
  });
  it.each(staffRoles)('allows only owner/admin on all import and export routes (%s)', async (role) => {
    const app = server(role), allowed = role === 'owner' || role === 'admin';
    const form = new FormData(); form.set('file', new File(['First Name\nTest'], 'test.csv'));
    const uploadResponse = await app.request('/api/imports/uploads', { method: 'POST', body: form });
    expect(uploadResponse.status).toBe(allowed ? 200 : 403);
    if (!allowed) {
      for (const path of ['/api/imports/preview', '/api/imports', '/api/exports']) expect((await post(app, path, {})).status).toBe(403);
      for (const path of [`/api/imports/${uuidv7()}`, `/api/imports/${uuidv7()}/errors`, `/api/exports/${uuidv7()}`,
        `/api/imports/uploads/${uuidv7()}/previews/${uuidv7()}`]) expect((await app.request(path)).status).toBe(403);
      return;
    }
    const data = importUploadSchema.parse((await uploadResponse.json() as { data: unknown }).data);
    const input = plan(data.id);
    const previewResponse = await post(app, '/api/imports/preview', input);
    expect(previewResponse.status).toBe(200);
    expect(previewResponse.headers.get('cache-control')).toBe('no-store');
    const preview = importPreviewStateSchema.parse(await previewResponse.json());
    if (preview.status !== 'queued' && preview.status !== 'computing') throw new Error('Expected pending preview');
    const previewPath = `/api/imports/uploads/${data.id}/previews/${preview.id}`;
    expect((await app.request(previewPath)).status).toBe(200);
    await expect.poll(async () => importPreviewStateSchema.parse(await (await app.request(previewPath)).json()).status).toBe('ready');
    const start = await post(app, '/api/imports', { ...input, dryRun: true }); expect(start.status).toBe(200);
    const run = importJobSchema.parse((await start.json() as { data: unknown }).data);
    expect((await app.request(`/api/imports/${run.id}`)).status).toBe(200);
    expect((await app.request(`/api/imports/${run.id}/errors`)).status).toBe(200);
    const exported = await post(app, '/api/exports', { format: 'csv' }); expect(exported.status).toBe(200);
    const exportJob = exportJobSchema.parse((await exported.json() as { data: unknown }).data);
    expect((await app.request(`/api/exports/${exportJob.id}`)).status).toBe(200);
  });
  it('returns 404 for gym B uploads/jobs from gym A and for a mismatched principal on every route', async () => {
    const data = await upload(shared.pipeline, 1, gymB), input = plan(data.id);
    const preview = await shared.pipeline.requestPreview({ ...actor, gymId: gymB }, input, { limit: 10, offset: 0 }, 'UTC');
    if (preview.status !== 'queued' && preview.status !== 'computing') throw new Error('Expected pending preview');
    const previewPath = `/api/imports/uploads/${data.id}/previews/${preview.id}`;
    const run = await shared.pipeline.start({ ...actor, gymId: gymB }, { ...input, dryRun: true }, 'UTC');
    const exported = await shared.exports.create({ ...actor, gymId: gymB }, 'UTC'), app = server('owner');
    expect((await post(app, '/api/imports/preview', input)).status).toBe(404);
    expect((await post(app, '/api/imports', { ...input, dryRun: false })).status).toBe(404);
    for (const path of [`/api/imports/${run.id}`, `/api/imports/${run.id}/errors`, `/api/exports/${exported.id}`, previewPath]) expect((await app.request(path)).status).toBe(404);
    const mismatch = server('owner', gymB, gymA), form = new FormData(); form.set('file', new File(['Name\nTest'], 'test.csv'));
    expect((await mismatch.request('/api/imports/uploads', { method: 'POST', body: form })).status).toBe(404);
    for (const path of ['/api/imports/preview', '/api/imports', '/api/exports']) expect((await post(mismatch, path, {})).status).toBe(404);
    for (const path of [`/api/imports/${run.id}`, `/api/imports/${run.id}/errors`, `/api/exports/${exported.id}`, previewPath]) expect((await mismatch.request(path)).status).toBe(404);
  });
  it('answers an export with no supported datasets as a failed request instead of a server error', async () => {
    const message = 'This export lists no data this version can export.';
    const run = await factory('exportRuns', gymA, { status: 'failed', datasets: [], completedAt: clock.now(), updatedAt: clock.now() });
    const response = await server('owner').request(`/api/exports/${run.id}`);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'conflict', message } });
  });
});
describe('OpenAPI documentation for composed routes', () => {
  it('documents the import and export routes, including the multipart upload', () => {
    const jobs = new FakeJobs(), app = new OpenAPIHono<RequestEnvironment>();
    const routes = [...createPipelineRoutes(createImportPipeline({ uploadsFor, jobs, scope: database.forGym, clock })),
      ...createExportRoutes(createExportService({ uploadsFor, jobs, scope: database.forGym, clock }))];
    createServerRegistry({ routes }).mount(app, () => async (_c, next) => { await next(); }, () => new Set());
    const document = app.getOpenAPIDocument({ openapi: '3.0.0', info: { title: 'test', version: '1' } });
    expect(Object.keys(document.paths ?? {})).toEqual(expect.arrayContaining(['/api/imports/uploads', '/api/exports']));
  });
});
