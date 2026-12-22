// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, it, vi } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { gyms, gymDomains, kioskDevices, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables -- verify the composed demo policy preserves queued rows and attempt counts
import { jobs } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { demoCreationResponse } from '@plaingym/shared/contracts';
import { createGymDeleteService } from '../areas/settings/gym-delete.js';
import { TestClock } from '../core/clock.js';
import { createGymJobPolicy } from '../core/tenancy-jobs.js';
import type { GymContext } from '../core/context.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { createDemoService } from './service.js';
import { createDemoPool } from './pool.js';
import { sandboxSettings } from './config.js';
import { registerDemoCleanup } from './demo.jobs.js';

const db = useTestDatabase();
beforeEach(async () => { await db.forSystem(tx => tx.delete(gyms)); });
function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(seedRevision?: string) {
  const config = { enabled: true, domain: 'demo.example.test', maxSandboxes: 20, poolSize: 1, idleHours: 2 };
  const clock = new TestClock('2026-11-14T12:00:00Z'), key = Buffer.alloc(32, 17);
  const identities = { seed: vi.fn(async () => {}), login: vi.fn(async () => new Response(null, { status: 303, headers: { location: '/admin', 'set-cookie': 'session=demo; Secure; HttpOnly' } })) };
  const seed = vi.fn(async (_context: GymContext) => {});
  const removeUploads = vi.fn(async (_gymId: string) => {});
  const makeService = (revision = seedRevision, scope: typeof db.forGym = db.forGym) => createDemoService({ config, key, clock, identities, seed, scope, system: db.forSystem,
    deletion: createGymDeleteService({ clock, scope: db.forGym, system: db.forSystem, removeUploads }), ...(revision ? { seedRevision: revision } : {}) });
  const service = makeService();
  const makePool = (overrides: Partial<Parameters<typeof createDemoPool>[0]> = {}) => createDemoPool({ config, key, clock, service, scope: db.forGym, system: db.forSystem, ...overrides });
  const pool = makePool();
  return { config, clock, service, pool, makePool, makeService, seed, identities, removeUploads };
}
const rows = () => db.forSystem(tx => tx.select().from(gyms));
const orderedRows = () => db.forSystem(tx => tx.select().from(gyms).orderBy(asc(gyms.createdAt), asc(gyms.id)));
const create = async (f: ReturnType<typeof fixture>, role = 'owner', page = '/admin') => {
  const result = await f.pool.request({ role, page });
  if ('pending' in result) throw new Error('Expected a ready copy');
  return result;
};
async function holdGymJob(f: ReturnType<typeof fixture>, gymId: string) {
  const queue = new PostgresJobs({ database: { forGym: db.forGym, forSystem: db.forSystem }, clock: f.clock });
  const started = latch(), held = latch();
  queue.handle('pool.hold', async () => { started.resolve(); await held.promise; });
  await queue.enqueue('pool.hold', {}, { gymId, timezone: 'UTC' });
  const running = queue.runNext(); await started.promise;
  return async () => { held.resolve(); await running; };
}

it('gives the only ready gym to the oldest of two tickets before accepting a newcomer', async () => {
  const f = fixture();
  const first = await f.pool.request({ role: 'coach', page: '/admin/schedule' });
  const second = await f.pool.request({ role: 'student', page: '/portal' });
  if (!('pending' in first) || !('pending' in second)) throw new Error('Expected tickets');
  const ready = await f.service.reserve('pool'); await f.service.prepare(ready.gymId);
  const third = await f.makePool().request({});
  expect(third).toHaveProperty('pending', true);
  const complete = await f.pool.progress(first.ticket);
  expect(complete).toMatchObject({ gymId: ready.gymId });
  expect(await f.pool.progress(second.ticket)).toHaveProperty('pending', true);
  if (!('gymId' in complete)) throw new Error('Expected allocation');
  expect((await f.pool.handoff(complete.gymId, complete.handoffToken, '192.0.2.1')).redirect).toBe('/admin/schedule');
  expect(f.identities.login).toHaveBeenLastCalledWith(ready.gymId, { role: 'coach' }, ready.origin, '192.0.2.1');
});

it('keeps a recovered ticket ahead of later visitors when replacement creates a newer gym row', async () => {
  const f = fixture(), first = await f.pool.request({}), second = await f.pool.request({});
  if (!('pending' in first) || !('pending' in second)) throw new Error('Expected tickets');
  const original = (await rows()).find(row => sandboxSettings(row.settings)?.kind === 'queued')!;
  const interrupted = { ...sandboxSettings(original.settings)!, seedStartedAt: f.clock.now().toISOString() };
  await db.forGym(original.id, tx => tx.update(gyms).set({ settings: { demo: interrupted } }).where(eq(gyms.id, original.id)));
  await f.pool.recoverSeed({ gymId: original.id, demo: interrupted });
  const ready = await f.service.reserve('pool'); await f.service.prepare(ready.gymId);
  await f.pool.request({});
  expect(await f.pool.progress(first.ticket)).toMatchObject({ gymId: ready.gymId });
  expect(await f.pool.progress(second.ticket)).toHaveProperty('pending', true);
});

it.each([false, true])('recovers another ticket claim without failing a visitor request (own claim: %s)', async ownClaim => {
  const f = fixture(), pending = await f.pool.request({ role: 'student', page: '/portal/schedule' });
  if (!('pending' in pending)) throw new Error('Expected ticket');
  const ready = await f.service.reserve('pool'); await f.service.prepare(ready.gymId);
  const own = ownClaim ? await f.service.reserve('pool') : undefined;
  if (own) await f.service.prepare(own.gymId);
  const finished: string[] = [];
  const scope: typeof db.forGym = async (gymId, fn) => {
    finished.push(gymId);
    if (gymId === ready.gymId) throw new Error('Allocation transaction unavailable');
    return db.forGym(gymId, fn);
  };
  const visitor = await f.makePool({ scope }).request({});
  expect(visitor).toMatchObject(own ? { gymId: own.gymId } : { pending: true });
  expect(demoCreationResponse.safeParse({ data: visitor }).success).toBe(true);
  // The visitor's own claim is worked on first.
  if (own) expect([...new Set(finished)].slice(0, 2)).toEqual([own.gymId, ready.gymId]);
  expect(sandboxSettings((await rows()).find(row => row.id === ready.gymId)?.settings)).toMatchObject({ kind: 'queued', allocationPending: true });
  await f.pool.refill();
  const complete = await f.pool.progress(pending.ticket);
  expect(complete).toMatchObject({ gymId: ready.gymId });
  if (!('gymId' in complete)) throw new Error('Expected copy');
  expect((await f.pool.handoff(complete.gymId, complete.handoffToken, '192.0.2.1')).redirect).toBe('/portal/schedule');
  if ('pending' in visitor) expect(await f.pool.progress(visitor.ticket)).toHaveProperty('gymId');
});

it('finishes other committed claims when the visitor own transition fails', async () => {
  const f = fixture(), pending = await f.pool.request({ role: 'student', page: '/portal' });
  if (!('pending' in pending)) throw new Error('Expected ticket');
  const ready = await f.service.reserve('pool'); await f.service.prepare(ready.gymId);
  const own = await f.service.reserve('pool'); await f.service.prepare(own.gymId);
  const scope: typeof db.forGym = async (gymId, fn) => {
    if (gymId === own.gymId) throw new Error('Own allocation unavailable');
    return db.forGym(gymId, fn);
  };
  await expect(f.makePool({ scope }).request({ role: 'coach', page: '/admin' })).rejects.toThrow('Own allocation unavailable');
  const readySettings = sandboxSettings((await rows()).find(row => row.id === ready.gymId)?.settings);
  expect(readySettings).toMatchObject({ kind: 'private', ready: true });
  expect(readySettings).not.toHaveProperty('allocationPending');
  expect(sandboxSettings((await rows()).find(row => row.id === own.gymId)?.settings)).toMatchObject({ kind: 'queued', allocationPending: true });
  expect(await f.pool.progress(pending.ticket)).toMatchObject({ gymId: ready.gymId });
});

it('preserves an own-claim rejection even when its reason is undefined', async () => {
  const f = fixture(), ready = await f.service.reserve('pool'); await f.service.prepare(ready.gymId);
  const scope = vi.fn<() => Promise<never>>().mockRejectedValue(undefined);
  await expect(f.makePool({ scope }).request({})).rejects.toBeUndefined();
  expect(sandboxSettings((await rows()).find(row => row.id === ready.gymId)?.settings)).toMatchObject({ allocationPending: true });
  await f.pool.refill();
  expect(sandboxSettings((await rows()).find(row => row.id === ready.gymId)?.settings)).toMatchObject({ kind: 'private' });
});

it('keeps refilling past an expired allocation claim whose cleanup fails', async () => {
  const f = fixture(), pending = await f.pool.request({});
  if (!('pending' in pending)) throw new Error('Expected ticket');
  const ready = await f.service.reserve('pool'); await f.service.prepare(ready.gymId);
  const scope: typeof db.forGym = async (gymId, fn) => {
    if (gymId === ready.gymId) throw new Error('Allocation transaction unavailable');
    return db.forGym(gymId, fn);
  };
  await expect(f.makePool({ scope }).request({})).resolves.toHaveProperty('pending', true);
  f.removeUploads.mockImplementation(async gymId => { if (gymId === ready.gymId) throw new Error('Storage unavailable'); });
  // Past the gym's own day: a claim whose ticket only lapsed would go back to the pool instead.
  f.clock.advance(86_400_000);
  await f.pool.refill();
  expect(sandboxSettings((await rows()).find(row => row.id === ready.gymId)?.settings)).toMatchObject({ allocationPending: true });
  // The stuck claim is skipped, so the rest of the refill still seeds and promotes a showcase.
  expect(await f.pool.showcase()).toContain('https://showcase.');
});

