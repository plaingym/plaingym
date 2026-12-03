// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { displayDocumentService } from '../areas/displays/documents.js';
import { createDisplayLinkService } from '../areas/displays/link.js';
import { waiverDocumentFixture } from '../areas/waivers/document.fixture.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { startRuntime, type Runtime } from './runtime.js';

const db = useTestDatabase(), factory = createFactories(db);
const origin = 'https://gym.example.test', gymId = uuidv7();
let runtime: Runtime | undefined, directory: string | undefined, userId = '';
beforeAll(async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-documents-runtime-'));
  await factory('gyms', gymId);
  userId = (await factory('authUser', gymId)).id as string;
  runtime = await startRuntime({ DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'ef'.repeat(32),
    AUTH_SECRET: 'runtime-documents-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on', TENANCY: 'single',
    PUBLIC_ORIGIN: origin, NODE_ENV: 'production', UPLOADS_DIR: join(directory, 'uploads') });
});
afterAll(async () => {
  await runtime?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it("gives gym documents the install's file storage, so a PDF uploads and reads back through the display link", async () => {
  const context = { gymId, actor: { kind: 'user' as const, userId } };
  const bytes = Buffer.from(await waiverDocumentFixture(1));
  const documents = displayDocumentService();
  // Without the runtime's configuration an upload is refused as unavailable.
  const file = await documents.uploadFile(context, bytes);
  const document = await documents.create(context, { kind: 'pdf', title: 'House rules', file: { key: file.key, hash: file.hash } });
  // The gym's first document makes its display settings row, so the link is created at the revision read now.
  const links = createDisplayLinkService();
  const token = (await links.create(context, { revision: (await links.read(gymId)).revision })).link!.token;
  const response = await runtime!.app.request(`${origin}/display/${token}/documents/${document.id}/file`,
    { headers: { host: 'gym.example.test' } });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe('application/pdf');
  expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
}, 40_000);
