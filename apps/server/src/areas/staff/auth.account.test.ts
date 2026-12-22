// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { and, eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The route test checks the login's address, password and the gym's audit in real PostgreSQL.
import { authAccount, authUser, auditEvents, householdUsers, members, staffProfiles, staffRoles as staffRolesTable, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports -- Initialize the real database pools for this isolated composition test.
import { closeDatabase, initializeDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, createTranslator, errorResponse, type StaffRole } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { accountContracts } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { createAuthService } from '../../infra/auth/service.js';
import { authConfig } from '../../infra/auth/config.js';
import { sessionMiddleware } from '../../infra/auth/middleware.js';
import { passwordAdapter } from '../../infra/auth/password.js';
import { createEmailChangeService, notSentReason, type EmailChangeMail } from '../../infra/auth/email-change.js';
import { createAccountService } from '../../infra/auth/accounts.js';
import { FakeEmail } from '../../infra/email/index.js';
import { createPortalPrincipalLoader } from '../members/household-users.context.js';
import { authorize } from './auth.permissions.js';
import { createAccountRoutes } from './auth.account.js';

const database = useTestDatabase(), factory = createFactories(database), clock = new TestClock('2026-11-12T10:00:00Z');
const secret = 'account-route-test-secret-at-least-32-characters';
const config = authConfig({ AUTH_SECRET: secret, NODE_ENV: 'production', AUTH_PASSWORD_LOGIN: 'on' }, false);
const password = 'account-password-123', t = createTranslator(locales.en ?? {});
let hash: string, address = 1;
beforeAll(async () => {
  await initializeDatabase(database.appUrl);
  vi.stubEnv('AUTH_SECRET', secret); vi.stubEnv('AUTH_PASSWORD_LOGIN', 'on'); vi.stubEnv('TENANCY', 'single');
  hash = await passwordAdapter.hash(password);
});
afterAll(async () => { await closeDatabase(); vi.unstubAllEnvs(); });

/** Two gyms on their own origins; logins with passwords sign in to either. */
async function fixture() {
  const gymId = uuidv7(), otherGymId = uuidv7();
  await factory('gyms', gymId); await factory('gyms', otherGymId);
  const origins: Record<string, string> = { [gymId]: `https://${gymId}.example.test`, [otherGymId]: `https://${otherGymId}.example.test` };
  const clientIp = `192.0.4.${address++}`, auth = createAuthService({ config, database: () => database.system.db, sendMagicLink: async () => undefined });
  const withPassword = async (userId: string) => {
    await database.system.db.update(authUser).set({ emailVerified: true }).where(eq(authUser.id, userId));
    await factory('authAccount', gymId, { userId, accountId: userId, password: hash });
    return (await database.system.db.select().from(authUser).where(eq(authUser.id, userId)))[0]!;
  };
  const signIn = async (gym: string, email: string) => {
    const response = await auth.bind({ gymId: gym, origin: origins[gym]!, clientIp }).handler(new Request(new URL('/api/auth/sign-in/email', origins[gym]), {
      method: 'POST', headers: { origin: origins[gym]!, 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) }));
    expect(response.status).toBe(200);
    return response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  };
  const owner = await withPassword((await factory('staffRoles', gymId, { role: 'owner' })).userId);
  const householdA = await factory('householdUsers', gymId, { scope: 'payer' }), householdB = await factory('householdUsers', gymId, { scope: 'payer' });
  const payerA = await withPassword(householdA.userId), payerB = await withPassword(householdB.userId);
  const email = new FakeEmail();
  const mail: EmailChangeMail = async (id) => ({ origin: origins[id]!, email, gymName: 'Test Gym', t });
  return { gymId, otherGymId, origins, auth, signIn, withPassword, owner, payerA, payerB, householdA, email, mail };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
function routeApp(f: Fixture, options: { tenancy?: 'single' | 'multi'; smtp?: boolean; passwordLogin?: 'auto' | 'on'; accounts?: boolean } = {}) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.onError((error, context) => context.json(errorResponse(error, 'test'), error instanceof AppError ? error.status : 500));
  const gymOf = (url: string) => Object.entries(f.origins).find(([, origin]) => new URL(url).origin === origin)![0];
  app.use('*', async (context, next) => {
    context.set('context', { requestId: 'test', gym: { gymId: gymOf(context.req.url), timezone: 'UTC', enabledModules: new Set() }, principal: { kind: 'anonymous' }, clock });
    await next();
  });
  app.use('*', sessionMiddleware({ auth: f.auth, resolve: context => ({ gymId: gymOf(context.req.url), origin: f.origins[gymOf(context.req.url)]!, clientIp: '192.0.2.1' }),
    principal: (userId, context, bound) => createPortalPrincipalLoader()(context.get('context').gym.gymId, userId, bound) }));
  const service = createEmailChangeService({ config: { tenancy: options.tenancy ?? 'single' }, database: () => database.system.db });
  // The install has no SMTP of its own; the gym's (options.smtp) decides `auto`.
  const routeConfig = authConfig({ AUTH_SECRET: secret, NODE_ENV: 'production', AUTH_PASSWORD_LOGIN: options.passwordLogin ?? 'on' }, false);
  const password = options.accounts === false ? {} : { accounts: createAccountService(routeConfig, () => database.system.db), config: routeConfig };
  for (const route of createAccountRoutes({ service, mail: f.mail, smtpConfigured: async () => options.smtp ?? true, ...password })) route.mount(app, authorize);
  return app;
}
const request = (app: ReturnType<typeof routeApp>, f: Fixture, gymId: string, path: string, cookie = '', body?: unknown) =>
  app.request(f.origins[gymId] + path, body === undefined ? { headers: cookie ? { cookie } : {} } : {
    method: 'POST', headers: { origin: f.origins[gymId]!, 'content-type': 'application/json', ...cookie ? { cookie } : {} }, body: JSON.stringify(body) });
const summary = async (app: ReturnType<typeof routeApp>, f: Fixture, cookie: string, gymId = f.gymId) => {
  const response = await request(app, f, gymId, '/api/account', cookie);
  return { status: response.status, body: response.status === 200 ? accountContracts.get.response.parse(await response.json()).data : await response.json() };
};
const tokenOf = (message: { text: string }) => new URL(/https?:\/\/\S+/.exec(message.text)![0]).hash.slice(1);
/** The page's one inline script, as served. */
const scriptOf = (html: string) => /<script\s[^>]*>([\s\S]*?)<\/script[^>]*>/i.exec(html)![1]!;
const emailOf = async (userId: string) => (await database.system.db.select({ email: authUser.email }).from(authUser).where(eq(authUser.id, userId)))[0]!.email;
const verifies = async (userId: string, candidate: string) => {
  const [row] = await database.system.db.select({ password: authAccount.password }).from(authAccount)
    .where(and(eq(authAccount.userId, userId), eq(authAccount.providerId, 'credential')));
  return passwordAdapter.verify({ hash: row!.password!, password: candidate });
};

describe('your account routes', () => {
  it('refuses requests without a staff or portal session', async () => {
    const f = await fixture(), app = routeApp(f);
    expect((await request(app, f, f.gymId, '/api/account')).status).toBe(401);
    expect((await request(app, f, f.gymId, '/api/account/email', '', { newEmail: 'anyone@example.test', currentPassword: password })).status).toBe(401);
    expect(f.email.messages).toEqual([]);
  });

  it('shows the login and changes its email only when the link sent to the new address is opened', async () => {
    const f = await fixture(), app = routeApp(f);
    const current = await f.signIn(f.gymId, f.owner.email), other = await f.signIn(f.gymId, f.owner.email);
    expect(await summary(app, f, current)).toEqual({ status: 200, body: { email: f.owner.email, password: true, googleLinked: false,
      roles: ['owner'], households: [], pendingEmail: null, emailChange: 'available', emailChangeProof: 'password', language: null } });

    const asked = await request(app, f, f.gymId, '/api/account/email', current, { newEmail: 'owner.moved@example.test', currentPassword: password });
    expect(asked.status).toBe(200);
    expect(f.email.messages.map(message => message.to)).toEqual(['owner.moved@example.test', f.owner.email]);
    expect(f.email.messages[1]!.text).toContain('o***@example.test');
    expect(f.email.messages[1]!.text).not.toContain('owner.moved@example.test');
    // Asking changes nothing yet: both sessions still work, and the old address still signs in.
    expect(await emailOf(f.owner.id)).toBe(f.owner.email);
    expect((await summary(app, f, other)).body).toMatchObject({ email: f.owner.email, pendingEmail: { email: 'owner.moved@example.test' } });

    const confirmed = await request(app, f, f.gymId, '/api/account/email/confirm', current, { token: tokenOf(f.email.messages[0]!) });
    expect(confirmed.status).toBe(200);
    expect(await confirmed.json()).toEqual({ data: { email: 'owner.moved@example.test', status: 'changed' } });
    // The session that asked stays signed in; the other one ended. The old address got the notice.
    expect((await summary(app, f, current)).body).toMatchObject({ email: 'owner.moved@example.test', pendingEmail: null });
    expect((await summary(app, f, other)).status).toBe(401);
    expect(f.email.messages[2]).toMatchObject({ to: f.owner.email, subject: expect.stringContaining('was changed') });
    const audit = await database.forGym(f.gymId, tx => tx.select().from(auditEvents));
    expect(audit.filter(row => row.action.startsWith('auth.email_change')).sort((a, b) => a.action < b.action ? -1 : 1).map(row => [row.action, row.actorUserId, row.targetId]))
      .toEqual([['auth.email_change_requested', f.owner.id, f.owner.id], ['auth.email_changed', f.owner.id, f.owner.id]]);
    // A second open is refused.
    expect((await request(app, f, f.gymId, '/api/account/email/confirm', '', { token: tokenOf(f.email.messages[0]!) })).status).toBe(404);
  });

  it('answers an in-use address like a free one, sends a notice instead of a link, and refuses a body naming another login', async () => {
    const f = await fixture(), app = routeApp(f), cookie = await f.signIn(f.gymId, f.payerA.email);
    const taken = await request(app, f, f.gymId, '/api/account/email', cookie, { newEmail: f.payerB.email, currentPassword: password });
    const takenBody = await taken.json();
    const takenSummary = (await summary(app, f, cookie)).body;
    expect(f.email.messages.map(message => message.to)).toEqual([f.payerB.email, f.payerA.email]);
    expect(f.email.messages[0]!.text).toContain('already has a login');
    expect(f.email.messages[0]!.html).not.toContain('<a');
    expect(f.email.messages[0]!.text).not.toContain('/account-email');
    expect(f.email.messages[1]!.text).toContain('Someone asked to change');
    const free = await request(app, f, f.gymId, '/api/account/email', cookie, { newEmail: 'free@example.test', currentPassword: password });
    expect(taken.status).toBe(free.status);
    expect(taken.status).toBe(200);
    const freeBody = await free.json();
    expect(takenBody).toEqual({ data: { ...freeBody.data, email: f.payerB.email } });
    // Reading the account summary must not reveal whether the destination is occupied either.
    expect(takenSummary).toEqual({ ...(await summary(app, f, cookie)).body,
      pendingEmail: { email: f.payerB.email, expiresAt: freeBody.data.expiresAt, awaiting: 'new_address' } });
    expect((await request(app, f, f.gymId, '/api/account/email', cookie, { newEmail: 'x@example.test', currentPassword: password, userId: f.payerB.id })).status).toBe(400);
    expect(await emailOf(f.payerB.id)).toBe(f.payerB.email);
  });

  it('refuses confirmation if another login has since taken the address', async () => {
    const f = await fixture(), app = routeApp(f), cookie = await f.signIn(f.gymId, f.payerA.email);
    await request(app, f, f.gymId, '/api/account/email', cookie, { newEmail: 'contested.route@example.test', currentPassword: password });
    await factory('authUser', f.gymId, { email: 'contested.route@example.test' });
    const confirmed = await request(app, f, f.gymId, '/api/account/email/confirm', cookie, { token: tokenOf(f.email.messages[0]!) });
    expect(confirmed.status).toBe(409);
    expect(await confirmed.json()).toMatchObject({ error: { details: { newEmail: ['email_in_use'] } } });
    expect(await emailOf(f.payerA.id)).toBe(f.payerA.email);
  });

  it('asks a login with a password for it where password sign-in is on, and refuses a missing or wrong one', async () => {
    const f = await fixture(), app = routeApp(f), cookie = await f.signIn(f.gymId, f.payerA.email);
    expect((await summary(app, f, cookie)).body).toMatchObject({ password: true, emailChangeProof: 'password' });
    const missing = await request(app, f, f.gymId, '/api/account/email', cookie, { newEmail: 'with.password@example.test' });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toMatchObject({ error: { details: { currentPassword: ['required'] } } });
    const wrong = await request(app, f, f.gymId, '/api/account/email', cookie, { newEmail: 'with.password@example.test', currentPassword: 'not-the-password' });
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ error: { details: { currentPassword: ['wrong_password'] } } });
    expect(f.email.messages).toEqual([]);
    expect((await summary(app, f, cookie)).body).toMatchObject({ pendingEmail: null });
    const asked = await request(app, f, f.gymId, '/api/account/email', cookie, { newEmail: 'with.password@example.test', currentPassword: password });
    expect((await asked.json()).data).toMatchObject({ email: 'with.password@example.test', awaiting: 'new_address' });
  });

  it('proves a login by its current address where password sign-in is off: two links over HTTP', async () => {
    const f = await fixture(), cookie = await f.signIn(f.gymId, f.owner.email);
    // `auto` with email for the gym: password sign-in is off, so the login's password proves nothing here.
    const app = routeApp(f, { passwordLogin: 'auto', smtp: true });
    expect((await summary(app, f, cookie)).body).toMatchObject({ password: true, emailChangeProof: 'current_address' });
    const asked = await request(app, f, f.gymId, '/api/account/email', cookie, { newEmail: 'two.steps@example.test' });
    expect(asked.status).toBe(200);
    expect((await asked.json()).data).toMatchObject({ email: 'two.steps@example.test', awaiting: 'current_address' });
    expect(f.email.messages.map(message => message.to)).toEqual([f.owner.email]);
    expect((await summary(app, f, cookie)).body).toMatchObject({ pendingEmail: { email: 'two.steps@example.test', awaiting: 'current_address' } });

    const proved = await request(app, f, f.gymId, '/api/account/email/confirm', cookie, { token: tokenOf(f.email.messages[0]!) });
    expect(proved.status).toBe(200);
    expect(await proved.json()).toEqual({ data: { email: 'two.steps@example.test', status: 'sent' } });
    expect(await emailOf(f.owner.id)).toBe(f.owner.email);
    expect(f.email.messages.map(message => message.to)).toEqual([f.owner.email, 'two.steps@example.test']);
    expect((await summary(app, f, cookie)).body).toMatchObject({ pendingEmail: { email: 'two.steps@example.test', awaiting: 'new_address' } });

    const applied = await request(app, f, f.gymId, '/api/account/email/confirm', '', { token: tokenOf(f.email.messages[1]!) });
    expect(await applied.json()).toEqual({ data: { email: 'two.steps@example.test', status: 'changed' } });
    expect(await emailOf(f.owner.id)).toBe('two.steps@example.test');
    expect((await summary(app, f, cookie)).body).toMatchObject({ email: 'two.steps@example.test', pendingEmail: null });
  });

  it('refuses cross-household requests: one household\'s login can\'t complete another\'s change', async () => {
    const f = await fixture(), app = routeApp(f);
    const a = await f.signIn(f.gymId, f.payerA.email), b = await f.signIn(f.gymId, f.payerB.email);
    expect((await summary(app, f, a)).body).toMatchObject({ email: f.payerA.email, roles: [], households: [{ name: 'Test Household', scope: 'payer' }] });
    expect((await request(app, f, f.gymId, '/api/account/email', a, { newEmail: 'household.a@example.test', currentPassword: password })).status).toBe(200);
    const token = tokenOf(f.email.messages[0]!);
    expect((await request(app, f, f.gymId, '/api/account/email/confirm', b, { token })).status).toBe(403);
    expect(await emailOf(f.payerA.id)).toBe(f.payerA.email);
    expect(await emailOf(f.payerB.id)).toBe(f.payerB.email);
    // B's own account is untouched and shows no pending change.
    expect((await summary(app, f, b)).body).toMatchObject({ email: f.payerB.email, pendingEmail: null });
    // Without a session the link still applies, to A only. A's session that asked stays; B's is untouched.
    expect((await request(app, f, f.gymId, '/api/account/email/confirm', '', { token })).status).toBe(200);
    expect(await emailOf(f.payerA.id)).toBe('household.a@example.test');
    expect((await summary(app, f, a)).body).toMatchObject({ email: 'household.a@example.test' });
    expect((await summary(app, f, b)).body).toMatchObject({ email: f.payerB.email });
  });

  it('refuses cross-gym requests: another gym never finds the link, and a session never crosses gyms', async () => {
    const f = await fixture(), app = routeApp(f), cookie = await f.signIn(f.gymId, f.owner.email);
    // The same login is also staff at gym B, as one identity may be.
    await factory('staffRoles', f.otherGymId, { userId: f.owner.id, role: 'owner' });
    expect((await request(app, f, f.gymId, '/api/account/email', cookie, { newEmail: 'cross.gym@example.test', currentPassword: password })).status).toBe(200);
    const token = tokenOf(f.email.messages[0]!);
    expect((await request(app, f, f.otherGymId, '/api/account/email/confirm', '', { token })).status).toBe(404);
    const otherCookie = await f.signIn(f.otherGymId, f.owner.email);
    expect((await request(app, f, f.otherGymId, '/api/account/email/confirm', otherCookie, { token })).status).toBe(404);
    // Gym A's session at gym B's origin is refused before any route runs.
    expect((await request(app, f, f.otherGymId, '/api/account', cookie)).status).toBe(403);
    expect((await request(app, f, f.otherGymId, '/api/account/email', cookie, { newEmail: 'other@example.test', currentPassword: password })).status).toBe(403);
    expect(await emailOf(f.owner.id)).toBe(f.owner.email);
    // Gym B's view lists only gym B's roles and no change pending there.
    expect((await summary(app, f, otherCookie, f.otherGymId)).body).toMatchObject({ roles: ['owner'], households: [], pendingEmail: null });
  });

  describe('a change that would open the staff notes about the user', () => {
    const child = '2010-05-01', refusal = { error: { code: 'forbidden', details: { reason: ['opens_own_notes'] } } };
    /** A staff user who signs in as `email` and pays for a household, through a login that names no member, with these members. */
    async function household(f: Fixture, role: StaffRole, people: readonly { own?: boolean; dateOfBirth?: string }[]) {
      const login = await factory('householdUsers', f.gymId, { scope: 'payer' }), user = await f.withPassword(login.userId);
      await factory('staffRoles', f.gymId, { userId: user.id, role });
      const added = [];
      for (const { own, dateOfBirth } of people) added.push(await factory('members', f.gymId, { householdId: login.householdId, dateOfBirth: dateOfBirth ?? null,
        email: own ? user.email.toUpperCase() : 'sibling@example.test', staffNotes: 'What the owner wrote' }));
      return { user, login, people: added, cookie: await f.signIn(f.gymId, user.email) };
    }
    const recorded = (f: Fixture, userId: string) => database.forGym(f.gymId, tx => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.targetId, userId), eq(auditEvents.action, 'auth.email_change_requested'))));
    const ask = (app: ReturnType<typeof routeApp>, f: Fixture, cookie: string, newEmail: string) =>
      request(app, f, f.gymId, '/api/account/email', cookie, { newEmail, currentPassword: password });
    const open = (app: ReturnType<typeof routeApp>, f: Fixture, token: string) => request(app, f, f.gymId, '/api/account/email/confirm', '', { token });
    const newAddress = () => uuidv7() + '@example.test';

    it.each([['coach', 'on'], ['front_desk', 'on'], ['coach', 'auto'], ['front_desk', 'auto']] as const)(
      'is refused when a %s under 18 asks for it, with password sign-in %s, and records and sends nothing', async (role, passwordLogin) => {
        const f = await fixture(), app = routeApp(f, { passwordLogin });
        const { user, cookie } = await household(f, role, [{ own: true, dateOfBirth: child }, { dateOfBirth: '2016-05-01' }]);
        const response = await ask(app, f, cookie, newAddress()), text = await response.text();
        expect(response.status, text).toBe(403);
        expect(JSON.parse(text)).toMatchObject(refusal);
        expect(text).not.toContain('What the owner wrote');
        expect(f.email.messages).toEqual([]);
        expect(await recorded(f, user.id)).toEqual([]);
        expect((await summary(app, f, cookie)).body).toMatchObject({ email: user.email, pendingEmail: null });
      });

    it.each(['coach', 'front_desk'] as const)('is refused to a %s alone in their household, whose notes a second member would open, until their staff profile is linked', async (role) => {
      const f = await fixture(), app = routeApp(f), to = newAddress();
      const { user, people, cookie } = await household(f, role, [{ own: true, dateOfBirth: child }]);
      const refused = await ask(app, f, cookie, to);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject(refusal);
      expect(f.email.messages).toEqual([]);
      expect(await recorded(f, user.id)).toEqual([]);
      await factory('staffProfiles', f.gymId, { userId: user.id, memberId: people[0]!.id });
      expect((await ask(app, f, cookie, to)).status).toBe(200);
      expect((await open(app, f, tokenOf(f.email.messages[0]!))).status).toBe(200);
      expect(await emailOf(user.id)).toBe(to);
    });

    it('is refused again when either link is opened, which stays usable once their staff profile is linked', async () => {
      const f = await fixture(), app = routeApp(f, { passwordLogin: 'auto' }), to = newAddress();
      const { user, people, cookie } = await household(f, 'coach', [{ own: true, dateOfBirth: child }, { dateOfBirth: '2016-05-01' }]);
      // The member has the login's address, or another one, which leaves nothing to open.
      const own = (email: string) => database.forGym(f.gymId, tx => tx.update(members).set({ email }).where(eq(members.id, people[0]!.id)));
      await own('other@example.test');
      expect((await ask(app, f, cookie, to)).status).toBe(200);
      await own(user.email);
      const first = tokenOf(f.email.messages[0]!), refused = await open(app, f, first);
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject(refusal);
      expect(f.email.messages).toHaveLength(1);
      await own('other@example.test');
      expect((await open(app, f, first)).status).toBe(200);
      await own(user.email);
      const second = tokenOf(f.email.messages[1]!), again = await open(app, f, second);
      expect(again.status).toBe(403);
      expect(await again.json()).toMatchObject(refusal);
      expect(await emailOf(user.id)).toBe(user.email);
      await factory('staffProfiles', f.gymId, { userId: user.id, memberId: people[0]!.id });
      expect((await open(app, f, second)).status).toBe(200);
      expect(await emailOf(user.id)).toBe(to);
    });

    it('goes ahead when it opens nothing: an adult, a child with another address, a linked staff profile or login, an owner or admin, or no staff role', async () => {
      const f = await fixture(), app = routeApp(f), two = [{ own: true, dateOfBirth: child }, { dateOfBirth: '2016-05-01' }];
      const adult = await household(f, 'coach', [{ own: true, dateOfBirth: '1990-05-01' }, { dateOfBirth: '2016-05-01' }]);
      const undated = await household(f, 'coach', [{ own: true }, { dateOfBirth: '2016-05-01' }]);
      const alone = await household(f, 'front_desk', [{ dateOfBirth: child }]), aloneAdult = await household(f, 'coach', [{ own: true }]);
      const parent = await household(f, 'coach', [{ dateOfBirth: child }, { dateOfBirth: '2016-05-01' }]);
      const profile = await household(f, 'coach', two), named = await household(f, 'front_desk', two);
      await factory('staffProfiles', f.gymId, { userId: profile.user.id, memberId: profile.people[0]!.id });
      await database.forGym(f.gymId, tx => tx.update(householdUsers).set({ memberId: named.people[0]!.id }).where(eq(householdUsers.id, named.login.id)));
      const owner = await household(f, 'owner', two), admin = await household(f, 'admin', two);
      const member = await household(f, 'coach', two);
      await database.forGym(f.gymId, tx => tx.delete(staffRolesTable).where(eq(staffRolesTable.userId, member.user.id)));
      for (const [who, { user, cookie }] of Object.entries({ adult, undated, alone, aloneAdult, parent, profile, named, owner, admin, member })) {
        const sent = f.email.messages.length, to = newAddress();
        expect((await ask(app, f, cookie, to)).status, who).toBe(200);
        expect((await open(app, f, tokenOf(f.email.messages[sent]!))).status, who).toBe(200);
        expect(await emailOf(user.id), who).toBe(to);
      }
    });

    it('looks at every household they pay for', async () => {
      const f = await fixture(), app = routeApp(f);
      const { user, cookie } = await household(f, 'coach', [{ dateOfBirth: '1990-05-01' }]);
      const second = await factory('householdUsers', f.gymId, { userId: user.id, scope: 'payer' });
      await factory('members', f.gymId, { householdId: second.householdId, email: user.email, dateOfBirth: child });
      await factory('members', f.gymId, { householdId: second.householdId, dateOfBirth: '2016-05-01' });
      expect((await ask(app, f, cookie, newAddress())).status).toBe(403);
    });
  });

  it('says when the change is unavailable: no email for the gym, or several gyms on the install', async () => {
    const f = await fixture(), cookie = await f.signIn(f.gymId, f.owner.email);
    const noEmail = routeApp(f, { smtp: false });
    expect((await summary(noEmail, f, cookie)).body).toMatchObject({ emailChange: 'no_email' });
    expect((await request(noEmail, f, f.gymId, '/api/account/email', cookie, { newEmail: 'nomail@example.test', currentPassword: password })).status).toBe(503);
    const multi = routeApp(f, { tenancy: 'multi' });
    expect((await summary(multi, f, cookie)).body).toMatchObject({ emailChange: 'several_gyms' });
    expect((await request(multi, f, f.gymId, '/api/account/email', cookie, { newEmail: 'multi@example.test', currentPassword: password })).status).toBe(403);
    expect(f.email.messages).toEqual([]);
  });

  it('lets a staff login and a portal login change their own password, keeping the session that asked', async () => {
    const f = await fixture(), app = routeApp(f);
    for (const login of [f.owner, f.payerA]) {
      const current = await f.signIn(f.gymId, login.email), other = await f.signIn(f.gymId, login.email);
      const changed = await request(app, f, f.gymId, '/api/account/password', current, { currentPassword: password, newPassword: 'changed-password-456' });
      expect(changed.status).toBe(200);
      expect(changed.headers.get('cache-control')).toBe('no-store');
      expect(await changed.json()).toEqual({ data: null });
      expect(await verifies(login.id, 'changed-password-456')).toBe(true);
      expect(await verifies(login.id, password)).toBe(false);
      expect((await summary(app, f, current)).status).toBe(200);
      expect((await summary(app, f, other)).status).toBe(401);
    }
    // The other household's login is untouched.
    expect(await verifies(f.payerB.id, password)).toBe(true);
  });

  it('refuses a password change without a session, where password sign-in is off, unwired, across gyms, or naming a login', async () => {
    const f = await fixture(), cookie = await f.signIn(f.gymId, f.owner.email);
    const body = { currentPassword: password, newPassword: 'changed-password-456' };
    expect((await request(routeApp(f), f, f.gymId, '/api/account/password', '', body)).status).toBe(401);
    // `auto` with email for the gym: password sign-in is off.
    expect((await request(routeApp(f, { passwordLogin: 'auto', smtp: true }), f, f.gymId, '/api/account/password', cookie, body)).status).toBe(403);
    expect((await request(routeApp(f, { accounts: false }), f, f.gymId, '/api/account/password', cookie, body)).status).toBe(503);
    // The same login is staff at gym B too; gym A's session at gym B's origin is refused.
    await factory('staffRoles', f.otherGymId, { userId: f.owner.id, role: 'owner' });
    expect((await request(routeApp(f), f, f.otherGymId, '/api/account/password', cookie, body)).status).toBe(403);
    expect((await request(routeApp(f), f, f.gymId, '/api/account/password', cookie, { ...body, userId: f.payerA.id })).status).toBe(400);
    expect(await verifies(f.owner.id, password)).toBe(true);
    expect(await verifies(f.payerA.id, password)).toBe(true);
    expect((await summary(routeApp(f), f, cookie)).status).toBe(200);
  });

  it('serves the confirmation page without the token in its markup', async () => {
    const f = await fixture(), app = routeApp(f);
    const response = await app.request(f.origins[f.gymId] + '/account-email');
    expect(response.status).toBe(200);
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    const html = await response.text();
    expect(html).toContain('<html lang="en" class="theme-system">');
    expect(html).toContain('name="color-scheme" content="light dark"');
    expect(html).toContain('/api/account/email/confirm');
    expect(html).toContain('href="/source"');
    expect(html).toMatch(/<footer>.*<(?:a|span)\b[^>]*>Version [^<]+<\/(?:a|span)><\/footer>/);
    expect(html).not.toContain('aria-label="Version');
    expect(html).toContain('location.hash');
    // The current address's link answers `sent`: the page then says the new address got its link.
    expect(html).toContain('<p id="sent" role="status" hidden="">Thanks. We sent a confirmation link to the new address.');
    expect(html).toContain('status===\'sent\'');
    // One title for both links: the page can't tell before it posts which address the link went to.
    expect(html).toContain('<title>Confirm a sign-in email change</title>');
    expect(html).toContain('<h1>Confirm a sign-in email change</h1>');
    expect(html).toContain('<p id="notSent" role="alert" hidden="">We couldn&#39;t send the link to your new address. Try again later, or ask for a new change on your account page.</p>');
  });

  it('says on the confirmation page that the next link wasn\'t sent only for its own 503, and could not confirm for other failures', async () => {
    const f = await fixture(), html = await (await routeApp(f).request(f.origins[f.gymId] + '/account-email')).text();
    const script = scriptOf(html);
    const ids = ['error', 'notSent', 'expired', 'other', 'ownNotes', 'taken', 'sent', 'success', 'address'];
    const elements = new Map(ids.map(id => [id, { hidden: true, textContent: '' }]));
    let press: () => Promise<void> = async () => undefined;
    const button = { hidden: false, disabled: false, addEventListener: (_: string, listener: () => Promise<void>) => { press = listener; } };
    const document = { getElementById: (id: string) => id === 'confirm' ? button : elements.get(id) };
    const answers: { status: number; body: () => Promise<unknown> }[] = [];
    // The script's own post for the page's language is refused here: the page then stays as it was served.
    const fetch = vi.fn(async (path: string) => {
      if (path === '/account-email') return { ok: false };
      const answer = answers.shift()!;
      return { ok: false, status: answer.status, json: answer.body };
    });
    new Function('location', 'history', 'document', 'fetch', script)({ hash: '#' + 'a'.repeat(64), pathname: '/account-email' }, { replaceState: () => undefined }, document, fetch);
    const shown = () => ids.filter(id => !elements.get(id)!.hidden);
    const failure = (code: string, details?: unknown) => async () => ({ error: { code, message: 'x', ...(details ? { details } : {}) }, requestId: 'r' });
    // The script writes the reason out; the service's constant must still be what it checks for.
    const notSent = failure('unavailable', { reason: [notSentReason] });
    // A 503 without the reason (a restore, or any other unavailable answer) shows the generic error: the link is unused.
    const cases: [number, () => Promise<unknown>, string][] = [
      [503, notSent, 'notSent'], [500, failure('internal'), 'error'], [404, failure('not_found'), 'expired'],
      [503, failure('unavailable'), 'error'], [503, failure('unavailable', { reason: ['busy'] }), 'error'],
      [503, async () => { throw new SyntaxError('not JSON'); }, 'error'], [503, notSent, 'notSent'],
      [403, failure('forbidden', { reason: ['opens_own_notes'] }), 'ownNotes'], [403, failure('forbidden'), 'other'],
    ];
    for (const [status, body, id] of cases) {
      answers.push({ status, body });
      await press();
      // Each press hides the previous message, so only this answer's shows.
      expect(shown()).toEqual([id]);
      expect(button).toMatchObject({ hidden: false, disabled: false });
    }
    expect(fetch).toHaveBeenCalledTimes(cases.length + 1);
  });

  it('shows the confirmation page in the language of the account its link names, and as it was asked for a link that names none', async () => {
    const f = await fixture(), app = routeApp(f);
    await factory('staffProfiles', f.gymId, { userId: f.owner.id, language: 'pt-BR' });
    const cookie = await f.signIn(f.gymId, f.owner.email);
    expect((await request(app, f, f.gymId, '/api/account/email', cookie, { newEmail: 'pagina@example.test', currentPassword: password })).status).toBe(200);
    const token = tokenOf(f.email.messages[0]!);
    const withoutNonce = (html: string) => html.replace(/ nonce="[^"]*"/g, '');
    const plain = withoutNonce(await (await request(app, f, f.gymId, '/account-email')).text());
    const posted = async (value: string, session = '', gymId = f.gymId) => {
      const response = await request(app, f, gymId, '/account-email', session, { token: value });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('referrer-policy')).toBe('no-referrer');
      const html = await response.text();
      expect(html).not.toContain(value);
      return withoutNonce(html);
    };
    const title = locales['pt-BR']!['auth/account']!.confirmTitle as string;
    // Signed out, or signed in as that login.
    for (const session of ['', cookie]) {
      const page = await posted(token, session);
      expect(page).toContain('<html lang="pt-BR"');
      expect(page).toContain(`<h1>${title}</h1>`);
    }
    // The visitor's own switcher choice still decides, as on other pages a link opens.
    expect(await posted(token, 'lang=en')).toBe(plain);
    // An unknown link, another gym's, another login's session, and several gyms on the install: the page as served.
    expect(await posted('b'.repeat(64))).toBe(plain);
    expect(await posted(token, '', f.otherGymId)).toBe(plain);
    expect(await posted(token, await f.signIn(f.gymId, f.payerB.email))).toBe(plain);
    const several = await request(routeApp(f, { tenancy: 'multi' }), f, f.gymId, '/account-email', '', { token });
    expect(withoutNonce(await several.text())).toBe(plain);
    expect((await request(app, f, f.gymId, '/account-email', '', { token: 'short' })).status).toBe(400);
    // Showing the page used nothing; once the link is used it names no account.
    expect((await request(app, f, f.gymId, '/api/account/email/confirm', '', { token })).status).toBe(200);
    expect(await posted(token)).toBe(plain);
  });

  it('takes the page\'s text in the account\'s language from its own post, unless Confirm was pressed first', async () => {
    const f = await fixture(), html = await (await routeApp(f).request(f.origins[f.gymId] + '/account-email')).text();
    const script = scriptOf(html), token = 'a'.repeat(64);
    const run = (language: string, answeredParts = ['main', 'footer']) => {
      let bound = 0, press: () => Promise<void> = async () => undefined;
      const replaced: unknown[] = [], posts: [string, string][] = [], answered = Promise.withResolvers<void>();
      const button = { hidden: false, disabled: false, addEventListener: (_: string, listener: () => Promise<void>) => { bound++; press = listener; } };
      const document = { title: 'Confirm', documentElement: { lang: 'en' },
        getElementById: (id: string) => id === 'confirm' ? button : { hidden: true },
        querySelector: (tag: string) => ({ replaceWith: (node: unknown) => replaced.push([tag, node]) }) };
      const fetch = async (path: string, init: { body: string }) => {
        posts.push([path, init.body]);
        if (path !== '/account-email') return { ok: false, status: 404 };
        await answered.promise;
        return { ok: true, text: async () => 'the page' };
      };
      class Parser { parseFromString() { return { title: 'Confirme', documentElement: { lang: language }, querySelector: (tag: string) => answeredParts.includes(tag) ? 'new ' + tag : null }; } }
      new Function('location', 'history', 'document', 'fetch', 'DOMParser', script)(
        { hash: '#' + token, pathname: '/account-email' }, { replaceState: () => undefined }, document, fetch, Parser);
      const settle = async () => { answered.resolve(); await new Promise(resolve => setTimeout(resolve)); };
      return { document, replaced, posts, settle, press: () => press(), bound: () => bound };
    };
    const followed = run('pt-BR');
    await followed.settle();
    expect(followed.posts).toEqual([['/account-email', JSON.stringify({ token })]]);
    expect(followed.replaced).toEqual([['main', 'new main'], ['footer', 'new footer']]);
    expect(followed.document).toMatchObject({ title: 'Confirme', documentElement: { lang: 'pt-BR' } });
    // The new button is bound as the one it replaced was.
    expect(followed.bound()).toBe(2);
    const same = run('en');
    await same.settle();
    expect(same.replaced).toEqual([]);
    const pressed = run('pt-BR');
    await pressed.press();
    await pressed.settle();
    expect(pressed.replaced).toEqual([]);
    expect(pressed.bound()).toBe(1);
    // An answer without the page's parts changes nothing, so the button that is there keeps working.
    const partial = run('pt-BR', ['main']);
    await partial.settle();
    expect(partial.replaced).toEqual([]);
    expect(partial.document).toMatchObject({ title: 'Confirm', documentElement: { lang: 'en' } });
    expect(partial.bound()).toBe(1);
  });

  it('sets the sign-in limit key from AUTH_SECRET for the unwired fallback, in a process that never ran authConfig', async () => {
    const f = await fixture();
    vi.stubEnv('AUTH_SECRET', 'b'.repeat(32));
    // A fresh module graph: nothing in it ran authConfig, so the limit key is unset.
    vi.resetModules();
    const client = await import('@plaingym/db/client');
    const separate = client.initializeDatabase !== initializeDatabase;
    if (separate) await client.initializeDatabase(database.appUrl);
    try {
      const { accountDigest } = await import('../../infra/auth/account-limit-key.js');
      const shared = await import('@plaingym/shared');
      const { authorize: freshAuthorize } = await import('./auth.permissions.js');
      const { createAccountRoutes: unwiredRoutes } = await import('./auth.account.js');
      expect(() => accountDigest('a@example.test')).toThrow('Sign-in limit key is not configured');
      const app = new OpenAPIHono<RequestEnvironment>();
      app.onError((error, context) => context.json(shared.errorResponse(error, 'test'), error instanceof shared.AppError ? error.status : 500));
      app.use('*', async (context, next) => {
        context.set('context', { requestId: 'test', gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() }, principal: { kind: 'anonymous' }, clock });
        await next();
      });
      for (const route of unwiredRoutes()) route.mount(app, freshAuthorize);
      // Opening a link reaches the fallback service: an unknown token is a 404, never a 500.
      const response = await app.request(f.origins[f.gymId] + '/api/account/email/confirm', { method: 'POST',
        headers: { origin: f.origins[f.gymId]!, 'content-type': 'application/json' }, body: JSON.stringify({ token: 'a'.repeat(64) }) });
      expect(response.status).toBe(404);
      expect(accountDigest('a@example.test').startsWith('k1:')).toBe(true);
    } finally {
      if (separate) await client.closeDatabase();
      vi.stubEnv('AUTH_SECRET', secret);
    }
  });
});

