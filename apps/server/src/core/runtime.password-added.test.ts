// SPDX-License-Identifier: AGPL-3.0-only
// The runtime tells an address that a password was set for its already verified login when an invitation is accepted, through the gym's own mail.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { and, eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Composition test sets the gym's encrypted SMTP and verifies a login in real PostgreSQL.
import { auditEvents, authUser, gyms, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createPortalInvitationService } from '../areas/members/household-users.invitations.js';
import { createStaffInvitationService } from '../areas/staff/profiles.invitations.js';
import { authConfig } from '../infra/auth/config.js';
import { FakeEmail, SmtpEmail } from '../infra/email/index.js';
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

it('mails the notice through the gym\'s own SMTP when an accepted invitation adds a password to a verified login', async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  const sent: { to: string; subject: string; text: string }[] = [];
  vi.spyOn(SmtpEmail.prototype, 'sendEmail').mockImplementation(async message => {
    sent.push({ to: message.to, subject: message.subject, text: message.text });
    return { messageId: 'test' } as never;
  });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-password-added-'));
  const env = { DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'ab'.repeat(32),
    AUTH_SECRET: 'runtime-password-added-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on', TENANCY: 'single',
    PUBLIC_ORIGIN: 'https://gym.example.test', NODE_ENV: 'production', UPLOADS_DIR: join(directory, 'uploads') };
  const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Alder Gym' });
  await db.forGym(gymId, tx => tx.update(gyms).set({ smtpConfig: encryptSmtpConfig(parseEncryptionKey(env.APP_ENCRYPTION_KEY), gymId, {
    host: 'smtp.gym.example.test', port: 587, security: 'starttls', from: 'desk@gym.example.test', username: 'gym', password: 'smtp-test-secret',
  }) }).where(eq(gyms.id, gymId)));
  runtime = await startRuntime(env);
  // The invitations are made by services with no sender of their own, so the notice can only come from the runtime's.
  const inbox = new FakeEmail(), config = authConfig(env, true), actor = (await factory('staffRoles', gymId, { role: 'admin' })).userId;
  const options = { config, smtpConfigured: async () => true, mailer: async () => inbox, database: () => db.system.db, scope: db.forGym };
  const staff = createStaffInvitationService(options);
  const portal = createPortalInvitationService({ ...options, householdScope: db.forHousehold, loginLink: async () => undefined });
  const tokenOf = (url: string) => new URL(url).hash.slice(1);
  const staffAddress = uuidv7() + '@example.test', portalAddress = uuidv7() + '@example.test';
  const staffInvite = await staff.inviteStaff({ gymId, actorUserId: actor, clock }, { email: staffAddress, role: 'coach', delivery: 'print' }, env.PUBLIC_ORIGIN);
  const home = await factory('households', gymId);
  await factory('members', gymId, { householdId: home.id });
  const portalInvite = await portal.invite({ gymId, userId: actor, timezone: 'UTC', clock }, home.id,
    { email: portalAddress, scope: 'payer', delivery: 'print' }, env.PUBLIC_ORIGIN);
  if (staffInvite.data.delivery !== 'print' || portalInvite.data.delivery !== 'print') throw new Error('expected printed invitations');
  // Each login's address was proved by a login link before its invitation was accepted.
  for (const address of [staffAddress, portalAddress]) await db.system.db.update(authUser).set({ emailVerified: true }).where(eq(authUser.email, address));
  const headers = { host: 'gym.example.test', origin: env.PUBLIC_ORIGIN, 'content-type': 'application/json' };
  const password = 'a-first-password-123';
  const staffAccepted = await runtime.app.request(env.PUBLIC_ORIGIN + '/api/staff/invitations/accept', { method: 'POST', headers,
    body: JSON.stringify({ token: tokenOf(staffInvite.data.invitationUrl), name: 'Casey Coach', password }) });
  expect(staffAccepted.status).toBe(200);
  const portalAccepted = await runtime.app.request(env.PUBLIC_ORIGIN + '/api/portal/invitations/accept', { method: 'POST', headers,
    body: JSON.stringify({ token: tokenOf(portalInvite.data.invitationUrl), password }) });
  expect(portalAccepted.status).toBe(200);
  const subject = 'A password was set for your account at Alder Gym';
  await vi.waitFor(() => expect(sent.filter(message => message.subject === subject).map(message => message.to).sort())
    .toEqual([portalAddress, staffAddress].sort()));
  await vi.waitFor(async () => expect(await db.forGym(gymId, tx => tx.select().from(auditEvents)
    .where(and(eq(auditEvents.action, 'auth.password_added_notice_sent'))))).toHaveLength(2));
  expect(sent.some(message => message.text.includes(password))).toBe(false);
});
