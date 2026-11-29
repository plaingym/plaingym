// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { betterAuth } from 'better-auth';
import { magicLink } from 'better-auth/plugins';
import { APIError } from 'better-auth/api';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The test raises Drizzle's query error; it builds no SQL and names no table.
import { DrizzleQueryError } from 'drizzle-orm/errors';
import { setLogSink } from '../../core/log.js';
import { initializeDatabase, closeDatabase } from '@plaingym/db/client';
import { authAccount, authSession, authUser, authVerification, authRateLimit, staffRoles, auditEvents, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createHash } from 'node:crypto';
import { AppError, createTranslator, errorResponse, staffRoles as roleNames } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { runInTransaction } from '@plaingym/shared/transaction';
import { createAuthService, authEndpoints, loginSwitchPage } from './service.js';
import { authConfig } from './config.js';
import { createAccountService } from './accounts.js';
import { sessionMiddleware } from './middleware.js';
import { passwordAdapter } from './password.js';
import { authContract } from '../../core/registry-infra-contracts.js';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { authorize } from '../../areas/staff/auth.permissions.js';
import { assertCanResetPassword, resetStaffPassword } from '../../areas/staff/auth.reset.js';
import { createStaffAuthRoutes } from '../../areas/staff/auth.routes.js';
import { createAuthCommands } from '../../cli/auth.js';

const database = useTestDatabase();
const factory = createFactories(database);
const secret = 'auth-integration-test-secret-at-least-32-characters';
const config = authConfig({ AUTH_SECRET: secret, NODE_ENV: 'production', AUTH_PASSWORD_LOGIN: 'on' }, false);
const testClock = new TestClock('2026-10-22T16:00:00Z');
const password = 'original-password-123';
let ip = 1;
let initialHash: string;
beforeAll(async () => {
  await initializeDatabase(database.appUrl);
  vi.stubEnv('AUTH_SECRET', secret); vi.stubEnv('AUTH_PASSWORD_LOGIN', 'on'); vi.stubEnv('TENANCY', 'single');
  initialHash = await passwordAdapter.hash(password);
});
afterAll(async () => { await closeDatabase(); vi.unstubAllEnvs(); });

