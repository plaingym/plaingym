// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { FakeUploads } from '../../infra/storage/index.js';
import { TestClock } from '../../core/clock.js';
import { demoSignaturePng } from '../../demo/seed/waivers-image.js';
import { createWaiversService } from './waivers.js';
import { createWaiverDocumentDelivery } from './document-delivery.js';
import { waiverDocumentFixture } from './document.fixture.js';
import { createTemplateDocumentSweepJobs, jobs, TEMPLATE_DOCUMENT_SWEEP_JOB } from './waivers.jobs.js';
import { sweepTemplateDocuments, templateDocumentNamingAge, templateDocumentSweepAge } from './template-documents.sweep.js';

const db = useTestDatabase(), factory = createFactories(db);
const hour = 60 * 60 * 1000;
async function gym(clock: TestClock) {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const uploads = new FakeUploads(gymId, clock), ctx = { gymId, actor: { kind: 'system' as const } };
  const uploadsFor = async () => uploads;
  const documentDelivery = createWaiverDocumentDelivery({ uploadsFor, clock, key: new Uint8Array(32).fill(9), originFor: async () => 'https://gym.example.test' });
  const service = createWaiversService({ scope: db.forGym, clock, uploadsFor, documentDelivery });
  const upload = async () => service.uploadDocument(ctx, await waiverDocumentFixture());
  const sweep = () => sweepTemplateDocuments({ gymId, uploads, now: clock.now(), scope: db.forGym });
  const deleted = async (key: string) => Boolean((await uploads.head(key))?.deletedAt);
  return { gymId, uploads, uploadsFor, ctx, service, upload, sweep, deleted };
}

