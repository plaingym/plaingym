// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- The race tests read pg_stat_activity to prove each overlap waited on a row lock.
import { eq, like, sql } from 'drizzle-orm';
import { authAccount, authSession, authUser, authVerification, households, householdUsers, members, uuidv7, writeAudit } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- The gym deletion tests read the gym's revision and the install jobs it queued.
import { gyms, jobs as jobRows } from '@plaingym/db';
import { closeDatabase, initializeDatabase, systemDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { createPortalInvitationService } from '../../areas/members/household-users.invitations.js';
import { createHouseholdUsersService } from '../../areas/members/household-users.js';
import { createErasureJobs } from '../../areas/members/members.routes.js';
import { createMembersService, removeErasedLoginsJob } from '../../areas/members/members.js';
import { createGymDeleteService } from '../../areas/settings/gym-delete.js';
import { createOwnerService } from '../../areas/staff/auth.owner.js';
import { createStaffInvitationService } from '../../areas/staff/profiles.invitations.js';
import { TestClock } from '../../core/clock.js';
import { PostgresJobs } from '../jobs/postgres.js';
import { FakeEmail } from '../email/index.js';
import { createAccountService } from './accounts.js';
import { authConfig } from './config.js';
import { createErasedLoginCleanup, orphanedLoginsJob, registerOrphanedLoginCleanup, type ErasedLoginCleanup } from './erased-login-cleanup.js';
import { erasedLogin } from './erased-login.js';
import { createGoogleAuthExtension, googleCallbackPath } from './google.js';
import { createAuthService } from './service.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-10-30T12:00:00Z');
const config = authConfig({ AUTH_SECRET: 'erased-login-test-secret-at-least-32-chars', AUTH_PASSWORD_LOGIN: 'on' }, false);
// The runtime's own two-connection auth pool, so two transactions can overlap in the race tests.
const options = { config, database: systemDatabase, smtpConfigured: async () => false, mailer: async () => new FakeEmail(), loginLink: async () => undefined,
  scope: db.forGym, householdScope: db.forHousehold };
const invitations = createPortalInvitationService(options), accounts = createAccountService(config);
const service = createMembersService({ scope: db.forGym, clock }), password = 'a long enough password';
beforeAll(() => initializeDatabase(db.appUrl)); afterAll(() => closeDatabase());

async function gym(status = 'active') {
  const gymId = uuidv7();
  await factory('gyms', gymId);
  if (status !== 'active') await db.system.sql`update gyms set status = ${status} where id = ${gymId}`;
  const owner = await factory('staffRoles', gymId, { role: 'owner' });
  return { gymId, actor: { gymId, userId: owner.userId, clock } };
}
type Gym = Awaited<ReturnType<typeof gym>>;
const home = async (g: Gym) => {
  const household = await factory('households', g.gymId), member = await factory('members', g.gymId, { householdId: household.id });
  return { household, member };
};
/** A member whose portal login has a password, a session with its address, a login link underway and its email as its name. */
async function person(g: Gym) {
  const { household, member } = await home(g), email = `erin_${uuidv7()}@example.test`;
  const { userId } = await accounts.createPasswordUser(g.gymId, email, email, password, clock);
  await factory('householdUsers', g.gymId, { householdId: household.id, userId, scope: 'member', memberId: member.id });
  await db.system.db.insert(authSession).values({ gymId: g.gymId, userId, token: uuidv7(), expiresAt: new Date('2026-12-01T00:00:00Z'), ipAddress: '192.0.2.7', userAgent: 'Phone' });
  await db.system.db.insert(authVerification).values([
    { identifier: uuidv7(), value: JSON.stringify({ type: 'magic-link', email: email.toUpperCase() }), expiresAt: new Date('2026-12-01T00:00:00Z') },
    { identifier: `email-change:${g.gymId}:${uuidv7()}`, value: JSON.stringify({ userId, sessionId: null, from: email, to: 'new@example.test', stage: 'new' }), expiresAt: new Date('2026-12-01T00:00:00Z') },
  ]);
  return { household, member, email, userId };
}
type Person = Awaited<ReturnType<typeof person>>;
type Kind = 'erase' | 'delete';
const kinds: Kind[] = ['erase', 'delete'];
function queueWith(removeLogins?: ErasedLoginCleanup, tick = clock) {
  const queue = new PostgresJobs({ database: db, clock: tick });
  const job = createErasureJobs({ jobs: queue, ...(removeLogins ? { removeLogins } : {}) }).find(registration => registration.id === removeErasedLoginsJob)!;
  queue.handle(job.id, job.handler);
  return queue;
}
async function remove(g: Gym, p: { member: { id: string } }, kind: Kind, jobs = queueWith()) {
  const context = { gymId: g.gymId, actor: { kind: 'system' as const } }, cleanup = { jobs, timezone: 'UTC' };
  if (kind === 'erase') await service.eraseMember(context, p.member.id, { revision: 1 }, cleanup);
  else await service.deleteMember(context, p.member.id, 1, cleanup);
  return jobs;
}
const drain = async (jobs: PostgresJobs) => { while (await jobs.runNext()) { /* drain */ } };
const login = async (userId: string) => (await db.system.db.select().from(authUser).where(eq(authUser.id, userId)))[0];
/** How many rows of each sign-in table still hold the address, in any column and any case. */
async function holding(email: string) {
  const found: string[] = [], like = `%${email.toLowerCase().replaceAll('_', '\\_')}%`;
  for (const table of ['auth_user', 'auth_session', 'auth_account', 'auth_verification', 'auth_rate_limit']) {
    const rows = await db.system.sql`select 1 from ${db.system.sql(table)} t where lower(t::text) like ${like}`;
    if (rows.length) found.push(table);
  }
  return found;
}
const sessions = (userId: string) => db.system.db.select().from(authSession).where(eq(authSession.userId, userId));
const credentials = (userId: string) => db.system.db.select().from(authAccount).where(eq(authAccount.userId, userId));
async function expectKept(p: Person) {
  expect(await login(p.userId)).toMatchObject({ email: p.email, name: p.email });
  expect(await credentials(p.userId)).toHaveLength(1);
  expect(await sessions(p.userId)).toHaveLength(1);
}
const invite = async (g: Gym, householdId: string, email: string) => (await invitations.invite(g.actor, householdId,
  { email, scope: 'payer', delivery: 'print' }, 'https://gym.example.test')).data.invitation.userId;

