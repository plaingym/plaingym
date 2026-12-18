// SPDX-License-Identifier: AGPL-3.0-only
// The address of a login that was verified before its invitation was accepted is told when the acceptance adds a first
// password: real PostgreSQL, both kinds of invitation (printed and emailed), and Better Auth's own login link.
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
import { FakeEmail } from '../email/index.js';
import { authConfig } from './config.js';
import { createPasswordAddedSender, createPasswordKeptSender } from './delivery.js';
import { passwordAdapter } from './password.js';
import type { PasswordAddedSender } from './password-added.js';
import { createSignInRecipientReader } from './recipient-locale.js';
import { createAuthService } from './service.js';

const database = useTestDatabase(), factory = createFactories(database);
const env = { AUTH_SECRET: 'password-added-test-secret-of-32-characters', NODE_ENV: 'production', AUTH_PASSWORD_LOGIN: 'on' };
const config = authConfig(env, true), password = 'a-first-password-123', start = '2026-12-01T12:00:00Z';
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

async function fixture(sender?: (notices: FakeEmail) => PasswordAddedSender) {
  const gymId = uuidv7(), clock = new TestClock(start), origin = `https://${gymId}.example.test`;
  await factory('gyms', gymId, { name: 'Alder Gym' });
  const notices = new FakeEmail(), inbox = new FakeEmail();
  const mail = async () => ({ origin, email: notices, gymName: 'Alder Gym', t: createContextTranslator() });
  const sendPasswordAdded = sender ? sender(notices) : createPasswordAddedSender(mail, createSignInRecipientReader(() => database.system.db));
  const staff = createStaffInvitationService({ config, smtpConfigured: async () => true, mailer: async () => inbox, database: () => database.system.db,
    scope: database.forGym, sendPasswordAdded });
  const portal = createPortalInvitationService({ config, database: () => database.system.db, smtpConfigured: async () => true, mailer: async () => inbox,
    scope: database.forGym, householdScope: database.forHousehold, loginLink: async () => undefined, sendPasswordAdded });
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
  return { gymId, clock, origin, notices, invite, verify, login, credential, addedNotices, actor };
}

describe('a password added to a login that was already verified', () => {
  for (const kind of ['staff', 'portal'] as const) for (const delivery of ['print', 'email'] as const) {
    it(`tells its address once: ${delivery === 'print' ? 'printed' : 'emailed'} ${kind} invitation`, async () => {
      const f = await fixture(), email = newAddress(), accept = await f.invite(kind, email, delivery);
      await f.verify(email);
      f.clock.set('2026-12-01T15:00:00Z');
      await accept();
      const user = await f.login(email), toThem = () => f.notices.messages.filter(message => message.to === email);
      // The notice follows the answer, which doesn't wait for it, then its audit row.
      await vi.waitFor(async () => { expect(toThem()).toHaveLength(1); expect(await f.addedNotices(user.id)).toHaveLength(1); });
      expect(toThem()[0]!.subject).toBe('A password was set for your account at Alder Gym');
      expect(toThem()[0]!.text).toContain('accepted an invitation');
      expect(toThem()[0]!.text).toContain('ask Alder Gym to set a new password for you');
      expect(toThem()[0]!.text).not.toContain(password);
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
      // Give a notice time it would have needed; none is sent or recorded, since its first link will say so.
      await new Promise(resolve => setTimeout(resolve, 150));
      expect(f.notices.messages).toEqual([]);
      expect(await f.addedNotices(user.id)).toEqual([]);
    });

    it(`accepts, logs without the address and records nothing when the notice can't be sent: ${kind} invitation, ${delivery}`, async () => {
      const f = await fixture(() => async ({ email }) => { throw new Error('refused ' + email); }), email = newAddress(), accept = await f.invite(kind, email, delivery);
      await f.verify(email);
      const logs: string[] = [], previous = setLogSink(line => logs.push(line));
      try {
        await accept();
        await vi.waitFor(() => expect(logs.filter(line => line.includes('auth.password_added_notice_failed'))).toHaveLength(1));
      } finally { setLogSink(previous); }
      const user = await f.login(email);
      expect((await f.credential(user.id))?.password).toBeTruthy();
      expect(await f.addedNotices(user.id)).toEqual([]);
      expect(logs.join('\n')).not.toContain(email);
    });
  }

  it('accepts without waiting for the notice', async () => {
    const told: string[] = [];
    const f = await fixture(() => ({ email }) => { told.push(email); return new Promise(() => undefined); }), email = newAddress(), accept = await f.invite('staff', email, 'print');
    await f.verify(email);
    await accept();
    expect(told).toEqual([email]);
    expect((await f.credential((await f.login(email)).id))?.password).toBeTruthy();
  });

  it('is not sent for a refused or repeated acceptance', async () => {
    const f = await fixture(), email = newAddress(), accept = await f.invite('staff', email, 'print');
    await f.verify(email);
    await accept();
    await vi.waitFor(() => expect(f.notices.messages).toHaveLength(1));
    // The invitation is used up: a second try fails and says nothing more.
    await expect(accept()).rejects.toMatchObject({ code: 'not_found' });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(f.notices.messages).toHaveLength(1);
  });

  it('is not sent when a later invitation is accepted with the password the login already has', async () => {
    const f = await fixture(), email = newAddress(), first = await f.invite('portal', email, 'print');
    await f.verify(email);
    await first();
    await vi.waitFor(() => expect(f.notices.messages).toHaveLength(1));
    await (await f.invite('portal', email, 'print'))();
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(f.notices.messages).toHaveLength(1);
    expect(await f.addedNotices((await f.login(email)).id)).toHaveLength(1);
  });
});

