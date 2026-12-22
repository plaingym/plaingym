// SPDX-License-Identifier: AGPL-3.0-only
// What a login whose address was never verified keeps when its first login link is opened, with password sign-in kept on
// beside email: real PostgreSQL, the app's own ways of making logins, and Better Auth's own verify.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, authAccount, authSession, authUser, staffProfiles, staffRoles, uuidv7 } from '@plaingym/db';
import { closeDatabase, initializeDatabase, scopedDatabase, systemDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createPortalInvitationService } from '../../areas/members/household-users.invitations.js';
import { createOwnerService } from '../../areas/staff/auth.owner.js';
import { createStaffInvitationService } from '../../areas/staff/profiles.invitations.js';
import { createAuthCommands } from '../../cli/auth.js';
import { TestClock } from '../../core/clock.js';
import { FakeEmail } from '../email/index.js';
import { createAccountService, removeUnprovenPassword } from './accounts.js';
import { authConfig } from './config.js';
import { passwordAdapter } from './password.js';
import { createNoticeRunner } from './password-notices.test-helper.js';
import { createAuthService, type AuthServiceOptions } from './service.js';

const database = useTestDatabase(), factory = createFactories(database);
const env = { AUTH_SECRET: 'login-link-password-test-secret-of-32-characters', NODE_ENV: 'production', AUTH_PASSWORD_LOGIN: 'on' };
/** Email is set up and password sign-in stays on beside it. */
const config = authConfig(env, true);
const accounts = createAccountService(config, () => database.system.db);
const password = 'a-first-password-123', start = '2026-12-01T12:00:00Z';
const runner = createNoticeRunner(database, start);
let hash: string, address = 1;
beforeAll(async () => {
  await initializeDatabase(database.appUrl);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.stubEnv('TENANCY', 'single');
  hash = await passwordAdapter.hash(password);
});
afterAll(async () => { await closeDatabase(); vi.unstubAllEnvs(); });

async function fixture(overrides: Partial<Pick<AuthServiceOptions, 'config'>> = {}) {
  const gymId = uuidv7(), otherGymId = uuidv7(), clock = new TestClock(start);
  await factory('gyms', gymId, { name: 'Alder Gym' }); await factory('gyms', otherGymId);
  const origin = `https://${gymId}.example.test`, links: string[] = [];
  const notices = runner.gym(gymId, { origin, name: 'Alder Gym', passwordLogin: (overrides.config ?? config).passwordEnabled });
  const service = createAuthService({ config, database: () => database.system.db, sendMagicLink: async ({ url }) => { links.push(url); },
    passwordNotices: runner.notices, ...overrides });
  const auth = service.bind({ gymId, origin, clientIp: `192.0.2.${address++}` });
  const call = (url: string, body?: unknown, cookie?: string) => auth.handler(new Request(new URL(url, origin), {
    method: body === undefined ? 'GET' : 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}) } }));
  const signIn = (email: string, secret = password) => call('/api/auth/sign-in/email', { email, password: secret });
  const link = async (email: string) => {
    expect((await call('/api/auth/sign-in/magic-link', { email })).status).toBe(200);
    return links.at(-1)!;
  };
  /** Chooses to switch on the page a browser signed in as someone else gets for a link. */
  const switchTo = (url: string, cookie: string) => auth.handler(new Request(origin + '/api/auth/magic-link/switch', { method: 'POST',
    body: new URLSearchParams({ token: new URL(url).searchParams.get('token')! }).toString(),
    headers: { origin, cookie, 'content-type': 'application/x-www-form-urlencoded' } }));
  const sessionOf = (response: Response) => auth.getSession(new Request(origin + '/api/auth/get-session', { headers: { cookie: cookies(response) } }));
  const login = async (email: string) => (await database.system.db.select().from(authUser).where(eq(authUser.email, email)))[0]!;
  const sessions = async (userId: string) => database.system.db.select().from(authSession).where(eq(authSession.userId, userId));
  const providers = async (userId: string) => (await database.system.db.select().from(authAccount).where(eq(authAccount.userId, userId))).map(row => row.providerId);
  const removals = () => database.forGym(gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'auth.password_removed')));
  const keptNotices = (userId: string) => database.forGym(gymId, tx => tx.select().from(auditEvents)
    .where(and(eq(auditEvents.action, 'auth.password_kept_notice_sent'), eq(auditEvents.targetId, userId))));
  return { gymId, otherGymId, clock, origin, auth, call, signIn, link, switchTo, sessionOf, login, sessions, providers, removals, keptNotices, notices };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const cookies = (response: Response) => response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');