/** Each gives the login a use that must keep it. */
const holders: [string, (g: Gym, p: Person) => Promise<unknown>][] = [
  ['a link in another household', async (g, p) => factory('householdUsers', g.gymId, { householdId: (await home(g)).household.id, userId: p.userId, scope: 'payer', memberId: null })],
  ['a role in the same gym', async (g, p) => factory('staffRoles', g.gymId, { userId: p.userId, role: 'coach' })],
  ['a staff profile in the same gym', async (g, p) => factory('staffProfiles', g.gymId, { userId: p.userId })],
  ['a role in another gym', async (_g, p) => factory('staffRoles', (await gym()).gymId, { userId: p.userId, role: 'coach' })],
  ['a role in a suspended gym', async (_g, p) => factory('staffRoles', (await gym('suspended')).gymId, { userId: p.userId, role: 'coach' })],
  ['a link in another gym', async (_g, p) => { const b = await gym(); await factory('householdUsers', b.gymId, { householdId: (await home(b)).household.id, userId: p.userId, scope: 'payer', memberId: null }); }],
  ['a pending invitation in the same gym', async (g, p) => invite(g, (await home(g)).household.id, p.email)],
  ['a pending invitation in another gym', async (_g, p) => { const b = await gym(); await invite(b, (await home(b)).household.id, p.email); }],
];

