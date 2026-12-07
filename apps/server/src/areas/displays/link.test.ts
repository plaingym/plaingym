// SPDX-License-Identifier: AGPL-3.0-only
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, displaySettings, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { displayContracts, displayLinkResponseSchema } from '@plaingym/shared/contracts';
import type { StaffRole } from '@plaingym/shared';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { setLogSink } from '../../core/log.js';
import { TestClock } from '../../core/clock.js';
import type { SharedRateLimitStore } from '../../core/rate-limit.js';
import { authorize } from '../staff/auth.permissions.js';
import { createTimerScreens } from '../timers/screen.js';
import { createTimerScreenRoutes } from '../timers/screen.routes.js';
import { createTimerService, newTimerKey } from '../timers/service.js';
import { createDisplayTimerRoutes, createTimerTiles } from './timers.routes.js';
import { createHubRoutes } from './hub.routes.js';
import { createDisplayLinkRoutes } from './link.routes.js';
import { createDisplayLinkService, createDisplayMiddleware, displayLinkFailureKey } from './link.js';
import type { DisplayTileProvider } from './tiles.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-02T18:00:00Z');
let counter = 0;
/** Distinct well-formed tokens, so each test knows the token it expects. */
const nextToken = () => (String(++counter).padStart(4, '0') + 'x').repeat(9).slice(0, 43);
const service = createDisplayLinkService({ scope: db.forGym, clock, random: nextToken });
async function gym() {
  const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Harbour Gym' });
  const user = await factory('authUser', gymId);
  return { gymId, user };
}
type Gym = Awaited<ReturnType<typeof gym>>;
const staff = (g: Gym, role: StaffRole = 'owner'): Principal => ({ kind: 'staff', gymId: g.gymId, userId: g.user.id, roles: [role] });
const context = (g: Gym) => ({ gymId: g.gymId, actor: { kind: 'user' as const, userId: g.user.id } });
function server(g: Gym, principal: Principal = { kind: 'anonymous' },
  options: { store?: SharedRateLimitStore; providers?: DisplayTileProvider[] } = {}) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: g.gymId, timezone: 'UTC', enabledModules: new Set() }, principal, clock, requestId: 'display-test',
      clientIp: ctx.req.header('x-test-address') ?? '203.0.113.7' });
    await next();
  });
  app.onError(errorHandler);
  const access = createDisplayMiddleware({ links: service, store: () => options.store });
  const routes = [...createDisplayLinkRoutes(service), ...createHubRoutes({ access, providers: options.providers ?? [], scope: db.forGym })];
  createServerRegistry({ routes }).mount(app, authorize, () => new Set());
  return app;
}
const hub = (app: OpenAPIHono<RequestEnvironment>, token: string, address?: string) =>
  app.request('/display/' + token, address ? { headers: { 'x-test-address': address } } : {});
async function linkOf(g: Gym) {
  const state = await service.create(context(g), { revision: (await service.read(g.gymId)).revision });
  return state.link!.token;
}
let logs: string[] = [], previousSink: ReturnType<typeof setLogSink>;
beforeAll(() => { previousSink = setLogSink((line) => { logs.push(line); }); });
afterAll(() => { setLogSink(previousSink); });
afterEach(() => { logs = []; });

