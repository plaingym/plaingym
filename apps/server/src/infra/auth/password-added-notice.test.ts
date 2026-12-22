// SPDX-License-Identifier: AGPL-3.0-only
// The address of a login that was verified before is told when an accepted invitation or a staff reset adds a first
// password: real PostgreSQL and its jobs, both kinds of invitation (printed and emailed), and Better Auth's own login link.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { auditEvents, authAccount, authUser, uuidv7 } from '@plaingym/db';
import { closeDatabase, initializeDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createPortalInvitationService } from '../../areas/members/household-users.invitations.js';
import { createStaffInvitationService } from '../../areas/staff/profiles.invitations.js';
import { TestClock } from '../../core/clock.js';
import { createContextTranslator } from '../../core/language.js';
import { setLogSink } from '../../core/log.js';
import { DeliveryError, FakeEmail } from '../email/index.js';
import { createAccountService } from './accounts.js';
import { authConfig } from './config.js';
import { createEmailChangeService, type EmailChangeMail } from './email-change.js';
import { passwordAdapter } from './password.js';
import { createPasswordNoticeQueue, type PasswordNoticeQueue } from './password-notices.js';
import { createNoticeRunner } from './password-notices.test-helper.js';
import { createAuthService } from './service.js';

const database = useTestDatabase(), factory = createFactories(database);
const env = { AUTH_SECRET: 'password-added-test-secret-of-32-characters', NODE_ENV: 'production', AUTH_PASSWORD_LOGIN: 'on' };
const config = authConfig(env, true), password = 'a-first-password-123', start = '2026-12-01T12:00:00Z';
const runner = createNoticeRunner(database, start);
beforeAll(async () => {
  await initializeDatabase(database.appUrl);
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.stubEnv('TENANCY', 'single');
});
afterAll(async () => { await closeDatabase(); vi.unstubAllEnvs(); });