it('surfaces a replacement hostname another gym holds as that conflict, not as full capacity', async () => {
  const f = fixture(), held = await f.service.reserve('pool');
  const original = { gymId: uuidv7(), demo: sandboxSettings((await rows()).find(row => row.id === held.gymId)!.settings)! };
  // The replacement's hostname is fixed by its original's ID; here another gym holds it.
  const hostname = `${createHmac('sha256', Buffer.alloc(32, 17)).update('demo-replacement:' + original.gymId).digest('hex').slice(0, 32)}.${f.config.domain}`;
  await db.forSystem(tx => tx.update(gymDomains).set({ hostname }).where(eq(gymDomains.gymId, held.gymId)));
  const before = await rows();
  await expect(f.service.reserve('pool', original)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['hostname_taken'] } });
  expect(await rows()).toEqual(before);
});

it('reserves a pool seed replacement when its recovery is retried after cleanup failed', async () => {
  const f = fixture(), reservation = await f.service.reserve('pool');
  const original = (await rows()).find(row => row.id === reservation.gymId)!;
  const interrupted = { ...sandboxSettings(original.settings)!, seedStartedAt: f.clock.now().toISOString() };
  await db.forGym(original.id, tx => tx.update(gyms).set({ settings: { demo: interrupted } }).where(eq(gyms.id, original.id)));
  vi.spyOn(f.service, 'expire').mockRejectedValueOnce(new Error('Storage unavailable'));
  await expect(f.pool.recoverSeed({ gymId: original.id, demo: interrupted })).rejects.toThrow('Storage unavailable');
  f.clock.advance(60_000);
  await f.pool.recoverSeed({ gymId: original.id, demo: interrupted });
  expect((await rows()).filter(row => sandboxSettings(row.settings)?.replacementFor === original.id)).toHaveLength(1);
});

it('does not revive a recovery payload ticket after a ready pool gym has already taken it', async () => {
  const f = fixture(), pending = await f.pool.request({});
  if (!('pending' in pending)) throw new Error('Expected ticket');
  const original = (await rows()).find(row => sandboxSettings(row.settings)?.kind === 'queued')!;
  const interrupted = { ...sandboxSettings(original.settings)!, seedStartedAt: f.clock.now().toISOString() };
  await db.forGym(original.id, tx => tx.update(gyms).set({ settings: { demo: interrupted } }).where(eq(gyms.id, original.id)));
  const ready = await f.service.reserve('pool'); await f.service.prepare(ready.gymId);
  await f.pool.request({});
  await f.pool.recoverSeed({ gymId: original.id, demo: interrupted });
  expect(await f.pool.progress(pending.ticket)).toMatchObject({ gymId: ready.gymId });
  expect((await rows()).filter(row => sandboxSettings(row.settings)?.ticketHash === interrupted.ticketHash)).toHaveLength(1);
});

it('counts unready pool seeds ahead of a ticket and reclaims an expired reservation without seeding it', async () => {
  const f = fixture(); await f.service.reserve('pool');
  const pending = await f.pool.request({});
  if (!('pending' in pending)) throw new Error('Expected ticket');
  expect(pending.position).toBe(2);
  const abandoned = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'queued')!;
  f.clock.advance(3_600_000); await f.pool.refill();
  expect((await rows()).some(gym => gym.id === abandoned.id)).toBe(false);
  expect(f.seed.mock.calls.some(([context]) => context.gymId === abandoned.id)).toBe(false);
  await expect(f.pool.progress(pending.ticket)).rejects.toMatchObject({ code: 'not_found' });
});

it('lets a ticket nobody polls for five minutes lapse, moves the next one up and never serves the lapsed one', async () => {
  const f = fixture();
  const first = await f.pool.request({}), second = await f.pool.request({});
  if (!('pending' in first) || !('pending' in second)) throw new Error('Expected tickets');
  expect(second.position).toBe(2);
  const reservationOf = async (ticket: string) => (await rows())
    .find(row => sandboxSettings(row.settings)?.ticketHash === createHash('sha256').update(ticket).digest('hex'));
  const lapsed = (await reservationOf(first.ticket))!;
  // Polled within five minutes, the second keeps its place behind the first.
  f.clock.advance(299_999);
  expect(await f.pool.progress(second.ticket)).toMatchObject({ pending: true, position: 2 });
  // The first was never polled: at five minutes it has lapsed, answers as ended and the second moves up.
  f.clock.advance(1);
  await expect(f.pool.progress(first.ticket)).rejects.toMatchObject({ code: 'not_found' });
  expect(await f.pool.progress(second.ticket)).toMatchObject({ pending: true, position: 1 });
  // Refill frees the lapsed ticket's place without seeding it and serves the second.
  await f.pool.refill();
  expect(await reservationOf(first.ticket)).toBeUndefined();
  expect((await rows()).some(row => row.id === lapsed.id)).toBe(false);
  expect(f.seed.mock.calls.some(([context]) => context.gymId === lapsed.id)).toBe(false);
  expect(await f.pool.progress(second.ticket)).toHaveProperty('gymId');
  await expect(f.pool.progress(first.ticket)).rejects.toMatchObject({ code: 'not_found' });
});

it('keeps a polled ticket waiting up to its hour, writing its lapse at most once a minute without revising the gym', async () => {
  const f = fixture(), pending = await f.pool.request({});
  if (!('pending' in pending)) throw new Error('Expected ticket');
  const reservation = async () => (await rows()).find(row => sandboxSettings(row.settings)?.kind === 'queued')!;
  const issued = f.clock.now().getTime(), before = await reservation();
  expect(sandboxSettings(before.settings)).toMatchObject({ ticketExpiresAt: new Date(issued + 300_000).toISOString(),
    ticketEndsAt: new Date(issued + 3_600_000).toISOString() });
  // Each poll comes just inside five minutes of the last; nothing seeds without a refill, so the ticket keeps waiting.
  for (let poll = 0; poll < 12; poll++) {
    f.clock.advance(299_000);
    expect(await f.pool.progress(pending.ticket)).toMatchObject({ pending: true, position: 1 });
    if (poll > 0) continue;
    // The poll moved the lapse six minutes on, so a poll right after it leaves the row alone.
    const written = sandboxSettings((await reservation()).settings)!.ticketExpiresAt;
    expect(written).toBe(new Date(f.clock.now().getTime() + 360_000).toISOString());
    await f.pool.progress(pending.ticket);
    expect(sandboxSettings((await reservation()).settings)!.ticketExpiresAt).toBe(written);
  }
  const kept = await reservation();
  expect(kept.revision).toBe(before.revision);
  // Polls never carry it past the hour it was issued for.
  expect(sandboxSettings(kept.settings)!.ticketExpiresAt).toBe(new Date(issued + 3_600_000).toISOString());
  f.clock.advance(issued + 3_600_000 - f.clock.now().getTime());
  await expect(f.pool.progress(pending.ticket)).rejects.toMatchObject({ code: 'not_found' });
});

const ticketHashOf = (ticket: string) => createHash('sha256').update(ticket).digest('hex');
/** A gym back in the pool keeps its seed and nothing of the ticket that held it. */
async function expectUnticketedPool(gymId: string) {
  const demo = sandboxSettings((await rows()).find(row => row.id === gymId)?.settings);
  expect(demo).toMatchObject({ kind: 'pool', ready: true });
  for (const field of ['ticketHash', 'ticketExpiresAt', 'ticketEndsAt', 'ticketOrder', 'copy', 'handoffHash', 'handoffExpiresAt', 'allocationPending'])
    expect(demo).not.toHaveProperty(field);
}

it('keeps a polled ticket through a seed recovery retried after its lapse, and gives the replacement a fresh lapse', async () => {
  const f = fixture(), pending = await f.pool.request({});
  if (!('pending' in pending)) throw new Error('Expected ticket');
  f.seed.mockRejectedValueOnce(new Error('Partial seed failure'));
  await expect(f.pool.refill()).rejects.toThrow('Partial seed failure');
  const failed = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'queued')!;
  const queue = new PostgresJobs({ database: { forGym: db.forGym, forSystem: db.forSystem }, clock: f.clock });
  registerDemoCleanup(queue, { ...f, system: db.forSystem });
  vi.spyOn(f.service, 'reserve').mockRejectedValueOnce(new Error('Interrupted after deletion'));
  await f.pool.refill();
  expect((await rows()).some(gym => gym.id === failed.id)).toBe(false);
  // The recovery job's retry comes long after the payload's five-minute lapse; the visitor polls all the while.
  for (let poll = 0; poll < 4; poll++) {
    f.clock.advance(240_000);
    expect(await f.pool.progress(pending.ticket)).toMatchObject({ pending: true, ticket: pending.ticket });
  }
  expect(await queue.runNext()).toBe(true);
  const replacement = (await rows()).find(gym => sandboxSettings(gym.settings)?.replacementFor === failed.id)!;
  expect(sandboxSettings(replacement.settings)).toMatchObject({ kind: 'queued', ticketHash: ticketHashOf(pending.ticket),
    ticketEndsAt: sandboxSettings(failed.settings)!.ticketEndsAt, ticketExpiresAt: new Date(f.clock.now().getTime() + 300_000).toISOString() });
  expect(await f.pool.progress(pending.ticket)).toMatchObject({ pending: true });
  await f.pool.refill();
  expect(await f.pool.progress(pending.ticket)).toHaveProperty('gymId');
});

