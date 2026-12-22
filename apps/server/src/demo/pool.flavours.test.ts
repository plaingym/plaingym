// SPDX-License-Identifier: AGPL-3.0-only
import { beforeEach, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { OpenAPIHono } from '@hono/zod-openapi';
import { gyms, gymDomains } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { demoCreationResponse } from '@plaingym/shared/contracts';
import { createGymDeleteService } from '../areas/settings/gym-delete.js';
import { authorize } from '../areas/staff/auth.permissions.js';
import { TestClock } from '../core/clock.js';
import type { RequestEnvironment } from '../core/context.js';
import { errorHandler } from '../core/errors.js';
import { setLogSink } from '../core/log.js';
import { createServerRegistry } from '../core/registry.js';
import { PostgresJobs } from '../infra/jobs/postgres.js';
import { registerDemoCleanup } from './demo.jobs.js';
import { createDemoRoutes } from './demo.routes.js';
import { createDemoService } from './service.js';
import { createDemoPool } from './pool.js';
import { sandboxFlavourId, sandboxSettings, type DemoConfig } from './config.js';
import type { SeedContext } from './seed/index.js';

vi.mock('./seed/flavours/flavours.gen.js', async original => (await import('./flavours.test-helper.js')).withFixtureFlavours(original));
const db = useTestDatabase();
beforeEach(async () => { await db.forSystem(tx => tx.delete(gyms)); });

function fixture(flavours: readonly string[] = ['bjj', 'judo']) {
  const config: DemoConfig = { enabled: true, domain: 'demo.example.test', maxSandboxes: 20, poolSize: 1, flavourPoolSize: 1, idleHours: 2, flavours };
  const clock = new TestClock('2026-11-14T12:00:00Z'), key = Buffer.alloc(32, 17);
  const identities = { seed: vi.fn(async () => {}), login: vi.fn(async () => new Response(null, { status: 303, headers: { location: '/admin' } })) };
  const seed = vi.fn(async (_context: SeedContext) => {});
  const makeService = (seedRevision?: string) => createDemoService({ config, key, clock, identities, seed, scope: db.forGym, system: db.forSystem,
    deletion: createGymDeleteService({ clock, scope: db.forGym, system: db.forSystem, removeUploads: async () => {} }), ...(seedRevision ? { seedRevision } : {}) });
  const service = makeService();
  const makePool = (settings: Partial<DemoConfig> = {}, poolService = service) => createDemoPool({ config: { ...config, ...settings }, key, clock,
    service: poolService, scope: db.forGym, system: db.forSystem, topUp: async () => {} });
  return { config, clock, service, pool: makePool(), makePool, makeService, seed };
}
const rows = () => db.forSystem(tx => tx.select().from(gyms));
const kindOf = (gym: typeof gyms.$inferSelect) => sandboxSettings(gym.settings)?.kind;
const flavourOf = (gym: typeof gyms.$inferSelect) => sandboxFlavourId(sandboxSettings(gym.settings) ?? {});
/** Every gym that holds a showcase host, with its flavour and kind. */
async function showcaseHosts() {
  const domains = await db.forSystem(tx => tx.select().from(gymDomains));
  const all = await rows();
  return Object.fromEntries(domains.filter(domain => domain.hostname.startsWith('showcase')).map(domain => {
    const gym = all.find(row => row.id === domain.gymId)!;
    return [domain.hostname, { gymId: gym.id, flavour: flavourOf(gym), kind: kindOf(gym), name: gym.name }];
  }));
}
const summary = async () => (await rows()).map(gym => `${kindOf(gym)}:${flavourOf(gym)}:${sandboxSettings(gym.settings)?.ready}`).sort();

it('keeps a pool and a showcase per flavour, each on its own host and seeded as its own flavour', async () => {
  const f = fixture();
  await f.pool.refill();
  expect(await summary()).toEqual(['pool:bjj:true', 'pool:judo:true', 'showcase:bjj:true', 'showcase:judo:true']);
  const hosts = await showcaseHosts();
  expect(hosts).toEqual({
    'showcase.demo.example.test': expect.objectContaining({ flavour: 'bjj', kind: 'showcase', name: 'Demo academy' }),
    'showcase-judo.demo.example.test': expect.objectContaining({ flavour: 'judo', kind: 'showcase', name: 'Riverside Judo Club' }),
  });
  // A default gym stores no flavour, as before flavours.
  expect((await rows()).filter(gym => flavourOf(gym) === 'bjj').every(gym => sandboxSettings(gym.settings)!.flavour === undefined)).toBe(true);
  // Every seed ran with its gym's flavour.
  const seeded = new Map(f.seed.mock.calls.map(([context]) => [context.gymId, context.flavour?.id]));
  for (const gym of await rows()) expect(seeded.get(gym.id)).toBe(flavourOf(gym));
  const showcases = await f.pool.showcases();
  expect(showcases.get('bjj')).toBe(`https://showcase.demo.example.test/demo#kioskToken=${f.service.kioskTokenFor(hosts['showcase.demo.example.test']!.gymId)}`);
  expect(showcases.get('judo')).toBe(`https://showcase-judo.demo.example.test/demo#kioskToken=${f.service.kioskTokenFor(hosts['showcase-judo.demo.example.test']!.gymId)}`);
  expect(await f.pool.showcase()).toBe(showcases.get('bjj'));
  expect(await f.pool.showcase('judo')).toBe(showcases.get('judo'));
  // A second refill has nothing to do.
  const before = await summary(); await f.pool.refill();
  expect(await summary()).toEqual(before);
});

it('gives each copy its own flavour: the one named, else the showcase it was asked from, else the default', async () => {
  const f = fixture();
  await f.pool.refill();
  const judo = await f.pool.request({ flavour: 'judo' });
  if ('pending' in judo) throw new Error('Expected a ready copy');
  expect(judo.flavour).toBe('judo');
  const copied = (await rows()).find(gym => gym.id === judo.gymId)!;
  expect([kindOf(copied), flavourOf(copied), copied.name]).toEqual(['private', 'judo', 'Riverside Judo Club']);
  await f.pool.refill();
  // Asked from the judo showcase, naming none.
  const fromHost = await f.pool.request({}, 'judo');
  if ('pending' in fromHost) throw new Error('Expected a ready copy');
  expect(fromHost.flavour).toBe('judo');
  // An unknown or unrun flavour gets the default.
  for (const flavour of ['curling', 'fixture-rankless']) {
    await f.pool.refill();
    const copy = await f.pool.request({ flavour });
    if ('pending' in copy) throw new Error('Expected a ready copy');
    expect(copy.flavour).toBe('bjj');
  }
});

it('never gives a ticket another flavour\'s gym, and never holds one flavour\'s visitor behind another\'s ticket', async () => {
  const f = fixture();
  await f.pool.refill();
  // The judo pool's one gym goes to a first visitor; the next judo visitor waits in line.
  const first = await f.pool.request({ flavour: 'judo' });
  if ('pending' in first) {
    throw new Error('Expected a ready copy');
  }
  const waiting = await f.pool.request({ flavour: 'judo' });
  if (!('pending' in waiting)) throw new Error('Expected a ticket');
  expect(waiting.position).toBe(1);
  const bjjPool = (await rows()).find(gym => kindOf(gym) === 'pool' && flavourOf(gym) === 'bjj')!;
  // A jiu-jitsu visitor takes the ready jiu-jitsu gym at once, past the judo ticket.
  const bjj = await f.pool.request({});
  if ('pending' in bjj) throw new Error('Expected a ready copy');
  expect([bjj.gymId, bjj.flavour]).toEqual([bjjPool.id, 'bjj']);
  // A second judo ticket is second in the judo line, whatever waits in other lines.
  const second = await f.pool.request({ flavour: 'judo' });
  if (!('pending' in second)) throw new Error('Expected a ticket');
  expect(second.position).toBe(2);
  // The refill seeds each ticket's own gym as judo, and serves them in order.
  await f.pool.refill();
  const done = await f.pool.progress(waiting.ticket);
  if ('pending' in done) throw new Error('Expected the copy');
  expect(done.flavour).toBe('judo');
  expect(flavourOf((await rows()).find(gym => gym.id === done.gymId)!)).toBe('judo');
  const next = await f.pool.progress(second.ticket);
  if ('pending' in next) throw new Error('Expected the copy');
  expect([next.flavour, next.gymId === done.gymId]).toEqual(['judo', false]);
  // A copy is never claimed twice: every private gym holds one ticket.
  const tickets = (await rows()).filter(gym => kindOf(gym) === 'private').map(gym => sandboxSettings(gym.settings)!.ticketHash);
  expect(new Set(tickets).size).toBe(tickets.length);
});

it('trims every flavour\'s surplus pool gym in one refill, each against its own pool size', async () => {
  const f = fixture();
  await f.pool.refill();
  const extra = [await f.service.reserve('pool'), await f.service.reserve('pool', undefined, 'judo')];
  const seeds = f.seed.mock.calls.length;
  await f.pool.refill();
  expect(await summary()).toEqual(['pool:bjj:true', 'pool:judo:true', 'showcase:bjj:true', 'showcase:judo:true']);
  expect((await rows()).some(gym => extra.some(item => item.gymId === gym.id))).toBe(false);
  expect(f.seed.mock.calls).toHaveLength(seeds);
  // A second pass has nothing to do.
  const settled = await rows();
  await f.pool.refill();
  expect(await rows()).toEqual(settled);
});

it('replaces each flavour\'s showcase daily with a gym of the same flavour, moving its host in one step', async () => {
  const f = fixture();
  await f.pool.refill();
  const before = await showcaseHosts();
  f.clock.advance(86_400_000 + 1000);
  await f.pool.refill();
  const after = await showcaseHosts();
  for (const [host, flavour] of [['showcase.demo.example.test', 'bjj'], ['showcase-judo.demo.example.test', 'judo']] as const) {
    expect(after[host]).toMatchObject({ flavour, kind: 'showcase' });
    expect(after[host]!.gymId).not.toBe(before[host]!.gymId);
    // The replaced showcase gave up the host and is gone.
    expect((await rows()).some(gym => gym.id === before[host]!.gymId)).toBe(false);
  }
  expect(Object.keys(after)).toHaveLength(2);
  expect(await summary()).toEqual(['pool:bjj:true', 'pool:judo:true', 'showcase:bjj:true', 'showcase:judo:true']);
});

it('moves the showcases to their new hosts when the default flavour changes, never two flavours on one host', async () => {
  const f = fixture();
  await f.pool.refill();
  const swapped = f.makePool({ flavours: ['judo', 'bjj'] });
  // Until each moves, a showcase off its flavour's host isn't offered: that host is about to show another flavour.
  expect([...(await swapped.showcases()).keys()]).toEqual([]);
  await swapped.refill();
  const hosts = await showcaseHosts();
  expect(hosts['showcase.demo.example.test']).toMatchObject({ flavour: 'judo', kind: 'showcase' });
  expect(hosts['showcase-bjj.demo.example.test']).toMatchObject({ flavour: 'bjj', kind: 'showcase' });
  expect(Object.keys(hosts).sort()).toEqual(['showcase-bjj.demo.example.test', 'showcase.demo.example.test']);
  expect([...(await swapped.showcases()).keys()].sort()).toEqual(['bjj', 'judo']);
  expect((await rows()).filter(gym => kindOf(gym) === 'showcase')).toHaveLength(2);
});

it('keeps the old default\'s showcase on the default host while the new default has no ready gym, though that flavour still runs', async () => {
  const f = fixture();
  await f.pool.refill();
  const before = await showcaseHosts();
  const old = before['showcase.demo.example.test']!;
  // The judo pool's gym goes to a visitor, so the new default has to seed one for the host.
  await f.pool.request({ flavour: 'judo' });
  const swapped = f.makePool({ flavours: ['judo', 'bjj'] });
  f.seed.mockRejectedValueOnce(new Error('Interrupted seed'));
  await expect(swapped.refill()).rejects.toThrow('Interrupted seed');
  // The ready jiu-jitsu pool gym didn't take its new host, so the old showcase wasn't retired from the default host.
  expect((await showcaseHosts())['showcase.demo.example.test']).toMatchObject({ gymId: old.gymId, flavour: 'bjj', kind: 'showcase' });
  await expect(f.service.live(old.gymId)).resolves.toMatchObject({ flavour: 'bjj' });
  expect(await summary()).toContain('pool:bjj:true');
  // That host is about to show another flavour, so no showcase is offered off its own host.
  expect([...(await swapped.showcases()).keys()]).toEqual([]);
  await swapped.refill();
  const hosts = await showcaseHosts();
  expect(hosts['showcase.demo.example.test']).toMatchObject({ flavour: 'judo', kind: 'showcase' });
  expect(hosts['showcase-bjj.demo.example.test']).toMatchObject({ flavour: 'bjj', kind: 'showcase' });
  expect(hosts['showcase.demo.example.test']!.gymId).not.toBe(old.gymId);
  expect([...(await swapped.showcases()).keys()].sort()).toEqual(['bjj', 'judo']);
});

it('logs a claim that fails to finish, completes the refill, and finishes the claim in a later one', async () => {
  const f = fixture();
  await f.pool.refill();
  let failing = false;
  const scope: typeof db.forGym = (gymId, fn) => failing ? Promise.reject(new Error('Database unavailable')) : db.forGym(gymId, fn);
  const pool = createDemoPool({ config: f.config, key: Buffer.alloc(32, 17), clock: f.clock, service: f.service, scope, system: db.forSystem, topUp: async () => {} });
  // The visitor's claim commits, and finishing it fails: the claim stays pending.
  failing = true;
  const released: string[] = [];
  const unlogged = setLogSink(line => { released.push(line); });
  try { await expect(pool.request({ flavour: 'judo' })).rejects.toThrow('Database unavailable'); }
  finally { setLogSink(unlogged); }
  const claimed = (await rows()).filter(gym => sandboxSettings(gym.settings)?.allocationPending);
  expect(claimed).toHaveLength(1);
  // Returning the claim to the pool failed too, so it is left for the refill.
  expect(released.map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => line.event === 'demo.release_failed')).toEqual([expect.objectContaining({ gymId: claimed[0]!.id })]);
  const lines: string[] = [];
  const previous = setLogSink(line => { lines.push(line); });
  try { await pool.refill(); } finally { setLogSink(previous); }
  expect(lines.map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(line => line.event === 'demo.allocation_failed')).toEqual([expect.objectContaining({ gymId: claimed[0]!.id })]);
  expect((await rows()).find(gym => gym.id === claimed[0]!.id)).toSatisfy((gym: typeof gyms.$inferSelect) => sandboxSettings(gym.settings)?.allocationPending === true);
  failing = false;
  await pool.refill();
  const finished = (await rows()).find(gym => gym.id === claimed[0]!.id)!;
  expect(kindOf(finished)).toBe('private');
  expect(sandboxSettings(finished.settings)?.allocationPending).toBeUndefined();
});