/**
 * Signs in by password, opens the login's first link on another device, and expects both ways in to go on working. With
 * `told`, the address gets one notice that the login has a password and one audit row records it; without, nothing is sent.
 */
async function expectKept(f: Fixture, email: string, told: boolean, secret = password) {
  expect(await f.login(email)).toMatchObject({ emailVerified: false });
  const before = await f.signIn(email, secret);
  expect(before.status).toBe(200);
  const opened = await f.call(await f.link(email));
  expect(opened.status).toBe(302);
  expect(opened.headers.get('location')).toBe(f.origin + '/admin');
  const user = await f.login(email);
  expect(user.emailVerified).toBe(true);
  for (const response of [before, opened])
    expect(await f.auth.getSession(new Request(f.origin + '/api/auth/get-session', { headers: { cookie: cookies(response) } }))).toEqual({ userId: user.id });
  expect((await f.signIn(email, secret)).status).toBe(200);
  expect(await f.removals()).toEqual([]);
  const toThem = () => f.notices.messages.filter(message => message.to === email), audited = () => f.keptNotices(user.id);
  // The link's answer didn't wait for the notice, which its own job sends.
  expect(toThem()).toEqual([]);
  await runner.deliver();
  expect(toThem()).toHaveLength(told ? 1 : 0);
  expect(await audited()).toHaveLength(told ? 1 : 0);
  if (!told) return;
  expect(toThem()[0]!.subject).toBe('Your account at Alder Gym has a password');
  expect(toThem()[0]!.text).toContain('already had a password');
  expect(toThem()[0]!.text).toContain('ask Alder Gym to set a new password for you');
  expect(toThem()[0]!.text).not.toContain(secret);
  expect(await audited()).toMatchObject([{ actorKind: 'system', actorUserId: null, targetType: 'user', targetId: user.id }]);
  // A second link finds a verified login: nothing more to say or record, and nothing changes.
  expect((await f.call(await f.link(email))).status).toBe(302);
  expect((await f.signIn(email, secret)).status).toBe(200);
  await runner.deliver();
  expect(toThem()).toHaveLength(1);
  expect(await audited()).toHaveLength(1);
}
/** Opens the login's first link and expects the password gone, with its sessions in every gym, one audit row and one notice. */
async function expectRemoved(f: Fixture, email: string, secret = password) {
  const before = await f.signIn(email, secret);
  expect(before.status).toBe(200);
  const user = await f.login(email);
  expect(user.emailVerified).toBe(false);
  await factory('authSession', f.otherGymId, { userId: user.id });
  const opened = await f.call(await f.link(email));
  expect(opened.status).toBe(302);
  expect(await f.auth.getSession(new Request(f.origin + '/api/auth/get-session', { headers: { cookie: cookies(before) } }))).toBeNull();
  expect(await f.auth.getSession(new Request(f.origin + '/api/auth/get-session', { headers: { cookie: cookies(opened) } }))).toEqual({ userId: user.id });
  expect(await f.sessions(user.id)).toHaveLength(1);
  expect(await f.providers(user.id)).toEqual([]);
  expect((await f.signIn(email, secret)).status).toBe(401);
  expect(await f.login(email)).toMatchObject({ emailVerified: true });
  expect(await f.removals()).toMatchObject([{ actorKind: 'system', actorUserId: null, targetType: 'user', targetId: user.id }]);
  await runner.deliver();
  expect(f.notices.messages).toMatchObject([{ to: email, subject: 'Your password for Alder Gym was removed' }]);
  // A second link finds a verified login: nothing more to remove, record or say.
  expect((await f.call(await f.link(email))).status).toBe(302);
  await runner.deliver();
  expect(await f.removals()).toHaveLength(1);
  expect(f.notices.messages).toHaveLength(1);
  // Today's notice only: a removed password isn't also reported as kept.
  expect(await f.keptNotices(user.id)).toEqual([]);
}
const setupOwner = (f: Fixture, email: string) => createOwnerService({ accounts, clock: f.clock, sendMagicLink: async () => undefined })(
  { gymId: f.gymId, email, name: 'Olive Owner', origin: f.origin, password });