it('gives a reservation whose ticket lapsed during its seed to the pool instead of discarding the seed', async () => {
  const f = fixture(); await f.pool.refill(); await create(f);
  const pending = await f.pool.request({});
  if (!('pending' in pending)) throw new Error('Expected ticket');
  const reservation = (await rows()).find(row => sandboxSettings(row.settings)?.kind === 'queued')!;
  // The visitor left while the seed ran: the ticket lapses before its gym is ready.
  f.seed.mockImplementationOnce(async () => { f.clock.advance(300_000); });
  await f.pool.refill();
  await expectUnticketedPool(reservation.id);
  expect(f.seed.mock.calls.filter(([context]) => context.gymId === reservation.id)).toHaveLength(1);
  await expect(f.pool.progress(pending.ticket)).rejects.toMatchObject({ code: 'not_found' });
  // The next visitor gets it at once.
  expect(await create(f)).toMatchObject({ gymId: reservation.id });
});

it('gives a ready gym back to the pool when the ticket that claimed it lapses before the claim finishes', async () => {
  const f = fixture(); await f.pool.refill(); await create(f);
  const pending = await f.pool.request({});
  if (!('pending' in pending)) throw new Error('Expected ticket');
  const ready = await f.service.reserve('pool'); await f.service.prepare(ready.gymId);
  // The claim's top-up runs past the ticket's lapse, so the claim can't finish.
  const pool = f.makePool({ topUp: async () => { f.clock.advance(300_000); } });
  await pool.refill();
  await expectUnticketedPool(ready.gymId);
  await expect(f.pool.progress(pending.ticket)).rejects.toMatchObject({ code: 'not_found' });
  expect((await rows()).some(row => sandboxSettings(row.settings)?.ticketHash === ticketHashOf(pending.ticket))).toBe(false);
});

const demoOf = async (gymId: string) => sandboxSettings((await rows()).find(row => row.id === gymId)?.settings);
/**
 * A showcase, and a full pool of one: a ticket's claim takes the ready gym, which leaves the ticket's own unready
 * reservation as the pool's gym.
 */
async function claimable(f: ReturnType<typeof fixture>) {
  await f.pool.refill(); await create(f);
  const pending = await f.pool.request({});
  if (!('pending' in pending)) throw new Error('Expected ticket');
  const own = (await rows()).find(row => sandboxSettings(row.settings)?.ticketHash === ticketHashOf(pending.ticket))!;
  const ready = await f.service.reserve('pool'); await f.service.prepare(ready.gymId);
  return { pending, ownId: own.id, readyId: ready.gymId };
}
/** A top-up that runs past the ticket's lapse, once, so the claim it belongs to can't finish. */
function slowTopUp(f: ReturnType<typeof fixture>, during: () => Promise<void> = async () => {}) {
  let slow = true;
  return async () => { if (slow) { slow = false; f.clock.advance(300_000); await during(); } };
}
const poolIds = async () => (await rows()).filter(row => sandboxSettings(row.settings)?.kind === 'pool').map(row => row.id);
const seeded = (f: ReturnType<typeof fixture>, gymId: string) => f.seed.mock.calls.some(([context]) => context.gymId === gymId);

it('retires the unready pool gym when a lapsed claim gives its gym back to a full pool', async () => {
  const f = fixture(), { ownId, readyId } = await claimable(f);
  const pool = f.makePool({ topUp: slowTopUp(f) });
  await pool.refill();
  await expectUnticketedPool(readyId);
  expect(await poolIds()).toEqual([readyId]);
  expect((await rows()).some(row => row.id === ownId)).toBe(false);
  expect(seeded(f, ownId)).toBe(false);
  const settled = await orderedRows(), seeds = f.seed.mock.calls.length;
  await pool.refill();
  expect(await orderedRows()).toEqual(settled);
  expect(f.seed.mock.calls).toHaveLength(seeds);
});

it('does the same for a claim that lapses while a refill finishes it', async () => {
  const f = fixture(), { ownId, readyId } = await claimable(f);
  const scope: typeof db.forGym = async (gymId, fn) => {
    if (gymId === readyId) throw new Error('Allocation transaction unavailable');
    return db.forGym(gymId, fn);
  };
  await f.makePool({ scope }).request({});
  expect(await demoOf(readyId)).toMatchObject({ allocationPending: true });
  await f.makePool({ topUp: slowTopUp(f) }).refill();
  await expectUnticketedPool(readyId);
  expect(await poolIds()).toEqual([readyId]);
  expect(seeded(f, ownId)).toBe(false);
});

/** Leaves a gym as a process that ended mid-seed does: started, never ready. */
async function interrupt(f: ReturnType<typeof fixture>, gymId: string) {
  const demo = await demoOf(gymId);
  await db.forGym(gymId, tx => tx.update(gyms).set({ settings: { demo: { ...demo!, seedStartedAt: f.clock.now().toISOString() } } })
    .where(eq(gyms.id, gymId)));
}
/** A second refill leaves every gym as it is and seeds nothing. */
async function expectSettled(f: ReturnType<typeof fixture>, pool = f.pool) {
  const settled = await orderedRows(), seeds = f.seed.mock.calls.length;
  await pool.refill();
  expect(await orderedRows()).toEqual(settled);
  expect(f.seed.mock.calls).toHaveLength(seeds);
}

it('retires the replacement a refill reserved when a new visitor\'s claim fails and its gym goes back', async () => {
  const f = fixture(); await f.pool.refill();
  const [readyId] = await poolIds();
  let replacementId = '', failing = false;
  const scope: typeof db.forGym = async (gymId, fn) => {
    if (failing && gymId === readyId) { failing = false; throw new Error('Own allocation unavailable'); }
    return db.forGym(gymId, fn);
  };
  // While the claim is finishing, a refill sees the pool one short and reserves a replacement.
  const topUp = async () => { replacementId = (await f.service.reserve('pool')).gymId; failing = true; };
  await expect(f.makePool({ scope, topUp }).request({})).rejects.toThrow('Own allocation unavailable');
  expect((await poolIds()).sort()).toEqual([readyId, replacementId].sort());
  await f.pool.refill();
  expect(await poolIds()).toEqual([readyId]);
  expect((await rows()).some(row => row.id === replacementId)).toBe(false);
  expect(seeded(f, replacementId)).toBe(false);
  await expectSettled(f);
});

it('retires an interrupted seed in a full pool instead of replacing it', async () => {
  const f = fixture(); await f.pool.refill();
  const [readyId] = await poolIds();
  const { gymId } = await f.service.reserve('pool'); await interrupt(f, gymId);
  const reserve = vi.spyOn(f.service, 'reserve');
  await f.pool.refill();
  expect(await poolIds()).toEqual([readyId]);
  expect((await rows()).some(row => row.id === gymId)).toBe(false);
  expect(reserve).not.toHaveBeenCalled();
  expect(seeded(f, gymId)).toBe(false);
  await expectSettled(f);
});

it('replaces an interrupted seed while the pool has room for it', async () => {
  const f = fixture(); await f.pool.refill();
  const pool = f.makePool({ config: { ...f.config, poolSize: 2 } });
  const [readyId] = await poolIds();
  const { gymId } = await f.service.reserve('pool'); await interrupt(f, gymId);
  await pool.refill();
  const after = await poolIds();
  expect(after).toHaveLength(2);
  expect(after).toContain(readyId);
  expect(after).not.toContain(gymId);
  for (const id of after) expect(await demoOf(id)).toMatchObject({ ready: true });
  await expectSettled(f, pool);
});

it('retires the interrupted seed rather than a newer unstarted gym', async () => {
  const f = fixture(); await f.pool.refill();
  const pool = f.makePool({ config: { ...f.config, poolSize: 2 } });
  const interrupted = await f.service.reserve('pool'); await interrupt(f, interrupted.gymId);
  f.clock.advance(1);
  const unstarted = await f.service.reserve('pool');
  await pool.refill();
  expect((await rows()).some(row => row.id === interrupted.gymId)).toBe(false);
  expect(await demoOf(unstarted.gymId)).toMatchObject({ kind: 'pool', ready: true });
});

it('retires a surplus gym on the next refill when the first try fails, without seeding it meanwhile', async () => {
  const f = fixture(); await f.pool.refill();
  const [readyId] = await poolIds();
  const { gymId } = await f.service.reserve('pool');
  let fail = true;
  const scope: typeof db.forGym = async (id, fn) => {
    if (fail && id === gymId) { fail = false; throw new Error('Trim unavailable'); }
    return db.forGym(id, fn);
  };
  const pool = f.makePool({ scope });
  await pool.refill();
  expect((await poolIds()).sort()).toEqual([readyId, gymId].sort());
  expect(seeded(f, gymId)).toBe(false);
  await pool.refill();
  expect(await poolIds()).toEqual([readyId]);
  expect((await rows()).some(row => row.id === gymId)).toBe(false);
  expect(seeded(f, gymId)).toBe(false);
  await expectSettled(f, pool);
});