/** Holds a job lease on the gym until released, as work running beneath it would. */
async function holdGymJob(clock: TestClock, gymId: string) {
  const queue = new PostgresJobs({ database: { forGym: db.forGym, forSystem: db.forSystem }, clock });
  const started = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
  queue.handle('pool.hold', async () => { started.resolve(); await held.promise; });
  await queue.enqueue('pool.hold', {}, { gymId, timezone: 'UTC' });
  const running = queue.runNext(); await started.promise;
  return async () => { held.resolve(); await running; };
}
/** Rewrites the flavour a sandbox stores. */
const storeFlavour = (gymId: string, flavour: string) => db.forGym(gymId, async tx => {
  const [gym] = await tx.select().from(gyms).where(eq(gyms.id, gymId));
  await tx.update(gyms).set({ settings: { ...gym!.settings as object, demo: { ...sandboxSettings(gym!.settings)!, flavour } } }).where(eq(gyms.id, gymId));
});

it('carries on with the other flavours while a ready ticket waits behind a busy older one', async () => {
  const f = fixture(), tickets: string[] = [];
  for (const flavour of ['bjj', 'bjj', 'judo']) {
    const result = await f.pool.request({ flavour });
    if (!('pending' in result)) throw new Error('Expected a ticket');
    tickets.push(result.ticket);
    f.clock.advance(1);
  }
  const [older, newer, judo] = tickets as [string, string, string];
  const [olderGym, newerGym] = (await rows()).filter(gym => flavourOf(gym) === 'bjj')
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  await f.service.prepare(newerGym!.id);
  const release = await holdGymJob(f.clock, olderGym!.id);
  try {
    await f.pool.refill();
    expect(await f.pool.progress(judo)).toMatchObject({ flavour: 'judo' });
    // The jiu-jitsu line stands as it was, and nothing of that flavour was added beside it.
    expect(await f.pool.progress(older)).toMatchObject({ pending: true, position: 1 });
    expect(await f.pool.progress(newer)).toMatchObject({ pending: true, position: 2 });
    expect(await summary()).toEqual(['pool:judo:true', 'private:judo:true', 'queued:bjj:false', 'queued:bjj:true', 'showcase:judo:true']);
  } finally { await release(); }
  await f.pool.refill();
  expect(await f.pool.progress(older)).toMatchObject({ gymId: olderGym!.id });
  expect(await f.pool.progress(newer)).toMatchObject({ gymId: newerGym!.id });
  expect([...(await f.pool.showcases()).keys()].sort()).toEqual(['bjj', 'judo']);
});