describe('the display link service', () => {
  it('creates, regenerates and removes the one link, audited without the token', async () => {
    const g = await gym();
    expect(await service.read(g.gymId)).toEqual({ link: null, revision: 0 });
    const created = await service.create(context(g), { revision: 0 });
    expect(created).toEqual({ link: { token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), createdAt: '2026-12-02T18:00:00.000Z' }, revision: 1 });
    const regenerated = await service.create(context(g), { revision: 1 });
    expect(regenerated.link!.token).not.toBe(created.link!.token);
    expect(regenerated.revision).toBe(2);
    expect(await service.matches(g.gymId, created.link!.token)).toBe(false);
    expect(await service.matches(g.gymId, regenerated.link!.token)).toBe(true);
    const removed = await service.remove(context(g), { revision: 2 });
    expect(removed).toEqual({ link: null, revision: 3 });
    expect(await service.matches(g.gymId, regenerated.link!.token)).toBe(false);
    expect(await service.remove(context(g), { revision: 3 })).toEqual({ link: null, revision: 3 });
    const audits = await db.forGym(g.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.gymId, g.gymId)));
    expect(audits.map((row) => row.action).sort()).toEqual(['display.link.created', 'display.link.regenerated', 'display.link.removed']);
    const stored = JSON.stringify(audits);
    for (const token of [created.link!.token, regenerated.link!.token]) expect(stored).not.toContain(token);
  });
  it('refuses a stale revision and keeps the link', async () => {
    const g = await gym(), token = await linkOf(g);
    await expect(service.create(context(g), { revision: 0 })).rejects.toMatchObject({ name: 'RevisionConflictError' });
    await expect(service.remove(context(g), { revision: 0 })).rejects.toMatchObject({ name: 'RevisionConflictError' });
    expect(await service.matches(g.gymId, token)).toBe(true);
  });
  it('matches only the gym\'s own well-formed token', async () => {
    const a = await gym(), b = await gym(), tokenA = await linkOf(a), tokenB = await linkOf(b);
    expect(await service.matches(a.gymId, tokenA)).toBe(true);
    expect(await service.matches(a.gymId, tokenB)).toBe(false);
    expect(await service.matches(a.gymId, tokenA.slice(0, 42))).toBe(false);
    expect(await service.matches(a.gymId, tokenA + 'x')).toBe(false);
    expect(await service.matches(a.gymId, '')).toBe(false);
  });
});

describe('display pages', () => {
  it('are not found while the gym has no link', async () => {
    const g = await gym(), app = server(g);
    const response = await hub(app, 'A'.repeat(43));
    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
  it('open the hub, with nothing to show yet, under no-store, noindex and no-referrer', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    const response = await hub(app, token);
    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).toContain('Harbour Gym');
    expect(page).toContain('Nothing to show yet');
    expect(page).toContain('Source code');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Robots-Tag')).toContain('noindex');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
  });
  it('show each provider\'s tiles in order', async () => {
    const g = await gym(), token = await linkOf(g);
    const providers: DisplayTileProvider[] = [
      { id: 'second', order: 20, tiles: async () => [{ id: 'b', kind: 'timer', title: 'Rounds', href: '/display/' + token + '/timers/k' }] },
      { id: 'first', order: 10, tiles: async () => [{ id: 'a', kind: 'leaderboard', title: 'Leaderboard', href: '/display/' + token + '/leaderboard' }] },
    ];
    const page = await (await hub(server(g, { kind: 'anonymous' }, { providers }), token)).text();
    expect(page).not.toContain('Nothing to show yet');
    expect(page.indexOf('Leaderboard')).toBeGreaterThan(-1);
    expect(page.indexOf('Leaderboard')).toBeLessThan(page.indexOf('Rounds'));
  });
  it('stop at once for a regenerated link and open for the new one', async () => {
    const g = await gym(), old = await linkOf(g), app = server(g);
    expect((await hub(app, old)).status).toBe(200);
    const fresh = await linkOf(g);
    expect((await hub(app, old)).status).toBe(404);
    expect((await hub(app, fresh)).status).toBe(200);
    await service.remove(context(g), { revision: (await service.read(g.gymId)).revision });
    expect((await hub(app, fresh)).status).toBe(404);
  });
  it('do not open with another gym\'s token at this gym\'s host', async () => {
    const a = await gym(), b = await gym();
    await linkOf(a);
    const tokenB = await linkOf(b);
    expect((await hub(server(a), tokenB)).status).toBe(404);
    expect((await hub(server(b), tokenB)).status).toBe(200);
  });
  it('answer 429 from the 11th wrong token in a minute from one address, even for the right token, until the minute ends', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    for (let attempt = 1; attempt <= 10; attempt++) expect((await hub(app, 'W'.repeat(42) + String(attempt % 10))).status).toBe(404);
    const refused = await hub(app, 'W'.repeat(43));
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await hub(app, token)).status).toBe(429);
    expect((await hub(app, token, '203.0.113.8')).status).toBe(200);
    clock.advance(60_001);
    try { expect((await hub(app, token)).status).toBe(200); } finally { clock.set('2026-12-02T18:00:00Z'); }
  });
  it('count wrong tokens in the shared store and refuse once it does', async () => {
    const g = await gym(), token = await linkOf(g), calls: unknown[] = [];
    let allowed = true;
    const store: SharedRateLimitStore = {
      async consume(input) { calls.push(input); return { allowed, resetAt: input.now + 30_000 }; },
      async reserve() { throw new Error('unused'); },
    };
    const app = server(g, { kind: 'anonymous' }, { store });
    expect((await hub(app, token)).status).toBe(200);
    expect(calls).toHaveLength(0);
    expect((await hub(app, 'W'.repeat(43))).status).toBe(404);
    expect(calls).toEqual([expect.objectContaining({ gymId: g.gymId, routeKey: displayLinkFailureKey, windowMs: 60_000, limit: 10 })]);
    allowed = false;
    const refused = await hub(app, 'W'.repeat(43));
    expect(refused.status).toBe(429);
    expect(refused.headers.get('Retry-After')).toBe('30');
  });
  it('count every wrong token of a burst sent at once', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g);
    const statuses = await Promise.all(Array.from({ length: 12 }, async () => (await hub(app, 'W'.repeat(43))).status));
    expect(statuses.filter((status) => status === 429)).toHaveLength(2);
    expect((await hub(app, token)).status).toBe(429);
  });
  it('keep counting in this process when the shared store cannot write its counter', async () => {
    const g = await gym(), token = await linkOf(g);
    const store: SharedRateLimitStore = {
      async consume(input) { return { allowed: false, resetAt: input.now + 1000, failed: true }; },
      async reserve() { throw new Error('unused'); },
    };
    const app = server(g, { kind: 'anonymous' }, { store });
    expect((await hub(app, 'W'.repeat(43))).status).toBe(404);
    expect((await hub(app, token)).status).toBe(200);
  });
  it('keep the token out of every log line, audit row and error', async () => {
    const g = await gym(), token = await linkOf(g), app = server(g, staff(g));
    const wrong = token.slice(0, 42) + (token.endsWith('A') ? 'B' : 'A');
    const bodies = await Promise.all([hub(app, wrong), hub(app, token + '/x'), app.request('/display/' + wrong + '%00')].map(async (pending) => (await pending).text()));
    await linkOf(g);
    const audits = await db.forGym(g.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.gymId, g.gymId)));
    for (const text of [...bodies, ...logs, JSON.stringify(audits)]) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(wrong);
    }
  });
});