it('keeps the other unstarted gym to seed when the newer one\'s trim fails', async () => {
  const f = fixture(); await f.pool.refill();
  const [readyId] = await poolIds();
  await db.forSystem(tx => tx.delete(gyms).where(eq(gyms.id, readyId!)));
  const older = await f.service.reserve('pool'); f.clock.advance(1);
  const newer = await f.service.reserve('pool');
  let fail = true;
  const scope: typeof db.forGym = async (id, fn) => {
    if (fail && id === newer.gymId) { fail = false; throw new Error('Trim unavailable'); }
    return db.forGym(id, fn);
  };
  const sized = f.makePool({ scope });
  await sized.refill();
  expect(await demoOf(older.gymId)).toMatchObject({ kind: 'pool', ready: true });
  expect(seeded(f, newer.gymId)).toBe(false);
  await sized.refill();
  expect(await poolIds()).toEqual([older.gymId]);
  await expectSettled(f, sized);
});

it('never trims a visitor\'s reservation that a refill adopted before the request had set it up', async () => {
  const f = fixture(); await f.pool.refill();
  const [readyId] = await poolIds();
  await db.forSystem(tx => tx.delete(gyms).where(eq(gyms.id, readyId!)));
  // The pool's one gym still waits for its seed, so the visitor gets a reservation of their own.
  await f.service.reserve('pool'); f.clock.advance(1);
  let adopt = true;
  const scope: typeof db.forGym = async (id, fn) => {
    const [gym] = await db.forSystem(tx => tx.select().from(gyms).where(eq(gyms.id, id)));
    // A whole refill runs between the reservation's commit and the request's next step on it.
    if (adopt && gym && !sandboxSettings(gym.settings)) { adopt = false; await f.pool.refill(); }
    return db.forGym(id, fn);
  };
  const visitor = await f.makePool({ service: f.makeService(undefined, scope) }).request({});
  expect(adopt).toBe(false);
  if (!('pending' in visitor)) throw new Error('Expected ticket');
  await f.pool.refill();
  expect(await f.pool.progress(visitor.ticket)).toHaveProperty('gymId');
});

it('keeps the one reservation an empty pool needs for the next showcase', async () => {
  const f = fixture(); f.config.poolSize = 0; await f.pool.refill();
  f.clock.advance(86_400_000);
  const reserve = vi.spyOn(f.service, 'reserve');
  await f.pool.refill();
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(await poolIds()).toEqual([]);
});

it('retires the interrupted gym when a lapsed claim overfills the pool', async () => {
  const f = fixture(), { ownId, readyId } = await claimable(f);
  const pool = f.makePool({ topUp: slowTopUp(f, () => interrupt(f, ownId)) });
  await pool.refill();
  expect(await poolIds()).toEqual([readyId]);
  expect((await rows()).some(row => row.id === ownId)).toBe(false);
  expect(seeded(f, ownId)).toBe(false);
});

it('keeps the unready pool gym when the pool has room for a lapsed claim\'s gym', async () => {
  const f = fixture(), { ownId, readyId } = await claimable(f);
  await f.makePool({ config: { ...f.config, poolSize: 2 }, topUp: slowTopUp(f) }).refill();
  expect((await poolIds()).sort()).toEqual([ownId, readyId].sort());
  expect(await demoOf(ownId)).toMatchObject({ ready: true });
});

it('retires only the unready pool gym of the lapsed claim\'s own flavour', async () => {
  const f = fixture(), config = { ...f.config, flavours: ['bjj', 'judo'], flavourPoolSize: 1 };
  const pool = f.makePool({ config, topUp: slowTopUp(f) });
  const pending = await pool.request({ flavour: 'judo' });
  if (!('pending' in pending)) throw new Error('Expected ticket');
  const own = (await rows())[0]!;
  const ready = await f.service.reserve('pool', undefined, 'judo'); await f.service.prepare(ready.gymId);
  const other = await f.service.reserve('pool');
  await pool.refill();
  expect((await rows()).some(row => row.id === own.id)).toBe(false);
  expect(seeded(f, own.id)).toBe(false);
  expect((await demoOf(other.gymId))?.kind).not.toBe('retired');
  expect(seeded(f, other.gymId)).toBe(true);
});

it('does not count an expired pool gym when a lapsed claim gives its gym back', async () => {
  const f = fixture(), { ownId, readyId } = await claimable(f);
  const spare = await f.service.reserve('pool'); await f.service.prepare(spare.gymId);
  const demo = await demoOf(spare.gymId);
  // Expires during the top-up, so it is still there when the lapsed claim's gym comes back.
  const expiresAt = new Date(f.clock.now().getTime() + 60_000).toISOString();
  await db.forGym(spare.gymId, tx => tx.update(gyms).set({ settings: { demo: { ...demo!, expiresAt } } }).where(eq(gyms.id, spare.gymId)));
  await f.makePool({ config: { ...f.config, poolSize: 2 }, topUp: slowTopUp(f) }).refill();
  expect((await poolIds()).sort()).toEqual([ownId, readyId].sort());
});

it('retires the unready pool gym when the returned gym is claimed again before the pool is counted', async () => {
  const f = fixture(), { readyId } = await claimable(f);
  let waitingId = '', claimedAgain = false;
  const scope: typeof db.forGym = async (gymId, fn) => {
    const result = await db.forGym(gymId, fn);
    if (!claimedAgain && gymId === readyId && (await demoOf(readyId))?.kind === 'pool') {
      claimedAgain = true; await f.pool.request({});
    }
    return result;
  };
  // A second ticket arrives while the claim is finishing, and its reservation waits for the returned gym.
  await f.makePool({ scope, topUp: slowTopUp(f, async () => {
    const pending = await f.pool.request({});
    if (!('pending' in pending)) throw new Error('Expected ticket');
    waitingId = (await rows()).find(row => sandboxSettings(row.settings)?.ticketHash === ticketHashOf(pending.ticket))!.id;
  }) }).refill();
  expect(await demoOf(readyId)).toMatchObject({ kind: 'private' });
  expect(await poolIds()).toHaveLength(1);
  expect((await rows()).some(row => row.id === waitingId)).toBe(false);
  expect(seeded(f, waitingId)).toBe(false);
});

it('lets a ticket served just before its end open its copy for the handoff window', async () => {
  const f = fixture(); await f.pool.refill(); await create(f);
  const pending = await f.pool.request({});
  if (!('pending' in pending)) throw new Error('Expected ticket');
  const reservation = (await rows()).find(row => sandboxSettings(row.settings)?.kind === 'queued')!;
  // Polled for most of its hour, the ticket's lapse has reached its end, seconds away.
  const ends = new Date(f.clock.now().getTime() + 5_000).toISOString();
  await db.forGym(reservation.id, tx => tx.update(gyms).set({ settings: { ...reservation.settings as object,
    demo: { ...sandboxSettings(reservation.settings)!, ticketExpiresAt: ends, ticketEndsAt: ends } } }).where(eq(gyms.id, reservation.id)));
  const ready = await f.service.reserve('pool'); await f.service.prepare(ready.gymId);
  await f.pool.refill();
  expect(sandboxSettings((await rows()).find(row => row.id === ready.gymId)!.settings))
    .toMatchObject({ kind: 'private', ticketExpiresAt: new Date(f.clock.now().getTime() + 600_000).toISOString() });
  f.clock.advance(60_000);
  const complete = await f.pool.progress(pending.ticket);
  expect(complete).toMatchObject({ gymId: ready.gymId });
  if (!('gymId' in complete)) throw new Error('Expected copy');
  expect(await f.pool.handoff(complete.gymId, complete.handoffToken, '192.0.2.1')).toHaveProperty('redirect');
  f.clock.advance(540_000);
  await expect(f.pool.progress(pending.ticket)).rejects.toMatchObject({ code: 'not_found' });
});

it('returns from a running refill after the seed under way once the pool is stopped', async () => {
  // Without a stop, one refill seeds the showcase and the pool gym.
  const full = fixture(); await full.pool.refill();
  expect(full.seed.mock.calls.length).toBeGreaterThan(1);
  await db.forSystem(tx => tx.delete(gyms));
  const f = fixture();
  f.seed.mockImplementationOnce(async () => { f.pool.stop(); });
  await f.pool.refill();
  expect(f.seed).toHaveBeenCalledTimes(1);
  // A stopped pool starts no further seed.
  await f.pool.refill();
  expect(f.seed).toHaveBeenCalledTimes(1);
});

it('does not enqueue a pool wake on progress polls while a seed is in progress', async () => {
  const f = fixture(), pending = await f.pool.request({});
  if (!('pending' in pending)) throw new Error('Expected ticket');
  const gym = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'queued')!;
  await db.forGym(gym.id, tx => tx.update(gyms).set({ settings: { demo: { ...sandboxSettings(gym.settings)!, seedStartedAt: f.clock.now().toISOString() } } }).where(eq(gyms.id, gym.id)));
  const wake = vi.fn(async () => {}); f.pool.setWake(wake);
  await f.pool.progress(pending.ticket); await f.pool.progress(pending.ticket);
  expect(wake).not.toHaveBeenCalled();
});

it('restores the handoff bearer when login fails so the same visitor can retry', async () => {
  const f = fixture(); await f.pool.refill(); const copy = await create(f);
  f.identities.login.mockRejectedValueOnce(new Error('Database unavailable'));
  await expect(f.pool.handoff(copy.gymId, copy.handoffToken, '192.0.2.1')).rejects.toThrow('Database unavailable');
  await expect(f.pool.handoff(copy.gymId, copy.handoffToken, '192.0.2.1')).resolves.toMatchObject({ redirect: '/admin' });
  await expect(f.makePool().handoff(copy.gymId, copy.handoffToken, '192.0.2.1')).rejects.toMatchObject({ code: 'not_found' });
});