type Kind = 'staff' | 'portal';
const newAddress = () => uuidv7() + '@example.test';
const tokenOf = (url: string) => new URL(url).hash.slice(1);
const emailedToken = (inbox: FakeEmail) => new URL(/https?:\/\/\S+#\S+/.exec(inbox.messages.at(-1)!.text)![0].replace(/[).,]+$/, '')).hash.slice(1);
const addedSubject = 'A password was set for your account at Alder Gym';

async function fixture(options: { notices?: PasswordNoticeQueue; email?: boolean } = {}) {
  const gymId = uuidv7(), clock = new TestClock(start), origin = `https://${gymId}.example.test`;
  await factory('gyms', gymId, { name: 'Alder Gym' });
  const notices = runner.gym(gymId, { origin, name: 'Alder Gym', email: options.email ?? true }), inbox = new FakeEmail();
  const passwordNotices = options.notices ?? runner.notices;
  const staff = createStaffInvitationService({ config, smtpConfigured: async () => true, mailer: async () => inbox, database: () => database.system.db,
    scope: database.forGym, passwordNotices });
  const portal = createPortalInvitationService({ config, database: () => database.system.db, smtpConfigured: async () => true, mailer: async () => inbox,
    scope: database.forGym, householdScope: database.forHousehold, loginLink: async () => undefined, passwordNotices });
  const accounts = createAccountService(config, () => database.system.db, passwordNotices);
  const actor = (await factory('staffRoles', gymId, { role: 'admin' })).userId;
  const login = async (email: string) => (await database.system.db.select().from(authUser).where(eq(authUser.email, email)))[0]!;
  const credential = async (userId: string) => (await database.system.db.select().from(authAccount)
    .where(and(eq(authAccount.userId, userId), eq(authAccount.providerId, 'credential'))))[0];
  const addedNotices = (userId: string) => database.forGym(gymId, tx => tx.select().from(auditEvents)
    .where(and(eq(auditEvents.action, 'auth.password_added_notice_sent'), eq(auditEvents.targetId, userId))));
  /** An invitation for `email`, printed or emailed, and a way to accept it with a password. */
  async function invite(kind: Kind, email: string, delivery: 'print' | 'email') {
    if (kind === 'staff') {
      const sent = await staff.inviteStaff({ gymId, actorUserId: actor, clock }, delivery === 'print' ? { email, role: 'coach', delivery }
        : { email, role: 'coach', delivery, sendGeneration: uuidv7() }, origin);
      const token = delivery === 'print' && sent.data.delivery === 'print' ? tokenOf(sent.data.invitationUrl) : emailedToken(inbox);
      return () => staff.acceptInvitation(gymId, { token, name: 'Casey Coach', password }, clock);
    }
    const home = await factory('households', gymId);
    await factory('members', gymId, { householdId: home.id });
    const sent = await portal.invite({ gymId, userId: actor, timezone: 'UTC', clock }, home.id, delivery === 'print' ? { email, scope: 'payer', delivery }
      : { email, scope: 'payer', delivery, sendGeneration: uuidv7() }, origin);
    const token = delivery === 'print' && sent.data.delivery === 'print' ? tokenOf(sent.data.invitationUrl) : emailedToken(inbox);
    return () => portal.accept(gymId, { token, password }, clock);
  }
  const verify = async (email: string) => { await database.system.db.update(authUser).set({ emailVerified: true }).where(eq(authUser.email, email)); };
  const reset = (userId: string, actorUserId: string | null = actor) =>
    accounts.resetPassword({ gymId, userId, ...(actorUserId ? { actorUserId } : {}), newPassword: password, clock, authorize: async () => undefined });
  return { gymId, clock, origin, notices, invite, verify, login, credential, addedNotices, actor, accounts, reset };
}

describe('a password added to a login that was already verified', () => {
  for (const kind of ['staff', 'portal'] as const) for (const delivery of ['print', 'email'] as const) {
    it(`tells its address once: ${delivery === 'print' ? 'printed' : 'emailed'} ${kind} invitation`, async () => {
      const f = await fixture(), email = newAddress(), accept = await f.invite(kind, email, delivery);
      await f.verify(email);
      f.clock.set('2026-12-01T15:00:00Z');
      await accept();
      const user = await f.login(email);
      // The acceptance queued the notice with its password, without the address, and didn't wait for the mail.
      const queued = await runner.queued(f.gymId);
      expect(queued).toMatchObject([{ status: 'pending', payload: { value: { userId: user.id, outcome: 'added' } } }]);
      expect(JSON.stringify(queued)).not.toContain(email);
      expect(f.notices.messages).toEqual([]);
      await runner.deliver();
      expect(f.notices.messages).toMatchObject([{ to: email, subject: addedSubject }]);
      const { text } = f.notices.messages[0]!;
      expect(text).toContain('accepted an invitation');
      expect(text).toContain('ask Alder Gym to set a new password for you');
      expect(text).not.toContain(password);
      expect(await f.addedNotices(user.id)).toMatchObject([{ actorKind: 'system', actorUserId: null, targetType: 'user', targetId: user.id }]);
      // The password is set as the acceptance made it, and the login stays verified.
      const stored = await f.credential(user.id);
      expect(await passwordAdapter.verify({ hash: stored!.password!, password })).toBe(true);
      expect(user.emailVerified).toBe(true);
    });

    it(`tells nobody at the acceptance of an unverified login: ${delivery === 'print' ? 'printed' : 'emailed'} ${kind} invitation`, async () => {
      const f = await fixture(), email = newAddress(), accept = await f.invite(kind, email, delivery);
      f.clock.set('2026-12-01T15:00:00Z');
      await accept();
      const user = await f.login(email);
      expect(user.emailVerified).toBe(false);
      expect((await f.credential(user.id))?.password).toBeTruthy();
      // None is queued, since its first link will say so.
      expect(await runner.queued(f.gymId)).toEqual([]);
    });
  }

  it.each(['staff', 'portal'] as const)('accepts, and logs without the address, when the notice can\'t be queued: %s invitation', async kind => {
    const broken = createPasswordNoticeQueue({ enqueue: async (_name, _payload, options, transaction) => {
      // A statement PostgreSQL refuses, which would poison the acceptance's own transaction outside a savepoint.
      await transaction!.tx.insert(auditEvents).values({ gymId: options.gymId, actorKind: 'nobody' as never, action: 'x', targetType: 'x', targetId: 'x', occurredAt: new Date(start) });
      return { jobId: uuidv7() };
    } });
    const f = await fixture({ notices: broken }), email = newAddress(), accept = await f.invite(kind, email, 'print');
    await f.verify(email);
    const logs: string[] = [], previous = setLogSink(line => logs.push(line));
    try { await accept(); } finally { setLogSink(previous); }
    expect((await f.credential((await f.login(email)).id))?.password).toBeTruthy();
    expect(logs.filter(line => line.includes('auth.password_notice_not_queued'))).toHaveLength(1);
    expect(logs.join('\n')).not.toContain(email);
  });

  it('is not sent for a refused or repeated acceptance', async () => {
    const f = await fixture(), email = newAddress(), accept = await f.invite('staff', email, 'print');
    await f.verify(email);
    await accept();
    // The invitation is used up: a second try fails and queues nothing more.
    await expect(accept()).rejects.toMatchObject({ code: 'not_found' });
    expect(await runner.queued(f.gymId)).toHaveLength(1);
  });

  it('is not sent when a later invitation is accepted with the password the login already has', async () => {
    const f = await fixture(), email = newAddress(), first = await f.invite('portal', email, 'print');
    await f.verify(email);
    await first();
    await (await f.invite('portal', email, 'print'))();
    expect(await runner.queued(f.gymId)).toHaveLength(1);
  });
});

describe('a password that staff set', () => {
  async function member(f: Awaited<ReturnType<typeof fixture>>, login: { verified: boolean; password: boolean }) {
    const email = newAddress();
    const { id } = login.password ? { id: (await f.accounts.createPasswordUser(f.gymId, email, 'Member', 'an-earlier-password-1', f.clock)).userId }
      : await f.accounts.provisionUser(f.gymId, email, 'Member', f.clock);
    await factory('householdUsers', f.gymId, { userId: id });
    if (login.verified) await f.verify(email);
    return { email, id };
  }

  it('is told to the address of a verified login that had none', async () => {
    const f = await fixture(), { email, id } = await member(f, { verified: true, password: false });
    await f.reset(id);
    await runner.deliver();
    expect(f.notices.messages).toMatchObject([{ to: email, subject: addedSubject }]);
    const { text } = f.notices.messages[0]!;
    expect(text).toContain('Staff at Alder Gym set a password');
    expect(text).not.toContain('invitation');
    expect(text).not.toContain(password);
    expect(await f.addedNotices(id)).toHaveLength(1);
    // The login now has a password, so another reset is an ordinary one.
    await f.reset(id);
    expect(await runner.queued(f.gymId)).toHaveLength(1);
  });

  it.each([{ verified: true, password: true }, { verified: false, password: false }, { verified: false, password: true }])(
    'is not told otherwise: %o', async login => {
      const f = await fixture(), { id } = await member(f, login);
      await f.reset(id);
      expect((await f.credential(id))?.password).toBeTruthy();
      expect(await runner.queued(f.gymId)).toEqual([]);
    });

  it('is not told when the server\'s own command set it', async () => {
    const f = await fixture(), { id } = await member(f, { verified: true, password: false });
    await f.reset(id, null);
    expect(await runner.queued(f.gymId)).toEqual([]);
  });

  it('is told in the person\'s own language', async () => {
    const f = await fixture(), email = newAddress(), { id } = await f.accounts.provisionUser(f.gymId, email, 'Coach', f.clock);
    await factory('staffRoles', f.gymId, { userId: id, role: 'coach' });
    await factory('staffProfiles', f.gymId, { userId: id, language: 'pt-BR' });
    await f.verify(email);
    await f.reset(id);
    await runner.deliver();
    expect(f.notices.messages[0]!.text).toContain('A equipe de Alder Gym definiu uma senha');
  });
});

describe('sending a queued notice', () => {
  async function queued(options: Parameters<typeof fixture>[0] = {}) {
    const f = await fixture(options), email = newAddress(), accept = await f.invite('staff', email, 'print');
    await f.verify(email);
    await accept();
    return { ...f, email, userId: (await f.login(email)).id };
  }
  it('isn\'t sent again when the mail server\'s answer was lost', async () => {
    const f = await queued();
    f.notices.respondNext(new DeliveryError('unknown', 'reply lost'));
    await runner.deliver();
    runner.restart();
    runner.clock.advance(3_600_000);
    await runner.deliver();
    expect(f.notices.messages).toEqual([]);
    expect(await f.addedNotices(f.userId)).toEqual([]);
    expect((await runner.queued(f.gymId))[0]!.status).not.toBe('pending');
  });

  it('is tried again after a failure and a restart, and sends one email', async () => {
    const f = await queued();
    f.notices.respondNext(new DeliveryError('not_accepted', 'connection refused'));
    await runner.deliver();
    expect(f.notices.messages).toEqual([]);
    expect(await runner.queued(f.gymId)).toMatchObject([{ status: 'pending', attempts: 1 }]);
    runner.restart();
    runner.clock.advance(3_600_000);
    await runner.deliver();
    await runner.deliver();
    expect(f.notices.messages).toMatchObject([{ to: f.email }]);
    expect(await f.addedNotices(f.userId)).toHaveLength(1);
    expect(await runner.queued(f.gymId)).toMatchObject([{ status: 'succeeded' }]);
  });

  it('ends without email, and isn\'t sent once the gym has some', async () => {
    const f = await queued({ email: false }), logs: string[] = [], previous = setLogSink(line => logs.push(line));
    try { await runner.deliver(); } finally { setLogSink(previous); }
    expect(logs.filter(line => line.includes('auth.password_notice_skipped') && line.includes('no_email'))).toHaveLength(1);
    expect(await runner.queued(f.gymId)).toMatchObject([{ status: 'succeeded' }]);
    const later = runner.gym(f.gymId, { origin: f.origin, name: 'Alder Gym' });
    await runner.deliver();
    expect([...f.notices.messages, ...later.messages]).toEqual([]);
    expect(await f.addedNotices(f.userId)).toEqual([]);
  });

  it('ends for a login that was erased since', async () => {
    const f = await queued();
    await database.system.db.update(authUser).set({ email: f.userId + '@erased-login.invalid' }).where(eq(authUser.id, f.userId));
    await runner.deliver();
    expect(f.notices.messages).toEqual([]);
    expect(await runner.queued(f.gymId)).toMatchObject([{ status: 'succeeded' }]);
  });

  it('is sent without a digest, as an earlier release queued it, to the address the login has then', async () => {
    const f = await fixture(), email = newAddress(), { id } = await f.accounts.provisionUser(f.gymId, email, 'Coach', f.clock);
    await runner.enqueue(f.gymId, { userId: id, outcome: 'added' });
    await runner.deliver();
    expect(f.notices.messages).toMatchObject([{ to: email, subject: addedSubject }]);
    expect(await f.addedNotices(id)).toHaveLength(1);
  });

  describe('when the sign-in email changes first', () => {
    const changes = createEmailChangeService({ config: { tenancy: 'single' }, database: () => database.system.db });
    /** The login moves to `to` as its user does it: the link to the current address, then the one to the new address. */
    async function move(f: Awaited<ReturnType<typeof fixture>>, userId: string, to: string) {
      const inbox = new FakeEmail(), mail: EmailChangeMail = async () => ({ origin: f.origin, email: inbox, gymName: 'Alder Gym', t: createContextTranslator() });
      await changes.request({ gymId: f.gymId, userId, sessionId: null, newEmail: to, passwordLogin: false, clock: f.clock, mail });
      for (const status of ['sent', 'changed'])
        expect(await changes.confirm({ gymId: f.gymId, token: emailedToken(inbox), sessionUserId: null, clock: f.clock, mail })).toMatchObject({ status });
      const notice = inbox.messages.at(-1)!;
      expect(notice.subject).toBe('Your sign-in email for Alder Gym was changed');
      return notice;
    }
    const passwordNews = 'someone who accepted an invitation, or staff at Alder Gym, set a password';

    it('ends unsent after a failed attempt, and the old address hears of the password with the change', async () => {
      const f = await queued(), changed = newAddress();
      f.notices.respondNext(new DeliveryError('not_accepted', 'connection refused'));
      await runner.deliver();
      expect(await runner.queued(f.gymId)).toMatchObject([{ status: 'pending', attempts: 1 }]);
      const notice = await move(f, f.userId, changed);
      expect(notice.to).toBe(f.email);
      for (const content of [notice.text, notice.html]) {
        expect(content).toContain(passwordNews);
        expect(content).toContain('set it or ask for it, contact Alder Gym right away');
        expect(content).not.toContain(changed);
      }
      const logs: string[] = [], previous = setLogSink(line => logs.push(line));
      runner.clock.advance(3_600_000);
      try { await runner.deliver(); } finally { setLogSink(previous); }
      expect(f.notices.messages).toEqual([]);
      expect(await f.addedNotices(f.userId)).toEqual([]);
      const jobs = await runner.queued(f.gymId);
      expect(jobs).toMatchObject([{ status: 'succeeded' }]);
      const skipped = logs.filter(line => line.includes('auth.password_notice_skipped'));
      expect(skipped).toHaveLength(1);
      expect(JSON.parse(skipped[0]!)).toMatchObject({ outcome: 'added', reason: 'address_changed' });
      const audits = await database.forGym(f.gymId, tx => tx.select().from(auditEvents));
      for (const address of [f.email, changed]) expect(JSON.stringify([jobs, audits]) + logs.join('\n')).not.toContain(address);
    });

    it('says nothing of a password in the change\'s notice once the password notice was sent, or for another login\'s', async () => {
      const f = await queued();
      await runner.deliver();
      expect(f.notices.messages).toMatchObject([{ to: f.email }]);
      const other = await f.accounts.provisionUser(f.gymId, newAddress(), 'Other', f.clock);
      await runner.enqueue(f.gymId, { userId: other.id, outcome: 'added' });
      const { text, html } = await move(f, f.userId, newAddress());
      for (const content of [text, html]) expect(content).not.toContain('password');
    });

    it('says that a password was removed, also for a notice without a digest', async () => {
      const f = await fixture(), email = newAddress(), { id } = await f.accounts.provisionUser(f.gymId, email, 'Coach', f.clock);
      await runner.enqueue(f.gymId, { userId: id, outcome: 'removed' });
      expect((await move(f, id, newAddress())).text).toContain('a password set before this address was confirmed was removed');
    });

    it('tells only the address the notice was for, not one the login has moved to since', async () => {
      const f = await queued(), second = newAddress();
      expect((await move(f, f.userId, second)).text).toContain(passwordNews);
      const later = await move(f, f.userId, newAddress());
      expect(later.to).toBe(second);
      expect(later.text).not.toContain('password');
    });
  });
});

describe('one notice whichever comes first, the link or the acceptance', () => {
  function authFor(f: Awaited<ReturnType<typeof fixture>>) {
    const links: string[] = [];
    const service = createAuthService({ config, database: () => database.system.db, sendMagicLink: async ({ url }) => { links.push(url); },
      passwordNotices: runner.notices });
    const auth = service.bind({ gymId: f.gymId, origin: f.origin, clientIp: '192.0.2.77' });
    return async (email: string) => {
      const post = await auth.handler(new Request(f.origin + '/api/auth/sign-in/magic-link', { method: 'POST', body: JSON.stringify({ email }),
        headers: { origin: f.origin, 'content-type': 'application/json' } }));
      expect(post.status).toBe(200);
      return auth.handler(new Request(links.at(-1)!, { headers: { origin: f.origin } }));
    };
  }

  it('a link opened before the acceptance verifies the login with no password; the acceptance then tells its address', async () => {
    const f = await fixture(), email = newAddress(), accept = await f.invite('staff', email, 'print'), open = authFor(f);
    expect((await open(email)).status).toBe(302);
    expect((await f.login(email)).emailVerified).toBe(true);
    // The link found no password, so it had nothing to say.
    expect(await runner.queued(f.gymId)).toEqual([]);
    await accept();
    await runner.deliver();
    expect(f.notices.messages).toMatchObject([{ subject: addedSubject }]);
    // Later links find a verified login and add nothing.
    expect((await open(email)).status).toBe(302);
    expect(await runner.queued(f.gymId)).toHaveLength(1);
  });

  it('a link opened after the acceptance says the login already has a password, and the acceptance said nothing', async () => {
    const f = await fixture(), email = newAddress(), accept = await f.invite('staff', email, 'print'), open = authFor(f);
    f.clock.set('2026-12-01T15:00:00Z');
    await accept();
    expect(await runner.queued(f.gymId)).toEqual([]);
    expect((await open(email)).status).toBe(302);
    await runner.deliver();
    expect(f.notices.messages).toMatchObject([{ subject: 'Your account at Alder Gym has a password' }]);
    expect(await f.addedNotices((await f.login(email)).id)).toEqual([]);
  });

  it('a link signs in, and settles the login, when its notice can\'t be queued', async () => {
    const f = await fixture(), email = newAddress(), accept = await f.invite('staff', email, 'print'), links: string[] = [];
    f.clock.set('2026-12-01T15:00:00Z');
    await accept();
    const service = createAuthService({ config, database: () => database.system.db, sendMagicLink: async ({ url }) => { links.push(url); },
      passwordNotices: createPasswordNoticeQueue({ enqueue: async () => { throw new Error('no queue'); } }) });
    const auth = service.bind({ gymId: f.gymId, origin: f.origin, clientIp: '192.0.2.78' });
    await auth.sendLoginLink(email);
    const logs: string[] = [], previous = setLogSink(line => logs.push(line));
    try { expect((await auth.handler(new Request(links[0]!, { headers: { origin: f.origin } }))).headers.get('location')).toBe(f.origin + '/admin'); }
    finally { setLogSink(previous); }
    expect((await f.login(email)).emailVerified).toBe(true);
    expect(logs.filter(line => line.includes('auth.password_notice_not_queued'))).toHaveLength(1);
  });
});
