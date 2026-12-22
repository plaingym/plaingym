// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
// eslint-disable-next-line database/system-tables -- Counts lock waits, so each step starts once the one before it waits.
import { eq, sql } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- The races are between a login's row and its household's, in real PostgreSQL.
import { authUser, authVerification, households, members, uuidv7, type forGym } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- A test-only system-context pool with room for both sides of a race.
import { openConnection, scopedDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, createTranslator, errorResponse } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { TestClock } from '../../core/clock.js';
import type { RequestEnvironment } from '../../core/context.js';
import { configureAccountLimitKey } from '../../infra/auth/account-limit-key.js';
import { createEmailChangeService } from '../../infra/auth/email-change.js';
import { createPortalInvitationStore } from '../../infra/auth/portal-invitations.js';
import { FakeEmail } from '../../infra/email/index.js';
import { createAccountRoutes } from '../staff/auth.account.js';
import { authorize } from '../staff/auth.permissions.js';
import { assertPortalLoginTarget } from './household-users.js';
import { createMembersService } from './members.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-22T12:00:00Z');
const t = createTranslator(locales.en ?? {}), child = '2010-05-01', newAddress = () => uuidv7() + '@example.test';
// The test database's system pool has one connection; the two sides of a race and the lock-wait probe need their own.
let auth: ReturnType<typeof openConnection>;
beforeAll(() => {
  configureAccountLimitKey('staff-notes-race-test-secret-at-least-32-characters');
  auth = openConnection(db.appUrl, 4, 'system');
});
afterAll(async () => { await auth?.close(); });
/** Transactions on that pool, whose connections also see the sign-in tables, as the auth modules open them. */
const authScope: typeof forGym = (gymId, fn) => scopedDatabase(auth.db).forGym(gymId, fn);
const store = createPortalInvitationStore(() => auth.db);
/** A point a transaction stops at: `reached` once it is there, until `pass`. */
function gate() {
  const reached = Promise.withResolvers<void>(), pass = Promise.withResolvers<void>();
  return { reached: reached.promise, pass: () => pass.resolve(), stop: async () => { reached.resolve(); await pass.promise; } };
}
/** Resolves once a transaction waits for another's lock. */
const waiting = () => expect.poll(async () => {
  // eslint-disable-next-line database/system-tables -- The lock-wait probe.
  const [row] = await db.system.db.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`);
  return row!.n;
}, { timeout: 5000, interval: 10 }).toBeGreaterThan(0);

/** A front desk user whose payer login names nobody, and the one member of its household. */
async function fixture(person: { email?: 'own'; dateOfBirth?: string } = { dateOfBirth: child }) {
  const gymId = uuidv7();
  await factory('gyms', gymId);
  const login = await factory('householdUsers', gymId, { scope: 'payer', memberId: null }), userId = login.userId, home = login.householdId;
  await factory('staffRoles', gymId, { userId, role: 'front_desk' });
  const addressNow = async () => (await db.system.db.select({ email: authUser.email }).from(authUser).where(eq(authUser.id, userId)))[0]!.email;
  const address = await addressNow();
  const member = await factory('members', gymId, { householdId: home, dateOfBirth: person.dateOfBirth ?? null, email: person.email ? address : null });
  const setEmail = (email: string | null) => db.forGym(gymId, tx => tx.update(members).set({ email }).where(eq(members.id, member.id)));
  const context = { gymId, actor: { kind: 'user' as const, userId } };
  return { gymId, userId, home, member, address, addressNow, setEmail, context, people: () => db.forGym(gymId, tx => tx.$count(members, eq(members.householdId, home))) };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
/** A link sent to the login's new address, and the account route that opens it. `held` stops the change once the rule has passed. */
async function addressChange(f: Fixture, { to = newAddress(), held, scope = db.forGym }: { to?: string; held?: ReturnType<typeof gate>; scope?: typeof forGym } = {}) {
  const email = new FakeEmail(), changes = createEmailChangeService({ config: { tenancy: 'single' }, database: () => auth.db });
  const mail = async () => ({ origin: 'https://gym.example.test', email, gymName: 'Test Gym', t });
  const token = () => new URL(/https?:\/\/\S+/.exec(email.messages.at(-1)!.text)![0]).hash.slice(1);
  await changes.request({ gymId: f.gymId, userId: f.userId, sessionId: null, newEmail: to, clock, mail, passwordLogin: false });
  await changes.confirm({ gymId: f.gymId, token: token(), sessionUserId: null, clock, mail });
  const link = token(), app = new OpenAPIHono<RequestEnvironment>();
  app.onError((error, context) => context.json(errorResponse(error, 'test'), error instanceof AppError ? error.status : 500));
  app.use('*', async (context, next) => {
    context.set('context', { requestId: 'test', gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() }, principal: { kind: 'anonymous' }, clock });
    await next();
  });
  const service: typeof changes = { ...changes, confirm: input => changes.confirm({ ...input, rule: async (tx, change) => { await input.rule?.(tx, change); await held?.stop(); } }) };
  for (const route of createAccountRoutes({ service, mail, scope, smtpConfigured: async () => true })) route.mount(app, authorize);
  return { to, open: () => app.request('/api/account/email/confirm', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: link }) }) };
}
const lockHome = (tx: Parameters<Parameters<typeof forGym>[1]>[0], home: string) => tx.select({ id: households.id }).from(households).where(eq(households.id, home)).for('update');
const refusal = { error: { code: 'forbidden', details: { reason: ['opens_own_notes'] } } };
const second = (f: Fixture) => ({ householdId: f.home, firstName: 'New', lastName: 'Person', status: 'active' as const });

describe('a sign-in address change beside a change of the household', () => {
  it('waits for a second member being added by the same user, without holding the login that write needs, and is then refused', async () => {
    const f = await fixture(), change = await addressChange(f), adding = gate();
    await f.setEmail(f.address);
    const service = createMembersService({ scope: db.forGym, clock, withLoginEmail: (gymId, run) => store.withLoginEmail(gymId, async (tx, loginEmail) => {
      await lockHome(tx, f.home); await adding.stop(); return run(tx, loginEmail);
    }) });
    // The write holds the household and has yet to write its audit row, which references the login.
    const added = service.createMember(f.context, second(f));
    await adding.reached;
    const opened = change.open();
    try { await waiting(); } finally { adding.pass(); }
    expect(await added).toMatchObject({ householdId: f.home });
    const response = await opened;
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject(refusal);
    expect(await f.addressNow()).toBe(f.address);
  });
  it('makes a second member being added wait, which is then refused by the new address', async () => {
    const f = await fixture(), held = gate(), change = await addressChange(f, { held }), opened = change.open();
    await held.reached;
    // A colleague gives the child the address the login is leaving.
    await f.setEmail(f.address);
    const added = createMembersService({ scope: db.forGym, clock, withLoginEmail: store.withLoginEmail }).createMember(f.context, second(f));
    added.catch(() => undefined);
    try { await waiting(); } finally { held.pass(); }
    expect((await opened).status).toBe(200);
    await expect(added).rejects.toMatchObject({ code: 'forbidden', details: { reason: ['opens_own_notes'] } });
    expect(await f.addressNow()).toBe(change.to);
    expect(await f.people()).toBe(1);
  });
  it('is seen by a birth date change that already asked for the old address', async () => {
    // Without a birth date they count as an adult, so the address may change; as a child only the address would hide the notes.
    const f = await fixture({ email: 'own' }), held = gate(), asked = gate(), change = await addressChange(f, { held });
    await factory('members', f.gymId, { householdId: f.home, dateOfBirth: '2016-05-01' });
    const service = createMembersService({ scope: db.forGym, clock, withLoginEmail: async (gymId, run) => { await asked.stop(); return store.withLoginEmail(gymId, run); } });
    const born = service.updateMember(f.context, f.member.id, { revision: 1, dateOfBirth: child });
    born.catch(() => undefined);
    await asked.reached;
    const opened = change.open();
    await held.reached;
    asked.pass();
    try { await waiting(); } finally { held.pass(); }
    expect((await opened).status).toBe(200);
    await expect(born).rejects.toMatchObject({ code: 'forbidden', details: { reason: ['own_birth_date'] } });
    expect(await db.forGym(f.gymId, async tx => (await tx.select({ dateOfBirth: members.dateOfBirth }).from(members).where(eq(members.id, f.member.id)))[0]))
      .toEqual({ dateOfBirth: null });
  });
});

describe('a sign-in address change beside an accepted portal invitation to the household', () => {
  /** Accepts a payer invitation, stopping with the login locked, before the household is, or with both. */
  async function acceptance(f: Fixture, userId: string, stopped: { before?: ReturnType<typeof gate>; after?: ReturnType<typeof gate> }) {
    await authScope(f.gymId, tx => store.issue(tx, f.gymId, { userId, householdId: f.home, scope: 'payer', memberId: null }, clock));
    const [invitation] = await db.system.db.select({ id: authVerification.id }).from(authVerification).where(eq(authVerification.householdId, f.home));
    return store.redeem({ gymId: f.gymId, invitationId: invitation!.id, userId, clock }, async tx => {
      await stopped.before?.stop();
      await assertPortalLoginTarget(tx, f.home, null, 'payer', clock);
      await stopped.after?.stop();
    });
  }
  it('lets another login\'s acceptance wait for the change', async () => {
    const f = await fixture(), held = gate(), before = gate(), change = await addressChange(f, { held });
    const accepted = acceptance(f, (await factory('authUser', f.gymId)).id, { before });
    await before.reached;
    const opened = change.open();
    await held.reached;
    before.pass();
    try { await waiting(); } finally { held.pass(); }
    expect((await opened).status).toBe(200);
    await accepted;
    expect(await f.addressNow()).toBe(change.to);
  });
  it('waits for another login\'s acceptance, then applies', async () => {
    const f = await fixture(), after = gate(), change = await addressChange(f);
    const accepted = acceptance(f, (await factory('authUser', f.gymId)).id, { after });
    await after.reached;
    const opened = change.open();
    try { await waiting(); } finally { after.pass(); }
    await accepted;
    expect((await opened).status).toBe(200);
    expect(await f.addressNow()).toBe(change.to);
  });
  it('takes its turn on the login with the same login\'s acceptance', async () => {
    const f = await fixture(), before = gate(), change = await addressChange(f), accepted = acceptance(f, f.userId, { before });
    await before.reached;
    const opened = change.open();
    try { await waiting(); } finally { before.pass(); }
    await accepted;
    expect((await opened).status).toBe(200);
    expect(await f.addressNow()).toBe(change.to);
  });
  it('doesn\'t hold the household while it waits for the new address, which a new login joining the household just took', async () => {
    const f = await fixture(), to = newAddress(), joining = gate(), change = await addressChange(f, { to });
    // As a password-mode onboarding claim: the new login first, then the household.
    const joined = authScope(f.gymId, async tx => {
      await tx.insert(authUser).values({ email: to, name: 'New payer', createdAt: clock.now(), updatedAt: clock.now() });
      await joining.stop();
      await lockHome(tx, f.home);
    });
    await joining.reached;
    const opened = change.open();
    try { await waiting(); } finally { joining.pass(); }
    await joined;
    expect((await opened).status).toBe(409);
    expect(await f.addressNow()).toBe(f.address);
  });
});

it('gives up on a household that stays busy, with the link still usable', async () => {
  // The waits between attempts return at once, so each attempt finds the household held.
  let waits = 0;
  const f = await fixture(), holding = gate(), change = await addressChange(f, { scope: (async () => { waits++; }) as unknown as typeof forGym });
  const holder = db.forGym(f.gymId, async tx => { await lockHome(tx, f.home); await holding.stop(); });
  await holding.reached;
  try {
    const response = await change.open();
    expect(response.status).toBe(503);
    // The page then says to try again; a reason would name another cause.
    expect((await response.json() as { error: { details?: unknown } }).error.details).toBeUndefined();
    expect(waits).toBe(3);
    expect(await f.addressNow()).toBe(f.address);
  } finally { holding.pass(); await holder; }
  expect((await change.open()).status).toBe(200);
  expect(await f.addressNow()).toBe(change.to);
});

it('neither reads nor waits for a household the same login pays for in another gym', async () => {
  const f = await fixture(), otherGym = uuidv7(), holding = gate(), change = await addressChange(f);
  await factory('gyms', otherGym);
  const other = await factory('householdUsers', otherGym, { userId: f.userId, scope: 'payer', memberId: null });
  await factory('staffRoles', otherGym, { userId: f.userId, role: 'front_desk' });
  await factory('members', otherGym, { householdId: other.householdId, dateOfBirth: child, email: f.address });
  const holder = db.forGym(otherGym, async tx => { await lockHome(tx, other.householdId); await holding.stop(); });
  await holding.reached;
  try { expect((await change.open()).status).toBe(200); } finally { holding.pass(); await holder; }
  expect(await f.addressNow()).toBe(change.to);
});