async function fixture(serviceConfig = config, scheme = 'https') {
  const gymId = uuidv7(), otherGymId = uuidv7();
  await factory('gyms', gymId); await factory('gyms', otherGymId);
  const user = await factory('authUser', gymId, { emailVerified: true });
  await factory('authAccount', gymId, { userId: user.id, accountId: user.id, password: initialHash });
  const origin = `${scheme}://${gymId}.example.test`, otherOrigin = `${scheme}://${otherGymId}.example.test`;
  const clientIp = `192.0.2.${ip++}`;
  const delivered: { email: string; url: string; gymId: string }[] = [];
  const service = createAuthService({ config: serviceConfig, database: () => database.system.db, sendMagicLink: async (data) => { delivered.push(data); } });
  const a = service.bind({ gymId, origin, clientIp }), b = service.bind({ gymId: otherGymId, origin: otherOrigin, clientIp });
  const request = (path: string, body?: unknown, cookie?: string, targetOrigin = origin) => new Request(new URL('/api/auth' + path, targetOrigin), {
    method: body === undefined ? 'GET' : 'POST', headers: { origin: targetOrigin, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const signIn = async (target = a, targetOrigin = origin) => target.handler(request('/sign-in/email', { email: user.email.toUpperCase(), password }, undefined, targetOrigin));
  return { gymId, otherGymId, user, origin, otherOrigin, delivered, service, a, b, request, signIn, clientIp };
}
function cookies(response: Response) { return response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; '); }

authContract('Postgres Better Auth', async () => {
  const f = await fixture();
  const a = await f.signIn(), b = await f.signIn(f.b, f.otherOrigin);
  expect(a.status).toBe(200); expect(b.status).toBe(200);
  return { auth: f.a, userId: f.user.id, authenticated: f.request('/get-session', undefined, cookies(a)), otherGym: f.request('/get-session', undefined, cookies(b)) };
});

describe('Better Auth HTTP containment', () => {
  it('uses the resolved HTTPS origin behind an HTTP proxy and keeps POST origin checks', async () => {
    const f = await fixture();
    const request = (origin: string, site = 'same-origin', host = new URL(f.origin).host) => new Request(`http://${host}/api/auth/sign-in/email`, {
      method: 'POST', headers: { origin, 'sec-fetch-site': site, 'content-type': 'application/json',
        host: 'untrusted.invalid', 'x-forwarded-proto': 'http', 'x-forwarded-host': 'untrusted.invalid' },
      body: JSON.stringify({ email: f.user.email, password }),
    });
    const response = await f.a.handler(request(f.origin));
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toContain('Secure');
    expect(await f.a.getSession(f.request('/get-session', undefined, cookies(response)))).toEqual({ userId: f.user.id });
    expect((await f.a.handler(request('https://foreign.invalid'))).status).toBe(403);
    expect((await f.a.handler(request(f.origin, 'cross-site'))).status).toBe(403);
    expect((await f.a.handler(request(f.origin, 'same-origin', 'internal.invalid'))).status).toBe(404);
  });
  it('signs in by lowercase email using UUIDs and secure host-only cookies', async () => {
    const f = await fixture(), response = await f.signIn();
    expect(response.status).toBe(200);
    const header = response.headers.get('set-cookie')!;
    expect(header).toContain('HttpOnly'); expect(header).toContain('Secure'); expect(header).toContain('SameSite=Lax'); expect(header).not.toMatch(/domain=/i);
    const payload = await response.json(); expect(payload).not.toHaveProperty('token');
    expect(await f.a.getSession(f.request('/get-session', undefined, cookies(response)))).toEqual({ userId: f.user.id });
    const [session] = await database.system.db.select().from(authSession).where(eq(authSession.userId, f.user.id));
    expect(session?.gymId).toBe(f.gymId); expect(session?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  it('rejects foreign sessions before any auth handler can revoke or read them', async () => {
    const f = await fixture(), login = await f.signIn(), cookie = cookies(login);
    expect(await f.b.getSession(f.request('/get-session', undefined, cookie, f.otherOrigin))).toBeNull();
    for (const [path, body] of [['/get-session', undefined], ['/sign-out', {}]] as const) expect((await f.b.handler(f.request(path, body, cookie, f.otherOrigin))).status).toBe(403);
    expect(await f.a.getSession(f.request('/get-session', undefined, cookie))).toEqual({ userId: f.user.id });
  });
  it('blocks every non-allowlisted endpoint in the installed library inventory', async () => {
    const f = await fixture();
    const raw = betterAuth({ secret, baseURL: f.origin, plugins: [magicLink({ sendMagicLink: async () => {} })] });
    let blocked = 0;
    for (const endpoint of Object.values(raw.api)) {
      const route = endpoint as unknown as { path?: string; options?: { method?: string | string[] } };
      if (!route.path) continue;
      const methods = [route.options?.method ?? 'GET'].flat();
      for (const method of methods) {
        const path = route.path.replace(':id', uuidv7()).replace(':provider', 'google');
        if (authEndpoints.some((key) => key === `${method} ${path}`)) continue;
        const response = await f.a.handler(new Request(new URL('/api/auth' + path, f.origin), { method, headers: { origin: f.origin, 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{}' }) }));
        expect(response.status, `${method} ${path}`).toBe(404); blocked++;
      }
    }
    expect(blocked).toBeGreaterThan(20);
    for (const path of ['/list-sessions', '/revoke-other-sessions', '/revoke-session', '/revoke-sessions', '/sign-up/email', '/request-password-reset', '/callback/google']) expect((await f.a.handler(f.request(path, {}))).status).toBe(404);
  });
  it('cannot use a valid A session on A to read or end B sessions', async () => {
    const f = await fixture(), a = await f.signIn(), b = await f.signIn(f.b, f.otherOrigin);
    for (const path of ['/list-sessions', '/revoke-other-sessions', '/revoke-sessions']) expect((await f.a.handler(f.request(path, {}, cookies(a)))).status).toBe(404);
    expect(await f.b.getSession(f.request('/get-session', undefined, cookies(b), f.otherOrigin))).toEqual({ userId: f.user.id });
  });
  it('pins callbacks to the canonical gym and stores only hashed gym-prefixed magic tokens', async () => {
    const f = await fixture();
    expect((await f.a.handler(f.request('/sign-in/magic-link', { email: f.user.email.toUpperCase(), callbackURL: f.otherOrigin, newUserCallbackURL: 'https://evil.test', errorCallbackURL: 'https://evil.test', gymId: f.otherGymId }))).status).toBe(200);
    const url = new URL(f.delivered[0]!.url), token = url.searchParams.get('token')!;
    expect(url.origin).toBe(f.origin); expect(token).toMatch(new RegExp('^' + f.gymId + '[.]'));
    expect(url.searchParams.get('callbackURL')).toBe(f.origin + '/admin');
    const rows = await database.system.db.select().from(authVerification);
    expect(rows.some((row) => row.identifier.includes(token) || row.value.includes(token))).toBe(false);
    expect((await f.b.handler(new Request(f.delivered[0]!.url.replace(f.origin, f.otherOrigin)))).status).toBe(403);
    url.searchParams.set('callbackURL', f.otherOrigin);
    const response = await f.a.handler(new Request(url));
    expect(response.status).toBe(302); expect(response.headers.get('location')).toBe(f.origin + '/admin');
    expect(await f.a.getSession(f.request('/get-session', undefined, cookies(response)))).toEqual({ userId: f.user.id });
    const replay = await f.a.handler(new Request(url));
    expect(replay.headers.get('location')).toContain('INVALID_TOKEN'); expect(cookies(replay)).toBe('');
  });
  it('isolates concurrent A/B issuances and redemption, with exactly one session per token', async () => {
    const f = await fixture();
    await Promise.all([f.a.handler(f.request('/sign-in/magic-link', { email: f.user.email })), f.b.handler(f.request('/sign-in/magic-link', { email: f.user.email }, undefined, f.otherOrigin))]);
    const linkA = f.delivered.find((value) => value.gymId === f.gymId)!.url;
    const linkB = f.delivered.find((value) => value.gymId === f.otherGymId)!.url;
    const wrong = await Promise.all([f.a.handler(new Request(linkB.replace(f.otherOrigin, f.origin))), f.b.handler(new Request(linkA.replace(f.origin, f.otherOrigin)))]);
    expect(wrong.map((res) => res.status)).toEqual([403, 403]);
    const responses = await Promise.all([f.a.handler(new Request(linkA)), f.a.handler(new Request(linkA)), f.b.handler(new Request(linkB)), f.b.handler(new Request(linkB))]);
    expect(responses.filter((res) => cookies(res)).length).toBe(2);
    const rows = await database.system.db.select().from(authSession).where(eq(authSession.userId, f.user.id));
    expect(rows.map((row) => row.gymId).sort()).toEqual([f.gymId, f.otherGymId].sort());
  });
  it('rejects an expired magic link without issuing a session', async () => {
    const f = await fixture();
    await f.a.handler(f.request('/sign-in/magic-link', { email: f.user.email }));
    await database.system.db.update(authVerification).set({ expiresAt: new Date('2000-01-01') });
    const response = await f.a.handler(new Request(f.delivered[0]!.url));
    expect(response.headers.get('location')).toContain('INVALID_TOKEN'); expect(cookies(response)).toBe('');
  });
  describe('a login link opened in a browser signed in as another login', () => {
    /** `f.user` signed in by password, and a second login whose links `link` asks for. */
    async function switching() {
      const f = await fixture(), other = await factory('authUser', f.gymId, { emailVerified: true });
      const cookie = cookies(await f.signIn());
      const link = async () => {
        expect((await f.a.handler(f.request('/sign-in/magic-link', { email: other.email }))).status).toBe(200);
        const url = f.delivered.at(-1)!.url;
        return { url, token: new URL(url).searchParams.get('token')! };
      };
      const open = (url: string, as = cookie) => f.a.handler(new Request(url, { headers: as ? { cookie: as } : {} }));
      const post = (body: BodyInit, extra: Record<string, string> = {}, as = cookie) => f.a.handler(new Request(new URL('/api/auth/magic-link/switch', f.origin), {
        method: 'POST', body, headers: { origin: f.origin, 'sec-fetch-site': 'same-origin', ...(as ? { cookie: as } : {}), ...extra } }));
      const form = (fields: Record<string, string>) => new URLSearchParams(fields);
      const row = async (token: string) => (await database.system.db.select().from(authVerification)
        .where(eq(authVerification.identifier, 'magic-link:' + createHash('sha256').update(token).digest('base64url'))))[0];
      const sessionOf = async (value: string) => (await f.a.getSession(f.request('/get-session', undefined, value)))?.userId;
      return { f, other, cookie, link, open, post, form, row, sessionOf };
    }
    it('shows a page naming both logins and keeps the session and the token, then switches once on confirmation', async () => {
      const { f, other, cookie, link, open, post, form, row, sessionOf } = await switching(), { url, token } = await link();
      const page = await open(url);
      expect(page.status).toBe(200);
      expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8'); expect(page.headers.get('cache-control')).toBe('no-store');
      expect(page.headers.get('referrer-policy')).toBe('strict-origin'); expect(page.headers.get('set-cookie')).toBeNull();
      expect(page.headers.get('content-security-policy')).toMatch(/^default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'(?:;|$)/);
      const html = await page.text();
      expect(html).toContain(f.user.email); expect(html).toContain(other.email);
      expect(html).toContain('action="/api/auth/magic-link/switch"'); expect(html).toContain(`name="token" value="${token}"`);
      expect(html).not.toContain('<script'); expect(html).not.toContain('callbackURL');
      expect(await sessionOf(cookie)).toBe(f.user.id);
      expect(await row(token)).toBeDefined();
      const switched = await post(form({ token }));
      expect(switched.status).toBe(302); expect(switched.headers.get('location')).toBe(f.origin + '/admin');
      expect(switched.headers.get('cache-control')).toBe('no-store');
      expect(cookies(switched)).not.toBe('');
      expect(await sessionOf(cookies(switched))).toBe(other.id);
      expect(await row(token)).toBeUndefined();
      const again = await post(form({ token }));
      expect(again.status).toBe(302); expect(again.headers.get('location')).toContain(f.origin + '/login'); expect(again.headers.get('location')).toContain('error=INVALID_TOKEN');
      expect(cookies(again)).toBe('');
    });
    it('treats an expired link as now on both the page and the switch', async () => {
      const { f, link, open, post, form } = await switching(), { url, token } = await link();
      await database.system.db.update(authVerification).set({ expiresAt: new Date('2000-01-01') })
        .where(eq(authVerification.identifier, 'magic-link:' + createHash('sha256').update(token).digest('base64url')));
      for (const response of [await open(url), await post(form({ token }))]) {
        expect(response.status).toBe(302); expect(response.headers.get('location')).toContain(f.origin + '/login');
        expect(response.headers.get('location')).toContain('INVALID_TOKEN'); expect(cookies(response)).toBe('');
      }
    });
    it('refuses a cross-origin, other-gym or malformed switch and leaves the token usable', async () => {
      const { f, other, link, post, form, open, sessionOf } = await switching(), { url, token } = await link();
      for (const refused of [await post(form({ token }), { origin: 'https://evil.example' }), await post(form({ token }), { 'sec-fetch-site': 'cross-site' }),
        await post(form({ token: `${f.otherGymId}.${token.split('.')[1]}` })), await post(form({ callbackURL: f.origin + '/admin' }))]) {
        expect(refused.status).toBe(303); expect(refused.headers.get('location')).toBe(f.origin + '/login?error=switch_refused');
        expect(refused.headers.get('cache-control')).toBe('no-store'); expect(refused.headers.get('set-cookie')).toBeNull();
        expect(await refused.text()).toBe('');
      }
      const json = await post(JSON.stringify({ token }), { 'content-type': 'application/json' });
      expect(json.status).toBe(400); expect(await json.json()).toEqual({ error: 'invalid_request' });
      const signedIn = await open(url, '');
      expect(signedIn.status).toBe(302); expect(await sessionOf(cookies(signedIn))).toBe(other.id);
    });
    it('signs in as now with no session or the link\'s own session', async () => {
      const { other, link, open, sessionOf } = await switching();
      const first = await open((await link()).url, '');
      expect(first.status).toBe(302); expect(await sessionOf(cookies(first))).toBe(other.id);
      const own = await open((await link()).url, cookies(first));
      expect(own.status).toBe(302); expect(cookies(own)).not.toBe(''); expect(await sessionOf(cookies(own))).toBe(other.id);
    });
    it('ignores a caller\'s own switch header', async () => {
      const { f, other, link, sessionOf } = await switching(), header = { 'x-plaingym-login-switch': 'any-value' };
      const first = await f.a.handler(new Request((await link()).url, { headers: header }));
      expect(first.status).toBe(302); expect(await sessionOf(cookies(first))).toBe(other.id);
      const own = await f.a.handler(new Request((await link()).url, { headers: { ...header, cookie: cookies(first) } }));
      expect(own.status).toBe(302); expect(cookies(own)).not.toBe(''); expect(await sessionOf(cookies(own))).toBe(other.id);
    });
    it('counts the page against the address limit on verification and says when to retry', async () => {
      const { f, cookie, link, open, row, sessionOf } = await switching(), { url, token } = await link();
      for (let i = 0; i < 20; i++) {
        const page = await open(url);
        expect(page.status).toBe(200); expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8');
      }
      const refused = await open(url);
      expect(refused.status).toBe(429); expect(cookies(refused)).toBe('');
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(refused.headers.get('retry-after')).toBe(refused.headers.get('x-retry-after'));
      expect(await row(token)).toBeDefined(); expect(await sessionOf(cookie)).toBe(f.user.id);
    });
    it('refuses the page once other verifications used up the address limit', async () => {
      const { f, link, open } = await switching(), { url } = await link();
      const invalid = new URL('/api/auth/magic-link/verify', f.origin);
      invalid.searchParams.set('token', `${f.gymId}.invalid`);
      for (let i = 0; i < 20; i++) expect((await f.a.handler(new Request(invalid))).status).toBe(302);
      expect((await open(url)).status).toBe(429);
    });
    it('carries a valid portal claim callback through the page, and only that one', async () => {
      const { f, other, link, open, post, form } = await switching(), code = 'a'.repeat(16) + '.' + 'b'.repeat(43), claim = `${f.origin}/portal/claim?claim=${code}`;
      await f.a.sendLoginLink(other.email, code);
      const url = f.delivered.at(-1)!.url, token = new URL(url).searchParams.get('token')!;
      const html = await (await open(url)).text();
      expect(html).toContain(`name="callbackURL" value="${claim}"`);
      const switched = await post(form({ token, callbackURL: claim }));
      expect(switched.status).toBe(302); expect(switched.headers.get('location')).toBe(claim);
      for (const callbackURL of [`https://evil.example/portal/claim?claim=${code}`, `${f.origin}/admin/members?claim=${code}`]) {
        const response = await post(form({ token: (await link()).token, callbackURL }));
        expect(response.status).toBe(302); expect(response.headers.get('location')).toBe(f.origin + '/admin');
      }
    });
    it('counts a switch against the address limit on verification and sends the form to the login page with when to retry', async () => {
      const { f, cookie, link, post, form, row, sessionOf } = await switching(), { token } = await link();
      const invalid = new URL('/api/auth/magic-link/verify', f.origin);
      invalid.searchParams.set('token', `${f.gymId}.invalid`);
      for (let i = 0; i < 20; i++) expect((await f.a.handler(new Request(invalid))).status).toBe(302);
      const refused = await post(form({ token }));
      expect(refused.status).toBe(303); expect(refused.headers.get('location')).toBe(f.origin + '/login?error=rate_limited');
      expect(refused.headers.get('cache-control')).toBe('no-store'); expect(refused.headers.get('set-cookie')).toBeNull();
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(await refused.text()).toBe('');
      const multipart = new FormData(); multipart.set('token', token);
      const fromMultipart = await post(multipart);
      expect(fromMultipart.status).toBe(303); expect(fromMultipart.headers.get('location')).toBe(f.origin + '/login?error=rate_limited');
      expect(await row(token)).toBeDefined(); expect(await sessionOf(cookie)).toBe(f.user.id);
      // A JSON body is answered as before: it never reaches the verify.
      const json = await post(JSON.stringify({ token }), { 'content-type': 'application/json' });
      expect(json.status).toBe(400); expect(await json.json()).toEqual({ error: 'invalid_request' });
    });
    it('sends the form to the login page for any other error of the verify, by whether it spent the token', async () => {
      const { f, cookie, link, post, form, row, sessionOf } = await switching();
      // The verify the switch forwards spends the token in a transaction: an error thrown when it opens that transaction
      // comes before the spend, one thrown once the transaction that removed the token's row committed comes after it.
      const failingVerify = async (error: unknown, spent: boolean, token: string, request: () => Promise<Response>) => {
        const db = database.system.db, original = db.transaction.bind(db);
        const transaction = vi.spyOn(db, 'transaction').mockImplementation((async (...args: Parameters<typeof db.transaction>) => {
          if (!spent) throw error;
          const result = await original(...args);
          if (!(await row(token))) throw error;
          return result;
        }) as typeof db.transaction);
        try { return await request(); } finally { transaction.mockRestore(); }
      };
      const previous = setLogSink(() => undefined);
      try {
        for (const error of [new APIError('FORBIDDEN', { message: 'Refused' }), new Error('database down')]) {
          for (const [spent, code] of [[false, 'switch_refused'], [true, 'failed_to_create_session']] as const) {
            const { token } = await link();
            const answer = await failingVerify(error, spent, token, () => post(form({ token })));
            expect(answer.status).toBe(303); expect(answer.headers.get('location')).toBe(`${f.origin}/login?error=${code}`);
            expect(answer.headers.get('cache-control')).toBe('no-store'); expect(answer.headers.get('set-cookie')).toBeNull();
            expect(await answer.text()).toBe('');
            expect(await sessionOf(cookie)).toBe(f.user.id);
            expect(Boolean(await row(token))).toBe(!spent);
          }
        }
        // A body that parses as a form without naming a form type (the last of its listed types) isn't the page's
        // form, so it keeps the verify's own answer.
        const { token } = await link();
        const raw = await failingVerify(new Error('database down'), false, token, () => post(form({ token }), { 'content-type': 'application/json, application/x-www-form-urlencoded' }));
        expect(raw.status).toBe(500); expect(raw.headers.get('location')).toBeNull();
        expect(await sessionOf(cookie)).toBe(f.user.id);
      } finally { setLogSink(previous); }
    });
    it('escapes the addresses it names', () => {
      const html = loginSwitchPage(createTranslator(locales.en ?? {}), { current: 'a<b>@example.test', next: 'c"d@example.test', token: 'x', callbackURL: null }).toString();
      expect(html).toContain('a&lt;b&gt;@example.test'); expect(html).not.toContain('<b>');
      expect(html).toContain('c&quot;d@example.test');
    });
  });
  it('answers an unknown address as it answers a wrong password, and a magic-link request alike either way', async () => {
    const f = await fixture(), stranger = `stranger-${uuidv7()}@example.test`;
    const answer = async (response: Response) => ({ status: response.status, body: await response.text(), cookie: cookies(response) });
    const wrong = await answer(await f.a.handler(f.request('/sign-in/email', { email: f.user.email, password: 'not-the-password-123' })));
    const unknown = await answer(await f.a.handler(f.request('/sign-in/email', { email: stranger, password: 'not-the-password-123' })));
    expect(wrong.status).toBe(401); expect(wrong.cookie).toBe('');
    expect(unknown).toEqual(wrong);
    const known = await answer(await f.a.handler(f.request('/sign-in/magic-link', { email: f.user.email })));
    const missing = await answer(await f.a.handler(f.request('/sign-in/magic-link', { email: stranger })));
    expect(known.status).toBe(200); expect(missing).toEqual(known);
    // Both addresses get a link (one an account can't use), so neither the answer nor its timing tells them apart.
    expect(f.delivered.map((value) => value.email)).toEqual([f.user.email.toLowerCase(), stranger]);
  });
  it('enforces origin and password/magic availability, never trusting forwarded origin or IP', async () => {
    const f = await fixture();
    const request = f.request('/sign-in/email', { email: f.user.email, password });
    request.headers.set('origin', 'https://evil.test'); request.headers.set('x-forwarded-host', new URL(f.origin).host);
    expect((await f.a.handler(request)).status).toBe(403);
    const missingOrigin = f.request('/sign-out', {}); missingOrigin.headers.delete('origin'); expect((await f.a.handler(missingOrigin)).status).toBe(403);
    const noPassword = createAuthService({ config: { ...config, passwordEnabled: false }, database: () => database.system.db }).bind({ gymId: f.gymId, origin: f.origin, clientIp: f.clientIp });
    expect((await noPassword.handler(f.request('/sign-in/email', { email: f.user.email, password }))).status).toBe(404);
    expect((await noPassword.handler(f.request('/sign-in/magic-link', { email: f.user.email }))).status).toBe(404);
    expect(() => f.service.bind({ gymId: f.gymId, origin: 'https://evil.test/path', clientIp: f.clientIp })).toThrow('canonical');
  });
  it('decides password and magic-link login per gym under AUTH_PASSWORD_LOGIN=auto', async () => {
    const f = await fixture();
    const auto = authConfig({ AUTH_SECRET: secret, NODE_ENV: 'production', AUTH_PASSWORD_LOGIN: 'auto' }, false);
    const service = createAuthService({ config: auto, database: () => database.system.db, sendMagicLink: async (data) => { f.delivered.push(data); } });
    const withEmail = service.bind({ gymId: f.gymId, origin: f.origin, clientIp: f.clientIp, smtpConfigured: true });
    expect((await withEmail.handler(f.request('/sign-in/email', { email: f.user.email, password }))).status).toBe(404);
    expect((await withEmail.handler(f.request('/sign-in/magic-link', { email: f.user.email }))).status).toBe(200);
    expect(f.delivered.at(-1)).toMatchObject({ email: f.user.email.toLowerCase(), gymId: f.gymId });
    const withoutEmail = service.bind({ gymId: f.gymId, origin: f.origin, clientIp: `198.51.100.${ip++}`, smtpConfigured: false });
    expect((await withoutEmail.handler(f.request('/sign-in/magic-link', { email: f.user.email }))).status).toBe(404);
    expect((await withoutEmail.handler(f.request('/sign-in/email', { email: f.user.email, password }))).status).toBe(200);
    const off = createAuthService({ config: authConfig({ AUTH_SECRET: secret, NODE_ENV: 'production', AUTH_PASSWORD_LOGIN: 'off' }, false),
      database: () => database.system.db }).bind({ gymId: f.gymId, origin: f.origin, clientIp: f.clientIp, smtpConfigured: false });
    expect((await off.handler(f.request('/sign-in/email', { email: f.user.email, password }))).status).toBe(404);
  });
  it('persists IP+path limits across instances and cannot bypass them with spoofed headers', async () => {
    const f = await fixture();
    const make = () => createAuthService({ config, database: () => database.system.db, rateLimit: { window: 60, max: 2 } }).bind({ gymId: f.gymId, origin: f.origin, clientIp: f.clientIp });
    for (let i = 0; i < 2; i++) {
      const request = f.request('/sign-in/email', { email: f.user.email, password });
      request.headers.set('x-forwarded-for', `198.51.100.${i}`); request.headers.set('x-plaingym-client-ip', `198.51.100.${i}`);
      expect((await make().handler(request)).status).toBe(200);
    }
    expect((await make().handler(f.request('/sign-in/email', { email: f.user.email, password }))).status).toBe(429);
    const limits = await database.system.db.select().from(authRateLimit);
    expect(limits.some((row) => row.key.includes(f.clientIp) && row.key.includes('/sign-in/email'))).toBe(true);
  });
  it('sends a query error the library logs to the application log, without its address, and nothing to the console', async () => {
    const f = await fixture();
    const signedIn = await f.signIn(); expect(signedIn.status).toBe(200);
    const query = 'select "id" from "auth_session" where "token" = $1';
    const lines: string[] = [], previous = setLogSink((line) => { lines.push(line); });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // The session lookup fails as a Drizzle query does, with its bound parameters in the message.
    const select = vi.spyOn(database.system.db, 'select').mockImplementation(() => { throw new DrizzleQueryError(query, [f.user.email]); });
    try {
      await expect(f.a.handler(f.request('/get-session', undefined, cookies(signedIn)))).rejects.toThrow();
      expect(consoleError).not.toHaveBeenCalled();
      expect(consoleWarn).not.toHaveBeenCalled();
      const logged = lines.filter((line) => line.includes('"auth.library_error"'));
      expect(logged).toHaveLength(1);
      expect(JSON.parse(logged[0]!)).toMatchObject({ level: 'error', message: 'INTERNAL_SERVER_ERROR', error: { query } });
      expect(lines.join('\n').toLowerCase()).not.toContain(f.user.email.toLowerCase());
    } finally { select.mockRestore(); consoleError.mockRestore(); consoleWarn.mockRestore(); setLogSink(previous); }
  });
  it('logs a routed endpoint\'s query error without its address and answers 500, with nothing on the console', async () => {
    const f = await fixture();
    // An API error still answers as itself: a wrong password is the usual 401.
    expect((await f.a.handler(f.request('/sign-in/email', { email: f.user.email, password: 'not-the-password-1' }))).status).toBe(401);
    const query = 'select "id" from "auth_user" where "email" = $1';
    const lines: string[] = [], previous = setLogSink((line) => { lines.push(line); });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // The sign-in's user lookup fails as a Drizzle query does, with the submitted address among its bound parameters.
    // Only reads of `auth_user` fail: the rate limits read before the router and must still work.
    const db = database.system.db, original = db.select.bind(db);
    const select = vi.spyOn(db, 'select').mockImplementation(((...args: Parameters<typeof original>) => {
      const builder = original(...args), from = builder.from.bind(builder);
      return Object.assign(builder, { from: (table: Parameters<typeof from>[0]) => {
        if (table === authUser) throw new DrizzleQueryError(query, [f.user.email]);
        return from(table);
      } });
    }) as typeof db.select);
    try {
      const answer = await f.a.handler(f.request('/sign-in/email', { email: f.user.email, password }));
      expect(answer.status).toBe(500);
      expect(await answer.text()).toBe('');
      expect(consoleError).not.toHaveBeenCalled();
      const logged = lines.filter((line) => line.includes('"auth.handler_error"'));
      expect(logged).toHaveLength(1);
      expect(JSON.parse(logged[0]!)).toMatchObject({ level: 'error', path: '/api/auth/sign-in/email', error: { query } });
      expect(lines.join('\n').toLowerCase()).not.toContain(f.user.email.toLowerCase());
    } finally { select.mockRestore(); consoleError.mockRestore(); setLogSink(previous); }
  });
  it('rejects auth calls inside a transaction', async () => {
    const f = await fixture();
    await expect(runInTransaction(() => f.a.getSession(f.request('/get-session')))).rejects.toThrow();
    await expect(runInTransaction(() => f.a.handler(f.request('/get-session')))).rejects.toThrow();
  });
});

describe('cookie names', () => {
  const multi = authConfig({ AUTH_SECRET: secret, NODE_ENV: 'production', TENANCY: 'multi', AUTH_PASSWORD_LOGIN: 'off' }, true);
  /** Every cookie is `__Host-better-auth.*`, `Secure`, `Path=/` and without a `Domain`. */
  function expectHostCookies(response: Response) {
    const issued = response.headers.getSetCookie();
    expect(issued.length).toBeGreaterThan(0);
    for (const cookie of issued) {
      const name = cookie.slice(0, cookie.indexOf('='));
      expect(cookie).not.toMatch(/domain=/i);
      expect(cookie).toMatch(/;\s*Secure(?:;|$)/i); expect(cookie).toMatch(/;\s*Path=\/(?:;|$)/i);
      expect(name).toMatch(/^__Host-better-auth\.[a-z_]+$/);
    }
  }
  const sessionValue = (response: Response) => /__Host-better-auth\.session_token=([^;]+)/.exec(cookies(response))?.[1];
  async function magicLinkSession(f: Awaited<ReturnType<typeof fixture>>) {
    expect((await f.a.handler(f.request('/sign-in/magic-link', { email: f.user.email }))).status).toBe(200);
    const verified = await f.a.handler(new Request(f.delivered.at(-1)!.url));
    expect(verified.status).toBe(302);
    return verified;
  }

  it('names every cookie of a password sign-in, a magic-link sign-in and a sign-out __Host- over HTTPS', async () => {
    const single = await fixture(), signedIn = await single.signIn();
    expect(signedIn.status).toBe(200); expectHostCookies(signedIn);
    const signedOut = await single.a.handler(single.request('/sign-out', {}, cookies(signedIn)));
    expect(signedOut.status).toBe(200);
    expectHostCookies(signedOut);
    expect(signedOut.headers.getSetCookie().some((cookie) => cookie.startsWith('__Host-better-auth.session_token=;'))).toBe(true);
    const f = await fixture(multi), verified = await magicLinkSession(f);
    expectHostCookies(verified);
    expect(await f.a.getSession(f.request('/get-session', undefined, cookies(verified)))).toEqual({ userId: f.user.id });
    const out = await f.a.handler(f.request('/sign-out', {}, cookies(verified)));
    expect(out.status).toBe(200); expectHostCookies(out);
    expect(out.headers.getSetCookie().some((cookie) => cookie.startsWith('__Host-better-auth.session_token=;'))).toBe(true);
  });
  it('reads no session from a cookie under its name from before the prefix alone in single mode', async () => {
    const f = await fixture(), value = sessionValue(await f.signIn())!;
    expect(await f.a.getSession(f.request('/get-session', undefined, `__Host-better-auth.session_token=${value}`))).toEqual({ userId: f.user.id });
    // A valid session under the name used before the `__Host-` prefix, or unprefixed: another host under the parent domain could set either.
    for (const name of ['__Secure-better-auth.session_token', 'better-auth.session_token']) {
      const old = `${name}=${value}`;
      expect(await f.a.getSession(f.request('/get-session', undefined, old)), name).toBeNull();
      expect(await f.a.checkedSession(f.request('/get-session', undefined, old)), name).toBeNull();
    }
  });
  it('reads no old or unprefixed session cookie in multi mode', async () => {
    const f = await fixture(multi), value = sessionValue(await magicLinkSession(f))!;
    expect(await f.a.getSession(f.request('/get-session', undefined, `__Host-better-auth.session_token=${value}`))).toEqual({ userId: f.user.id });
    for (const name of ['__Secure-better-auth.session_token', 'better-auth.session_token']) {
      const planted = f.request('/get-session', undefined, `${name}=${value}`);
      expect(await f.a.getSession(planted), name).toBeNull();
      expect(await f.a.checkedSession(f.request('/get-session', undefined, `${name}=${value}`)), name).toBeNull();
    }
  });
  it('keeps plain better-auth names without Secure in development over HTTP', async () => {
    const development = authConfig({ AUTH_SECRET: secret, AUTH_PASSWORD_LOGIN: 'on' }, false);
    const f = await fixture(development, 'http'), signedIn = await f.signIn();
    expect(signedIn.status).toBe(200);
    const issued = signedIn.headers.getSetCookie();
    expect(issued.length).toBeGreaterThan(0);
    for (const cookie of issued) { expect(cookie).toMatch(/^better-auth\.[a-z_]+=/); expect(cookie).not.toMatch(/;\s*Secure/i); }
    expect(await f.a.getSession(f.request('/get-session', undefined, cookies(signedIn)))).toEqual({ userId: f.user.id });
    const out = await f.a.handler(f.request('/sign-out', {}, cookies(signedIn)));
    expect(out.headers.getSetCookie().every((cookie) => cookie.startsWith('better-auth.'))).toBe(true);
  });
});

function routeApp(f: Awaited<ReturnType<typeof fixture>>) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.onError((error, context) => context.json(errorResponse(error, 'test'), error instanceof AppError ? error.status : 500));
  app.use('*', async (context, next) => {
    const other = new URL(context.req.url).origin === f.otherOrigin;
    context.set('context', { requestId: 'test', gym: { gymId: other ? f.otherGymId : f.gymId, timezone: 'UTC', enabledModules: new Set() }, principal: { kind: 'anonymous' }, clock: testClock });
    await next();
  });
  app.use('*', sessionMiddleware({ auth: f.service, resolve: (context) => ({ gymId: context.get('context').gym.gymId, origin: new URL(context.req.url).origin === f.otherOrigin ? f.otherOrigin : f.origin, clientIp: f.clientIp }) }));
  for (const route of createStaffAuthRoutes({ config, accounts: createAccountService(config, () => database.system.db), smtpConfigured: async () => false })) route.mount(app, authorize);
  app.get('/me', authorize({ kind: 'staff', capability: 'members.read' }), (context) => context.json(context.get('context').principal));
  return app;
}
describe('session middleware and atomic protected-account resets', () => {
  it('lets the registered bootstrap route run after session resolution and isolates its projection', async () => {
    const f = await fixture();
    await factory('staffRoles', f.gymId, { userId: f.user.id, role: 'coach' });
    await factory('staffRoles', f.otherGymId, { userId: f.user.id, role: 'owner' });
    await factory('householdUsers', f.gymId, { userId: f.user.id });
    const app = routeApp(f), cookie = cookies(await f.signIn());
    const response = await app.request(f.origin + '/api/auth/bootstrap', { headers: { cookie } });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ data: { gym: { id: f.gymId, name: 'Test Gym' }, session: { userId: f.user.id, roles: ['coach'], member: true }, login: { password: true, magicLink: false } } });
    const anonymous = await app.request(f.otherOrigin + '/api/auth/bootstrap');
    expect(await anonymous.json()).toMatchObject({ data: { gym: { id: f.otherGymId }, session: null } });
    expect((await app.request(f.otherOrigin + '/api/auth/bootstrap', { headers: { cookie } })).status).toBe(403);
  });
  describe('bootstrap display name', () => {
    const displayName = async (app: ReturnType<typeof routeApp>, origin: string, response: Response) =>
      (await (await app.request(origin + '/api/auth/bootstrap', { headers: { cookie: cookies(response) } })).json()).data.session.displayName;
    it('names a login in two gyms by each gym\'s own staff profile', async () => {
      const f = await fixture();
      await factory('staffRoles', f.gymId, { userId: f.user.id, role: 'coach' });
      await factory('staffProfiles', f.gymId, { userId: f.user.id, displayName: 'Coach Alpha' });
      await factory('staffRoles', f.otherGymId, { userId: f.user.id, role: 'owner' });
      await factory('staffProfiles', f.otherGymId, { userId: f.user.id, displayName: 'Owner Beta' });
      const app = routeApp(f);
      expect(await displayName(app, f.origin, await f.signIn())).toBe('Coach Alpha');
      expect(await displayName(app, f.otherOrigin, await f.signIn(f.b, f.otherOrigin))).toBe('Owner Beta');
    });
    it('uses the linked member\'s name, else the login\'s own name, and never another gym\'s profile', async () => {
      const f = await fixture();
      // Gym B knows the login by a staff profile; gym A only by the member it is linked to.
      await factory('staffRoles', f.otherGymId, { userId: f.user.id, role: 'owner' });
      await factory('staffProfiles', f.otherGymId, { userId: f.user.id, displayName: 'Owner Beta' });
      await factory('staffRoles', f.gymId, { userId: f.user.id, role: 'front_desk' });
      const app = routeApp(f), firstSession = await f.signIn();
      expect(await displayName(app, f.origin, firstSession)).toBe(f.user.name);
      const household = await factory('households', f.gymId);
      const member = await factory('members', f.gymId, { householdId: household.id, firstName: 'Mia', lastName: 'Member' });
      await factory('householdUsers', f.gymId, { userId: f.user.id, householdId: household.id, memberId: member.id, scope: 'member' });
      expect(await displayName(app, f.origin, firstSession)).toBe('Mia Member');
      expect(await displayName(app, f.otherOrigin, await f.signIn(f.b, f.otherOrigin))).toBe('Owner Beta');
    });
    it('falls back to the login\'s own name when the linked member was erased', async () => {
      const f = await fixture();
      await factory('staffRoles', f.gymId, { userId: f.user.id, role: 'front_desk' });
      const household = await factory('households', f.gymId);
      const erased = await factory('members', f.gymId, { householdId: household.id, firstName: 'Anonymized', lastName: 'Member', anonymizedAt: testClock.now() });
      await factory('householdUsers', f.gymId, { userId: f.user.id, householdId: household.id, memberId: erased.id, scope: 'member' });
      expect(await displayName(routeApp(f), f.origin, await f.signIn())).toBe(f.user.name);
    });
  });
  it('sets staff roles from the resolved gym and rejects foreign cookies before handlers', async () => {
    const f = await fixture();
    await factory('staffRoles', f.gymId, { userId: f.user.id, role: 'owner' });
    const cookie = cookies(await f.signIn()), app = routeApp(f);
    const response = await app.request(f.origin + '/me', { headers: { cookie } });
    expect(response.status).toBe(200); expect(await response.json()).toMatchObject({ userId: f.user.id, roles: ['owner'] });
    expect((await app.request(f.otherOrigin + '/me', { headers: { cookie } })).status).toBe(403);
    expect((await app.request(f.origin + '/me')).status).toBe(401);
  });
  it('rejects missing or mismatched trusted gym context', async () => {
    const f = await fixture();
    const app = new OpenAPIHono<RequestEnvironment>();
    app.onError((error, context) => context.json({ error: error.message }, error instanceof AppError ? error.status : 500));
    app.use('*', sessionMiddleware({ auth: f.service, resolve: () => ({ gymId: f.gymId, origin: f.origin, clientIp: f.clientIp }) }));
    app.get('/', (context) => context.text('never'));
    expect((await app.request('/')).status).toBe(404);
  });
  it('reloads every resetter/target role pairing, including a member who is also staff', async () => {
    const f = await fixture();
    for (const actorRole of roleNames) {
      const actor = await factory('authUser', f.gymId);
      await factory('staffRoles', f.gymId, { userId: actor.id, role: actorRole });
      for (const targetRole of [...roleNames, null]) {
        const target = await factory('authUser', f.gymId);
        if (targetRole) await factory('staffRoles', f.gymId, { userId: target.id, role: targetRole });
        await factory('householdUsers', f.gymId, { userId: target.id });
        const allowed = actorRole === 'owner' && targetRole !== 'owner' || actorRole === 'admin' && targetRole !== 'owner' && targetRole !== 'admin' || actorRole === 'front_desk' && targetRole === null;
        const check = database.forGym(f.gymId, (tx) => assertCanResetPassword(tx, { gymId: f.gymId, actorUserId: actor.id, targetUserId: target.id }));
        if (allowed) await expect(check).resolves.toBeUndefined(); else await expect(check).rejects.toMatchObject({ code: 'forbidden' });
      }
    }
  });
  it('resets a lower-role password, ends this gym sessions, and audits without secret data', async () => {
    const f = await fixture(), actor = await factory('authUser', f.gymId);
    await factory('staffRoles', f.gymId, { userId: actor.id, role: 'admin' });
    await factory('staffRoles', f.gymId, { userId: f.user.id, role: 'coach' });
    const a = await f.signIn(), b = await f.signIn(f.b, f.otherOrigin);
    await resetStaffPassword({ gymId: f.gymId, actorUserId: actor.id, targetUserId: f.user.id, newPassword: 'replacement-password', clock: testClock }, createAccountService(config, () => database.system.db));
    expect(await f.a.getSession(f.request('/get-session', undefined, cookies(a)))).toBeNull();
    expect(await f.b.getSession(f.request('/get-session', undefined, cookies(b), f.otherOrigin))).toEqual({ userId: f.user.id });
    expect((await f.signIn()).status).toBe(401);
    expect((await f.a.handler(f.request('/sign-in/email', { email: f.user.email, password: 'replacement-password' }))).status).toBe(200);
    const audits = await database.forGym(f.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.targetId, f.user.id)));
    expect(audits).toHaveLength(1); expect(audits[0]).toMatchObject({ action: 'auth.password_reset', occurredAt: testClock.now(), actorUserId: actor.id });
    expect(JSON.stringify(audits)).not.toMatch(/replacement-password|argon2id/);
  });
  it('rolls back password, sessions, and audit when authorization fails', async () => {
    const f = await fixture(), actor = await factory('authUser', f.gymId);
    await factory('staffRoles', f.gymId, { userId: actor.id, role: 'admin' });
    await factory('staffRoles', f.gymId, { userId: f.user.id, role: 'owner' });
    const cookie = cookies(await f.signIn());
    await expect(resetStaffPassword({ gymId: f.gymId, actorUserId: actor.id, targetUserId: f.user.id, newPassword: 'replacement-password', clock: testClock }, createAccountService(config, () => database.system.db))).rejects.toMatchObject({ code: 'forbidden' });
    expect(await f.a.getSession(f.request('/get-session', undefined, cookie))).toEqual({ userId: f.user.id });
    const [account] = await database.system.db.select().from(authAccount).where(eq(authAccount.userId, f.user.id)); expect(account?.password).toBe(initialHash);
  });
  it('requires allow/deny route permission, and returns 404 for a foreign target', async () => {
    const f = await fixture();
    await factory('staffRoles', f.gymId, { userId: f.user.id, role: 'admin' });
    const target = await factory('authUser', f.otherGymId); await factory('staffRoles', f.otherGymId, { userId: target.id, role: 'coach' });
    const cookie = cookies(await f.signIn()), app = routeApp(f);
    const request = (targetId: string, authCookie?: string) => app.request(f.origin + `/api/staff/users/${targetId}/reset-password`, { method: 'POST', headers: { 'content-type': 'application/json', ...(authCookie ? { cookie: authCookie } : {}) }, body: JSON.stringify({ newPassword: 'replacement-password' }) });
    expect((await request(target.id, cookie)).status).toBe(404);
    expect((await request(target.id)).status).toBe(401);
    await database.forGym(f.gymId, (tx) => tx.update(staffRoles).set({ role: 'coach' }).where(eq(staffRoles.userId, f.user.id)));
    expect((await request(target.id, cookie)).status).toBe(403);
    const local = await factory('authUser', f.gymId); await factory('staffRoles', f.gymId, { userId: local.id, role: 'front_desk' });
    await database.forGym(f.gymId, (tx) => tx.update(staffRoles).set({ role: 'admin' }).where(eq(staffRoles.userId, f.user.id)));
    expect((await request(local.id, cookie)).status).toBe(200);
  });
  it('refuses resets in multi mode and resets only a current owner through the CLI', async () => {
    const f = await fixture(); await factory('staffRoles', f.gymId, { userId: f.user.id, role: 'owner' });
    const cookie = cookies(await f.signIn());
    const accounts = createAccountService(config, () => database.system.db);
    const errors: string[] = [], messages: string[] = [];
    for (let i = 0; i < 10; i++) {
      expect((await f.a.handler(f.request('/sign-in/email', { email: f.user.email, password: 'wrong-password-123' }))).status).toBe(401);
      expect((await f.a.handler(f.request('/sign-in/magic-link', { email: f.user.email }))).status).toBe(200);
    }
    expect((await f.signIn()).status).toBe(429);
    expect((await f.a.handler(f.request('/sign-in/magic-link', { email: f.user.email }))).status).toBe(429);
    const commands = createAuthCommands(() => ({ accounts, resolveGymId: async () => f.gymId, readPassword: async () => 'owner-new-password' }));
    expect(await commands[0]!.run(['reset-password', f.user.email.toUpperCase()], { stdout: (message) => messages.push(message), stderr: (message) => errors.push(message) })).toBe(0);
    expect(errors).toEqual([]); expect(messages.join(' ')).not.toContain('owner-new-password');
    expect(await f.a.getSession(f.request('/get-session', undefined, cookie))).toBeNull();
    expect((await f.a.handler(f.request('/sign-in/email', { email: f.user.email, password: 'owner-new-password' }))).status).toBe(200);
    expect((await f.a.handler(f.request('/sign-in/magic-link', { email: f.user.email }))).status).toBe(200);
    const disabled = createAccountService({ ...config, tenancy: 'multi', passwordEnabled: false }, () => database.system.db);
    await expect(disabled.resetPassword({ gymId: f.gymId, userId: f.user.id, newPassword: 'new-password-123', clock: testClock, authorize: async () => {} })).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('account provisioning and reset durability', () => {
  it('provisions one lowercase install-wide identity without granting gym access', async () => {
    const f = await fixture(), accounts = createAccountService(config, () => database.system.db);
    const email = uuidv7() + '@example.test';
    const a = await accounts.provisionUser(f.gymId, email.toUpperCase(), 'Invitee', testClock);
    const b = await accounts.provisionUser(f.otherGymId, email, 'Invitee', testClock);
    expect(b.id).toBe(a.id); expect(await accounts.findUserByEmail(email.toUpperCase())).toEqual(a);
    expect(await accounts.hasPassword(a.id)).toBe(false);
    expect(await database.forGym(f.gymId, (tx) => tx.select().from(staffRoles).where(eq(staffRoles.userId, a.id)))).toEqual([]);
  });
  it('creates a local password account with the portable adapter and enforces password policy', async () => {
    const f = await fixture(), accounts = createAccountService(config, () => database.system.db);
    const email = uuidv7() + '@example.test';
    const user = await accounts.createPasswordUser(f.gymId, email.toUpperCase(), 'Owner', password, testClock);
    expect(await accounts.findUserByEmail(email)).toEqual({ id: user.userId });
    expect(await accounts.hasPassword(user.userId)).toBe(true);
    const response = await f.a.handler(f.request('/sign-in/email', { email, password }));
    expect(response.status).toBe(200);
    await expect(accounts.createPasswordUser(f.gymId, 'short@example.test', 'Owner', 'short', testClock)).rejects.toMatchObject({ code: 'invalid_request' });
  });
  it('rolls back a credential change and session deletion if the final audit insert fails', async () => {
    const f = await fixture(), cookie = cookies(await f.signIn());
    const accounts = createAccountService(config, () => database.system.db);
    await expect(accounts.resetPassword({ gymId: f.gymId, userId: f.user.id, actorUserId: uuidv7(), newPassword: 'rolled-back-password', clock: testClock, authorize: async () => {} })).rejects.toThrow();
    expect(await f.a.getSession(f.request('/get-session', undefined, cookie))).toEqual({ userId: f.user.id });
    const [account] = await database.system.db.select().from(authAccount).where(eq(authAccount.userId, f.user.id));
    expect(account?.password).toBe(initialHash);
  });
  it('keeps concurrent IP limits atomic', async () => {
    const f = await fixture();
    const limited = createAuthService({ config, database: () => database.system.db, rateLimit: { window: 60, max: 3 } }).bind({ gymId: f.gymId, origin: f.origin, clientIp: f.clientIp });
    const responses = await Promise.all(Array.from({ length: 12 }, () => limited.handler(f.request('/sign-in/email', { email: f.user.email, password }))));
    expect(responses.filter((response) => response.status === 200)).toHaveLength(3);
    expect(responses.filter((response) => response.status === 429)).toHaveLength(9);
  });
});
