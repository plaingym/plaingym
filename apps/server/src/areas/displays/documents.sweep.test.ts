// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { createDisplayDocumentService, documentFilePrefix, documentFileSweepAge } from './documents.js';
import { createDocumentFileSweep, createDocumentFileSweepJobs, DOCUMENT_FILE_SWEEP_JOB } from './documents.sweep.js';
import { jobs } from './jobs.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-02T18:00:00Z');
const stores = new Map<string, FakeUploads>();
const store = (gymId: string) => { let uploads = stores.get(gymId); if (!uploads) stores.set(gymId, uploads = new FakeUploads(gymId, clock)); return uploads; };
const uploadsFor = async (gymId: string) => store(gymId);
const service = createDisplayDocumentService({ uploadsFor, scope: db.forGym, clock });
const sweeper = createDocumentFileSweep({ uploadsFor, scope: db.forGym, clock });

async function gym() {
  const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Harbour Gym' });
  const user = await factory('authUser', gymId);
  return { gymId, context: { gymId, actor: { kind: 'user' as const, userId: user.id } } };
}
const jpeg = () => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, ...Array.from({ length: 64 }, (_, i) => i), 0xff, 0xd9]);
const deleted = async (gymId: string, key: string) => Boolean((await store(gymId).head(key))?.deletedAt);

describe('the document file sweep', () => {
  it('marks deleted an unnamed upload a day old, and keeps a named one, a fresh one and another gym\'s', async () => {
    const a = await gym(), b = await gym();
    const unnamed = await service.uploadFile(a.context, jpeg()), named = await service.uploadFile(a.context, jpeg());
    const theirs = await service.uploadFile(b.context, jpeg());
    await service.create(a.context, { kind: 'image', title: 'Poster', file: { key: named.key, hash: named.hash } });
    // Another area's file under the gym's prefix is not the sweep's.
    await store(a.gymId).put(a.gymId + '/members/photo.jpg', jpeg(), 'image/jpeg');
    clock.set(new Date(clock.now().getTime() + documentFileSweepAge - 1000));
    const fresh = await service.uploadFile(a.context, jpeg());
    expect(await sweeper.sweep(a.gymId)).toBe(0);
    clock.set(new Date(clock.now().getTime() + 1000));

    expect(await sweeper.sweep(a.gymId)).toBe(1);
    expect(await deleted(a.gymId, unnamed.key)).toBe(true);
    expect(await deleted(a.gymId, named.key)).toBe(false);
    expect(await deleted(a.gymId, fresh.key)).toBe(false);
    expect(await deleted(a.gymId, a.gymId + '/members/photo.jpg')).toBe(false);
    expect(await deleted(b.gymId, theirs.key)).toBe(false);
    expect(theirs.key.startsWith(documentFilePrefix(b.gymId))).toBe(true);
    // A repeated run finds nothing more to do.
    expect(await sweeper.sweep(a.gymId)).toBe(0);
  });
  it('does nothing without file storage', async () => {
    const g = await gym();
    await expect(createDocumentFileSweep({ scope: db.forGym, clock }).sweep(g.gymId)).resolves.toBe(0);
  });
  it('runs as an hourly gym job', async () => {
    const g = await gym(), upload = await service.uploadFile(g.context, jpeg());
    clock.set(new Date(clock.now().getTime() + documentFileSweepAge));
    const [job] = createDocumentFileSweepJobs(() => sweeper);
    expect(job).toMatchObject({ id: DOCUMENT_FILE_SWEEP_JOB, cron: '41 * * * *' });
    await job!.handler({}, { jobId: uuidv7(), gymId: g.gymId, timezone: 'UTC', attempt: 1, clock });
    expect(await deleted(g.gymId, upload.key)).toBe(true);
    expect(jobs.map((entry) => entry.id)).toEqual([DOCUMENT_FILE_SWEEP_JOB]);
  });
});