describe('a staff user\'s own language', () => {
  const put = (app: ReturnType<typeof routeApp>, f: Fixture, cookie: string, body: unknown, gymId = f.gymId) => app.request(f.origins[gymId] + '/api/account/language', {
    method: 'PUT', headers: { origin: f.origins[gymId]!, 'content-type': 'application/json', ...cookie ? { cookie } : {} }, body: JSON.stringify(body) });
  const profileOf = async (gymId: string, userId: string) => (await database.forGym(gymId, tx => tx.select().from(staffProfiles).where(eq(staffProfiles.userId, userId))))[0];
  const audits = (gymId: string, targetId: string) => database.forGym(gymId, async tx => (await tx.select().from(auditEvents).where(eq(auditEvents.targetId, targetId)))
    .map(row => [row.action, row.actorUserId, row.before, row.after]));
  const clearsCookie = (response: Response) => response.headers.getSetCookie().some(cookie => /^lang=;/.test(cookie) && /Max-Age=0/i.test(cookie));

  it('saves only the signed-in staff user\'s own, giving a login with no profile one, and clears the switcher\'s choice', async () => {
    const f = await fixture(), app = routeApp(f);
    const coach = await f.withPassword((await factory('staffRoles', f.gymId, { role: 'coach' })).userId);
    const coachProfile = await factory('staffProfiles', f.gymId, { userId: coach.id, displayName: 'Casey Coach', language: 'en' });
    const owner = await f.signIn(f.gymId, f.owner.email);
    expect((await summary(app, f, owner)).body).toMatchObject({ roles: ['owner'], language: null });
    expect(await profileOf(f.gymId, f.owner.id)).toBeUndefined();

    const saved = await put(app, f, owner, { language: 'pt-BR' });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ data: { language: 'pt-BR' } });
    expect(clearsCookie(saved)).toBe(true);
    expect((await summary(app, f, owner)).body).toMatchObject({ language: 'pt-BR' });
    const created = await profileOf(f.gymId, f.owner.id);
    // Named as the shell names the login, and kept off the public site.
    expect(created).toMatchObject({ language: 'pt-BR', isPublic: false });
    expect([f.owner.name, f.owner.email]).toContain(created!.displayName);
    expect(await audits(f.gymId, created!.id)).toEqual(expect.arrayContaining([['staff.profile_created', f.owner.id, null, null],
      ['staff.language_changed', f.owner.id, { language: 'gym' }, { language: 'pt-BR' }]]));

    // A change moves the profile's revision like any profile edit; the same choice again writes nothing.
    expect((await put(app, f, owner, { language: null })).status).toBe(200);
    const after = await profileOf(f.gymId, f.owner.id);
    expect(after).toMatchObject({ language: null, revision: created!.revision + 1 });
    expect((await put(app, f, owner, { language: null })).status).toBe(200);
    expect((await profileOf(f.gymId, f.owner.id))!.revision).toBe(after!.revision);
    expect((await audits(f.gymId, created!.id)).filter(([action]) => action === 'staff.language_changed')).toHaveLength(2);

    // Another staff user's choice is theirs alone.
    const coachSession = await f.signIn(f.gymId, coach.email);
    expect((await summary(app, f, coachSession)).body).toMatchObject({ roles: ['coach'], language: 'en' });
    expect((await put(app, f, coachSession, { language: 'pt-BR' })).status).toBe(200);
    expect(await profileOf(f.gymId, coach.id)).toMatchObject({ id: coachProfile.id, language: 'pt-BR', displayName: 'Casey Coach', revision: coachProfile.revision + 1 });
    expect((await profileOf(f.gymId, f.owner.id))!.language).toBeNull();

    // A new profile that follows the gym's language records its creation, but no change of language.
    const desk = await f.withPassword((await factory('staffRoles', f.gymId, { role: 'front_desk' })).userId);
    expect((await put(app, f, await f.signIn(f.gymId, desk.email), { language: null })).status).toBe(200);
    const deskProfile = await profileOf(f.gymId, desk.id);
    expect(deskProfile).toMatchObject({ language: null });
    expect((await audits(f.gymId, deskProfile!.id)).map(([action]) => action)).toEqual(['staff.profile_created']);
  });

  it('refuses a portal login, no session, another gym\'s session and a language that isn\'t shipped', async () => {
    const f = await fixture(), app = routeApp(f);
    const payer = await f.signIn(f.gymId, f.payerA.email);
    expect((await summary(app, f, payer)).body).not.toHaveProperty('language');
    expect((await put(app, f, payer, { language: 'pt-BR' })).status).toBe(403);
    expect(await profileOf(f.gymId, f.payerA.id)).toBeUndefined();
    expect((await put(app, f, '', { language: 'pt-BR' })).status).toBe(401);
    const owner = await f.signIn(f.gymId, f.owner.email);
    expect((await put(app, f, owner, { language: 'xx' })).status).toBe(400);
    // The session is the gym's own: at another gym's address it is refused before the route runs.
    expect((await put(app, f, owner, { language: 'pt-BR' }, f.otherGymId)).status).toBe(403);
    expect(await profileOf(f.gymId, f.owner.id)).toBeUndefined();
    expect(await profileOf(f.otherGymId, f.owner.id)).toBeUndefined();
  });
});
