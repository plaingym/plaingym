// SPDX-License-Identifier: AGPL-3.0-only
import { requestWithLength } from '../../../../test/request.js';
import '@hono/zod-openapi';
import { beforeEach, expect, it } from 'vitest';
import { credentialRecords, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { importJobSchema, importPreviewResponseSchema, importUploadSchema } from '@plaingym/shared/contracts';
import type { StaffRole } from '@plaingym/shared';
import { createApp } from '../../../core/app.js';
import { TestClock } from '../../../core/clock.js';
import type { Principal } from '../../../core/context.js';
import { createServerRegistry } from '../../../core/registry.js';
import { FakeJobs } from '../../../infra/jobs/index.js';
import { FakeUploads } from '../../../infra/storage/index.js';
import { authorize } from '../../staff/auth.permissions.js';
import { createImportPipeline } from '../pipeline.js';
import { createPipelineRoutes } from '../pipeline.routes.js';
import { createPipelineJobs } from '../pipeline.jobs.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-12-10T12:00:00Z');
const origin = 'https://imports.example.test';
let gymId: string, foreignGym: string, userId: string, text: string;
let service: ReturnType<typeof createImportPipeline>, jobs: FakeJobs;
beforeEach(async () => {
  gymId = uuidv7(); foreignGym = uuidv7();
  await factory('gyms', gymId); await factory('gyms', foreignGym);
  userId = (await factory('authUser', gymId)).id;
  const member = await factory('members', gymId, { email: 'private@example.test' });
  await factory('credentialTypes', gymId, { name: 'Governing body membership', hasNumber: true });
  text = `Email,Credential type,Credential number,Expires on\n${member.email},Governing body membership,GB-77,2027-06-30\n`;
  const storage = new Map<string, FakeUploads>(); jobs = new FakeJobs(clock);
  service = createImportPipeline({ scope: database.forGym, clock, jobs, uploadsFor: async gym => {
    if (!storage.has(gym)) storage.set(gym, new FakeUploads(gym, clock));
    return storage.get(gym)!;
  } });
  createServerRegistry({ jobs: createPipelineJobs(service) }).registerJobs(jobs, new Set());
});
function server(role: StaffRole = 'owner', principal?: Principal) {
  return createApp({ clock, origin, authorize, contributions: { routes: createPipelineRoutes(service) },
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
    session: async (c, next) => { c.set('context', { ...c.get('context'), principal: principal ?? { kind: 'staff', gymId, userId, roles: [role] } }); await next(); },
  });
}
const post = (app: ReturnType<typeof server>, path: string, body: unknown) => app.request(origin + path, {
  method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const planFor = (uploadId: string) => ({ uploadId, mapper: 'credentials' as const, duplicatePolicy: 'error' as const,
  mapping: [{ sourceColumn: 'Email', targetField: 'email' as const }, { sourceColumn: 'Credential type', targetField: 'credentialType' as const },
    { sourceColumn: 'Credential number', targetField: 'credentialNumber' as const }, { sourceColumn: 'Expires on', targetField: 'expiresOn' as const }] });
it.each(['owner', 'admin', 'coach', 'front_desk'] as const)('lets %s import credentials only as a manager', async role => {
  const app = server(role), allowed = role === 'owner' || role === 'admin', form = new FormData();
  form.set('file', new File([text], 'credentials.csv'));
  const upload = await app.request(await requestWithLength(origin + '/api/imports/uploads', { method: 'POST', headers: { origin }, body: form }));
  expect(upload.status).toBe(allowed ? 200 : 403);
  if (!allowed) {
    for (const path of ['/api/imports/preview', '/api/imports']) expect((await post(app, path, {})).status).toBe(403);
    return;
  }
  const uploaded = importUploadSchema.parse((await upload.json()).data), plan = planFor(uploaded.id);
  const ticket = await (await post(app, '/api/imports/preview', plan)).json();
  const previewPath = `/api/imports/uploads/${uploaded.id}/previews/${ticket.id}`;
  await expect.poll(async () => (await (await app.request(origin + previewPath)).json()).status, { timeout: 10_000 }).toBe('ready');
  const ready = importPreviewResponseSchema.parse((await (await app.request(origin + previewPath)).json()).preview);
  expect(ready.summary).toMatchObject({ create: 1, errors: 0 });
  const started = await post(app, '/api/imports', { ...plan, dryRun: false }); expect(started.status).toBe(200);
  const run = importJobSchema.parse((await started.json()).data); await jobs.runNext();
  expect(importJobSchema.parse((await (await app.request(origin + '/api/imports/' + run.id)).json()).data))
    .toMatchObject({ status: 'succeeded', committedRows: 1 });
  expect(await database.forGym(gymId, tx => tx.select().from(credentialRecords))).toEqual([
    expect.objectContaining({ number: 'GB-77', expiresOn: '2027-06-30', status: 'current', verifiedBy: userId }),
  ]);
});
it('returns 404 for another gym\'s credential upload and run, and writes nothing', async () => {
  const actor = { gymId: foreignGym, actor: { kind: 'system' } } as const;
  const upload = await service.upload(actor, new File([text], 'foreign.csv')), plan = planFor(upload.id);
  const run = await service.start(actor, { ...plan, dryRun: false }, 'UTC'), app = server();
  expect((await post(app, '/api/imports/preview', plan)).status).toBe(404);
  expect((await post(app, '/api/imports', { ...plan, dryRun: false })).status).toBe(404);
  for (const path of [`/api/imports/${run.id}`, `/api/imports/${run.id}/errors`]) expect((await app.request(origin + path)).status).toBe(404);
  await jobs.runNext();
  // The foreign gym's run can't see this gym's member or type, so it writes nothing anywhere.
  expect(await database.forGym(foreignGym, tx => tx.select().from(credentialRecords))).toEqual([]);
  expect(await database.forGym(gymId, tx => tx.select().from(credentialRecords))).toEqual([]);
});