it('restores the handoff on an error response and accepts the successful login redirect on retry', async () => {
  const f = fixture(); await f.pool.refill(); const copy = await create(f);
  f.identities.login.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(f.pool.handoff(copy.gymId, copy.handoffToken, '192.0.2.1')).rejects.toMatchObject({ code: 'unavailable' });
  const success = await f.pool.handoff(copy.gymId, copy.handoffToken, '192.0.2.1');
  expect(success.response.status).toBe(303);
  expect(success.response.headers.has('set-cookie')).toBe(true);
});

it('recovers an orphaned replacement reservation without waiting for its day-long expiry', async () => {
  const f = fixture(), reservation = await f.service.reserve('pool');
  await db.forGym(reservation.gymId, tx => tx.update(gyms).set({ settings: {
    bootstrapOwnerEmail: `demo-replacement.${reservation.gymId}@example.invalid`,
  } }).where(eq(gyms.id, reservation.gymId)));
  await f.pool.refill();
  expect(sandboxSettings((await rows()).find(gym => gym.id === reservation.gymId)?.settings)?.ready).toBe(true);
});

it('defers pool jobs until private allocation and lists eligible gyms with one system read', async () => {
  const f = fixture(); await f.pool.refill();
  const before = await rows(), poolGym = before.find(gym => sandboxSettings(gym.settings)?.kind === 'pool')!;
  const shared = before.find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  expect(await f.pool.jobPolicy(poolGym.id)).toBe('defer');
  expect(await f.pool.jobPolicy(shared.id)).toBe('skip');
  const copy = await create(f);
  expect(copy.gymId).toBe(poolGym.id);
  expect(await f.pool.jobPolicy(copy.gymId)).toBe(true);
  const calls = vi.fn();
  const system: typeof db.forSystem = fn => { calls(); return db.forSystem(fn); };
  const pool = createDemoPool({ ...f, key: Buffer.alloc(32, 17), scope: db.forGym, system });
  expect(await pool.listEligibleGyms()).toEqual([{ gymId: copy.gymId, timezone: 'UTC' }]);
  expect(calls).toHaveBeenCalledOnce();
});

it('overrides demo skips for suspended gyms while preserving pool and showcase decisions', async () => {
  const f = fixture(); await f.pool.refill();
  const before = await rows(), poolGym = before.find(gym => sandboxSettings(gym.settings)?.kind === 'pool')!;
  const shared = before.find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  const reads = vi.fn();
  const system: typeof db.forSystem = fn => { reads(); return db.forSystem(fn); };
  const policy = createGymJobPolicy({ system, eligibleGym: f.pool.jobPolicy });
  const scopeRead = vi.fn();
  const scope: typeof db.forGym = (gymId, fn) => { scopeRead(); return db.forGym(gymId, fn); };
  const sharedPool = createDemoPool({ ...f, key: Buffer.alloc(32, 17), scope, system });
  const sharedPolicy = createGymJobPolicy({ system, eligibleGym: sharedPool.jobPolicy });
  expect(await sharedPolicy(poolGym.id)).toBe('defer');
  expect(reads).toHaveBeenCalledOnce();
  expect(scopeRead).not.toHaveBeenCalled();
  const q = new PostgresJobs({ clock: f.clock, database: db, eligibleGym: policy }), handler = vi.fn(async () => {});
  q.handle('pool.suspension', handler);
  const pooled = await q.enqueue('pool.suspension', {}, { gymId: poolGym.id, timezone: 'UTC', maxAttempts: 1 });
  const showcase = await q.enqueue('pool.suspension', {}, { gymId: shared.id, timezone: 'UTC' });
  await q.runNext(); await q.runNext();
  const jobRows = () => db.forSystem(tx => tx.select().from(jobs));
  expect((await jobRows()).find(job => job.id === pooled.jobId)).toMatchObject({ status: 'pending', attempts: 0 });
  expect((await jobRows()).find(job => job.id === showcase.jobId)).toMatchObject({ status: 'succeeded' });
  expect(handler).not.toHaveBeenCalled();
  const copy = await create(f);
  expect(copy.gymId).toBe(poolGym.id);
  expect(await policy(copy.gymId)).toBe(true);
  await db.forGym(copy.gymId, tx => tx.update(gyms).set({ status: 'suspended' }).where(eq(gyms.id, copy.gymId)));
  expect(await f.pool.jobPolicy(copy.gymId)).toBe('skip');
  expect(await policy(copy.gymId)).toBe('defer');
  f.clock.advance(60_000);
  await q.runNext();
  expect((await jobRows()).find(job => job.id === pooled.jobId)).toMatchObject({ status: 'pending', attempts: 0 });
  expect(handler).not.toHaveBeenCalled();
  await db.forGym(copy.gymId, tx => tx.update(gyms).set({ status: 'active' }).where(eq(gyms.id, copy.gymId)));
  f.clock.advance(120_000);
  await q.runNext();
  expect(handler).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ gymId: copy.gymId, attempt: 1 }));
});

it('swaps the showcase without locking an unrelated private gym', async () => {
  const f = fixture(); await f.pool.refill(); const copy = await create(f); await f.pool.refill();
  const shared = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  await db.forGym(shared.id, tx => tx.update(gyms).set({ settings: { demo: {
    ...sandboxSettings(shared.settings)!, promotedAt: new Date(f.clock.now().getTime() - 86_400_000).toISOString(),
  } } }).where(eq(gyms.id, shared.id)));
  let release!: () => void, entered!: () => void;
  const acquired = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const lock = db.forGym(copy.gymId, async tx => {
    await tx.select().from(gyms).where(eq(gyms.id, copy.gymId)).for('update'); entered(); await held;
  });
  await acquired;
  const refill = f.pool.refill(); let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([refill, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Showcase swap locked an unrelated gym')), 2000); })]);
    expect(await f.pool.showcase()).not.toContain(f.service.kioskTokenFor(shared.id));
  } finally { clearTimeout(timer); release(); await lock; await refill; }
});

it('keeps one showcase and a ready pool inside the cap; two processes cannot claim the same ready gym', async () => {
  const f = fixture(); await f.pool.refill();
  expect(await f.pool.showcase()).toContain('https://showcase.demo.example.test/demo#kioskToken=');
  // The winner's claim stays unfinished, in its top-up, while the other request reads its place in line.
  const held = latch(), topUp = () => held.promise;
  const requests = [f.makePool({ topUp }).request({}), f.makePool({ topUp }).request({})];
  try { await Promise.race(requests); }
  finally { held.resolve(); }
  const results = await Promise.all(requests);
  expect(results.filter(value => 'pending' in value)).toHaveLength(1);
  expect(results.filter(value => 'gymId' in value)).toHaveLength(1);
  for (const result of results) expect(demoCreationResponse.safeParse({ data: result }).success).toBe(true);
  const pending = results.find(value => 'pending' in value)!;
  if (!('pending' in pending)) throw new Error('Missing ticket');
  expect(pending.position).toBe(1);
  await f.pool.refill();
  const ready = await f.makePool().progress(pending.ticket);
  expect(ready).toHaveProperty('gymId');
  expect((await rows()).filter(gym => sandboxSettings(gym.settings)?.kind === 'private')).toHaveLength(2);
  expect((await rows()).filter(gym => sandboxSettings(gym.settings)?.kind === 'pool')).toHaveLength(1);
});

it('a copy handoff is single-use, gym-bound and preserves its seeded role and allowlisted page', async () => {
  const f = fixture(); await f.pool.refill();
  const first = await create(f, 'student', '/portal/schedule');
  await f.pool.refill(); const second = await create(f);
  await expect(f.pool.handoff(second.gymId, first.handoffToken, '192.0.2.1')).rejects.toMatchObject({ code: 'not_found' });
  const result = await f.pool.handoff(first.gymId, first.handoffToken, '192.0.2.1');
  expect(result.redirect).toBe('/portal/schedule');
  expect(result.response.headers.get('set-cookie')).toContain('HttpOnly');
  expect(f.identities.login).toHaveBeenLastCalledWith(first.gymId, { role: 'student' }, first.origin, '192.0.2.1');
  await expect(f.makePool().handoff(first.gymId, first.handoffToken, '192.0.2.1')).rejects.toMatchObject({ code: 'not_found' });
  await expect(f.pool.request({ role: 'owner', page: '//elsewhere.test' })).rejects.toThrow();
  await expect(f.pool.request({ role: 'owner', page: 'https://elsewhere.test' })).rejects.toThrow();
});

it('handoffs expire after ten minutes and unknown or expired queue tickets disclose nothing', async () => {
  const f = fixture(); await f.pool.refill(); const first = await create(f);
  f.clock.advance(600_000);
  await expect(f.pool.handoff(first.gymId, first.handoffToken, '192.0.2.1')).rejects.toMatchObject({ code: 'not_found' });
  await expect(f.pool.progress('a'.repeat(43))).rejects.toMatchObject({ code: 'not_found' });
});

it('starts idle expiry at hand-out, throttles persisted activity and never extends beyond 24 hours', async () => {
  const f = fixture(); await f.pool.refill();
  f.clock.advance(3_600_000); const first = await create(f);
  expect(first.expiresAt).toBe('2026-11-14T15:00:00.000Z');
  f.clock.advance(299_999); await f.pool.touch(first.gymId);
  expect((await f.service.live(first.gymId)).expiresAt).toBe(first.expiresAt);
  f.clock.advance(1); await f.pool.touch(first.gymId);
  expect((await f.service.live(first.gymId)).expiresAt).toBe('2026-11-14T15:05:00.000Z');
  for (let hour = 0; hour < 23; hour++) { f.clock.advance(3_600_000); await f.pool.touch(first.gymId); }
  expect((await f.service.live(first.gymId)).expiresAt).toBe('2026-11-15T13:00:00.000Z');
  f.clock.advance(3_600_000);
  await f.service.expire(first.gymId);
  expect((await rows()).some(gym => gym.id === first.gymId)).toBe(false);
});

it('discards a seed that committed partial rows and moves the waiting ticket to a fresh gym', async () => {
  const f = fixture(); const pending = await f.pool.request({ role: 'coach', page: '/admin/schedule' });
  if (!('pending' in pending)) throw new Error('Expected queue');
  let failedId = '';
  f.seed.mockImplementationOnce(async context => {
    failedId = context.gymId;
    await db.forGym(context.gymId, tx => tx.insert(kioskDevices).values({ gymId: context.gymId, name: 'Partial seed', tokenHash: 'a'.repeat(64), createdAt: f.clock.now() }));
    throw new Error('Interrupted seed');
  });
  await expect(f.pool.refill()).rejects.toThrow('Interrupted seed');
  expect(await db.forGym(failedId, tx => tx.select().from(kioskDevices).where(eq(kioskDevices.name, 'Partial seed')))).toHaveLength(1);
  await f.makePool().refill();
  const complete = await f.pool.progress(pending.ticket);
  expect(complete).toHaveProperty('gymId');
  expect(complete).not.toMatchObject({ gymId: failedId });
  expect((await rows()).some(gym => gym.id === failedId)).toBe(false);
  expect(f.seed.mock.calls.filter(([context]) => context.gymId === failedId)).toHaveLength(1);
});

it('recovers readiness committed before allocation', async () => {
  const f = fixture(); const pending = await f.pool.request({ role: 'coach', page: '/admin/schedule' });
  if (!('pending' in pending)) throw new Error('Expected queue');
  const before = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'queued')!;
  await f.service.prepare(before.id);
  await f.makePool().refill();
  const complete = await f.pool.progress(pending.ticket);
  expect(complete).toMatchObject({ gymId: before.id });
  expect((await rows()).filter(gym => sandboxSettings(gym.settings)?.kind === 'private')).toHaveLength(1);
});

