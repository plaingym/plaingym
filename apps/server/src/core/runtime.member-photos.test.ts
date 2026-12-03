// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { members, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createLeaderboardSettingsService } from '../areas/displays/leaderboard.js';
import { createDisplayLinkService } from '../areas/displays/link.js';
import { createAccountService } from '../infra/auth/accounts.js';
import { authConfig } from '../infra/auth/config.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { clock } from './clock.js';
import { startRuntime, type Runtime } from './runtime.js';

const db = useTestDatabase(), factory = createFactories(db);
let runtime: Runtime | undefined, directory: string | undefined;
afterAll(async () => {
  await runtime?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

it("gives the portal and the leaderboard the install's file storage, so a member's photo uploads and shows on the board", async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-photos-runtime-'));
  const env = { DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'ef'.repeat(32),
    AUTH_SECRET: 'runtime-photos-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on', TENANCY: 'single',
    PUBLIC_ORIGIN: 'https://gym.example.test', NODE_ENV: 'production', UPLOADS_DIR: join(directory, 'uploads') };
  const gymId = uuidv7();
  await factory('gyms', gymId);
  const household = await factory('households', gymId);
  const member = await factory('members', gymId, { householdId: household.id, status: 'active', dateOfBirth: '1990-01-02' });
  const memberId = String(member.id);
  await factory('attendances', gymId, { memberId, occurredAt: clock.now(), source: 'kiosk' });
  const accounts = createAccountService(authConfig(env), () => db.system.db);
  const user = await accounts.createPasswordUser(gymId, 'payer@example.test', 'Payer', 'portal-payer-password', clock);
  await factory('householdUsers', gymId, { householdId: household.id, userId: user.userId, scope: 'payer', memberId });
  runtime = await startRuntime(env);
  const app = runtime.app;
  const headers = (cookie = '') => ({ host: 'gym.example.test', origin: env.PUBLIC_ORIGIN, 'content-type': 'application/json', cookie });
  const signIn = await app.request(env.PUBLIC_ORIGIN + '/api/auth/sign-in/email', { method: 'POST', headers: headers(),
    body: JSON.stringify({ email: 'payer@example.test', password: 'portal-payer-password' }) });
  expect(signIn.status).toBe(200);
  const cookie = signIn.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');

  // Without the runtime's configuration the portal upload is refused as unavailable.
  const uploaded = await app.request(`${env.PUBLIC_ORIGIN}/api/portal/members/${memberId}/photo`, { method: 'POST',
    headers: { ...headers(cookie), 'X-Portal-Household': String(household.id) },
    body: JSON.stringify({ revision: member.revision, contentType: 'image/png', base64: png.toString('base64') }) });
  expect(uploaded.status, await uploaded.clone().text()).toBe(200);

  // The portal's opt-in route isn't served yet, so the member's choice is stored directly.
  await db.forGym(gymId, tx => tx.update(members).set({ leaderboardPhoto: true }).where(eq(members.id, memberId)));
  const context = { gymId, actor: { kind: 'user' as const, userId: user.userId } };
  const settings = createLeaderboardSettingsService();
  await settings.update(context, { enabled: true, includeMinors: false, revision: (await settings.read(gymId)).revision });
  const links = createDisplayLinkService();
  const token = (await links.create(context, { revision: (await links.read(gymId)).revision })).link!.token;
  const read = (path: string) => app.request(env.PUBLIC_ORIGIN + path, { headers: { host: 'gym.example.test' } });

  // Without the runtime's configuration the board shows initials only.
  const board = await read(`/display/${token}/leaderboard`);
  expect(board.status).toBe(200);
  const path = (await board.text()).match(/\/display\/[A-Za-z0-9_-]+\/leaderboard\/photos\/[A-Za-z0-9_-]+/)?.[0];
  expect(path).toEqual(expect.any(String));
  const photo = await read(path!);
  expect(photo.status).toBe(200);
  expect(photo.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await photo.arrayBuffer()).equals(png)).toBe(true);
}, 40_000);
