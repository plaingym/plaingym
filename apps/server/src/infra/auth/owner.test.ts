// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- One test reads backend PIDs to verify an owner step waits for the gym's row.
import { eq, sql } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- One test suspends and deletes a gym while its create is running.
import { authUser, authAccount, gyms, staffRoles, auditEvents, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { isInTransaction } from '@plaingym/shared/transaction';
import { createOwnerService } from '../../areas/staff/auth.owner.js';
import { createGymService, createGymsCommand } from '../../cli/gyms.js';
import { initializeDatabase, closeDatabase } from '@plaingym/db/client';
import { captureSmtp } from '../email/test-smtp.js';
import { TestClock } from '../../core/clock.js';
import { parseEncryptionKey } from '../../core/secrets.js';
import { ownerProvisionedAction, provisionedOwners } from '../../core/tenancy-bootstrap.js';
import { createAccountService } from './accounts.js';
import { createAuthService } from './service.js';
import { authConfig } from './config.js';
import { passwordAdapter } from './password.js';

const database = useTestDatabase(), factory = createFactories(database);
const clock = new TestClock('2026-10-22Z');
const config = authConfig({ AUTH_SECRET: 'owner-bootstrap-test-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on' }, false);
const accounts = createAccountService(config, () => database.system.db);

it('resumes gym creation after failed delivery, reuses one identity and owner, and sends a verifiable gym-bound link', async () => {
  const links: string[] = [];
  let failDelivery = true;
  const auth = createAuthService({ config, database: () => database.system.db, sendMagicLink: async ({ url }) => {
    expect(isInTransaction()).toBe(false);
    if (failDelivery) throw new Error('SMTP unavailable');
    links.push(url);
  } });
  const provisionOwner = createOwnerService({ accounts, clock, sendMagicLink: async (input) => {
    const roles = await database.forGym(input.gymId, (tx) => tx.select().from(staffRoles));
    expect(roles).toMatchObject([{ role: 'owner' }]);
    await auth.bind({ gymId: input.gymId, origin: input.origin, clientIp: '127.0.0.1' }).sendLoginLink(input.email);
  } });
  const create = createGymService({ mode: 'multi', system: database.forSystem, key: parseEncryptionKey('ab'.repeat(32)), clock, provisionOwner });
  const input = { name: 'Retry Gym', slug: 'retry-gym', hostname: 'retry.example.test', ownerEmail: 'OWNER@Example.test', timezone: 'UTC', currency: 'USD' };
  await expect(create(input)).rejects.toThrow();
  failDelivery = false;
  const result = await create(input);
  // Once the owner was set up and emailed, an identical repeat grants and sends nothing.
  await expect(create(input)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['already_created'] } });
  expect(result.delivery).toBe('email');
  const users = await database.system.db.select().from(authUser).where(eq(authUser.email, 'owner@example.test'));
  expect(users).toHaveLength(1);
  expect(await database.forGym(result.gymId, (tx) => tx.select().from(staffRoles))).toHaveLength(1);
  const audits = await database.forGym(result.gymId, (tx) => tx.select().from(auditEvents));
  // One create is one operator action: every row it writes names the operator.
  for (const action of ['gym.created', 'auth.user_created', 'auth.owner_provisioned'])
    expect(audits.filter((event) => event.action === action)).toMatchObject([{ actorKind: 'operator', actorUserId: null }]);
  expect(links).toHaveLength(1); // The failed send's retry sends once; credentials and grants are never duplicated.
  const bound = auth.bind({ gymId: result.gymId, origin: 'https://retry.example.test', clientIp: '127.0.0.1' });
  const verified = await bound.handler(new Request(links[0]!));
  expect(verified.status).toBe(302);
  const cookie = verified.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
  expect(await bound.getSession(new Request('https://retry.example.test/api/auth/get-session', { headers: { cookie } }))).toEqual({ userId: result.userId });
});

it('concurrently provisions one owner per gym without sharing another gym role', async () => {
  const gymId = uuidv7(), otherGym = uuidv7();
  await factory('gyms', gymId); await factory('gyms', otherGym);
  const provision = createOwnerService({ accounts, clock, sendMagicLink: async () => {} });
  const input = { gymId, email: 'concurrent@example.test', name: 'Owner', origin: 'https://concurrent.example.test' };
  const results = await Promise.all(Array.from({ length: 5 }, () => provision(input)));
  expect(new Set(results.map((result) => result.userId)).size).toBe(1);
  expect(await database.forGym(gymId, (tx) => tx.select().from(staffRoles))).toHaveLength(1);
  expect(await database.forGym(otherGym, (tx) => tx.select().from(staffRoles))).toEqual([]);
  const audits = await database.forGym(gymId, (tx) => tx.select().from(auditEvents));
  expect(audits.filter((event) => event.action === 'auth.owner_provisioned')).toHaveLength(1);
});