it('does not retry a seed whose lease ended without a readiness commit', async () => {
  const f = fixture();
  const reservation = await f.service.reserve('pool');
  await db.forGym(reservation.gymId, tx => tx.update(gyms).set({ settings: { demo: { sandbox: true, ready: false, kind: 'pool', seedStartedAt: f.clock.now().toISOString(), expiresAt: reservation.expiresAt } } }).where(eq(gyms.id, reservation.gymId)));
  await f.makePool().refill();
  expect((await rows()).some(gym => gym.id === reservation.gymId)).toBe(false);
  expect(f.seed.mock.calls.some(([context]) => context.gymId === reservation.gymId)).toBe(false);
  expect(await f.pool.showcase()).toContain('https://showcase.');
});

it('keeps a queued ticket in a durable recovery job if replacement fails after deleting partial data', async () => {
  const f = fixture(), pending = await f.pool.request({ role: 'student', page: '/portal/schedule' });
  if (!('pending' in pending)) throw new Error('Expected queue');
  f.seed.mockRejectedValueOnce(new Error('Partial seed failure'));
  await expect(f.pool.refill()).rejects.toThrow('Partial seed failure');
  const failed = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'queued')!;
  const queue = new PostgresJobs({ database: { forGym: db.forGym, forSystem: db.forSystem }, clock: f.clock });
  registerDemoCleanup(queue, { ...f, system: db.forSystem });
  vi.spyOn(f.service, 'reserve').mockRejectedValueOnce(new Error('Interrupted after deletion'));
  await f.pool.refill();
  expect((await rows()).some(gym => gym.id === failed.id)).toBe(false);
  expect(await f.pool.progress(pending.ticket)).toMatchObject({ pending: true, ticket: pending.ticket });
  await expect(f.pool.progress('z'.repeat(43))).rejects.toMatchObject({ code: 'not_found' });
  // A new worker still has the recovery payload even though the original reservation is gone.
  const restarted = new PostgresJobs({ database: { forGym: db.forGym, forSystem: db.forSystem }, clock: f.clock });
  registerDemoCleanup(restarted, { ...f, pool: f.makePool(), system: db.forSystem });
  expect(await restarted.runNext()).toBe(true);
  const replacement = (await rows()).find(gym => sandboxSettings(gym.settings)?.replacementFor === failed.id)!;
  // Simulate losing the process after bootstrap, before the ticket/kiosk initialization transaction.
  await db.forGym(replacement.id, tx => tx.update(gyms).set({ settings: { bootstrapOwnerEmail: `demo-replacement.${failed.id}@example.invalid` } }).where(eq(gyms.id, replacement.id)));
  await f.pool.recoverSeed({ gymId: failed.id, demo: sandboxSettings(failed.settings)! });
  await f.pool.refill();
  const complete = await f.pool.progress(pending.ticket);
  // The recovered ticket may take an earlier ready pool gym instead of waiting for this replacement's seed.
  expect(complete).toHaveProperty('gymId');
  expect(complete).not.toMatchObject({ gymId: failed.id });
  if (!('gymId' in complete)) throw new Error('Expected copy');
  expect((await f.pool.handoff(complete.gymId, complete.handoffToken, '192.0.2.1')).redirect).toBe('/portal/schedule');
  await f.pool.recoverSeed({ gymId: failed.id, demo: sandboxSettings(failed.settings)! });
  expect((await rows()).filter(gym => sandboxSettings(gym.settings)?.ticketHash === sandboxSettings(failed.settings)?.ticketHash)).toHaveLength(1);
});

it('retries seed recovery before moving a ticket whose original gym still holds a lease', async () => {
  const f = fixture(), pending = await f.pool.request({});
  if (!('pending' in pending)) throw new Error('Expected a ticket');
  f.seed.mockRejectedValueOnce(new Error('Interrupted seed'));
  await expect(f.pool.refill()).rejects.toThrow('Interrupted seed');
  const [original] = await rows(), demo = sandboxSettings(original!.settings)!;
  const queue = new PostgresJobs({ database: db, clock: f.clock });
  registerDemoCleanup(queue, { ...f, system: db.forSystem });
  const recovery = await queue.enqueueSystem('demo.replace-seed', { gymId: original!.id, demo }, { timezone: 'UTC' });
  const ticketOwners = async () => (await rows()).filter(gym => sandboxSettings(gym.settings)?.ticketHash === demo.ticketHash);
  const release = await holdGymJob(f, original!.id);
  try {
    expect(await queue.runNext()).toBe(true);
    expect(await ticketOwners()).toMatchObject([{ id: original!.id, status: 'deleting' }]);
    const [job] = await db.forSystem(tx => tx.select().from(jobs).where(eq(jobs.id, recovery.jobId)));
    expect(job).toMatchObject({ status: 'pending' });
  } finally { await release(); }

  f.clock.advance(1000);
  expect(await queue.runNext()).toBe(true);
  const [replacement] = await ticketOwners();
  expect(sandboxSettings(replacement!.settings)).toMatchObject({ replacementFor: original!.id });
  await f.pool.refill();
  expect(await f.pool.progress(pending.ticket)).toMatchObject({ gymId: replacement!.id });
});

it('skips a busy stale gym and retires it on the next refill', async () => {
  const f = fixture(); await f.pool.refill(); const copy = await create(f);
  f.clock.advance(7_200_000);
  const queue = new PostgresJobs({ database: { forGym: db.forGym, forSystem: db.forSystem }, clock: f.clock });
  const started = latch(), held = latch();
  queue.handle('pool.hold', async () => { started.resolve(); await held.promise; });
  await queue.enqueue('pool.hold', {}, { gymId: copy.gymId, timezone: 'UTC' });
  const running = queue.runNext(); await started.promise;
  try {
    await f.pool.refill();
    expect((await rows()).find(gym => gym.id === copy.gymId)).toMatchObject({ status: 'active' });
    expect(sandboxSettings((await rows()).find(gym => gym.id === copy.gymId)?.settings)).toMatchObject({ kind: 'private' });
  } finally { held.resolve(); await running; }
  await f.pool.refill();
  expect((await rows()).some(gym => gym.id === copy.gymId)).toBe(false);
});

it('seeds the copy that becomes the showcase when the configured pool is empty', async () => {
  const f = fixture();
  f.config.poolSize = 0;
  await f.pool.refill();
  const showcase = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase');
  expect(showcase).toBeDefined();
  expect(await f.pool.showcase()).toContain(f.service.kioskTokenFor(showcase!.id));
  const domains = await db.forSystem(tx => tx.select().from(gymDomains).where(eq(gymDomains.hostname, f.pool.showcaseHostname)));
  expect(domains).toHaveLength(1);
  expect(domains[0]!.gymId).toBe(showcase!.id);
});

