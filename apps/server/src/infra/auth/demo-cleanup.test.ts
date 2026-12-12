// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { closeDatabase, initializeDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { TestClock } from '../../core/clock.js';
import { setLogSink } from '../../core/log.js';
import { parseEncryptionKey } from '../../core/secrets.js';
import { createGymDeleteService } from '../../areas/settings/gym-delete.js';
import { createStaffInvitationService } from '../../areas/staff/profiles.invitations.js';
import { createPortalInvitationService } from '../../areas/members/household-users.invitations.js';
import { joinFieldProblems } from '../../public/pages/join.service.js';
import { createDemoService } from '../../demo/service.js';
import { createDemoIdentities, demoEmail } from '../../demo/identities.js';
import { runSeeds } from '../../demo/seed/index.js';
import { foundationSeed } from '../../demo/seed/foundation.js';
import type { DemoConfig } from '../../demo/config.js';
import { FakeEmail } from '../email/index.js';
import { createAccountService } from './accounts.js';
import { authConfig } from './config.js';
import { createAuthService } from './service.js';
import { deleteDemoIdentities, isOtherSandboxLogin } from './demo-cleanup.js';

const db = useTestDatabase(), factory = createFactories(db);
const env = { AUTH_SECRET: 'demo-cleanup-secret-with-more-than-32-characters', TENANCY: 'multi', AUTH_PASSWORD_LOGIN: 'off', NODE_ENV: 'production' };
const demoAuth = authConfig({ ...env, DEMO_MODE: 'true' }, true), plainAuth = authConfig(env, true);
const accounts = (config = demoAuth) => createAccountService(config, () => db.system.db);
const origin = 'https://gym.example.test';
beforeAll(() => initializeDatabase(db.appUrl));
afterAll(() => closeDatabase());
let restoreSink: ReturnType<typeof setLogSink> | undefined;
afterEach(() => { if (restoreSink) setLogSink(restoreSink); restoreSink = undefined; });

function demoFixture(maxSandboxes: number) {
  const clock = new TestClock('2026-12-09T16:00:00Z'), config: DemoConfig = { enabled: true, domain: 'demo.example.test', maxSandboxes };
  const deletion = createGymDeleteService({ clock, scope: db.forGym, system: db.forSystem, removeUploads: async () => {} });
  const identities = createDemoIdentities({ config, authConfig: demoAuth, clock, accounts: accounts(), scope: db.forGym,
    authFactory: options => createAuthService({ ...options, database: () => db.system.db }) });
  const seed = (context: Parameters<typeof runSeeds>[0]) => runSeeds(context, [foundationSeed({ scope: db.forGym, clock })]);
  const service = createDemoService({ config, key: parseEncryptionKey('cd'.repeat(32)), clock, scope: db.forGym, system: db.forSystem,
    identities, seed, deletion });
  return { clock, service, deletion };
}
const login = async (gymId: string, role: 'owner' | 'coach' | 'student') => {
  const user = await accounts().findUserByEmail(demoEmail(gymId, role));
  if (!user) throw new Error('missing seeded login');
  return user;
};