describe('the waiver template upload sweep against PostgreSQL', () => {
  it('marks deleted only an old upload nothing names, keeping named, fresh, other and other gyms\' files', async () => {
    const clock = new TestClock('2026-11-05T12:00:00Z'), a = await gym(clock), b = await gym(clock);
    const superseded = await a.upload(), current = await a.upload(), archived = await a.upload(), signedOnly = await a.upload();
    const unnamed = await a.upload(), theirs = await b.upload();
    const template = await a.service.createTemplate(a.ctx, { name: 'Participation', kind: 'agreement', body: '', document: superseded });
    await a.service.publishTemplate(a.ctx, template.id, { name: 'Participation', kind: 'agreement', body: '', document: current, expectedVersion: 1 });
    const retired = await a.service.createTemplate(a.ctx, { name: 'Release', kind: 'waiver', body: '', document: archived });
    await a.service.retireTemplate(a.ctx, retired.id, { expectedVersion: 1 });
    // A signed record whose snapshot alone names a file.
    const person = await factory('members', a.gymId), plain = await factory('waiverTemplates', a.gymId);
    const snapshot = JSON.stringify({ template: { document: { key: signedOnly.key } } });
    await factory('waiverSignatures', a.gymId, { memberId: person.id, templateId: plain.id, snapshot,
      snapshotHash: createHash('sha256').update(snapshot).digest('hex') });
    const image = await a.service.uploadSignature(a.ctx, person.id, demoSignaturePng());
    const other = `${a.gymId}/waivers/templates/notes.pdf`;
    await a.uploads.put(other, new Uint8Array([1, 2, 3]), 'application/pdf');
    clock.advance(templateDocumentSweepAge - 1);
    expect(await a.sweep()).toBe(0);
    clock.advance(1);
    const fresh = await a.upload();
    const [job] = createTemplateDocumentSweepJobs({ uploadsFor: a.uploadsFor, scope: db.forGym });
    await job!.handler({}, { jobId: uuidv7(), gymId: a.gymId, timezone: 'UTC', attempt: 1, clock });
    expect(await a.deleted(unnamed.key)).toBe(true);
    for (const key of [superseded.key, current.key, archived.key, signedOnly.key, fresh.key, other, image.signatureImageKey])
      expect(await a.deleted(key), key).toBe(false);
    expect(await b.deleted(theirs.key)).toBe(false);
    // A repeated run changes nothing.
    expect(await a.sweep()).toBe(0);
    expect(await a.deleted(current.key)).toBe(false);
  });

  it('registers the sweep as a daily gym job', () => {
    expect(jobs.find((job) => job.id === TEMPLATE_DOCUMENT_SWEEP_JOB)).toMatchObject({ cron: '53 3 * * *' });
  });

  it('asks storage about the document once for each save', async () => {
    const clock = new TestClock('2026-11-05T12:00:00Z'), a = await gym(clock), document = await a.upload();
    const head = vi.spyOn(a.uploads, 'head');
    const template = await a.service.createTemplate(a.ctx, { name: 'Participation', kind: 'agreement', body: '', document });
    expect(head.mock.calls.map(([key]) => key)).toEqual([document.key]);
    head.mockClear();
    await a.service.publishTemplate(a.ctx, template.id, { name: 'Participation', kind: 'agreement', body: '', document, expectedVersion: 1 });
    expect(head.mock.calls.map(([key]) => key)).toEqual([document.key]);
  });

  it('refuses a save naming an upload past the naming age and saves nothing, but keeps a file a version names', async () => {
    const clock = new TestClock('2026-11-05T12:00:00Z'), a = await gym(clock);
    const kept = await a.upload(), late = await a.upload();
    const template = await a.service.createTemplate(a.ctx, { name: 'Participation', kind: 'agreement', body: '', document: kept });
    clock.advance(templateDocumentNamingAge);
    await expect(a.service.createTemplate(a.ctx, { name: 'Release', kind: 'waiver', body: '', document: late }))
      .rejects.toMatchObject({ code: 'invalid_request', message: expect.stringContaining('upload it again') });
    await expect(a.service.publishTemplate(a.ctx, template.id, { name: 'Participation', kind: 'agreement', body: '', document: late, expectedVersion: 1 }))
      .rejects.toMatchObject({ code: 'invalid_request' });
    expect((await a.service.listTemplates(a.gymId)).data.map((row) => [row.name, row.version])).toEqual([['Participation', 1]]);
    // A new version may keep the document an earlier version names, however old.
    const next = await a.service.publishTemplate(a.ctx, template.id, { name: 'Participation', kind: 'agreement', body: '', document: kept, expectedVersion: 1 });
    expect(next).toMatchObject({ version: 2, document: { key: kept.key } });
    // An upload just under the naming age may still be named.
    const young = await a.upload();
    clock.advance(templateDocumentNamingAge - 1);
    await expect(a.service.createTemplate(a.ctx, { name: 'Release', kind: 'waiver', body: '', document: young })).resolves.toMatchObject({ version: 1 });
    clock.advance(2 * hour);
    expect(await a.sweep()).toBe(1);
    expect(await a.deleted(late.key)).toBe(true);
    expect(await a.deleted(kept.key)).toBe(false);
    expect(await a.deleted(young.key)).toBe(false);
  });

  it('marks the other files when one mark fails, and marks that one on the next run', async () => {
    const clock = new TestClock('2026-11-05T12:00:00Z'), a = await gym(clock);
    const first = await a.upload(), second = await a.upload();
    clock.advance(templateDocumentSweepAge);
    const mark = a.uploads.markDeleted.bind(a.uploads);
    let failed = false;
    a.uploads.markDeleted = async (key, options) => {
      if (key === first.key && !failed) { failed = true; throw new Error('storage unavailable'); }
      return mark(key, options);
    };
    await expect(a.sweep()).rejects.toThrow('storage unavailable');
    expect(await a.deleted(first.key)).toBe(false);
    expect(await a.deleted(second.key)).toBe(true);
    expect(await a.sweep()).toBe(1);
    expect(await a.deleted(first.key)).toBe(true);
  });
});