describe.each(kinds)('the login of a member staff %s', kind => {
  it('goes with its last link: no sign-in table holds the email, and the address can sign up again', async () => {
    const g = await gym(), p = await person(g), bystander = await person(g);
    expect(await holding(p.email)).toEqual(['auth_user', 'auth_verification']);
    const jobs = await remove(g, p, kind);
    // Queued with the erasure, not run by it.
    expect(await login(p.userId)).toBeDefined();
    await drain(jobs);
    expect(await login(p.userId)).toBeUndefined();
    expect(await sessions(p.userId)).toEqual([]);
    expect(await credentials(p.userId)).toEqual([]);
    expect(await holding(p.email)).toEqual([]);
    await expectKept(bystander);
    expect(await holding(bystander.email)).toEqual(['auth_user', 'auth_verification']);
    const again = await accounts.createPasswordUser(g.gymId, p.email, 'New person', 'another long password', clock);
    expect(again.userId).not.toBe(p.userId);
  });

  it('is blanked when an audit row in another gym still points at it, and the address can sign up again', async () => {
    const g = await gym(), other = await gym(), p = await person(g), tick = new TestClock(clock.now());
    await db.forGym(other.gymId, tx => writeAudit(tx, { gymId: other.gymId, actorKind: 'user', actorUserId: p.userId, action: 'test.acted',
      targetType: 'user', targetId: p.userId, occurredAt: clock.now() }));
    const jobs = await remove(g, p, kind, queueWith(undefined, tick));
    await drain(jobs);
    expect(await login(p.userId)).toMatchObject({ ...erasedLogin(p.userId), emailVerified: false });
    // One last run takes what a sign-in under way at that moment added, and queues no other.
    await systemDatabase().insert(authSession).values({ gymId: g.gymId, userId: p.userId, token: uuidv7(), expiresAt: new Date('2026-12-01T00:00:00Z') });
    tick.advance(15 * 60_000);
    expect(await jobs.runNext()).toBeTruthy();
    tick.advance(24 * 60 * 60_000);
    expect(await jobs.runNext()).toBeFalsy();
    expect(await sessions(p.userId)).toEqual([]);
    expect(await credentials(p.userId)).toEqual([]);
    expect(await holding(p.email)).toEqual([]);
    expect((await accounts.createPasswordUser(g.gymId, p.email, 'New person', 'another long password', clock)).userId).not.toBe(p.userId);
  });

  it.each(holders)('is kept whole with %s, also when history points at it', async (_name, hold) => {
    const g = await gym(), p = await person(g);
    await hold(g, p);
    await db.forGym(g.gymId, tx => writeAudit(tx, { gymId: g.gymId, actorKind: 'user', actorUserId: p.userId, action: 'test.acted',
      targetType: 'user', targetId: p.userId, occurredAt: clock.now() }));
    await drain(await remove(g, p, kind));
    await expectKept(p);
  });

  it('is kept when it is linked again before the job runs, and a late or repeated job does nothing', async () => {
    const g = await gym(), p = await person(g), jobs = await remove(g, p, kind);
    const later = await home(g);
    await factory('householdUsers', g.gymId, { householdId: later.household.id, userId: p.userId, scope: 'member', memberId: later.member.id });
    await drain(jobs);
    await expectKept(p);
    const input = { gymId: g.gymId, householdId: p.household.id, memberId: p.member.id, household: true, erasedAt: clock.now(), userIds: [p.userId] };
    await createErasedLoginCleanup()(input, clock);
    await expectKept(p);
    // Once removed, the same work again neither fails nor touches the person who has the address now.
    await db.forGym(g.gymId, tx => tx.delete(householdUsers).where(eq(householdUsers.userId, p.userId)));
    await createErasedLoginCleanup()(input, clock);
    const again = await accounts.createPasswordUser(g.gymId, p.email, 'New person', password, clock);
    await createErasedLoginCleanup()(input, clock);
    expect(await login(again.userId)).toMatchObject({ email: p.email });
    expect(await credentials(again.userId)).toHaveLength(1);
  });

  it('is removed by the retry of a job that failed once, with the invitations', async () => {
    const g = await gym(), p = await person(g), invited = `${uuidv7()}@example.test`, tick = new TestClock(clock.now());
    const invitee = await invite(g, p.household.id, invited);
    let runs = 0;
    const jobs = queueWith(async (input, at) => {
      if (++runs === 1) throw new Error('database unavailable');
      const next = await createErasedLoginCleanup()(input, at);
      // The first run that works only queues one that names the invitee, so a failure after the revocation still finds it.
      if (runs === 2) expect([next, await login(invitee)]).toEqual([{ userIds: expect.arrayContaining([p.userId, invitee]) }, expect.anything()]);
      return next;
    }, tick);
    await remove(g, p, kind, jobs);
    await drain(jobs);
    expect(runs).toBe(1);
    expect(await login(p.userId)).toBeDefined();
    tick.advance(60 * 60_000);
    await drain(jobs);
    expect(runs).toBe(3);
    expect(await login(p.userId)).toBeUndefined();
    expect(await login(invitee)).toBeUndefined();
    expect([await holding(p.email), await holding(invited)]).toEqual([[], []]);
  });

  it("removes every login of the last member's household, and an invitee whose login has a password but no other use", async () => {
    const g = await gym(), p = await person(g), payer = `${uuidv7()}@example.test`, known = `${uuidv7()}@example.test`;
    const { userId: payerId } = await accounts.createPasswordUser(g.gymId, payer, payer, password, clock);
    await factory('householdUsers', g.gymId, { householdId: p.household.id, userId: payerId, scope: 'payer', memberId: null });
    const { userId: knownId } = await accounts.createPasswordUser(g.gymId, known, known, password, clock);
    expect(await invite(g, p.household.id, known)).toBe(knownId);
    await drain(await remove(g, p, kind));
    for (const userId of [p.userId, payerId, knownId]) expect(await login(userId)).toBeUndefined();
  });
});

describe('an erased household that gets a member again', () => {
  it('keeps the invitation issued after the erasure when its job runs late', async () => {
    const g = await gym(), p = await person(g), later = new TestClock('2026-10-31T12:00:00Z');
    const jobs = await remove(g, p, 'erase');
    const member = await factory('members', g.gymId, { householdId: p.household.id, dateOfBirth: '1990-01-01' }), email = `${uuidv7()}@example.test`;
    await invitations.invite({ ...g.actor, clock: later }, p.household.id, { email, scope: 'member', memberId: member.id, delivery: 'print' }, 'https://gym.example.test');
    await drain(jobs);
    expect((await invitations.outstanding({ ...g.actor, clock: later }, p.household.id)).data.map(row => row.email)).toEqual([email]);
    expect(await login(p.userId)).toBeUndefined();
  });
});