it('does not fail the refill, or seed the gym, when retiring a gym of a flavour no code knows fails', async () => {
  const f = fixture(['bjj']);
  const gone = await f.service.reserve('pool');
  await storeFlavour(gone.gymId, 'gone');
  const scope: typeof db.forGym = (gymId, fn) => gymId === gone.gymId ? Promise.reject(new Error('Database unavailable')) : db.forGym(gymId, fn);
  const pool = createDemoPool({ config: f.config, key: Buffer.alloc(32, 17), clock: f.clock, service: f.service, scope, system: db.forSystem, topUp: async () => {} });
  await pool.refill();
  expect(await summary()).toEqual(['pool:bjj:true', 'pool:gone:false', 'showcase:bjj:true']);
  expect(f.seed.mock.calls.some(([context]) => context.gymId === gone.gymId)).toBe(false);
});

it('keeps the default host served by the old default\'s showcase until the new default\'s takes it', async () => {
  const f = fixture();
  await f.pool.refill();
  const old = (await showcaseHosts())['showcase.demo.example.test']!;
  // The judo pool's gym goes to a visitor, so the new default has to seed one for the host.
  await f.pool.request({ flavour: 'judo' });
  const only = f.makePool({ flavours: ['judo'] });
  f.seed.mockRejectedValueOnce(new Error('Interrupted seed'));
  await expect(only.refill()).rejects.toThrow('Interrupted seed');
  expect((await showcaseHosts())['showcase.demo.example.test']).toMatchObject({ gymId: old.gymId, flavour: 'bjj', kind: 'showcase' });
  await expect(f.service.live(old.gymId)).resolves.toMatchObject({ flavour: 'bjj' });
  // It stays readable, but is never offered as the judo showcase.
  expect([...(await only.showcases()).keys()]).toEqual([]);
  await only.refill();
  const hosts = await showcaseHosts();
  expect(Object.keys(hosts)).toEqual(['showcase.demo.example.test']);
  expect(hosts['showcase.demo.example.test']).toMatchObject({ flavour: 'judo', kind: 'showcase' });
  expect([...(await only.showcases()).keys()]).toEqual(['judo']);
  expect(await summary()).toEqual(['pool:judo:true', 'private:judo:true', 'showcase:judo:true']);
});