describe('deleting a sandbox', () => {
  it('deletes two sandboxes whose seeded logins hold roles in each other, frees both slots and names each kept login', async () => {
    const f = demoFixture(2), a = await f.service.create(), b = await f.service.create();
    // Written directly: a visitor can no longer name another sandbox's seeded login.
    const ownerA = await login(a.gymId, 'owner'), ownerB = await login(b.gymId, 'owner'), studentA = await login(a.gymId, 'student');
    await factory('staffRoles', b.gymId, { userId: ownerA.id, role: 'admin' });
    await factory('staffRoles', a.gymId, { userId: ownerB.id, role: 'admin' });
    await factory('householdUsers', b.gymId, { userId: studentA.id });
    const lines: string[] = [];
    restoreSink = setLogSink(line => { lines.push(line); });
    f.clock.advance(24 * 60 * 60 * 1000);
    expect(await f.service.expire(a.gymId)).toBe('removed');
    expect(await f.service.expire(b.gymId)).toBe('removed');
    expect(await db.system.sql`select id from gyms where id in (${a.gymId}, ${b.gymId})`).toHaveLength(0);
    const deleted = lines.map(line => JSON.parse(line) as Record<string, unknown>).filter(line => line.event === 'demo.sandbox_deleted');
    // Sandbox A's owner and student stayed while B referenced them; once B is gone too, no seeded login of either remains.
    expect(deleted).toEqual([expect.objectContaining({ gymId: a.gymId, keptLogins: 'owner,student' }),
      expect.objectContaining({ gymId: b.gymId, keptLogins: '' })]);
    for (const gymId of [a.gymId, b.gymId])
      for (const role of ['owner', 'coach', 'student'] as const) expect(await accounts().findUserByEmail(demoEmail(gymId, role))).toBeNull();
    // Both slots are free again.
    const c = await f.service.create(), d = await f.service.create();
    for (const gymId of [c.gymId, d.gymId]) {
      const [gym] = await db.system.sql<{ revision: number }[]>`select revision from gyms where id = ${gymId}`;
      expect(await f.deletion.remove(gymId, gym!.revision)).toBe('removed');
    }
  });

  it('keeps a seeded login when deleting it hits a deadlock (40P01), without rolling back the rest', async () => {
    const f = demoFixture(1), a = await f.service.create();
    const ownerA = await login(a.gymId, 'owner');
    await db.system.sql`delete from gyms where id = ${a.gymId}`;
    const kept = await db.forSystem(async (tx) => {
      let first = true;
      const proxy = new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop !== 'transaction') return Reflect.get(target, prop, receiver);
          return async (fn: (sp: typeof tx) => Promise<unknown>) => target.transaction(async (sp) => {
            if (first) {
              first = false;
              throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
            }
            return fn(sp);
          });
        },
      });
      return deleteDemoIdentities(proxy, a.gymId);
    });
    expect(kept).toEqual(['owner']);
    expect(await accounts().findUserByEmail(demoEmail(a.gymId, 'owner'))).toEqual({ id: ownerA.id });
    expect(await accounts().findUserByEmail(demoEmail(a.gymId, 'coach'))).toBeNull();
    expect(await accounts().findUserByEmail(demoEmail(a.gymId, 'student'))).toBeNull();
    await db.system.sql`delete from auth_user where id = ${ownerA.id}`;
  });

  it('sweeps at most 50 orphaned seeded logins per pass', async () => {
    const f = demoFixture(1), orphanEmails: string[] = [];
    for (let i = 0; i < 51; i++) {
      const email = demoEmail(uuidv7(), 'owner');
      orphanEmails.push(email);
      await db.system.sql`insert into auth_user (id, name, email, email_verified, created_at, updated_at)
        values (${uuidv7()}, 'Orphan', ${email}, false, now(), now())`;
    }
    const a = await f.service.create();
    f.clock.advance(24 * 60 * 60 * 1000);
    expect(await f.service.expire(a.gymId)).toBe('removed');
    const afterFirst = await db.system.sql<{ email: string }[]>`select email from auth_user where email = any(${orphanEmails})`;
    expect(afterFirst).toHaveLength(1);
    const b = await f.service.create();
    f.clock.advance(24 * 60 * 60 * 1000);
    expect(await f.service.expire(b.gymId)).toBe('removed');
    const afterSecond = await db.system.sql<{ email: string }[]>`select email from auth_user where email = any(${orphanEmails})`;
    expect(afterSecond).toHaveLength(0);
  });
});

