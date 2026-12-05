// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createAccountService } from '../infra/auth/accounts.js';
import { authConfig } from '../infra/auth/config.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { clock } from './clock.js';
import { startRuntime, type Runtime } from './runtime.js';

// Every short transaction the app opens goes through one of these three, so counting their calls counts a request's
// transactions.
const opened = vi.hoisted(() => ({ transactions: 0 }));
vi.mock('@plaingym/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@plaingym/db')>();
  const counted = <F extends (...args: never[]) => unknown>(scope: F) =>
    ((...args: Parameters<F>) => { opened.transactions += 1; return scope(...args); }) as unknown as F;
  return { ...actual, forGym: counted(actual.forGym), forHousehold: counted(actual.forHousehold), forSystem: counted(actual.forSystem) };
});

const db = useTestDatabase(), factory = createFactories(db);
let runtime: Runtime | undefined, directory: string | undefined;
const startedIn = process.cwd();
afterAll(async () => {
  process.chdir(startedIn);
  await runtime?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('reads a signed-in person\'s language in no transaction of its own: a static file opens none, and a staff or portal call opens as many with a saved language as with a chosen one', async () => {
  vi.spyOn(PostgresJobs.prototype, 'start').mockReturnValue({ async stop() {} });
  directory = await mkdtemp(join(tmpdir(), 'plaingym-language-reads-'));
  await mkdir(join(directory, 'public', 'assets'), { recursive: true });
  await writeFile(join(directory, 'public', 'assets', 'app.js'), 'export {};\n');
  const env = { DATABASE_URL: db.appUrl, APP_ENCRYPTION_KEY: 'cd'.repeat(32),
    AUTH_SECRET: 'runtime-language-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on', TENANCY: 'single',
    PUBLIC_ORIGIN: 'https://gym.example.test', NODE_ENV: 'production', UPLOADS_DIR: join(directory, 'uploads') };
  const gymId = uuidv7();
  await factory('gyms', gymId, { language: 'en' });
  const accounts = createAccountService(authConfig(env), () => db.system.db);
  const coach = await accounts.createPasswordUser(gymId, 'coach@example.test', 'Coach', 'language-coach-password', clock);
  await factory('staffRoles', gymId, { userId: coach.userId, role: 'owner' });
  await factory('staffProfiles', gymId, { userId: coach.userId, language: 'pt-BR' });
  const household = await factory('households', gymId);
  const member = await factory('members', gymId, { householdId: household.id, language: 'pt-BR' });
  const payer = await accounts.createPasswordUser(gymId, 'payer@example.test', 'Payer', 'language-payer-password', clock);
  await factory('householdUsers', gymId, { householdId: household.id, userId: payer.userId, scope: 'payer', memberId: member.id });
  const token = randomBytes(32).toString('base64url');
  await factory('signedLinks', gymId, { householdId: household.id, tokenHash: createHash('sha256').update(token).digest('hex'),
    purpose: 'update_card', expiresAt: new Date(clock.now().getTime() + 86_400_000) });

  // The static files are served from the working directory's `public` folder, read when the app is made.
  process.chdir(directory);
  try { runtime = await startRuntime(env); } finally { process.chdir(startedIn); }
  const app = runtime.app;
  const headers = (cookie = '', extra: Record<string, string> = {}) => ({ host: 'gym.example.test', origin: env.PUBLIC_ORIGIN,
    'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...extra });
  const cookieOf = (response: Response) => response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  const signIn = async (email: string, password: string) => {
    const response = await app.request(env.PUBLIC_ORIGIN + '/api/auth/sign-in/email', { method: 'POST', headers: headers(),
      body: JSON.stringify({ email, password }) });
    expect(response.status, await response.clone().text()).toBe(200);
    return cookieOf(response);
  };
  const staff = await signIn('coach@example.test', 'language-coach-password');
  const portal = await signIn('payer@example.test', 'language-payer-password');
  const chosen = cookieOf(await app.request(env.PUBLIC_ORIGIN + '/api/auth/bootstrap?lang=en', { headers: headers() }));
  expect(chosen).toMatch(/lang=en/);

  /** The transactions one answered request opens, once the same request has run before it. */
  const transactions = async (path: string, cookie: string, extra: Record<string, string> = {}) => {
    const send = () => app.request(env.PUBLIC_ORIGIN + path, { headers: headers(cookie, extra) });
    await send();
    const before = opened.transactions, response = await send(), after = opened.transactions;
    expect(response.status, `${path}: ${await response.clone().text()}`).toBe(200);
    return { count: after - before, language: response.headers.get('content-language'), body: await response.text() };
  };
  const both = (...cookies: string[]) => cookies.filter(Boolean).join('; ');

  expect((await transactions('/assets/app.js', staff)).count, 'a static file').toBe(0);

  // A switcher choice in the cookie needs no one's saved language; without it the saved one decides the answer. For a
  // signed-in person either way opens the same transactions: their saved language came with the session's read of who
  // they are, so none is the language's alone.
  for (const [who, path, cookie, extra] of [
    ['staff', '/api/members', staff, {}],
    ['portal', '/api/portal/waivers/pending', portal, { 'X-Portal-Household': household.id }],
  ] as const) {
    const saved = await transactions(path, cookie, extra), switched = await transactions(path, both(cookie, chosen), extra);
    expect(saved.count, `${who}: transactions with a saved language`).toBe(switched.count);
  }
  // A signed link's answer is in its reader's language, which the link route reads once the bearer has resolved; the
  // visitor's own is never read for it (the visitor here isn't signed in).
  const link = { authorization: `Bearer ${token}` };
  expect((await transactions('/api/links/update-card', '', link)).count, 'signed link: the reader\'s language')
    .toBe((await transactions('/api/links/update-card', chosen, link)).count + 1);

  // Each signed-in person's saved language still decides their answer; a visitor gets the gym's.
  const language = async (cookie: string) => JSON.parse((await transactions('/api/auth/bootstrap', cookie)).body).data.language;
  expect(await language(staff)).toBe('pt-BR');
  expect(await language(portal)).toBe('pt-BR');
  expect(await language('')).toBe('en');
}, 90_000);