it('keeps a busy showcase in the inventory and leaves its hostname in place', async () => {
  const f = fixture(); await f.pool.refill();
  const shared = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  const release = await holdGymJob(f, shared.id);
  try {
    await f.pool.refill();
    expect(await f.pool.showcase()).toContain(f.service.kioskTokenFor(shared.id));
    const domains = await db.forSystem(tx => tx.select().from(gymDomains).where(eq(gymDomains.hostname, f.pool.showcaseHostname)));
    expect(domains).toHaveLength(1);
    expect(domains[0]!.gymId).toBe(shared.id);
  } finally { await release(); }
});

it.each([false, true])('counts a busy pool reservation toward capacity (ready=%s)', async ready => {
  const f = fixture();
  f.config.poolSize = 0;
  await f.pool.refill();
  f.config.poolSize = 1;
  const pooled = await f.service.reserve('pool');
  if (ready) await f.service.prepare(pooled.gymId);
  const poolRows = async () => (await rows()).filter(gym => sandboxSettings(gym.settings)?.kind === 'pool');
  const release = await holdGymJob(f, pooled.gymId);
  try {
    await f.pool.refill();
    expect(await poolRows()).toMatchObject([{ id: pooled.gymId, settings: { demo: { ready } } }]);
  } finally { await release(); }
  await f.pool.refill();
  expect(await poolRows()).toMatchObject([{ id: pooled.gymId, settings: { demo: { ready: true } } }]);
});

it('allocates around a busy ready gym instead of claiming it for a waiting ticket', async () => {
  const f = fixture(), pending = await f.pool.request({ role: 'student', page: '/portal' });
  if (!('pending' in pending)) throw new Error('Expected a ticket');
  const busy = await f.service.reserve('pool'); await f.service.prepare(busy.gymId);
  f.clock.advance(1);
  const idle = await f.service.reserve('pool'); await f.service.prepare(idle.gymId);
  const release = await holdGymJob(f, busy.gymId);
  try {
    await f.pool.refill();
    const busyAfter = (await rows()).find(gym => gym.id === busy.gymId)!;
    expect(busyAfter).toMatchObject({ status: 'active' });
    expect(sandboxSettings(busyAfter.settings)).toMatchObject({ kind: 'pool', ready: true });
    expect(await f.pool.progress(pending.ticket)).toMatchObject({ gymId: idle.gymId });
  } finally { await release(); }
});

it('keeps a later ticket behind an older ticket on a busy gym', async () => {
  const f = fixture();
  const first = await f.pool.request({ role: 'owner', page: '/admin' });
  f.clock.advance(1);
  const second = await f.pool.request({ role: 'student', page: '/portal' });
  if (!('pending' in first) || !('pending' in second)) throw new Error('Expected tickets');
  const older = (await orderedRows()).find(gym => sandboxSettings(gym.settings)?.kind === 'queued')!;
  f.clock.advance(1);
  const ready = await f.service.reserve('pool'); await f.service.prepare(ready.gymId);
  f.config.maxSandboxes = 3;
  const release = await holdGymJob(f, older.id);
  let transactions = 0;
  const system: typeof db.forSystem = fn => { transactions++; return db.forSystem(fn); };
  try {
    await f.makePool({ system }).refill();
    // Once the later ticket is prepared, the busy predecessor still blocks allocation.
    // A second look is enough; the install job must not exhaust its iteration limit.
    expect(transactions).toBeLessThanOrEqual(6);
    expect((await rows()).find(gym => gym.id === older.id)).toMatchObject({ status: 'active' });
    expect(sandboxSettings((await rows()).find(gym => gym.id === ready.gymId)?.settings)).toMatchObject({ kind: 'pool', ready: true });
    expect(await f.pool.progress(second.ticket)).toHaveProperty('pending', true);
  } finally { await release(); }
  await f.pool.refill();
  expect(await f.pool.progress(first.ticket)).toMatchObject({ gymId: ready.gymId });
  expect(await f.pool.progress(second.ticket)).toHaveProperty('gymId');
});

it('defers a gym whose lease starts during cleanup and deletes it on the next refill', async () => {
  const f = fixture();
  const first = await f.service.reserve('pool'), second = await f.service.reserve('pool'), third = await f.service.reserve('pool');
  const start = f.clock.now().getTime();
  await db.forSystem(async tx => {
    await tx.update(gyms).set({ createdAt: new Date(start - 3000) }).where(eq(gyms.id, first.gymId));
    await tx.update(gyms).set({ createdAt: new Date(start - 2000) }).where(eq(gyms.id, second.gymId));
    await tx.update(gyms).set({ createdAt: new Date(start - 1000) }).where(eq(gyms.id, third.gymId));
  });
  f.clock.advance(86_400_000);
  const queue = new PostgresJobs({ database: { forGym: db.forGym, forSystem: db.forSystem }, clock: f.clock });
  const started = latch(), held = latch();
  queue.handle('pool.hold', async () => { started.resolve(); await held.promise; });
  let finish: (() => Promise<void>) | undefined;
  f.removeUploads.mockImplementation(async gymId => {
    if (gymId !== first.gymId) return;
    // The lease starts after refill's busy snapshot, while the earlier gym is being removed.
    await queue.enqueue('pool.hold', {}, { gymId: second.gymId, timezone: 'UTC' });
    const running = queue.runNext();
    await started.promise;
    finish = async () => { held.resolve(); await running; };
  });
  try {
    await f.pool.refill();
    expect((await rows()).some(gym => gym.id === first.gymId)).toBe(false);
    expect((await rows()).find(gym => gym.id === second.gymId)).toMatchObject({ status: 'deleting' });
    expect((await rows()).some(gym => gym.id === third.gymId)).toBe(false);
  } finally { if (finish) await finish(); }
  await f.pool.refill();
  expect((await rows()).some(gym => gym.id === second.gymId)).toBe(false);
});

it('continues refill and expiry cleanup past an undeletable stale gym', async () => {
  const f = fixture();
  const stale = await f.service.reserve('pool');
  f.removeUploads.mockImplementation(async gymId => { if (gymId === stale.gymId) throw new Error('Storage unavailable'); });
  f.clock.advance(86_400_000);
  await f.pool.refill();
  expect((await rows()).find(gym => gym.id === stale.gymId)?.status).toBe('deleting');
  const copy = await create(f);
  f.clock.advance(7_200_000);
  const queue = new PostgresJobs({ database: { forGym: db.forGym, forSystem: db.forSystem }, clock: f.clock });
  registerDemoCleanup(queue, { ...f, system: db.forSystem });
  await queue.enqueueSystem('demo.expire', {}, { timezone: 'UTC' });
  await queue.runNext();
  expect((await rows()).some(gym => gym.id === copy.gymId)).toBe(false);
  await f.pool.refill();
  expect(await create(f)).toHaveProperty('gymId');
});

it('skips a gym with a live job lease during expiry and deletes it on the next run', async () => {
  const f = fixture(); await f.pool.refill(); const copy = await create(f);
  f.clock.advance(7_200_000);
  const queue = new PostgresJobs({ database: { forGym: db.forGym, forSystem: db.forSystem }, clock: f.clock });
  const started = latch(), held = latch();
  queue.handle('pool.hold', async () => { started.resolve(); await held.promise; });
  await queue.enqueue('pool.hold', {}, { gymId: copy.gymId, timezone: 'UTC' });
  const running = queue.runNext(); await started.promise;
  registerDemoCleanup(queue, { ...f, system: db.forSystem });
  try {
    await queue.enqueueSystem('demo.expire', {}, { timezone: 'UTC' });
    await queue.runNext();
    expect((await rows()).some(gym => gym.id === copy.gymId)).toBe(true);
  } finally { held.resolve(); await running; }
  await queue.enqueueSystem('demo.expire', {}, { timezone: 'UTC' });
  await queue.runNext();
  expect((await rows()).some(gym => gym.id === copy.gymId)).toBe(false);
});

it('keeps an overdue showcase serving when private copies fill the cap', async () => {
  const f = fixture(); f.config.maxSandboxes = 2; f.config.idleHours = 24;
  await f.pool.refill();
  const shared = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  // Allocate just after promotion, so the private copy is still live at the swap deadline.
  f.clock.advance(1);
  await create(f);
  f.clock.advance(86_399_999);
  await f.pool.refill();
  expect(await f.pool.showcase()).toContain(f.service.kioskTokenFor(shared.id));
  await expect(f.service.live(shared.id)).resolves.toHaveProperty('expiresAt');
  await expect(f.service.login(shared.id, { role: 'owner' }, '192.0.2.1')).resolves.toBeInstanceOf(Response);
  expect(await rows()).toHaveLength(2);
  f.clock.advance(1); await f.pool.refill();
  expect(await f.pool.showcase()).not.toContain(f.service.kioskTokenFor(shared.id));
});

it('measures the daily replacement from promotion rather than the pool seed time', async () => {
  const f = fixture(); await f.pool.refill();
  f.clock.advance(20 * 3_600_000);
  const old = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  await db.forSystem(tx => tx.delete(gyms).where(eq(gyms.id, old.id)));
  await f.pool.refill();
  const promoted = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  expect(sandboxSettings(promoted.settings)?.promotedAt).toBe(f.clock.now().toISOString());
  f.clock.advance(4 * 3_600_000); await f.pool.refill();
  expect(await f.pool.showcase()).toContain(f.service.kioskTokenFor(promoted.id));
  f.clock.advance(20 * 3_600_000); await f.pool.refill();
  expect(await f.pool.showcase()).not.toContain(f.service.kioskTokenFor(promoted.id));
});