describe('a login that only an invitation keeps', () => {
  const day = 24 * 60 * 60_000, origin = 'https://gym.example.test';
  /** The member is erased and the job has run, with the login's invitation to another household still pending. */
  async function invited() {
    const g = await gym(), p = await person(g), target = (await home(g)).household, tick = new TestClock(clock.now());
    // `member` scope needs a member; a payer invitation names only the household.
    const ask = () => invitations.invite({ ...g.actor, clock: tick }, target.id, { email: p.email, scope: 'payer', delivery: 'print' }, origin);
    const issued = (await ask()).data, jobs = queueWith(undefined, tick);
    await drain(await remove(g, p, 'erase', jobs));
    await expectKept(p);
    if (issued.delivery !== 'print') throw new Error('Expected a printed invitation');
    const later = async (days: number) => { tick.advance(days * day); await drain(jobs); };
    return { g, p, target, tick, ask, later, token: new URL(issued.invitationUrl).hash.slice(1) };
  }
  const expectGone = async (p: Person) => { expect(await login(p.userId)).toBeUndefined(); expect(await holding(p.email)).toEqual([]); };

  it('goes soon after the invitation expired, swept or not', async () => {
    const f = await invited();
    await f.later(6);
    await expectKept(f.p);
    await f.later(1.1);
    await expectGone(f.p);
  });
  it('goes at that time too when staff revoked the invitation', async () => {
    const f = await invited();
    const staff = { ...f.g.actor, clock: f.tick }, [pending] = (await invitations.outstanding(staff, f.target.id)).data;
    await invitations.revokeInvitation(staff, f.target.id, pending!.id);
    await expectKept(f.p);
    await f.later(7.1);
    await expectGone(f.p);
  });
  it('stays when the invitation was accepted', async () => {
    const f = await invited();
    await invitations.accept(f.g.gymId, { token: f.token, password }, f.tick);
    await f.later(7.1);
    await expectKept(f.p);
  });
  it('stays while a newer invitation is pending, and goes when that one expired', async () => {
    const f = await invited();
    await f.later(6);
    await f.ask();
    await f.later(1.1);
    await expectKept(f.p);
    await f.later(6);
    await expectGone(f.p);
  });
});

