// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { credentialDigestJob } from '../areas/credentials/digest.js';
import { configuredProofUploads } from '../areas/credentials/proofs.js';
import { jobs as credentialJobs } from '../areas/credentials/reminders.jobs.js';
import { reviewNoticeJob } from '../areas/credentials/review.js';
import { jobs as reviewJobs } from '../areas/credentials/review.jobs.js';
import { createAccountService } from '../infra/auth/accounts.js';
import { authConfig } from '../infra/auth/config.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { clock } from './clock.js';
import { startRuntime, type Runtime } from './runtime.js';
import { demoEnv } from './runtime.fixture.test-helper.js';

const db = useTestDatabase(), factory = createFactories(db);
const origin = 'https://gym.example.test', gymId = uuidv7();
let runtime: Runtime | undefined, directory: string | undefined, cookie = '', ownerId = '';
const env = () => ({ DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'ab'.repeat(32),
  AUTH_SECRET: 'runtime-credentials-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on', TENANCY: 'single',
  PUBLIC_ORIGIN: origin, NODE_ENV: 'production', UPLOADS_DIR: join(directory!, 'uploads'),
  CREDENTIAL_PROOF_RETENTION: 'Always-Delete-On-Approval', LOCAL_TEST_MODE: 'true' });
const request = (path: string, method = 'GET', body?: unknown) => runtime!.app.request(origin + path, { method,
  headers: { host: 'gym.example.test', origin, cookie, ...(body ? { 'content-type': 'application/json' } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}) });
const data = async (response: Response) => {
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json() as { data: Record<string, unknown> }).data;
};

beforeAll(async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-credentials-runtime-'));
  await factory('gyms', gymId);
  const owner = await createAccountService(authConfig(env()), () => db.system.db)
    .createPasswordUser(gymId, 'owner@example.test', 'Owner', 'runtime-credentials-owner-password', clock);
  await factory('staffRoles', gymId, { userId: owner.userId, role: 'owner' });
  ownerId = owner.userId;
  runtime = await startRuntime(env());
  const login = await request('/api/auth/sign-in/email', 'POST', { email: 'owner@example.test', password: 'runtime-credentials-owner-password' });
  expect(login.status).toBe(200);
  cookie = login.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
}, 60_000);
afterAll(async () => {
  await runtime?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it("passes credential proofs the install's file storage and its CREDENTIAL_PROOF_RETENTION", async () => {
  expect(configuredProofUploads()).toBeDefined();
  expect(await data(await request('/api/credentials/proof-options'))).toMatchObject({ install: 'always-delete-on-approval' });
});

it('refuses a bad CREDENTIAL_PROOF_RETENTION before opening a database', async () => {
  await expect(startRuntime({ ...demoEnv('invalid', 'http://127.0.0.1:9', '/staging'), CREDENTIAL_PROOF_RETENTION: 'sometimes' }))
    .rejects.toThrow('CREDENTIAL_PROOF_RETENTION');
});

it('gives the dashboard the credentials tile, shown once the gym turns it on', async () => {
  const widgets = async () => (await data(await request('/api/dashboard'))).widgets as { id: string }[];
  expect((await widgets()).map(widget => widget.id)).not.toContain('credentials');
  await data(await request('/api/credentials/settings/dashboard-tile', 'PUT', { enabled: true, revision: 0 }));
  expect(await widgets()).toContainEqual(expect.objectContaining({ id: 'credentials', status: 'ready' }));
}, 30_000);

it('gives the credential notices their email pieces, so a gym that turns the digest on runs its job', async () => {
  const { revision } = await data(await request('/api/credentials/settings')) as { revision: number };
  await data(await request('/api/credentials/settings/digest', 'PATCH', { revision, staffDigest: true }));
  const digest = credentialJobs.find(job => job.id === credentialDigestJob)!;
  // Unconfigured, the job fails for a gym with the digest on; configured, it composes and finds nothing to send.
  await expect(digest.handler({}, { jobId: uuidv7(), gymId, timezone: 'UTC', attempt: 1, clock })).resolves.toBeUndefined();
}, 30_000);

it('gives submission review its job queue and notices: a rejection succeeds and its notice job runs', async () => {
  const type = await factory('credentialTypes', gymId, { allowsSelfSubmission: true });
  const record = await factory('credentialRecords', gymId, { typeId: type.id, status: 'pending', submittedBy: ownerId,
    expiresOn: '2027-12-01' });
  const waiting = await request('/api/credentials/submissions');
  expect(waiting.status).toBe(200);
  const listed = ((await waiting.json()) as { data: { record: { id: string; revision: number } }[] }).data
    .find(item => item.record.id === record.id)!;
  // Unconfigured, the review answers `unavailable` and changes nothing.
  const rejected = await request(`/api/credentials/submissions/${record.id}/reject`, 'POST',
    { revision: listed.record.revision, reason: 'The photo is unreadable' });
  expect(await data(rejected)).toMatchObject({ status: 'rejected' });
  const notice = reviewJobs.find(job => job.id === reviewNoticeJob)!;
  // Unconfigured, the job fails; configured, it finds no email settings for the gym and skips the notice.
  await expect(notice.handler({ recordId: record.id }, { jobId: uuidv7(), gymId, timezone: 'UTC', attempt: 1, clock }))
    .resolves.toBeUndefined();
}, 30_000);

it('makes LOCAL_TEST_MODE a test install: the bootstrap says so and go-live refuses to turn member emails on', async () => {
  expect(await data(await request('/api/auth/bootstrap'))).toMatchObject({ testInstall: true });
  const checklist = await data(await request('/api/settings/go-live')) as { revision: number; items: { id: string }[] };
  expect(checklist.items[0]?.id).toBe('test_install');
  const refused = await request('/api/settings/go-live', 'PATCH', { revision: checklist.revision, memberEmailsEnabled: true });
  expect(refused.status).toBe(409);
  expect(JSON.stringify(await refused.json())).toContain('test_install');
}, 30_000);