it('replaces the showcase and pool gyms an older release seeded on the first refill after an update', async () => {
  const f = fixture('v1'); f.config.poolSize = 2; await f.pool.refill();
  const before = await rows();
  expect(before.map(gym => sandboxSettings(gym.settings)?.seedRevision)).toEqual(['v1', 'v1', 'v1']);
  const shared = before.find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  // An hour after promotion the install runs v2: the swap doesn't wait for the daily replacement.
  f.clock.advance(3_600_000);
  const pool = f.makePool({ service: f.makeService('v2') });
  await pool.refill();
  const after = await rows();
  expect(after.map(gym => sandboxSettings(gym.settings)?.seedRevision)).toEqual(['v2', 'v2', 'v2']);
  expect(after.some(gym => before.some(old => old.id === gym.id))).toBe(false);
  expect(after.filter(gym => sandboxSettings(gym.settings)?.kind === 'pool')).toHaveLength(2);
  expect(await pool.showcase()).toContain('https://showcase.');
  expect(await pool.showcase()).not.toContain(f.service.kioskTokenFor(shared.id));
  // Once every gym is current, the next refill changes nothing.
  await pool.refill();
  expect((await rows()).map(gym => gym.id).sort()).toEqual(after.map(gym => gym.id).sort());
});

it('hands a visitor a current gym before an older one and retires outdated gyms to make room at the cap', async () => {
  const f = fixture('v1'); f.config.maxSandboxes = 3; await f.pool.refill();
  const old = await rows();
  expect(old).toHaveLength(2);
  const v2 = f.makeService('v2'), pool = f.makePool({ service: v2 });
  const fresh = await v2.reserve('pool'); await v2.prepare(fresh.gymId);
  // The v1 pool gym is older, but the visitor gets v2's.
  const copy = await pool.request({ role: 'owner', page: '/admin' });
  if ('pending' in copy) throw new Error('Expected a ready copy');
  expect(copy.gymId).toBe(fresh.gymId);
  // Three gyms fill the cap: refill retires the outdated pool gym to seed a current one, then swaps the showcase.
  await pool.refill();
  const after = await rows();
  expect(after.some(gym => old.some(previous => previous.id === gym.id))).toBe(false);
  expect(after.map(gym => [sandboxSettings(gym.settings)?.kind, sandboxSettings(gym.settings)?.seedRevision]).sort())
    .toEqual([['pool', 'v2'], ['private', 'v2'], ['showcase', 'v2']]);
});

it('leaves gyms alone with no release configured, and a release replaces gyms seeded before gyms recorded one', async () => {
  const f = fixture(); await f.pool.refill();
  const before = await rows();
  expect(before.every(gym => sandboxSettings(gym.settings)?.seedRevision === undefined)).toBe(true);
  f.clock.advance(3_600_000); await f.pool.refill();
  expect((await rows()).map(gym => gym.id).sort()).toEqual(before.map(gym => gym.id).sort());
  await f.makePool({ service: f.makeService('v2') }).refill();
  const after = await rows();
  expect(after.some(gym => before.some(old => old.id === gym.id))).toBe(false);
  expect(after.map(gym => sandboxSettings(gym.settings)?.seedRevision)).toEqual(['v2', 'v2']);
});

it('replaces the showcase when a new week starts, and no pool gym outlives a day', async () => {
  const f = fixture();
  // Saturday noon, then Sunday evening: a showcase promoted this week stays for its day.
  await f.pool.refill();
  const first = await rows();
  f.clock.advance(32 * 3_600_000); await f.pool.refill();
  const sunday = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  expect((await rows()).some(gym => first.some(old => old.id === gym.id))).toBe(false);
  f.clock.advance(3 * 3_600_000); await f.pool.refill();
  expect(await f.pool.showcase()).toContain(f.service.kioskTokenFor(sunday.id));
  // Five minutes into Monday, four hours after promotion.
  f.clock.advance(3_900_000); await f.pool.refill();
  expect(f.clock.now().toISOString()).toBe('2026-11-16T00:05:00.000Z');
  const monday = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  expect(monday.id).not.toBe(sunday.id);
  expect(sandboxSettings(monday.settings)?.promotedAt).toBe(f.clock.now().toISOString());
  await f.pool.refill();
  expect(await f.pool.showcase()).toContain(f.service.kioskTokenFor(monday.id));
});

it('replaces the showcase when its local date changes across midnight, keeping today topped up', async () => {
  const seen: { gymId: string; date: string }[] = [];
  const f = fixture();
  const pool = f.makePool({ topUp: async gymId => { seen.push({ gymId, date: f.clock.now().toISOString().slice(0, 10) }); } });
  await pool.refill();
  const saturday = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  expect(seen).toEqual([{ gymId: saturday.id, date: '2026-11-14' }]);
  // Still Saturday just before midnight: the showcase stays up.
  f.clock.advance(11 * 3_600_000 + 55 * 60_000);
  await pool.refill();
  expect(await pool.showcase()).toContain(f.service.kioskTokenFor(saturday.id));
  // Five minutes into Sunday (same week, ~12h after promotion): local date changed, so a topped-up showcase replaces it.
  f.clock.advance(10 * 60_000);
  await pool.refill();
  const sunday = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  expect(sunday.id).not.toBe(saturday.id);
  expect(sandboxSettings(sunday.settings)?.promotedAt).toBe('2026-11-15T00:05:00.000Z');
  expect(await pool.showcase()).toContain(f.service.kioskTokenFor(sunday.id));
  expect(seen).toContainEqual({ gymId: sunday.id, date: '2026-11-15' });
  expect((await rows()).some(gym => gym.id === saturday.id)).toBe(false);
});

it('tops a waiting gym up before it is shown, and shows it even when that fails', async () => {
  const f = fixture(), seen: [string, string | undefined][] = [];
  const topUp = vi.fn(async (gymId: string) => {
    const gym = (await rows()).find(row => row.id === gymId)!;
    seen.push([gymId, sandboxSettings(gym.settings)?.kind]);
    throw new Error('No check-ins today');
  });
  const pool = f.makePool({ topUp });
  await pool.refill();
  const shared = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  // The gym is still waiting when it is topped up, so the showcase itself is never written.
  expect(seen).toEqual([[shared.id, 'pool']]);
  const copy = await pool.request({ role: 'owner', page: '/admin' });
  if ('pending' in copy) throw new Error('Expected a ready copy');
  expect(seen[1]).toEqual([copy.gymId, 'queued']);
  await expect(f.service.live(copy.gymId)).resolves.toHaveProperty('expiresAt');
  await pool.refill();
  expect(topUp).toHaveBeenCalledTimes(2);
});

it('swaps the fixed one-level showcase hostname daily and excludes pooled and shared gyms from jobs', async () => {
  const f = fixture(); await f.pool.refill();
  const first = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  expect(await f.pool.eligible(first.id)).toBe(false);
  const poolGym = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'pool')!;
  expect(await f.pool.eligible(poolGym.id)).toBe(false);
  f.clock.advance(86_400_000); await f.pool.refill();
  const domains = await db.forSystem(tx => tx.select().from(gymDomains).where(eq(gymDomains.hostname, f.pool.showcaseHostname)));
  expect(domains).toHaveLength(1); expect(domains[0]!.gymId).not.toBe(first.id);
  expect((await rows()).some(gym => gym.id === first.id)).toBe(false);
});

it('hands a refill its shutdown cut short to another process at once', async () => {
  const f = fixture(); const database = { forGym: db.forGym, forSystem: db.forSystem };
  const a = new PostgresJobs({ database, clock: f.clock, eligibleGym: f.pool.eligible });
  const b = new PostgresJobs({ database, clock: f.clock, eligibleGym: f.pool.eligible });
  registerDemoCleanup(a, { ...f, pool: f.pool, system: db.forSystem });
  registerDemoCleanup(b, { ...f, pool: f.makePool(), system: db.forSystem });
  f.seed.mockImplementationOnce(async () => { f.pool.stop(); });
  await a.enqueueSystem('demo.pool', {}, { timezone: 'UTC' });
  expect(await a.runNext()).toBe(true);
  expect(f.seed).toHaveBeenCalledTimes(1);
  // The other process takes the rest without waiting for a scheduled wake.
  expect(await b.runNext()).toBe(true);
  expect(f.seed.mock.calls.length).toBeGreaterThan(1);
});

it('the install job lane runs only one seed across workers and skips queued showcase jobs', async () => {
  const f = fixture(); const database = { forGym: db.forGym, forSystem: db.forSystem };
  const a = new PostgresJobs({ database, clock: f.clock, eligibleGym: f.pool.eligible });
  const b = new PostgresJobs({ database, clock: f.clock, eligibleGym: f.pool.eligible });
  registerDemoCleanup(a, { ...f, pool: f.pool, system: db.forSystem });
  registerDemoCleanup(b, { ...f, pool: f.makePool(), system: db.forSystem });
  let release!: () => void;
  const entered = new Promise<void>(resolve => f.seed.mockImplementationOnce(async () => { resolve(); await new Promise<void>(done => { release = done; }); }));
  await a.enqueueSystem('demo.pool', {}, { timezone: 'UTC' });
  const running = a.runNext();
  await entered;
  try { expect(await b.runNext()).toBe(false); } finally { release(); }
  await running;
  const shared = (await rows()).find(gym => sandboxSettings(gym.settings)?.kind === 'showcase')!;
  const handler = vi.fn(async () => {}); a.handle('sample.change', handler);
  await a.enqueue('sample.change', {}, { gymId: shared.id, timezone: 'UTC' });
  await a.runNext(); expect(handler).not.toHaveBeenCalled();
});