/** Resolves once another backend waits on a row lock, so each race below is a real overlap. */
async function lockWait(database = db.app.db) {
  for (let attempt = 0; attempt < 200; attempt++) {
    // eslint-disable-next-line database/system-tables -- Reads only the lock-wait count of this isolated test database.
    const [row] = await database.execute<{ waiting: number }>(sql`select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`);
    if (row && row.waiting > 0) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('No transaction waited on a lock');
}
/** The gym's own cleanup jobs go with the gym, so the install's job must finish what they had left. */
describe('a cleanup whose gym is deleted before it finished', () => {
  const day = 24 * 60 * 60_000, origin = 'https://gym.example.test';
  async function setup() {
    const tick = new TestClock(clock.now()), jobs = queueWith(undefined, tick);
    registerOrphanedLoginCleanup(jobs);
    const deletion = createGymDeleteService({ clock: tick, scope: db.forGym, system: db.forSystem, removeUploads: async () => undefined });
    const deleteGym = async (gymId: string) => {
      const [row] = await db.forGym(gymId, tx => tx.select().from(gyms).where(eq(gyms.id, gymId)));
      expect(await deletion.remove(gymId, row!.revision)).toBe('removed');
    };
    const installJobs = () => db.system.db.select().from(jobRows).where(eq(jobRows.name, orphanedLoginsJob));
    return { tick, jobs, deleteGym, installJobs };
  }
  it('is taken over by the install while still queued: the login goes, and one another gym links stays', async () => {
    const f = await setup(), g = await gym(), other = await gym(), p = await person(g), shared = await person(g), target = await home(other);
    await db.forGym(other.gymId, tx => tx.insert(householdUsers).values({ gymId: other.gymId, householdId: target.household.id, userId: shared.userId, scope: 'payer', memberId: null }));
    await remove(g, p, 'erase', f.jobs); await remove(g, shared, 'erase', f.jobs);
    await f.deleteGym(g.gymId);
    expect(await login(p.userId)).toBeDefined();
    const queued = await f.installJobs();
    expect(queued.filter(row => row.status === 'pending').map(row => row.gymId)).toEqual([null, null]);
    expect(JSON.stringify(queued)).not.toContain(p.email);
    await drain(f.jobs);
    expect(await login(p.userId)).toBeUndefined();
    expect(await holding(p.email)).toEqual([]);
    expect(await login(shared.userId)).toMatchObject({ email: shared.email });
    expect(await credentials(shared.userId)).toHaveLength(1);
  });
  it('still waits for another gym\'s invitation, and removes the login once that expired', async () => {
    const f = await setup(), g = await gym(), other = await gym(), p = await person(g), target = (await home(other)).household;
    await invitations.invite({ ...other.actor, clock: f.tick }, target.id, { email: p.email, scope: 'payer', delivery: 'print' }, origin);
    // The gym's own run found the invitation and queued the next one for when it expires.
    await drain(await remove(g, p, 'erase', f.jobs));
    await f.deleteGym(g.gymId);
    await drain(f.jobs);
    expect(await login(p.userId)).toMatchObject({ email: p.email });
    f.tick.advance(7.1 * day);
    await drain(f.jobs);
    expect(await login(p.userId)).toBeUndefined();
    expect(await holding(p.email)).toEqual([]);
  });
  it('blanks a login that only the erased household\'s invitation named, when another gym\'s history points at it', async () => {
    const f = await setup(), g = await gym(), other = await gym(), { member, household } = await home(g), email = `ivy_${uuidv7()}@example.test`;
    const { userId } = (await invitations.invite(g.actor, household.id, { email, scope: 'payer', delivery: 'print' }, origin)).data.invitation;
    await db.forGym(other.gymId, tx => writeAudit(tx, { gymId: other.gymId, actorKind: 'user', actorUserId: userId, action: 'test.acted', targetType: 'user', targetId: userId, occurredAt: clock.now() }));
    await remove(g, { member }, 'erase', f.jobs);
    await f.deleteGym(g.gymId);
    await drain(f.jobs);
    expect(await login(userId)).toMatchObject(erasedLogin(userId));
    expect(await holding(email)).toEqual([]);
  });
  it('queues nothing for the install when the deletion doesn\'t commit, or nothing was left', async () => {
    const f = await setup(), g = await gym(), p = await person(g), before = (await f.installJobs()).length;
    await remove(g, p, 'erase', f.jobs);
    const system: typeof db.forSystem = fn => db.forSystem(async tx => { await fn(tx); throw new Error('stopped'); });
    const failing = createGymDeleteService({ clock: f.tick, scope: db.forGym, system, removeUploads: async () => undefined });
    await expect(failing.remove(g.gymId, 1)).rejects.toThrow('stopped');
    expect(await f.installJobs()).toHaveLength(before);
    const empty = await gym();
    await f.deleteGym(empty.gymId);
    expect(await f.installJobs()).toHaveLength(before);
  });
});

const gate = () => { let open!: () => void; const opened = new Promise<void>(resolve => { open = resolve; }); return { open, opened }; };

describe('a login linked while the cleanup runs', () => {
  /** An unlinked login. History points at it by default, so the cleanup blanks it instead of deleting it. */
  async function unlinked(g: Gym, history = true) {
    const p = await person(g);
    await db.forGym(g.gymId, async tx => {
      await tx.delete(householdUsers).where(eq(householdUsers.userId, p.userId));
      if (history) await writeAudit(tx, { gymId: g.gymId, actorKind: 'user', actorUserId: p.userId, action: 'test.acted', targetType: 'user', targetId: p.userId, occurredAt: clock.now() });
    });
    return { ...p, cleanup: { gymId: g.gymId, householdId: p.household.id, memberId: p.member.id, household: false, erasedAt: clock.now(), userIds: [p.userId] } };
  }
  it('is kept when the link comes first', async () => {
    const g = await gym(), other = await gym(), p = await unlinked(g), target = await home(other), linked = gate(), release = gate();
    const linking = db.forGym(other.gymId, async tx => {
      await tx.insert(householdUsers).values({ gymId: other.gymId, householdId: target.household.id, userId: p.userId, scope: 'payer', memberId: null });
      linked.open(); await release.opened;
    });
    await linked.opened;
    const cleaning = createErasedLoginCleanup()(p.cleanup, clock);
    await lockWait();
    release.open();
    await Promise.all([linking, cleaning]);
    await expectKept(p);
  });

  /** Runs `use` in another gym just after the cleanup's scan read that gym, and returns the cleanup's answer. */
  async function duringScan(p: Awaited<ReturnType<typeof unlinked>>, other: Gym, use: () => Promise<unknown>) {
    let used = false;
    const forGym: typeof db.forGym = async (gymId, fn) => {
      const read = await db.forGym(gymId, fn);
      if (gymId === other.gymId && !used) { used = true; await use(); }
      return read;
    };
    const next = await createErasedLoginCleanup(systemDatabase, { forGym, forSystem: db.forSystem })(p.cleanup, clock);
    expect(used).toBe(true);
    return next;
  }
  const checkRows = (userId: string) => db.system.db.select().from(authVerification).where(eq(authVerification.value, userId));
  it('is kept when another gym links it after the scan read that gym, and the link never waits for the scan', async () => {
    const g = await gym(), other = await gym(), p = await unlinked(g), target = await home(other);
    expect(await duringScan(p, other, () => createHouseholdUsersService({ scope: db.forGym, clock })
      .create({ gymId: other.gymId, actor: { kind: 'system' } }, target.household.id, { userId: p.userId, scope: 'payer', memberId: null }))).toBeNull();
    await expectKept(p);
    expect(await checkRows(p.userId)).toEqual([]);
  });
  it('is kept, and checked again later, when another gym invites it after the scan read that gym', async () => {
    const g = await gym(), other = await gym(), p = await unlinked(g), target = await home(other);
    const next = await duringScan(p, other, () => invite(other, target.household.id, p.email));
    expect(next).toEqual({ userIds: [p.userId], runAt: new Date('2026-11-06T12:01:00Z') });
    await expectKept(p);
    expect(await checkRows(p.userId)).toEqual([]);
  });

  /** Stands in for a cleanup that already decided to remove the login: it holds the row's lock until `release`. */
  function removing(userId: string, fate: 'blanks' | 'deletes' = 'blanks') {
    const held = gate(), release = gate();
    const done = db.system.db.transaction(async tx => {
      await tx.select({ id: authUser.id }).from(authUser).where(eq(authUser.id, userId)).for('update');
      held.open(); await release.opened;
      if (fate === 'deletes') await tx.delete(authUser).where(eq(authUser.id, userId));
      else await tx.update(authUser).set({ ...erasedLogin(userId), updatedAt: clock.now() }).where(eq(authUser.id, userId));
    });
    return { held: held.opened, release: release.open, done };
  }

  const origin = 'https://gym.example.test';
  /** Runs a sign-in that found the login before a cleanup blanked it, and gives its answer. */
  async function overlapping(userId: string, signIn: () => Promise<Response>) {
    const cleanup = removing(userId);
    await cleanup.held;
    const answer = signIn();
    await lockWait();
    cleanup.release();
    await cleanup.done;
    return answer;
  }
  it('refuses a password sign-in under way, as with a wrong password, and leaves no session on the blanked row', async () => {
    const g = await gym(), p = await unlinked(g);
    await db.system.db.delete(authSession).where(eq(authSession.userId, p.userId));
    const auth = createAuthService({ config, database: systemDatabase }).bind({ gymId: g.gymId, origin, clientIp: '192.0.2.9' });
    const answer = await overlapping(p.userId, () => auth.handler(new Request(`${origin}/api/auth/sign-in/email`, { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ email: p.email, password }) })));
    expect(answer.status).toBe(401);
    expect(await answer.json()).toMatchObject({ code: 'INVALID_EMAIL_OR_PASSWORD' });
    expect(answer.headers.getSetCookie()).toEqual([]);
    expect(await sessions(p.userId)).toEqual([]);
    expect(await login(p.userId)).toMatchObject(erasedLogin(p.userId));
  });
  it.each(['a login that has its Google account', 'a login Google would be added to'])('refuses a Google sign-in under way to %s, and leaves nothing on the blanked row', async which => {
    const g = await gym(), p = await unlinked(g), linked = which === 'a login that has its Google account', sub = uuidv7(), encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    await db.system.db.delete(authSession).where(eq(authSession.userId, p.userId));
    await db.system.db.update(authUser).set({ emailVerified: true }).where(eq(authUser.id, p.userId));
    if (linked) await db.system.db.insert(authAccount).values({ userId: p.userId, providerId: 'google', accountId: sub });
    const credential = { clientId: 'client.apps.googleusercontent.com', clientSecret: 'client-secret' }, passthrough = globalThis.fetch;
    const exchange = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (new URL(input instanceof Request ? input.url : input).origin !== 'https://oauth2.googleapis.com') return passthrough(input, init);
      const claims = { iss: 'https://accounts.google.com', aud: credential.clientId, iat: 1, exp: 4102444800, sub, email: p.email, email_verified: true, name: 'Erin' };
      return Response.json({ access_token: 'access', id_token: [encode({ alg: 'RS256', typ: 'JWT' }), encode(claims), 'signature'].join('.'), token_type: 'Bearer', expires_in: 3599, scope: 'openid email profile' });
    });
    try {
      const auth = createAuthService({ config, database: systemDatabase, google: createGoogleAuthExtension({ credentials: credential, database: systemDatabase }) })
        .bind({ gymId: g.gymId, origin, clientIp: '192.0.2.10' });
      const started = await auth.handler(new Request(`${origin}/api/auth/sign-in/social`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'google' }) }));
      const state = new URL((await started.json() as { url: string }).url).searchParams.get('state')!, cookie = started.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
      const answer = await overlapping(p.userId, () => auth.handler(new Request(`${origin}${googleCallbackPath}?code=consent&state=${state}`, { headers: { cookie } })));
      expect(answer.status).toBe(302);
      expect(answer.headers.get('location')).toBe(`${origin}/login?error=failed_to_create_session`);
      expect(answer.headers.getSetCookie().filter(value => value.includes('session_token') && !value.includes('Max-Age=0'))).toEqual([]);
    } finally { exchange.mockRestore(); }
    expect(await sessions(p.userId)).toEqual([]);
    expect((await credentials(p.userId)).map(row => row.providerId).sort()).toEqual(linked ? ['credential', 'google'] : ['credential']);
    expect(await login(p.userId)).toMatchObject(erasedLogin(p.userId));
  });
  it('loses a session and an account that a process stopped in the middle of a sign-in left on its blanked row', async () => {
    const g = await gym(), p = await unlinked(g);
    await db.system.db.update(authUser).set({ ...erasedLogin(p.userId), updatedAt: clock.now() }).where(eq(authUser.id, p.userId));
    await systemDatabase().insert(authAccount).values({ userId: p.userId, providerId: 'google', accountId: uuidv7() });
    expect(await sessions(p.userId)).toHaveLength(1);
    expect(await credentials(p.userId)).toHaveLength(2);
    // A repeated run clears them, and one more follows until no sign-in that read the old row can still be under way.
    expect(await createErasedLoginCleanup()(p.cleanup, clock)).toEqual({ userIds: [p.userId], runAt: new Date('2026-10-30T12:15:00Z') });
    expect([await sessions(p.userId), await credentials(p.userId)]).toEqual([[], []]);
    expect(await createErasedLoginCleanup()(p.cleanup, new TestClock('2026-10-30T12:15:00Z'))).toBeNull();
    expect(await login(p.userId)).toMatchObject(erasedLogin(p.userId));
  });
  const staff = createStaffInvitationService({ ...options, config: { ...config, tenancy: 'multi', passwordEnabled: false, passwordMode: 'off' } });
  it('never waits for a staff invitation that someone is accepting in another gym', async () => {
    const g = await gym(), other = await gym(), p = await unlinked(g, false);
    await staff.inviteStaff({ gymId: other.gymId, actorUserId: other.actor.userId, clock }, { email: p.email, role: 'coach', delivery: 'print' }, 'https://gym.example.test');
    // Accepting locks the invitation, then the login. A cleanup that held the login while it waited for the invitation would deadlock with it.
    const invitation = like(authVerification.identifier, `staff-invitation:${other.gymId}:%`);
    await db.system.db.transaction(async tx => {
      expect(await tx.select({ id: authVerification.id }).from(authVerification).where(invitation).for('update')).toHaveLength(1);
      expect(await createErasedLoginCleanup()(p.cleanup, clock)).toBeNull();
      expect(await tx.select({ id: authUser.id }).from(authUser).where(eq(authUser.id, p.userId)).for('update')).toHaveLength(1);
    });
    await expectKept(p);
    expect(await db.system.db.select().from(authVerification).where(invitation)).toHaveLength(1);
  });
  const attempts: [string, (g: Gym, p: Person) => Promise<unknown>][] = [
    ['a portal invitation', async (g, p) => invite(g, (await home(g)).household.id, p.email)],
    ['a staff invitation', async (g, p) => staff.inviteStaff({ gymId: g.gymId, actorUserId: g.actor.userId, clock }, { email: p.email, role: 'coach', delivery: 'print' }, 'https://gym.example.test')],
    ['a password claim', async (g, p) => {
      const link = await factory('signedLinks', g.gymId, { householdId: (await home(g)).household.id, purpose: 'onboarding', invoiceId: null, memberId: null, expiresAt: new Date('2026-11-01T00:00:00Z') });
      return invitations.claimOnboarding(g.gymId, link.id, { email: p.email, password }, clock);
    }],
    ['an owner setup', async (g, p) => createOwnerService({ accounts, sendMagicLink: async () => undefined, clock })(
      { gymId: g.gymId, email: p.email, name: 'Owner', origin: 'https://gym.example.test' })],
  ];
  it.each(attempts.flatMap(([name, attempt]) => [[name, 'blanks', attempt], [name, 'deletes', attempt]] as const))(
    'refuses %s that waited for a cleanup that %s the login, and the next try makes a new one', async (_name, fate, attempt) => {
    const g = await gym(), p = await unlinked(g, fate === 'blanks'), cleanup = removing(p.userId, fate);
    await cleanup.held;
    const waiting = attempt(g, p).then(() => null, (error: unknown) => error);
    await lockWait();
    cleanup.release();
    await cleanup.done;
    expect(await waiting).toMatchObject({ code: 'conflict' });
    await attempt(g, p);
    const [fresh] = await db.system.db.select({ id: authUser.id }).from(authUser).where(eq(authUser.email, p.email));
    expect(fresh!.id).not.toBe(p.userId);
  });
  it('refuses a link by the login\'s ID, made while the cleanup blanks it or later', async () => {
    const g = await gym(), p = await unlinked(g), target = await home(g), cleanup = removing(p.userId);
    const link = () => createHouseholdUsersService({ scope: db.forGym, clock })
      .create({ gymId: g.gymId, actor: { kind: 'system' } }, target.household.id, { userId: p.userId, scope: 'payer', memberId: null });
    await cleanup.held;
    const waiting = link().then(() => null, (error: unknown) => error);
    await lockWait();
    cleanup.release();
    await cleanup.done;
    expect(await waiting).toMatchObject({ code: 'conflict' });
    await expect(link()).rejects.toMatchObject({ code: 'conflict' });
    expect(await db.forGym(g.gymId, tx => tx.select().from(householdUsers).where(eq(householdUsers.userId, p.userId)))).toEqual([]);
  });
});