it('leaves a leftover showcase on the default host while a job holds it', async () => {
  const f = fixture();
  await f.pool.refill();
  const old = (await showcaseHosts())['showcase.demo.example.test']!;
  const only = f.makePool({ flavours: ['judo'] });
  const release = await holdGymJob(f.clock, old.gymId);
  try {
    await only.refill();
    expect((await showcaseHosts())['showcase.demo.example.test']).toMatchObject({ gymId: old.gymId, kind: 'showcase' });
  } finally { await release(); }
  await only.refill();
  expect((await showcaseHosts())['showcase.demo.example.test']).toMatchObject({ flavour: 'judo', kind: 'showcase' });
});

it('retires the pool and showcase of a flavour the install stops running, and a gym of a flavour no code knows', async () => {
  const f = fixture();
  await f.pool.refill();
  // A ready copy keeps working: it was the visitor's.
  const judo = await f.pool.request({ flavour: 'judo' });
  if ('pending' in judo) throw new Error('Expected a ready copy');
  // A pool gym whose stored flavour no code knows any more (its file was removed).
  const gone = await f.service.reserve('pool');
  await storeFlavour(gone.gymId, 'gone');
  const only = f.makePool({ flavours: ['bjj'] });
  await only.refill();
  const left = await rows();
  expect(left.some(gym => gym.id === gone.gymId)).toBe(false);
  expect(left.filter(gym => flavourOf(gym) === 'judo').map(gym => gym.id)).toEqual([judo.gymId]);
  expect(Object.keys(await showcaseHosts())).toEqual(['showcase.demo.example.test']);
  // The unknown flavour was never seeded.
  expect(f.seed.mock.calls.some(([context]) => context.gymId === gone.gymId)).toBe(false);
  expect([...(await only.showcases()).keys()]).toEqual(['bjj']);
});

