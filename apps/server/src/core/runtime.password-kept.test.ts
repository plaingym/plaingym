// SPDX-License-Identifier: AGPL-3.0-only
// The runtime tells an address that its login already has a password when its first login link proves the address, through the gym's own mail.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Composition test sets the gym's encrypted SMTP and ages a login in real PostgreSQL.
import { auditEvents, authUser, gyms, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createAccountService } from '../infra/auth/accounts.js';
import { authConfig } from '../infra/auth/config.js';
import { SmtpEmail } from '../infra/email/index.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { encryptSmtpConfig } from '../areas/settings/smtp.js';
import { parseEncryptionKey } from './secrets.js';
import { clock } from './clock.js';
import { startRuntime, type Runtime } from './runtime.js';

const db = useTestDatabase(), factory = createFactories(db);
let runtime: Runtime | undefined, directory: string | undefined;
afterAll(async () => {
  await runtime?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('mails the notice through the gym\'s own SMTP when a first login link keeps a password', async () => {
  const started = vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  const sent: { to: string; subject: string; text: string }[] = [];
  vi.spyOn(SmtpEmail.prototype, 'sendEmail').mockImplementation(async message => {
    sent.push({ to: message.to, subject: message.subject, text: message.text });
    return { status: 'sent', messageId: 'test' };
  });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-password-kept-'));
  const env = { DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'ab'.repeat(32),
    AUTH_SECRET: 'runtime-password-kept-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on', TENANCY: 'single',
    PUBLIC_ORIGIN: 'https://gym.example.test', NODE_ENV: 'production', UPLOADS_DIR: join(directory, 'uploads') };
  const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Alder Gym' });
  await db.forGym(gymId, tx => tx.update(gyms).set({ smtpConfig: encryptSmtpConfig(parseEncryptionKey(env.APP_ENCRYPTION_KEY), gymId, {
    host: 'smtp.gym.example.test', port: 587, security: 'starttls', from: 'desk@gym.example.test', username: 'gym', password: 'smtp-test-secret',
  }) }).where(eq(gyms.id, gymId)));
  const accounts = createAccountService(authConfig(env), () => db.system.db);
  const login = await accounts.createPasswordUser(gymId, 'member@example.test', 'Member', 'a-first-password-123', clock);
  await factory('householdUsers', gymId, { userId: login.userId });
  // A password set after the login was made, as an accepted invitation does, is kept rather than removed.
  await db.system.db.update(authUser).set({ createdAt: new Date(Date.now() - 3_600_000) }).where(eq(authUser.id, login.userId));
  runtime = await startRuntime(env);
  const headers = { host: 'gym.example.test', origin: env.PUBLIC_ORIGIN, 'content-type': 'application/json' };
  const request = await runtime.app.request(env.PUBLIC_ORIGIN + '/api/auth/sign-in/magic-link', {
    method: 'POST', headers, body: JSON.stringify({ email: 'member@example.test' }) });
  expect(request.status).toBe(200);
  const link = /https:\/\/gym\.example\.test\/[^\s"<>]*magic-link\/verify[^\s"<>]*/.exec(sent.at(-1)!.text)?.[0];
  expect(link).toBeDefined();
  const opened = await runtime.app.request(link!, { headers: { host: 'gym.example.test' } });
  expect(opened.status).toBe(302);
  const queue = started.mock.contexts[0] as PostgresJobs;
  while (await queue.runNext()) { /* drain */ }
  expect(sent.filter(message => message.subject === 'Your account at Alder Gym has a password')).toMatchObject([{ to: 'member@example.test' }]);
  expect(await db.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'auth.password_kept_notice_sent')))).toHaveLength(1);
  expect(await db.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'auth.password_removed')))).toHaveLength(0);
});