/** An erasure can't tell whose a payer login that names nobody is (as `/join` creates it), so revoking it removes the sign-in. */
describe('a revoked payer login', () => {
  const users = createHouseholdUsersService({ scope: db.forGym, clock });
  /** A person with a portal login, a payer login naming nobody unless the options say whose; a member of the household is erased. */
  async function payer(g: Gym, { scope = 'payer', named = false, erased = true }: { scope?: 'payer' | 'member'; named?: boolean; erased?: boolean } = {}) {
    const p = await person(g), other = await factory('members', g.gymId, { householdId: p.household.id });
    const [link] = await db.forGym(g.gymId, tx => tx.update(householdUsers).set({ scope, memberId: named || scope === 'member' ? other.id : null })
      .where(eq(householdUsers.userId, p.userId)).returning({ id: householdUsers.id }));
    // The erasure keeps this login, which doesn't name the member it erases.
    if (erased) await drain(await remove(g, p, 'erase'));
    return { ...p, linkId: link!.id };
  }
  type Payer = Awaited<ReturnType<typeof payer>>;
  const revoke = (as: Gym, p: { household: { id: string } }, linkId: string) =>
    users.revoke({ gymId: as.gymId, actor: { kind: 'user', userId: as.actor.userId } }, p.household.id, linkId);
  const cleanUp = () => drain(queueWith());
  const cleanups = async (g: Gym) => (await db.forGym(g.gymId, tx => tx.select({ payload: jobRows.payload }).from(jobRows).where(eq(jobRows.name, removeErasedLoginsJob))))
    .map(job => (job.payload as { value: { userIds: string[] } }).value);
  const linksOf = (g: Gym, p: Payer) => db.forGym(g.gymId, tx => tx.select({ id: householdUsers.id }).from(householdUsers).where(eq(householdUsers.userId, p.userId)));
  const audited = (g: Gym, userId: string) => db.forGym(g.gymId, tx => writeAudit(tx, { gymId: g.gymId, actorKind: 'user', actorUserId: userId,
    action: 'test.acted', targetType: 'user', targetId: userId, occurredAt: clock.now() }));

  it('loses its identity, password account and sessions, and the job run again removes nothing more', async () => {
    const g = await gym(), p = await payer(g), bystander = await person(g);
    // The erasure left it all.
    await expectKept(p);
    await revoke(g, p, p.linkId);
    // Queued with the revoke, not run by it.
    expect(await login(p.userId)).toBeDefined();
    const queued = (await cleanups(g)).filter(cleanup => cleanup.userIds.includes(p.userId));
    expect(queued).toHaveLength(1);
    await cleanUp();
    expect(await login(p.userId)).toBeUndefined();
    expect(await sessions(p.userId)).toEqual([]);
    expect(await credentials(p.userId)).toEqual([]);
    expect(await holding(p.email)).toEqual([]);
    await expectKept(bystander);
    const again = await accounts.createPasswordUser(g.gymId, p.email, 'New person', password, clock);
    await createErasedLoginCleanup()({ gymId: g.gymId, householdId: p.household.id, memberId: p.member.id, household: false, erasedAt: clock.now(), userIds: [p.userId] }, clock);
    expect(await login(again.userId)).toMatchObject({ email: p.email });
    expect(await credentials(again.userId)).toHaveLength(1);
  });
  it('is blanked, without its password and sessions, when history points at it', async () => {
    const g = await gym(), p = await payer(g);
    await audited(g, p.userId);
    await revoke(g, p, p.linkId);
    await cleanUp();
    expect(await login(p.userId)).toMatchObject({ ...erasedLogin(p.userId), emailVerified: false });
    expect([await sessions(p.userId), await credentials(p.userId), await holding(p.email)]).toEqual([[], [], []]);
  });
  it.each(holders)('keeps its identity whole with %s', async (_name, hold) => {
    const g = await gym(), p = await payer(g);
    await hold(g, p);
    await audited(g, p.userId);
    await revoke(g, p, p.linkId);
    await cleanUp();
    expect((await cleanups(g)).filter(cleanup => cleanup.userIds.includes(p.userId)).length).toBeGreaterThan(0);
    await expectKept(p);
  });
  it.each([
    ['names a member', { named: true }],
    ['is a member’s own', { scope: 'member' as const }],
    ['is in a household with no erased member', { erased: false }],
  ])('keeps its identity, and queues nothing, when it %s', async (_name, setup) => {
    const g = await gym(), p = await payer(g, setup), before = await cleanups(g);
    await revoke(g, p, p.linkId);
    expect(await linksOf(g, p)).toEqual([]);
    expect(await cleanups(g)).toEqual(before);
    await cleanUp();
    await expectKept(p);
  });
  it('is not found from another gym, which queues nothing', async () => {
    const g = await gym(), other = await gym(), p = await payer(g), theirs = await payer(other);
    const before = [await cleanups(g), await cleanups(other)];
    await expect(revoke(other, p, p.linkId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(revoke(other, theirs, p.linkId)).rejects.toMatchObject({ code: 'not_found' });
    expect([await cleanups(g), await cleanups(other)]).toEqual(before);
    expect(await linksOf(g, p)).toEqual([{ id: p.linkId }]);
    await cleanUp();
    await expectKept(p);
  });
  it('waits for an erasure under way in its household, and then loses its identity', async () => {
    const g = await gym(), p = await payer(g, { erased: false }), locked = gate(), release = gate();
    // As the erasure does: the household's lock, held until the member's erasure commits.
    const erasing = db.forGym(g.gymId, async tx => {
      await tx.select({ id: households.id }).from(households).where(eq(households.id, p.household.id)).for('update');
      await tx.update(members).set({ anonymizedAt: clock.now() }).where(eq(members.id, p.member.id));
      locked.open(); await release.opened;
    });
    await locked.opened;
    const revoking = revoke(g, p, p.linkId);
    // The two transactions hold both of the app pool's connections.
    await lockWait(db.system.db);
    release.open();
    await Promise.all([erasing, revoking]);
    await cleanUp();
    expect(await login(p.userId)).toBeUndefined();
  });
});