it('makes room at the cap for a new flavour\'s showcase by retiring another flavour\'s outdated pool gym', async () => {
  const f = fixture(['bjj']);
  f.config.maxSandboxes = 2;
  await f.makePool({}, f.makeService('v1')).refill();
  expect(await summary()).toEqual(['pool:bjj:true', 'showcase:bjj:true']);
  // A release later, judo is added: every bjj gym is outdated, and the cap is full.
  const pool = f.makePool({ flavours: ['bjj', 'judo'] }, f.makeService('v2'));
  await pool.refill();
  const hosts = await showcaseHosts();
  expect(hosts['showcase-judo.demo.example.test']).toMatchObject({ flavour: 'judo', kind: 'showcase' });
  // The outdated bjj showcase stays on its host until a current bjj gym can replace it.
  expect(hosts['showcase.demo.example.test']).toMatchObject({ flavour: 'bjj', kind: 'showcase' });
  expect(await summary()).toEqual(['showcase:bjj:true', 'showcase:judo:true']);
});

let peers = 0;
/** **Make my own copy** as the demo's screens send it, to the create route on this host. */
async function askOn(f: ReturnType<typeof fixture>, pool: ReturnType<typeof createDemoPool>, host: string, body: object = {}) {
  const app = new OpenAPIHono<RequestEnvironment>(), peer = `192.0.2.${++peers}`;
  app.use('*', async (c, next) => {
    c.set('context', { gym: { gymId: '', timezone: 'UTC', enabledModules: new Set() }, principal: { kind: 'anonymous' }, clock: f.clock, requestId: 'pool-test' });
    await next();
  });
  app.onError(errorHandler);
  createServerRegistry({ routes: createDemoRoutes(f.service, { installOrigin: 'https://demo.example.test', pool, clientIp: { peerAddress: () => peer } }) })
    .mount(app, authorize, new Set());
  const response = await app.request(`https://${host}/api/demo/sandboxes`, { method: 'POST', headers: { host, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  expect(response.status).toBe(201);
  return demoCreationResponse.parse(await response.json()).data;
}

it('copies the showcase on screen while the default host still holds the old default\'s', async () => {
  const f = fixture();
  await f.pool.refill();
  const swapped = f.makePool({ flavours: ['judo', 'bjj'] });
  // The default host still shows the jiu-jitsu academy, so that is what a copy asked there is.
  expect(await askOn(f, swapped, 'showcase.demo.example.test')).toMatchObject({ flavour: 'bjj' });
  // A request that names a flavour still gets it; the new default's one ready gym is its showcase's, so this one waits.
  const named = await askOn(f, swapped, 'showcase.demo.example.test', { flavour: 'judo' });
  if (!('pending' in named)) throw new Error('Expected a ticket');
  await swapped.refill();
  expect(await swapped.progress(named.ticket)).toMatchObject({ flavour: 'judo' });
  expect(await askOn(f, swapped, 'showcase.demo.example.test')).toMatchObject({ flavour: 'judo' });
  expect(await askOn(f, swapped, 'showcase-bjj.demo.example.test')).toMatchObject({ flavour: 'bjj' });
});

it('copies the host\'s flavour while the showcase on screen is of a flavour that no longer runs', async () => {
  const f = fixture();
  await f.pool.refill();
  const only = f.makePool({ flavours: ['judo'] });
  const copy = await askOn(f, only, 'showcase.demo.example.test');
  if (!('pending' in copy)) throw new Error('Expected a ticket');
  await only.refill();
  expect(await only.progress(copy.ticket)).toMatchObject({ flavour: 'judo' });
});

/** A judo visitor left waiting: the judo pool's gym goes to a first one, so the next has only its own unseeded reservation. */
async function waitingJudoVisitor(f: ReturnType<typeof fixture>) {
  await f.pool.request({ flavour: 'judo' });
  f.clock.advance(1);
  const waiting = await f.pool.request({ flavour: 'judo' });
  if (!('pending' in waiting)) throw new Error('Expected a ticket');
  const reservation = (await rows()).find(gym => kindOf(gym) === 'queued' && flavourOf(gym) === 'judo')!;
  f.clock.advance(1);
  return { ticket: waiting.ticket, gymId: reservation.id };
}

it('gives the new default\'s first seeded gym to its showcase, then serves the visitor waiting for one', async () => {
  const f = fixture();
  await f.pool.refill();
  const old = (await showcaseHosts())['showcase.demo.example.test']!;
  const visitor = await waitingJudoVisitor(f);
  const swapped = f.makePool({ flavours: ['judo', 'bjj'] });
  f.seed.mockClear();
  await swapped.refill();
  const hosts = await showcaseHosts();
  expect(hosts['showcase.demo.example.test']).toMatchObject({ gymId: f.seed.mock.calls[0]![0].gymId, flavour: 'judo', kind: 'showcase' });
  // The old default's showcase moved to its own host, and is replaced there as any other.
  expect(hosts['showcase-bjj.demo.example.test']).toMatchObject({ flavour: 'bjj', kind: 'showcase' });
  expect((await rows()).some(gym => gym.id === old.gymId)).toBe(false);
  expect(await swapped.progress(visitor.ticket)).toMatchObject({ gymId: visitor.gymId, flavour: 'judo' });
});

it('keeps the new default\'s ready gym for its showcase from waiting and arriving visitors, who stay in order', async () => {
  const f = fixture();
  await f.pool.refill();
  const visitor = await waitingJudoVisitor(f);
  const spare = await f.service.reserve('pool', undefined, 'judo');
  await f.service.prepare(spare.gymId);
  const swapped = f.makePool({ flavours: ['judo', 'bjj'] });
  f.clock.advance(1);
  const arrival = await swapped.request({ flavour: 'judo' });
  if (!('pending' in arrival)) throw new Error('Expected a ticket');
  expect(await swapped.progress(visitor.ticket)).toMatchObject({ pending: true, position: 1 });
  expect(await swapped.progress(arrival.ticket)).toMatchObject({ pending: true, position: 2 });
  await swapped.refill();
  expect((await showcaseHosts())['showcase.demo.example.test']).toMatchObject({ gymId: spare.gymId, flavour: 'judo', kind: 'showcase' });
  expect(await swapped.progress(visitor.ticket)).toMatchObject({ gymId: visitor.gymId });
  expect(await swapped.progress(arrival.ticket)).toMatchObject({ flavour: 'judo' });
  const taken = (await rows()).filter(gym => kindOf(gym) === 'private').map(gym => sandboxSettings(gym.settings)!.ticketHash);
  expect(new Set(taken).size).toBe(taken.length);
});

it('serves a waiting visitor when the cap leaves no room for the new default\'s showcase', async () => {
  const f = fixture();
  await f.pool.refill();
  const old = (await showcaseHosts())['showcase.demo.example.test']!;
  const visitor = await waitingJudoVisitor(f);
  f.config.maxSandboxes = (await rows()).length;
  const swapped = f.makePool({ flavours: ['judo', 'bjj'] });
  await swapped.refill();
  expect(await swapped.progress(visitor.ticket)).toMatchObject({ gymId: visitor.gymId });
  expect(await rows()).toHaveLength(f.config.maxSandboxes);
  expect((await showcaseHosts())['showcase.demo.example.test']).toMatchObject({ gymId: old.gymId, kind: 'showcase' });
});

it('logs a showcase that has waited on the default host for more than a day, with its age, once an hour', async () => {
  const f = fixture();
  await f.pool.refill();
  const old = (await showcaseHosts())['showcase.demo.example.test']!;
  await f.pool.request({ flavour: 'judo' });
  const swapped = f.makePool({ flavours: ['judo', 'bjj'] });
  // The new default never gets a gym.
  f.seed.mockRejectedValue(new Error('Seed unavailable'));
  const lines: string[] = [];
  const previous = setLogSink(line => { lines.push(line); });
  const parked = () => lines.map(line => JSON.parse(line) as Record<string, unknown>).filter(line => line.event === 'demo.showcase_parked');
  const run = () => expect(swapped.refill()).rejects.toThrow('Seed unavailable');
  try {
    f.clock.advance(23 * 3_600_000);
    await run();
    expect(parked()).toEqual([]);
    f.clock.advance(2 * 3_600_000);
    await run();
    expect(parked()).toEqual([expect.objectContaining({ level: 'warn', gymId: old.gymId, flavour: 'bjj', ageHours: 25 })]);
    f.clock.advance(60_000);
    await run();
    expect(parked()).toHaveLength(1);
    f.clock.advance(3_600_000);
    await run();
    expect(parked()).toEqual([expect.anything(), expect.objectContaining({ ageHours: 26 })]);
  } finally { setLogSink(previous); }
  expect((await showcaseHosts())['showcase.demo.example.test']).toMatchObject({ gymId: old.gymId, kind: 'showcase' });
});

it('returns the visitor\'s own claim to the pool when finishing it fails', async () => {
  const f = fixture();
  await f.pool.refill();
  const before = await summary();
  let failures = 1;
  const scope: typeof db.forGym = (gymId, fn) => failures-- > 0 ? Promise.reject(new Error('Database unavailable')) : db.forGym(gymId, fn);
  const pool = createDemoPool({ config: f.config, key: Buffer.alloc(32, 17), clock: f.clock, service: f.service, scope, system: db.forSystem, topUp: async () => {} });
  await expect(pool.request({ flavour: 'judo' })).rejects.toThrow('Database unavailable');
  // The visitor never got a ticket, so nothing of theirs is left on the gym.
  expect(await summary()).toEqual(before);
  for (const gym of await rows()) {
    const demo = sandboxSettings(gym.settings)!;
    expect([demo.allocationPending, demo.ticketHash, demo.ticketExpiresAt, demo.copy, demo.handoffHash]).toEqual([undefined, undefined, undefined, undefined, undefined]);
  }
  expect(await pool.request({ flavour: 'judo' })).toMatchObject({ flavour: 'judo' });
});

/** Runs `work` and returns what it logged. */
async function logged<T>(work: () => Promise<T>) {
  const lines: string[] = [];
  const previous = setLogSink(line => { lines.push(line); });
  try { return { result: await work(), lines: lines.map(line => JSON.parse(line) as Record<string, unknown>) }; }
  finally { setLogSink(previous); }
}

it('gives the visitor a copy that was finished though the answer to finishing it was lost', async () => {
  const f = fixture();
  await f.pool.refill();
  let failures = 1;
  // The finishing transaction commits, and its answer is lost.
  const scope: typeof db.forGym = async (gymId, fn) => {
    const result = await db.forGym(gymId, fn);
    if (failures-- > 0) throw new Error('Connection lost');
    return result;
  };
  const pool = createDemoPool({ config: f.config, key: Buffer.alloc(32, 17), clock: f.clock, service: f.service, scope, system: db.forSystem, topUp: async () => {} });
  const { result: copy, lines } = await logged(() => pool.request({ flavour: 'judo' }));
  if ('pending' in copy) throw new Error('Expected a ready copy');
  expect(lines).toEqual([expect.objectContaining({ event: 'demo.allocation_failed', gymId: copy.gymId })]);
  expect(await summary()).toContain('private:judo:true');
  expect(await summary()).not.toContain('pool:judo:true');
  expect((await pool.handoff(copy.gymId, copy.handoffToken, '192.0.2.1')).response.status).toBe(303);
});

it('gives the visitor the finished copy when waking the refill fails', async () => {
  const f = fixture();
  await f.pool.refill();
  f.pool.setWake(async () => { throw new Error('Queue unavailable'); });
  const { result: copy, lines } = await logged(() => f.pool.request({ flavour: 'judo' }));
  if ('pending' in copy) throw new Error('Expected a ready copy');
  expect(lines).toEqual([expect.objectContaining({ event: 'demo.wake_failed' })]);
  expect((await f.pool.handoff(copy.gymId, copy.handoffToken, '192.0.2.1')).response.status).toBe(303);
});

it('gives the visitor the ticket of the finished copy when reading its address fails', async () => {
  const f = fixture();
  await f.pool.refill();
  let failing = false;
  const system: typeof db.forSystem = fn => {
    if (!failing) return db.forSystem(fn);
    failing = false;
    return Promise.reject(new Error('Database unavailable'));
  };
  const pool = createDemoPool({ config: f.config, key: Buffer.alloc(32, 17), clock: f.clock, service: f.service, scope: db.forGym, system, topUp: async () => {} });
  // The wake follows the finish, so the next system read is the finished copy's address.
  pool.setWake(async () => { failing = true; });
  const { result: waiting, lines } = await logged(() => pool.request({ flavour: 'judo' }));
  if (!('pending' in waiting)) throw new Error('Expected a ticket');
  const finished = (await rows()).find(gym => kindOf(gym) === 'private')!;
  expect(lines).toEqual([expect.objectContaining({ event: 'demo.copy_answer_failed', gymId: finished.id })]);
  const copy = await pool.progress(waiting.ticket);
  if ('pending' in copy) throw new Error('Expected the copy');
  expect(copy.gymId).toBe(finished.id);
  expect((await pool.handoff(copy.gymId, copy.handoffToken, '192.0.2.1')).response.status).toBe(303);
});

it('gives a waiting visitor the ticket when waking the refill or reading their place fails', async () => {
  const f = fixture();
  let calls = 0;
  // With no ready gym, the second system read is the one for the visitor's own ticket.
  const system: typeof db.forSystem = fn => ++calls === 2 ? Promise.reject(new Error('Database unavailable')) : db.forSystem(fn);
  const pool = createDemoPool({ config: f.config, key: Buffer.alloc(32, 17), clock: f.clock, service: f.service, scope: db.forGym, system, topUp: async () => {} });
  const unread = await logged(() => pool.request({ flavour: 'judo' }));
  if (!('pending' in unread.result)) throw new Error('Expected a ticket');
  expect(unread.lines).toEqual([expect.objectContaining({ event: 'demo.copy_answer_failed' })]);
  pool.setWake(async () => { throw new Error('Queue unavailable'); });
  f.clock.advance(1);
  const unwoken = await logged(() => pool.request({ flavour: 'judo' }));
  expect(unwoken.result).toMatchObject({ pending: true, position: 2 });
  expect(unwoken.lines).toEqual([expect.objectContaining({ event: 'demo.wake_failed' })]);
  await f.pool.refill();
  expect(await pool.progress(unread.result.ticket)).toMatchObject({ flavour: 'judo' });
});

/** A pool whose first gym transaction is `first`: with no ready gym, that is the one storing a visitor's ticket. */
function poolStoring(f: ReturnType<typeof fixture>, first: typeof db.forGym) {
  let calls = 0;
  const scope: typeof db.forGym = (gymId, fn) => calls++ === 0 ? first(gymId, fn) : db.forGym(gymId, fn);
  return createDemoPool({ config: f.config, key: Buffer.alloc(32, 17), clock: f.clock, service: f.service, scope, system: db.forSystem, topUp: async () => {} });
}

it('frees the slot at once when storing a waiting visitor\'s ticket fails', async () => {
  const f = fixture();
  f.config.maxSandboxes = 1;
  const pool = poolStoring(f, () => Promise.reject(new Error('Database unavailable')));
  await expect(pool.request({ flavour: 'judo' })).rejects.toThrow('Database unavailable');
  expect(await rows()).toEqual([]);
  expect(await pool.request({ flavour: 'judo' })).toMatchObject({ pending: true, position: 1 });
});

it('gives a waiting visitor the ticket that was stored though the answer to storing it was lost', async () => {
  const f = fixture();
  const pool = poolStoring(f, async (gymId, fn) => {
    await db.forGym(gymId, fn);
    throw new Error('Connection lost');
  });
  const { result: waiting, lines } = await logged(() => pool.request({ flavour: 'judo' }));
  if (!('pending' in waiting)) throw new Error('Expected a ticket');
  const [reservation] = await rows();
  expect(lines).toEqual([expect.objectContaining({ event: 'demo.ticket_store_failed', gymId: reservation!.id })]);
  await f.pool.refill();
  const copy = await pool.progress(waiting.ticket);
  if ('pending' in copy) throw new Error('Expected the copy');
  expect(copy.gymId).toBe(reservation!.id);
  expect((await pool.handoff(copy.gymId, copy.handoffToken, '192.0.2.1')).response.status).toBe(303);
});

it('gives the visitor the ticket when it moved to a ready gym before the lost answer was noticed', async () => {
  const f = fixture();
  let spareId = '';
  const pool = poolStoring(f, async (gymId, fn) => {
    await db.forGym(gymId, fn);
    spareId = (await f.service.reserve('pool', undefined, 'judo')).gymId;
    await f.service.prepare(spareId);
    await f.pool.refill();
    throw new Error('Connection lost');
  });
  const { result: waiting } = await logged(() => pool.request({ flavour: 'judo' }));
  expect(waiting).toMatchObject({ flavour: 'judo', gymId: spareId });
});

it.each([['retired', false], ['retired and deleted', true]])('does not revive a reservation that was %s before the visitor\'s ticket was stored', async (_state, deleted) => {
  const f = fixture();
  const pool = poolStoring(f, async (gymId, fn) => {
    await db.forGym(gymId, async tx => {
      const [gym] = await tx.select().from(gyms).where(eq(gyms.id, gymId));
      await tx.update(gyms).set({ settings: { ...gym!.settings as object,
        demo: { ...sandboxSettings(gym!.settings)!, kind: 'retired', expiresAt: f.clock.now().toISOString() } } }).where(eq(gyms.id, gymId));
    });
    if (deleted) await f.service.expire(gymId);
    return db.forGym(gymId, fn);
  });
  const { lines } = await logged(() => expect(pool.request({ flavour: 'judo' })).rejects.toThrow('Demo copy unavailable'));
  expect(lines.map(line => line.event)).not.toContain('demo.release_failed');
  expect(await rows()).toEqual([]);
});

it('retires a queued reservation left without a ticket after five minutes, not before', async () => {
  const f = fixture();
  const empty = await f.service.reserve('queued', undefined, 'judo');
  const find = async () => (await rows()).find(gym => gym.id === empty.gymId);
  f.clock.advance(5 * 60_000 - 1);
  await f.pool.refill();
  expect(kindOf((await find())!)).toBe('queued');
  f.clock.advance(1);
  await f.pool.refill();
  expect(await find()).toBeUndefined();
});

/** Every slot taken just after the default changes, so the new default's one ready gym is kept back for its showcase. */
async function fullWithGymKeptBack() {
  const f = fixture();
  await f.pool.refill();
  f.config.maxSandboxes = (await rows()).length;
  const kept = (await rows()).find(gym => kindOf(gym) === 'pool' && flavourOf(gym) === 'judo')!;
  return { f, kept, swapped: f.makePool({ flavours: ['judo', 'bjj'] }) };
}

it('swaps the showcase at once when a visitor is refused while a gym is kept back for it', async () => {
  const { f, kept, swapped } = await fullWithGymKeptBack();
  const jobs = new PostgresJobs({ database: { forGym: db.forGym, forSystem: db.forSystem }, clock: f.clock });
  registerDemoCleanup(jobs, { config: f.config, service: f.service, pool: swapped, clock: f.clock, system: db.forSystem });
  await expect(swapped.request({ flavour: 'judo' })).rejects.toThrow('Demo capacity reached');
  // The refused request queued the refill itself: nothing here waits for the scheduled one.
  expect(await jobs.runNext()).toBe(true);
  expect((await showcaseHosts())['showcase.demo.example.test']).toMatchObject({ gymId: kept.id, flavour: 'judo', kind: 'showcase' });
  expect(await rows()).toHaveLength(f.config.maxSandboxes);
  expect(await swapped.request({ flavour: 'judo' })).toMatchObject({ flavour: 'judo', gymId: expect.any(String) });
});

it('still refuses the visitor as over capacity when waking the refill fails', async () => {
  const { swapped } = await fullWithGymKeptBack();
  swapped.setWake(async () => { throw new Error('Queue unavailable'); });
  const { lines } = await logged(() => expect(swapped.request({ flavour: 'judo' })).rejects.toThrow('Demo capacity reached'));
  expect(lines).toEqual([expect.objectContaining({ event: 'demo.wake_failed' })]);
});

it('does not wake the refill for a refused visitor when no gym is kept back', async () => {
  const f = fixture();
  await f.pool.refill();
  f.config.maxSandboxes = (await rows()).length;
  await f.pool.request({ flavour: 'judo' });
  const wake = vi.fn(async () => {});
  f.pool.setWake(wake);
  await expect(f.pool.request({ flavour: 'judo' })).rejects.toThrow('Demo capacity reached');
  expect(wake).not.toHaveBeenCalled();
});

it('recovers a gym reserved but never initialized with the flavour its name gives', async () => {
  const f = fixture(['bjj', 'judo']);
  f.config.poolSize = 0; f.config.flavourPoolSize = 0;
  const reserved = await f.service.reserve('pool', undefined, 'judo');
  // As if the process stopped between naming the gym and storing its settings.
  await db.forGym(reserved.gymId, tx => tx.update(gyms).set({ settings: { bootstrapOwnerEmail: `demo-reservation.${reserved.gymId}@example.invalid` } }).where(eq(gyms.id, reserved.gymId)));
  const [orphan] = await db.forSystem(tx => tx.select().from(gyms).where(eq(gyms.id, reserved.gymId)));
  expect(orphan!.name).toBe('Riverside Judo Club');
  await f.pool.refill();
  const hosts = await showcaseHosts();
  expect(hosts['showcase-judo.demo.example.test']).toMatchObject({ flavour: 'judo', name: 'Riverside Judo Club' });
  expect(hosts['showcase.demo.example.test']).toMatchObject({ flavour: 'bjj', name: 'Demo academy' });
});