/**
 * Runs `step` while another transaction holds the gym's row, and once `step` waits for that row, commits `change` in
 * the holding transaction. Answers what `step` answered, or the error it threw.
 */
async function overlapping(gymId: string, change: (tx: Transaction) => Promise<unknown>, step: () => Promise<unknown>): Promise<unknown> {
  const locked = Promise.withResolvers<number>(), release = Promise.withResolvers<void>();
  const holder = database.forGym(gymId, async (tx) => {
    // eslint-disable-next-line database/system-tables -- The holder's backend PID, for the lock-wait probe.
    const { pid } = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`))[0]!;
    expect(await provisionedOwners(tx, gymId)).toEqual([]);
    locked.resolve(pid);
    await release.promise;
    await change(tx);
  });
  holder.catch(locked.reject);
  const pid = await locked.promise;
  const outcome = step().catch((error: unknown) => error);
  try {
    // From the gym pool: the waiting step may hold the only system connection.
    await expect.poll(() => database.forGym(gymId, async (tx) =>
      // eslint-disable-next-line database/system-tables -- The lock-wait probe.
      (await tx.execute<{ n: number }>(sql`select count(*)::int as n from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`))[0]!.n),
    { timeout: 5000 }).toBe(1);
  } finally { release.resolve(); await holder; }
  return outcome;
}

it.each(['suspended', 'deleting'] as const)('makes no login or owner and sends nothing when the gym becomes %s during its create, which a retry can finish once it is active', async (status) => {
  const send = vi.fn(async () => {}), provision = createOwnerService({ accounts, clock, sendMagicLink: send });
  let gymId = '';
  const service = (provisionOwner: typeof provision) =>
    createGymService({ mode: 'multi', demo: false, system: database.forSystem, key: parseEncryptionKey('ab'.repeat(32)), clock, provisionOwner });
  const input = { name: 'Overlap Gym', slug: `overlap-${status}`, hostname: `overlap-${status}.example.test`, ownerEmail: `overlap-${status}@example.test`,
    timezone: 'UTC', currency: 'USD' };
  // The status changes after the create saved the gym, while its owner step waits for the gym's row.
  const create = service(async (owner) => {
    gymId = owner.gymId;
    const outcome = await overlapping(gymId, (tx) => tx.update(gyms).set({ status }).where(eq(gyms.id, gymId)), () => provision(owner));
    if (outcome instanceof Error) throw outcome;
    return outcome as Awaited<ReturnType<typeof provision>>;
  });
  await expect(create(input)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['details_mismatch'] } });
  expect(await accounts.findUserByEmail(input.ownerEmail)).toBeNull();
  expect(await database.forGym(gymId, (tx) => tx.select().from(staffRoles))).toEqual([]);
  expect(send).not.toHaveBeenCalled();
  await database.forGym(gymId, (tx) => tx.update(gyms).set({ status: 'active' }).where(eq(gyms.id, gymId)));
  expect(await service(provision)(input)).toMatchObject({ gymId, delivery: 'email' });
  expect(await database.forGym(gymId, (tx) => tx.select().from(staffRoles))).toMatchObject([{ role: 'owner' }]);
  expect(send).toHaveBeenCalledTimes(1);
});

it('makes no login and sends nothing when the gym is already gone at the owner step', async () => {
  const send = vi.fn(async () => {}), provision = createOwnerService({ accounts, clock, sendMagicLink: send });
  const gone = { gymId: uuidv7(), name: 'Owner', origin: 'https://gone.example.test' }, email = 'gone-owner@example.test';
  const login = await factory('authUser', gone.gymId);
  await expect(provision({ ...gone, email: login.email })).rejects.toMatchObject({ code: 'conflict', details: { reason: ['details_mismatch'] } });
  // A new login's own audit row, which names the gym, fails first.
  await expect(provision({ ...gone, email })).rejects.toThrow();
  expect(await accounts.findUserByEmail(email)).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('grants an existing login once when an overlapping repeat waits until after the owner was removed', async () => {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const login = await factory('authUser', gymId), send = vi.fn(async () => {});
  const provision = createOwnerService({ accounts, clock, sendMagicLink: send });
  const input = { gymId, email: login.email, name: 'Owner', origin: 'https://overlap.example.test' };
  // The holder stands for the first owner step and the removal after it: it has the gym's row, and commits the record
  // that the owner was made with no role left.
  const repeat = await overlapping(gymId, (tx) => writeAudit(tx, { gymId, actorKind: 'system', action: ownerProvisionedAction, targetType: 'user',
    targetId: login.id, occurredAt: clock.now() }), () => provision(input));
  expect(repeat).toMatchObject({ code: 'conflict', details: { reason: ['already_created'] } });
  expect(await database.forGym(gymId, (tx) => tx.select().from(staffRoles))).toEqual([]);
  expect(send).not.toHaveBeenCalled();
});

it('makes no login or owner for the old address when the owner changed their sign-in email before a retry', async () => {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const send = vi.fn(async () => {}).mockRejectedValueOnce(new Error('SMTP unavailable'));
  const provision = createOwnerService({ accounts, clock, sendMagicLink: send });
  const input = { gymId, email: 'before-move@example.test', name: 'Owner', origin: 'https://moved.example.test' };
  await expect(provision(input)).rejects.toThrow('SMTP unavailable');
  const owner = (await accounts.findUserByEmail(input.email))!;
  await database.system.db.update(authUser).set({ email: 'after-move@example.test' }).where(eq(authUser.id, owner.id));
  await expect(provision(input)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['already_created'], gymId: [gymId] } });
  expect(await accounts.findUserByEmail(input.email)).toBeNull();
  expect(await database.forGym(gymId, (tx) => tx.select().from(staffRoles))).toMatchObject([{ userId: owner.id, role: 'owner' }]);
  expect(send).toHaveBeenCalledTimes(1);
});

it('does not replace an existing staff role and rolls back new identities if the owner write fails', async () => {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const existing = await factory('authUser', gymId);
  await factory('staffRoles', gymId, { userId: existing.id, role: 'coach' });
  const provision = createOwnerService({ accounts, clock, sendMagicLink: async () => { throw new Error('must not send'); } });
  await expect(provision({ gymId, email: existing.email, name: 'Owner', origin: 'https://example.test' })).rejects.toMatchObject({ code: 'conflict' });
  const email = 'rollback-owner@example.test';
  await expect(provision({ gymId: uuidv7(), email, name: 'Owner', origin: 'https://example.test' })).rejects.toThrow();
  expect(await accounts.findUserByEmail(email)).toBeNull();
});

it('supports password setup retries without resetting credentials or duplicating the owner', async () => {
  const gymId = uuidv7(); await factory('gyms', gymId);
  const provision = createOwnerService({ accounts, clock, sendMagicLink: async () => { throw new Error('must not send'); } });
  const input = { gymId, email: 'setup-owner@example.test', name: 'Owner', origin: 'https://example.test', password: 'setup-password-123' };
  const result = await provision(input);
  expect(await provision(input)).toEqual(result);
  await expect(provision({ ...input, password: 'replacement-password' })).rejects.toMatchObject({ code: 'conflict' });
  const [credential] = await database.system.db.select().from(authAccount).where(eq(authAccount.userId, result.userId));
  expect(await passwordAdapter.verify({ hash: credential!.password!, password: input.password })).toBe(true);
  expect(await database.forGym(gymId, (tx) => tx.select().from(staffRoles))).toHaveLength(1);
});

it('runs the default gyms-create command through account provisioning and SMTP without an invitation hook', async () => {
  const smtp = await captureSmtp();
  await initializeDatabase(database.appUrl);
  for (const [name, value] of Object.entries({ AUTH_SECRET: config.secret, AUTH_PASSWORD_LOGIN: 'off', TENANCY: 'multi',
    APP_ENCRYPTION_KEY: 'ab'.repeat(32), SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtp.port), SMTP_SECURITY: 'plain',
    SMTP_FROM: 'login@example.test', SMTP_USER: '', SMTP_PASS: '' })) vi.stubEnv(name, value);
  try {
    const stdout = vi.fn(), stderr = vi.fn();
    const command = createGymsCommand();
    const args = ['create', 'default-gym', 'default.example.test', 'default-owner@example.test', 'Default Gym', 'UTC', 'USD'];
    expect(await command.run(args, { stdout, stderr })).toBe(0);
    expect(stderr).not.toHaveBeenCalled();
    const result = JSON.parse(String(stdout.mock.calls[0]![0])) as { gymId: string; userId: string; delivery: string };
    expect(result.delivery).toBe('email');
    expect(await accounts.findUserByEmail('default-owner@example.test')).toEqual({ id: result.userId });
    expect(smtp.messages).toHaveLength(1);
    expect(smtp.messages[0]).toContain('https://default.example.test/api/auth/magic-link/verify');
    expect(String(stdout.mock.calls[0]![0])).not.toContain('token');
    // The same command again says in plain words that the gym exists, and sends nothing.
    expect(await command.run(args, { stdout, stderr })).toBe(1);
    expect(stdout).toHaveBeenCalledTimes(1);
    expect(stderr).toHaveBeenCalledExactlyOnceWith('This gym was already created and its first owner set up; nothing was granted or sent');
    expect(smtp.messages).toHaveLength(1);
  } finally { vi.unstubAllEnvs(); await closeDatabase(); await smtp.close(); }
});