describe('another sandbox\'s seeded address', () => {
  const gymId = uuidv7(), other = uuidv7();
  it('is recognised by its form alone, never the gym\'s own seeded addresses or ordinary ones', () => {
    for (const role of ['owner', 'coach', 'student'] as const) {
      expect(isOtherSandboxLogin(gymId, demoEmail(other, role))).toBe(true);
      expect(isOtherSandboxLogin(gymId, demoEmail(gymId, role).toUpperCase())).toBe(false);
    }
    expect(isOtherSandboxLogin(gymId, ` OWNER.${other.toUpperCase()}@EXAMPLE.INVALID `)).toBe(true);
    for (const email of [`admin.${other}@example.invalid`, `owner.${other}@example.test`, `owner.${other}x@example.invalid`, 'pat@example.test'])
      expect(isOtherSandboxLogin(gymId, email)).toBe(false);
  });

  it('is refused for a login in demo mode before anything is written, and accepted outside it', async () => {
    await factory('gyms', gymId);
    const email = demoEmail(other, 'owner');
    expect(accounts().refusesAddress(gymId, email)).toBe(true);
    expect(accounts(plainAuth).refusesAddress(gymId, email)).toBe(false);
    expect(accounts().refusesAddress(gymId, demoEmail(gymId, 'owner'))).toBe(false);
    const provision = vi.fn(async () => {});
    await expect(accounts().provisionUser(gymId, email, 'Pat', new TestClock('2026-12-09T16:00:00Z'), provision))
      .rejects.toMatchObject({ code: 'invalid_request', message: 'The request is invalid.' });
    expect(provision).not.toHaveBeenCalled();
    expect(await accounts().findUserByEmail(email)).toBeNull();
    expect(await accounts(plainAuth).provisionUser(gymId, email, 'Pat', new TestClock('2026-12-09T16:00:00Z'))).toHaveProperty('id');
    expect(await accounts().provisionUser(gymId, `${uuidv7()}@example.test`, 'Pat', new TestClock('2026-12-09T16:00:00Z'))).toHaveProperty('id');
  });

  it('is refused as a staff invitation and a household login in demo mode, and accepted outside it', async () => {
    const gym = uuidv7(), clock = new TestClock('2026-12-09T16:00:00Z'), fake = new FakeEmail();
    await factory('gyms', gym);
    const owner = await factory('staffRoles', gym, { role: 'owner' }), home = await factory('households', gym);
    await factory('members', gym, { householdId: home.id });
    const services = (config: typeof demoAuth) => ({
      staff: createStaffInvitationService({ config, database: () => db.system.db, scope: db.forGym, smtpConfigured: async () => true, mailer: async () => fake }),
      portal: createPortalInvitationService({ config, database: () => db.system.db, scope: db.forGym, householdScope: db.forHousehold,
        smtpConfigured: async () => true, mailer: async () => fake, loginLink: async () => {} }),
    });
    const inviteStaff = (config: typeof demoAuth, email: string) => services(config).staff.inviteStaff({ gymId: gym, actorUserId: owner.userId, clock },
      { email, role: 'coach', delivery: 'email', sendGeneration: uuidv7() }, origin);
    const inviteLogin = (config: typeof demoAuth, email: string) => services(config).portal.invite({ gymId: gym, userId: owner.userId, clock }, home.id,
      { email, scope: 'payer', delivery: 'email', sendGeneration: uuidv7() }, origin);
    const staffAddress = demoEmail(uuidv7(), 'owner'), loginAddress = demoEmail(uuidv7(), 'student');
    await expect(inviteStaff(demoAuth, staffAddress)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(inviteLogin(demoAuth, loginAddress)).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fake.messages).toHaveLength(0);
    expect(await accounts().findUserByEmail(staffAddress)).toBeNull();
    expect(await accounts().findUserByEmail(loginAddress)).toBeNull();
    // The gym's own seeded address and an ordinary one are invited as before.
    await inviteStaff(demoAuth, demoEmail(gym, 'coach'));
    await inviteLogin(demoAuth, `${uuidv7()}@example.test`);
    // Outside demo mode the same addresses are ordinary ones.
    await inviteStaff(plainAuth, staffAddress);
    await inviteLogin(plainAuth, loginAddress);
    expect(fake.messages).toHaveLength(4);
  });

  it('is an invalid contact address on /join in demo mode, and a valid one outside it', () => {
    const gym = uuidv7(), email = demoEmail(uuidv7(), 'owner'), now = new Date('2026-12-09T16:00:00Z');
    const contact = { name: 'Pat', email };
    const person = { member: { firstName: 'Pat', lastName: 'Lee', dateOfBirth: '1990-01-01' }, signatures: [] };
    expect(joinFieldProblems(contact, [person], now, 'UTC', e => accounts().refusesAddress(gym, e)))
      .toEqual([{ path: ['contact', 'email'], kind: 'field' }]);
    expect(joinFieldProblems(contact, [person], now, 'UTC', e => accounts(plainAuth).refusesAddress(gym, e))).toEqual([]);
    expect(joinFieldProblems({ ...contact, email: demoEmail(gym, 'student') }, [person], now, 'UTC', e => accounts().refusesAddress(gym, e))).toEqual([]);
    // One problem for the field, as for any other invalid address.
    expect(joinFieldProblems({ ...contact, email: email + '\t' }, [person], now, 'UTC', () => true))
      .toEqual([{ path: ['contact', 'email'], kind: 'field' }]);
  });
});