const newAddress = () => uuidv7() + '@example.test';

const portal = createPortalInvitationService({ config, database: () => database.system.db, smtpConfigured: async () => true, mailer: async () => null,
  scope: database.forGym, householdScope: database.forHousehold, loginLink: async () => undefined });
const staff = createStaffInvitationService({ config, smtpConfigured: async () => true, mailer: async () => null, database: () => database.system.db, scope: database.forGym });
const tokenOf = (url: string) => new URL(url).hash.slice(1);
/** A household that joined online claims its portal login with whatever address and password it types. */
async function joinClaim(f: Fixture, email: string) {
  const home = await factory('households', f.gymId);
  await factory('members', f.gymId, { householdId: home.id });
  const onboarding = await factory('signedLinks', f.gymId, { householdId: home.id, purpose: 'onboarding', invoiceId: null, memberId: null, expiresAt: new Date('2027-01-01T00:00:00Z') });
  await portal.claimOnboarding(f.gymId, onboarding.id, { email, password }, f.clock);
}
const actorOf = async (f: Fixture) => (await factory('staffRoles', f.gymId, { role: 'admin' })).userId;

describe('a login the gym stood behind keeps its password at its first login link', () => {
  it('the owner made at setup', async () => {
    const f = await fixture(), email = newAddress();
    await setupOwner(f, email);
    // Its owner typed that password at setup: nobody is told about it.
    await expectKept(f, email, false);
  });

  it('an owner whose password was set on the server', async () => {
    const f = await fixture(), email = newAddress();
    // As `gym-app gyms create` makes an owner: by email, with no password.
    const sent: string[] = [];
    await createOwnerService({ accounts, clock: f.clock, sendMagicLink: async input => { sent.push(input.email); } })(
      { gymId: f.gymId, email, name: 'Olive Owner', origin: f.origin, actor: { kind: 'operator' } });
    expect(sent).toEqual([email]);
    const errors: string[] = [], commands = createAuthCommands(() => ({ accounts, resolveGymId: async () => f.gymId, readPassword: async () => 'set-on-the-server-1' }));
    expect(await commands[0]!.run(['reset-password', email], { stdout: () => undefined, stderr: message => { errors.push(message); } })).toBe(0);
    expect(errors).toEqual([]);
    await expectKept(f, email, false, 'set-on-the-server-1');
  });

  it('an accepted staff invitation', async () => {
    const f = await fixture(), email = newAddress();
    const invited = await staff.inviteStaff({ gymId: f.gymId, actorUserId: await actorOf(f), clock: f.clock }, { email, role: 'coach', delivery: 'print' }, f.origin);
    if (invited.data.delivery !== 'print') throw new Error('Expected a printed invitation');
    f.clock.set('2026-12-01T15:00:00Z');
    await staff.acceptInvitation(f.gymId, { token: tokenOf(invited.data.invitationUrl), name: 'Casey Coach', password }, f.clock);
    await expectKept(f, email, true);
  });

  it('an accepted portal invitation', async () => {
    const f = await fixture(), email = newAddress(), home = await factory('households', f.gymId);
    await factory('members', f.gymId, { householdId: home.id });
    const invited = await portal.invite({ gymId: f.gymId, userId: await actorOf(f), timezone: 'UTC', clock: f.clock }, home.id, { email, scope: 'payer', delivery: 'print' }, f.origin);
    if (invited.data.delivery !== 'print') throw new Error('Expected a printed invitation');
    f.clock.set('2026-12-01T15:00:00Z');
    await portal.accept(f.gymId, { token: tokenOf(invited.data.invitationUrl), password }, f.clock);
    await expectKept(f, email, true);
  });

  // Emailed invitations carry the same link as printed ones; the address that received one is no safer than a printed one's.
  const emailed = (inbox: FakeEmail) => new URL(/https?:\/\/\S+#\S+/.exec(inbox.messages.at(-1)!.text)![0].replace(/[).,]+$/, '')).hash.slice(1);
  it('an accepted staff invitation that was emailed', async () => {
    const f = await fixture(), email = newAddress(), inbox = new FakeEmail();
    const emailing = createStaffInvitationService({ config, smtpConfigured: async () => true, mailer: async () => inbox, database: () => database.system.db, scope: database.forGym });
    await emailing.inviteStaff({ gymId: f.gymId, actorUserId: await actorOf(f), clock: f.clock }, { email, role: 'coach', delivery: 'email', sendGeneration: uuidv7() }, f.origin);
    f.clock.set('2026-12-01T15:00:00Z');
    await emailing.acceptInvitation(f.gymId, { token: emailed(inbox), name: 'Casey Coach', password }, f.clock);
    await expectKept(f, email, true);
  });

  it('an accepted portal invitation that was emailed', async () => {
    const f = await fixture(), email = newAddress(), home = await factory('households', f.gymId), inbox = new FakeEmail();
    await factory('members', f.gymId, { householdId: home.id });
    const emailing = createPortalInvitationService({ config, database: () => database.system.db, smtpConfigured: async () => true, mailer: async () => inbox,
      scope: database.forGym, householdScope: database.forHousehold, loginLink: async () => undefined });
    await emailing.invite({ gymId: f.gymId, userId: await actorOf(f), timezone: 'UTC', clock: f.clock }, home.id, { email, scope: 'payer', delivery: 'email', sendGeneration: uuidv7() }, f.origin);
    f.clock.set('2026-12-01T15:00:00Z');
    await emailing.accept(f.gymId, { token: emailed(inbox), password }, f.clock);
    await expectKept(f, email, true);
  });

  // Rows as an older release left them: no mark of their origin, each stamped a few milliseconds after the one before.
  it('logins made before the upgrade', async () => {
    const f = await fixture(), owner = newAddress(), coach = newAddress(), at = (value: string) => new Date(value);
    const made = async (email: string, role: 'owner' | 'coach', passwordAt: string) => {
      const user = await factory('authUser', f.gymId, { email, createdAt: at('2026-03-01T09:00:00.000Z') });
      await factory('authAccount', f.gymId, { userId: user.id, accountId: user.id, password: hash, createdAt: at(passwordAt) });
      await factory('staffRoles', f.gymId, { userId: user.id, role, createdAt: at('2026-03-01T09:00:00.021Z') });
    };
    await made(owner, 'owner', '2026-03-01T09:00:00.012Z');
    await made(coach, 'coach', '2026-03-02T18:30:00.000Z');
    await expectKept(f, owner, false);
    await expectKept(f, coach, true);
  });

  it('a login with no password is verified, and its sessions at other gyms stay', async () => {
    const f = await fixture(), email = newAddress();
    const user = await accounts.provisionUser(f.gymId, email, email, f.clock);
    await factory('authSession', f.otherGymId, { userId: user.id });
    expect((await f.call(await f.link(email))).status).toBe(302);
    expect(await f.login(email)).toMatchObject({ emailVerified: true });
    expect((await f.sessions(user.id)).map(row => row.gymId).sort()).toEqual([f.gymId, f.otherGymId].sort());
    expect(await f.removals()).toEqual([]);
    expect(await runner.queued(f.gymId)).toEqual([]);
  });
});

describe('a password someone else may have set is removed at the first login link', () => {
  it('a join claim made with another person\'s address', async () => {
    const f = await fixture(), email = newAddress();
    await joinClaim(f, email);
    await expectRemoved(f, email);
    expect(f.notices.messages[0]!.text).toContain('a password that was set before this email address was confirmed');
    expect(f.notices.messages[0]!.text).toContain('links sent to this address. If you want a password, ask Alder Gym to set a new one.');
    expect(f.notices.messages[0]!.text).not.toContain(password);
  });

  it('a gym without password sign-in offers no new password in the notice', async () => {
    // `auto` turns password sign-in off once email is set up.
    const f = await fixture({ config: authConfig({ ...env, AUTH_PASSWORD_LOGIN: 'auto' }, true) }), email = newAddress();
    await joinClaim(f, email);
    expect((await f.call(await f.link(email))).status).toBe(302);
    await runner.deliver();
    expect(f.notices.messages).toHaveLength(1);
    expect(f.notices.messages[0]!.text).toMatch(/You can keep signing in with links sent to this address\.$/);
    expect(f.notices.messages[0]!.html).not.toContain('If you want a password');
    expect(await f.providers((await f.login(email)).id)).toEqual([]);
  });

  it('a join claim made before the upgrade', async () => {
    const f = await fixture(), email = newAddress();
    const user = await factory('authUser', f.gymId, { email, createdAt: new Date('2026-03-01T09:00:00.000Z') });
    await factory('authAccount', f.gymId, { userId: user.id, accountId: user.id, password: hash, createdAt: new Date('2026-03-01T09:00:00.009Z') });
    await expectRemoved(f, email);
  });

  it.each(['owner', 'coach'] as const)('a join claim whose login was later made %s', async role => {
    const f = await fixture(), email = newAddress();
    await joinClaim(f, email);
    const user = await f.login(email);
    await database.forGym(f.gymId, async tx => {
      await tx.insert(staffRoles).values({ gymId: f.gymId, userId: user.id, role, createdAt: new Date('2026-12-05T12:00:00Z') });
      await tx.insert(staffProfiles).values({ gymId: f.gymId, userId: user.id, displayName: 'Casey', createdAt: new Date('2026-12-05T12:00:00Z') });
    });
    await expectRemoved(f, email);
  });

  it('a join claim whose login is the owner of another gym only', async () => {
    const f = await fixture(), email = newAddress();
    await joinClaim(f, email);
    const user = await f.login(email);
    await factory('staffRoles', f.otherGymId, { userId: user.id, role: 'owner', createdAt: user.createdAt });
    await expectRemoved(f, email);
  });

  it('its owner reads the notice in their own language', async () => {
    const f = await fixture(), email = newAddress();
    await joinClaim(f, email);
    await factory('staffRoles', f.gymId, { userId: (await f.login(email)).id, role: 'coach', createdAt: new Date('2026-12-05T12:00:00Z') });
    await factory('staffProfiles', f.gymId, { userId: (await f.login(email)).id, language: 'pt-BR' });
    expect((await f.call(await f.link(email))).status).toBe(302);
    await runner.deliver();
    expect(f.notices.messages).toMatchObject([{ to: email, subject: 'Sua senha em Alder Gym foi removida' }]);
    expect(f.notices.messages[0]!.text).toContain('Se quiser uma senha, peça para Alder Gym definir uma nova.');
  });

  it.each(['opening the link', 'switching to it'])('%s queues the notice with the removal, and the job holds no address', async way => {
    const f = await fixture(), email = newAddress(), owner = newAddress();
    await joinClaim(f, email); await setupOwner(f, owner);
    const url = await f.link(email);
    const answer = way === 'opening the link' ? await f.call(url) : await f.switchTo(url, cookies(await f.signIn(owner)));
    expect(answer.headers.get('location')).toBe(f.origin + '/admin');
    const { id } = await f.login(email);
    expect(await f.sessionOf(answer)).toEqual({ userId: id });
    const queued = await runner.queued(f.gymId);
    expect(queued).toMatchObject([{ status: 'pending', payload: { value: { userId: id, outcome: 'removed' } } }]);
    expect(JSON.stringify(queued)).not.toContain(email);
    await runner.deliver();
    expect(f.notices.messages).toMatchObject([{ to: email }]);
  });

  it('is audited and told once when two links are opened together', async () => {
    const f = await fixture(), email = newAddress();
    await joinClaim(f, email);
    const user = await f.login(email);
    expect((await f.signIn(email)).status).toBe(200);
    await factory('authSession', f.otherGymId, { userId: user.id });
    const links = [await f.link(email), await f.link(email)];
    const answers = await Promise.all(links.map(url => f.call(url)));
    expect(answers.map(answer => answer.status)).toEqual([302, 302]);
    expect(await f.providers(user.id)).toEqual([]);
    // Only the sessions the two links made are left, and neither link ended the other's.
    expect(await f.sessions(user.id)).toHaveLength(2);
    for (const answer of answers) expect(await f.sessionOf(answer)).toEqual({ userId: user.id });
    expect(await f.removals()).toHaveLength(1);
    await runner.deliver();
    expect(f.notices.messages).toHaveLength(1);
  });

  it('refuses a sign-in that had checked the password before two links removed it', async () => {
    const check = passwordAdapter.verify;
    let passed = () => undefined as void, resume = () => undefined as void;
    const checked = new Promise<void>(resolve => { passed = resolve; }), gate = new Promise<void>(resolve => { resume = resolve; });
    // Better Auth takes the adapter's functions when the service is bound, so this goes first.
    const spy = vi.spyOn(passwordAdapter, 'verify').mockImplementation(async input => { const right = await check(input); passed(); await gate; return right; });
    try {
      const f = await fixture(), email = newAddress();
      await joinClaim(f, email);
      const user = await f.login(email), links = [await f.link(email), await f.link(email)];
      const underWay = f.signIn(email);
      await checked;
      const answers = await Promise.all(links.map(url => f.call(url)));
      resume();
      const refused = await underWay;
      expect(refused.status).toBe(401);
      expect(refused.headers.getSetCookie()).toEqual([]);
      expect(await f.sessions(user.id)).toHaveLength(2);
      for (const answer of answers) expect(await f.sessionOf(answer)).toEqual({ userId: user.id });
      await runner.deliver();
      expect(f.notices.messages).toHaveLength(1);
    } finally { resume(); spy.mockRestore(); }
  });
});

describe('a password sign-in under way while the password changes', () => {
  /** Holds the next password check at its answer, so a change commits between it and the sign-in's session. */
  async function heldSignIn(change: (f: Fixture, userId: string) => Promise<unknown>) {
    const check = passwordAdapter.verify;
    let passed = () => undefined as void, resume = () => undefined as void, held = false;
    const checked = new Promise<void>(resolve => { passed = resolve; }), gate = new Promise<void>(resolve => { resume = resolve; });
    const spy = vi.spyOn(passwordAdapter, 'verify').mockImplementation(async input => {
      const right = await check(input);
      if (!held) { held = true; passed(); await gate; }
      return right;
    });
    try {
      const f = await fixture(), email = newAddress(), made = await accounts.createPasswordUser(f.gymId, email, 'Casey Coach', password, f.clock);
      await factory('staffRoles', f.gymId, { userId: made.userId, role: 'coach' });
      const underWay = f.signIn(email);
      await checked;
      await change(f, made.userId);
      resume();
      return { f, email, userId: made.userId, answer: await underWay };
    } finally { resume(); spy.mockRestore(); }
  }
  const changes = {
    'a staff reset': async (f: Fixture, userId: string) => accounts.resetPassword({ gymId: f.gymId, userId, actorUserId: await actorOf(f),
      newPassword: 'another-password-456', clock: f.clock, authorize: async () => undefined }),
    'the login\'s own change': (f: Fixture, userId: string) => accounts.changeOwnPassword({ gymId: f.gymId, userId, currentPassword: password,
      newPassword: 'another-password-456', keepSessionId: null, clock: f.clock }),
  };
  it.each(Object.keys(changes) as (keyof typeof changes)[])('is refused after %s, as with a wrong password', async change => {
    const { f, email, userId, answer } = await heldSignIn(changes[change]);
    expect(answer.status).toBe(401);
    expect(await answer.json()).toMatchObject({ code: 'INVALID_EMAIL_OR_PASSWORD' });
    expect(answer.headers.getSetCookie()).toEqual([]);
    expect(await f.sessions(userId)).toEqual([]);
    expect((await f.signIn(email)).status).toBe(401);
    expect((await f.signIn(email, 'another-password-456')).status).toBe(200);
  });
  it('is refused when a removal that doesn\'t lock the login, as a role grant\'s, commits only after the session exists', async () => {
    let removal: Promise<unknown> = Promise.resolve();
    const { f, userId, answer } = await heldSignIn(async (f, userId) => {
      // On the app's own authentication pool: the fixture's has one connection, which the sign-in needs.
      const sessions = () => systemDatabase().select({ id: authSession.id }).from(authSession).where(eq(authSession.userId, userId));
      await new Promise<void>((removed, failed) => {
        removal = scopedDatabase(systemDatabase()).forGym(f.gymId, async tx => {
          await removeUnprovenPassword(tx, { gymId: f.gymId, userId, actorUserId: null, clock: f.clock });
          removed();
          await vi.waitFor(async () => { expect(await sessions()).toHaveLength(1); }, { timeout: 5_000 });
          // Long enough for a sign-in that doesn't wait for this removal to answer.
          await new Promise(resolve => setTimeout(resolve, 300));
        });
        removal.catch(failed);
      });
    });
    await removal;
    expect(answer.status).toBe(401);
    expect(await answer.json()).toMatchObject({ code: 'INVALID_EMAIL_OR_PASSWORD' });
    expect(answer.headers.getSetCookie()).toEqual([]);
    expect(await f.sessions(userId)).toEqual([]);
  });
  it('goes on when nothing changed the password meanwhile', async () => {
    const { f, userId, answer } = await heldSignIn(async () => undefined);
    expect(answer.status).toBe(200);
    expect(await f.sessionOf(answer)).toEqual({ userId });
  });
});

describe('the address of a kept password is told once', () => {
  /** A coach whose password came with an accepted invitation, so the first link keeps it. */
  async function invitedCoach(f: Fixture, email: string) {
    const invited = await staff.inviteStaff({ gymId: f.gymId, actorUserId: await actorOf(f), clock: f.clock }, { email, role: 'coach', delivery: 'print' }, f.origin);
    if (invited.data.delivery !== 'print') throw new Error('Expected a printed invitation');
    f.clock.set('2026-12-01T15:00:00Z');
    await staff.acceptInvitation(f.gymId, { token: tokenOf(invited.data.invitationUrl), name: 'Casey Coach', password }, f.clock);
  }

  it('offers no new password where the gym has no password sign-in', async () => {
    // `auto` turns password sign-in off once email is set up.
    const f = await fixture({ config: authConfig({ ...env, AUTH_PASSWORD_LOGIN: 'auto' }, true) }), email = newAddress();
    await invitedCoach(f, email);
    expect((await f.call(await f.link(email))).status).toBe(302);
    await runner.deliver();
    expect(f.notices.messages).toHaveLength(1);
    expect(f.notices.messages[0]!.text).toContain('Password sign-in is turned off at Alder Gym');
    expect(f.notices.messages[0]!.text).not.toContain('set a new password');
    // The password can't sign in here, so the notice doesn't say it works, and says what helps instead.
    expect(f.notices.messages[0]!.text).not.toContain('still works');
    expect(f.notices.messages[0]!.text).toContain("If you didn't set the password, contact Alder Gym");
  });

  it('reads the notice in its person\'s own language, and tells it once when two links are opened together', async () => {
    const f = await fixture(), email = newAddress();
    await invitedCoach(f, email);
    const user = await f.login(email);
    await database.forGym(f.gymId, tx => tx.update(staffProfiles).set({ language: 'pt-BR' }).where(eq(staffProfiles.userId, user.id)));
    const links = [await f.link(email), await f.link(email)];
    const answers = await Promise.all(links.map(url => f.call(url)));
    expect(answers.map(answer => answer.status)).toEqual([302, 302]);
    await runner.deliver();
    expect(f.notices.messages).toHaveLength(1);
    expect(await f.keptNotices(user.id)).toHaveLength(1);
    expect(f.notices.messages[0]!.subject).toBe('Sua conta em Alder Gym tem uma senha');
    expect((await f.signIn(email)).status).toBe(200);
  });
});

describe('nothing changes before a link really signs in', () => {
  it('a used or unknown link, another gym\'s, and the page that asks a signed-in browser first', async () => {
    const f = await fixture(), email = newAddress(), owner = newAddress();
    await joinClaim(f, email); await setupOwner(f, owner);
    const user = await f.login(email), url = new URL(await f.link(email));
    const untouched = async () => {
      expect(await f.login(email)).toMatchObject({ emailVerified: false });
      expect(await f.providers(user.id)).toEqual(['credential']);
      expect(await f.removals()).toEqual([]);
      expect(await runner.queued(f.gymId)).toEqual([]);
    };
    const unknown = new URL(url), foreign = new URL(url);
    unknown.searchParams.set('token', `${f.gymId}.unknown`);
    foreign.searchParams.set('token', url.searchParams.get('token')!.replace(f.gymId, f.otherGymId));
    expect((await f.call(unknown.href)).headers.get('location')).toContain('error=INVALID_TOKEN');
    expect((await f.call(foreign.href)).status).toBe(403);
    await untouched();
    // The owner's browser opens the member's link: the page only asks.
    const cookie = cookies(await f.signIn(owner));
    expect((await f.call(url.href, undefined, cookie)).status).toBe(200);
    await untouched();
    // Choosing to switch completes the link, and settles the login as opening it signed out does.
    expect((await f.switchTo(url.href, cookie)).headers.get('location')).toBe(f.origin + '/admin');
    expect(await f.providers(user.id)).toEqual([]);
    expect(await f.removals()).toHaveLength(1);
    await runner.deliver();
    expect(f.notices.messages).toHaveLength(1);
    const [kept] = await database.system.db.select().from(authAccount).where(and(eq(authAccount.userId, (await f.login(owner)).id), eq(authAccount.providerId, 'credential')));
    expect(kept).toBeDefined();
  });
});