describe('display link routes', () => {
  const operations = ['link', 'createLink', 'removeLink'] as const;
  const call = (app: OpenAPIHono<RequestEnvironment>, operation: typeof operations[number], body: unknown = { revision: 0 }) => {
    const contract = displayContracts[operation];
    return app.request(contract.path, { method: contract.method.toUpperCase(),
      ...(contract.method === 'get' ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
  };
  for (const operation of operations) {
    for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) it(operation + ' enforces ' + role, async () => {
      const g = await gym(), response = await call(server(g, staff(g, role)), operation);
      const allowed = role === 'owner' || role === 'admin';
      expect(response.status, await response.clone().text()).toBe(allowed ? 200 : 403);
      if (allowed) {
        displayContracts[operation].response.parse(await response.json());
        expect(response.headers.get('Cache-Control')).toBe('no-store');
      }
    });
    it(operation + ' denies anonymous, member and device identities', async () => {
      const g = await gym();
      for (const [principal, status] of [
        [{ kind: 'anonymous' }, 401], [{ kind: 'kiosk', gymId: g.gymId, deviceId: uuidv7() }, 403],
        [{ kind: 'member', userId: g.user.id, scope: { gymId: g.gymId, householdId: uuidv7(), role: 'payer' } }, 403],
      ] as const) expect((await call(server(g, principal), operation, { invalid: true })).status).toBe(status);
    });
  }
  it('changes only the requesting gym\'s link', async () => {
    const a = await gym(), b = await gym(), tokenB = await linkOf(b);
    const created = displayLinkResponseSchema.parse(await (await call(server(a, staff(a)), 'createLink')).json());
    expect(created.data.link!.token).not.toBe(tokenB);
    expect(await service.matches(b.gymId, tokenB)).toBe(true);
    const read = displayLinkResponseSchema.parse(await (await call(server(a, staff(a)), 'link')).json());
    expect(read.data.link!.token).toBe(created.data.link!.token);
    // Gym B's owner at gym A's host.
    expect((await call(server(a, staff(b)), 'removeLink', { revision: 1 })).status).toBe(403);
    expect((await call(server(a, staff(b)), 'link')).status).toBe(403);
    expect(await service.matches(a.gymId, created.data.link!.token)).toBe(true);
    const [row] = await db.forGym(b.gymId, (tx) => tx.select().from(displaySettings).where(eq(displaySettings.gymId, b.gymId)));
    expect(row!.linkToken).toBe(tokenB);
  });
  it('answers a stale revision with 409', async () => {
    const g = await gym(); await linkOf(g);
    expect((await call(server(g, staff(g)), 'createLink', { revision: 0 })).status).toBe(409);
  });
});

describe('regenerating with the timers\' addresses', () => {
  const timers = createTimerService({ scope: db.forGym, clock });
  const settings = { rounds: 5, roundSeconds: 300, restSeconds: 60, prepSeconds: 10, warningSeconds: 10 };
  /** A gym with a link, a running timer and an idle one. */
  async function withTimers() {
    const g = await gym(), token = await linkOf(g);
    const made = await timers.create(context(g), { name: 'Sparring', ...settings });
    await timers.create(context(g), { name: 'Drills', ...settings });
    await timers.run(g.gymId, made.id, { action: 'start', runRevision: made.run.revision });
    return { g, token, revision: (await service.read(g.gymId)).revision, before: await timers.list(g.gymId) };
  }
  function screensOf(g: Gym, links = service) {
    const app = new OpenAPIHono<RequestEnvironment>();
    app.use('*', async (ctx, next) => {
      ctx.set('context', { gym: { gymId: g.gymId, timezone: 'UTC', enabledModules: new Set() }, principal: staff(g), clock,
        requestId: 'display-test', clientIp: '203.0.113.7' });
      await next();
    });
    app.onError(errorHandler);
    const access = createDisplayMiddleware({ links, store: () => undefined, limit: 100 });
    createServerRegistry({ routes: [...createDisplayLinkRoutes(links), ...createDisplayTimerRoutes({ access, scope: db.forGym, clock }),
      ...createTimerScreenRoutes({ scope: db.forGym, clock })] }).mount(app, authorize, () => new Set());
    return app;
  }
  const regenerate = (app: OpenAPIHono<RequestEnvironment>, body: unknown) => app.request(displayContracts.createLink.path,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  /** The status of a timer's public page, its state read and its page under the display link. */
  const statuses = (app: OpenAPIHono<RequestEnvironment>, token: string, key: string) => Promise.all(
    ['/timer/' + key, '/timer/' + key + '/state', '/display/' + token + '/timers/' + key].map(async (path) => (await app.request(path)).status));
  const audits = (g: Gym) => db.forGym(g.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.gymId, g.gymId)));
  const unchanged = async ({ g, token, revision, before }: Awaited<ReturnType<typeof withTimers>>) => {
    expect(await service.read(g.gymId)).toMatchObject({ link: { token }, revision });
    expect(await timers.list(g.gymId)).toEqual(before);
    expect((await audits(g)).filter((row) => ['display.link.regenerated', 'timer.public_key_changed'].includes(row.action))).toEqual([]);
  };

  it('replaces the link and every timer\'s key, keeping settings and runs, audited without a token or key', async () => {
    const { g, token, revision, before } = await withTimers(), app = screensOf(g);
    for (const timer of before) expect(await statuses(app, token, timer.publicKey)).toEqual([200, 200, 200]);
    const response = await regenerate(app, { revision, changeTimerAddresses: true });
    expect(response.status).toBe(200);
    const fresh = displayLinkResponseSchema.parse(await response.json()).data.link!.token;
    const after = await timers.list(g.gymId);
    expect(after.map(({ publicKey: _key, revision: _revision, ...rest }) => rest))
      .toEqual(before.map(({ publicKey: _key, revision: _revision, ...rest }) => rest));
    expect(after.map((timer) => timer.revision)).toEqual(before.map((timer) => timer.revision + 1));
    expect(after[0]!.run.status).toBe('running');
    expect((await app.request('/display/' + token)).status).toBe(404);
    for (const [index, timer] of before.entries()) {
      const key = after[index]!.publicKey;
      expect(key).not.toBe(timer.publicKey);
      expect(await statuses(app, fresh, timer.publicKey)).toEqual([404, 404, 404]);
      expect(await statuses(app, token, key)).toEqual([200, 200, 404]);
      expect(await statuses(app, fresh, key)).toEqual([200, 200, 200]);
    }
    const rows = await audits(g);
    expect(rows.filter((row) => row.action === 'display.link.regenerated')).toHaveLength(1);
    expect(rows.filter((row) => row.action === 'timer.public_key_changed').map((row) => row.targetId).sort())
      .toEqual(before.map((timer) => timer.id).sort());
    expect(rows.filter((row) => row.action === 'timer.public_key_changed').map((row) => row.actorUserId)).toEqual([g.user.id, g.user.id]);
    const secrets = [token, fresh, ...before.map((timer) => timer.publicKey), ...after.map((timer) => timer.publicKey)];
    for (const text of [JSON.stringify(rows), ...logs]) for (const secret of secrets) expect(text).not.toContain(secret);
  });
  it('never answers the old link\'s hub with the new keys when the change lands while a tile is read', async () => {
    const { g, token, revision, before } = await withTimers(), real = createTimerTiles(createTimerScreens({ scope: db.forGym, clock }));
    let changed = false;
    const during: DisplayTileProvider = { ...real, async tiles(tileContext) {
      if (!changed) { changed = true; await service.create(context(g), { revision, changeTimerAddresses: true }); }
      return real.tiles(tileContext);
    } };
    const app = server(g, { kind: 'anonymous' }, { providers: [during] });
    const response = await hub(app, token), body = await response.text();
    expect(changed).toBe(true);
    expect(response.status).toBe(404);
    const after = await timers.list(g.gymId), fresh = (await service.read(g.gymId)).link!.token;
    for (const [index, timer] of after.entries()) {
      expect(timer.publicKey).not.toBe(before[index]!.publicKey);
      expect(body).not.toContain(timer.publicKey);
    }
    // The new link's hub shows them.
    const page = await hub(app, fresh), html = await page.text();
    expect(page.status).toBe(200);
    for (const timer of after) expect(html).toContain(timer.publicKey);
  });
  it.each([['left out', {}], ['false', { changeTimerAddresses: false }]])('changes no timer when the choice is %s', async (_name, choice) => {
    const { g, token, revision, before } = await withTimers(), app = screensOf(g);
    const response = await regenerate(app, { revision, ...choice });
    expect(response.status).toBe(200);
    const fresh = displayLinkResponseSchema.parse(await response.json()).data.link!.token;
    expect(fresh).not.toBe(token);
    expect(await timers.list(g.gymId)).toEqual(before);
    for (const timer of before) expect(await statuses(app, fresh, timer.publicKey)).toEqual([200, 200, 200]);
    expect((await audits(g)).filter((row) => row.action === 'timer.public_key_changed')).toEqual([]);
  });
  it('is not offered to Turn off', async () => {
    const setup = await withTimers();
    const response = await screensOf(setup.g).request(displayContracts.removeLink.path,
      { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision: setup.revision, changeTimerAddresses: true }) });
    expect(response.status).toBe(400);
    await unchanged(setup);
  });
  it('leaves the link and every key as they were when changing a timer fails', async () => {
    const setup = await withTimers();
    let calls = 0;
    // The first timer's change goes through inside the transaction; the second one fails.
    const failing = createDisplayLinkService({ scope: db.forGym, clock, random: nextToken, timerKey: () => {
      if (++calls === 2) throw new Error('no key');
      return newTimerKey();
    } });
    await expect(failing.create(context(setup.g), { revision: setup.revision, changeTimerAddresses: true })).rejects.toThrow('no key');
    expect(calls).toBe(2);
    await unchanged(setup);
  });
  it('leaves the link and every key as they were on a stale revision', async () => {
    const setup = await withTimers();
    expect((await regenerate(screensOf(setup.g), { revision: setup.revision - 1, changeTimerAddresses: true })).status).toBe(409);
    await unchanged(setup);
  });
  it('never touches another gym\'s timers, and a coach is refused', async () => {
    const a = await withTimers(), b = await withTimers();
    const asked = (principal: Principal) => regenerate(server(a.g, principal), { revision: a.revision, changeTimerAddresses: true });
    expect((await asked(staff(a.g, 'coach'))).status).toBe(403);
    // Gym B's owner at gym A's host.
    expect((await asked(staff(b.g))).status).toBe(403);
    await unchanged(a);
    expect((await asked(staff(a.g, 'admin'))).status).toBe(200);
    expect((await timers.list(a.g.gymId)).map((timer) => timer.revision)).toEqual(a.before.map((timer) => timer.revision + 1));
    await unchanged(b);
  });
});