describe('one notice whichever comes first, the link or the acceptance', () => {
  async function authFor(f: Awaited<ReturnType<typeof fixture>>) {
    const links: string[] = [], mail = async () => ({ origin: f.origin, email: f.notices, gymName: 'Alder Gym', t: createContextTranslator() });
    const recipients = createSignInRecipientReader(() => database.system.db);
    const service = createAuthService({ config, database: () => database.system.db, sendMagicLink: async ({ url }) => { links.push(url); },
      sendPasswordKept: createPasswordKeptSender(mail, recipients) });
    const auth = service.bind({ gymId: f.gymId, origin: f.origin, clientIp: '192.0.2.77' });
    return async (email: string) => {
      const post = await auth.handler(new Request(f.origin + '/api/auth/sign-in/magic-link', { method: 'POST', body: JSON.stringify({ email }),
        headers: { origin: f.origin, 'content-type': 'application/json' } }));
      expect(post.status).toBe(200);
      return auth.handler(new Request(links.at(-1)!, { headers: { origin: f.origin } }));
    };
  }

  it('a link opened before the acceptance verifies the login with no password; the acceptance then tells its address', async () => {
    const f = await fixture(), email = newAddress(), accept = await f.invite('staff', email, 'print'), open = await authFor(f);
    expect((await open(email)).status).toBe(302);
    expect((await f.login(email)).emailVerified).toBe(true);
    // The link found no password, so it had nothing to say.
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(f.notices.messages).toEqual([]);
    await accept();
    await vi.waitFor(() => expect(f.notices.messages).toHaveLength(1));
    expect(f.notices.messages[0]!.subject).toBe('A password was set for your account at Alder Gym');
    // Later links find a verified login and add nothing.
    expect((await open(email)).status).toBe(302);
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(f.notices.messages).toHaveLength(1);
  });

  it('a link opened after the acceptance says the login already has a password, and the acceptance said nothing', async () => {
    const f = await fixture(), email = newAddress(), accept = await f.invite('staff', email, 'print'), open = await authFor(f);
    f.clock.set('2026-12-01T15:00:00Z');
    await accept();
    expect(f.notices.messages).toEqual([]);
    expect((await open(email)).status).toBe(302);
    await vi.waitFor(() => expect(f.notices.messages).toHaveLength(1));
    expect(f.notices.messages[0]!.subject).toBe('Your account at Alder Gym has a password');
    expect(await f.addedNotices((await f.login(email)).id)).toEqual([]);
  });
});
