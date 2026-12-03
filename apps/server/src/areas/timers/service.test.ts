// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, roundTimers, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { roundTimerLimit, roundTimerListResponseSchema, roundTimerResponseSchema, type RoundTimer } from '@plaingym/shared/contracts';
import type { StaffRole } from '@plaingym/shared';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { TestClock } from '../../core/clock.js';
import { authorize } from '../staff/auth.permissions.js';
import { createTimerRoutes } from './routes.js';
import { createTimerScreenRoutes } from './screen.routes.js';
import { createTimerService } from './service.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-02T18:00:00Z');
let counter = 0;
const service = createTimerService({ scope: db.forGym, clock, random: () => String(++counter).padStart(22, 'k') });
async function gym() {
  const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Harbour Gym' });
  return { gymId, user: await factory('authUser', gymId) };
}
type Gym = Awaited<ReturnType<typeof gym>>;
const context = (g: Gym) => ({ gymId: g.gymId, actor: { kind: 'user' as const, userId: g.user.id } });
const staff = (g: Gym, role: StaffRole = 'coach'): Principal => ({ kind: 'staff', gymId: g.gymId, userId: g.user.id, roles: [role] });
function server(g: Gym, principal: Principal) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: g.gymId, timezone: 'UTC', enabledModules: new Set() }, principal, clock, requestId: 'timer-test',
      clientIp: '203.0.113.9' });
    await next();
  });
  app.onError(errorHandler);
  const routes = [...createTimerRoutes(service), ...createTimerScreenRoutes({ scope: db.forGym, clock })];
  createServerRegistry({ routes }).mount(app, authorize, () => new Set());
  return app;
}
const settings = { name: 'Rounds', rounds: 5, roundSeconds: 300, restSeconds: 60, prepSeconds: 10, warningSeconds: 30 };
const send = (app: ReturnType<typeof server>, method: string, path: string, body?: unknown) => app.request(path, { method,
  ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });

describe('the timer service', () => {
  it('creates a timer with its own key, idle, and audits it without the key', async () => {
    const g = await gym();
    const timer = await service.create(context(g), settings);
    expect(timer).toMatchObject({ ...settings, publicKey: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), revision: 1,
      run: { status: 'idle', startedAt: null, elapsedMs: 0, revision: 1 } });
    expect(await service.list(g.gymId)).toEqual([timer]);
    const audits = await db.forGym(g.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'timer.created')));
    expect(audits).toHaveLength(1);
    expect(JSON.stringify(audits[0])).not.toContain(timer.publicKey);
  });
  it('generates a distinct 128-bit key by default', async () => {
    const g = await gym(), real = createTimerService({ scope: db.forGym, clock });
    const a = await real.create(context(g), settings), b = await real.create(context(g), settings);
    expect(a.publicKey).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(a.publicKey).not.toBe(b.publicKey);
  });
  it('refuses the 51st timer and a warning as long as the round', async () => {
    const g = await gym();
    for (let i = 0; i < roundTimerLimit; i++) await factory('roundTimers', g.gymId);
    await expect(service.create(context(g), settings)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['timer_limit'] } });
    const other = await gym();
    await expect(service.create(context(other), { ...settings, warningSeconds: 300 })).rejects.toThrow();
    expect(await service.list(other.gymId)).toEqual([]);
  });
  it('saving settings resets a running run, keeps the key and audits the change', async () => {
    const g = await gym(), made = await service.create(context(g), settings);
    const started = await service.run(g.gymId, made.id, { action: 'start', runRevision: 1 });
    expect(started.run).toMatchObject({ status: 'running', revision: 2 });
    const saved = await service.update(context(g), made.id, { ...settings, name: 'Sparring', revision: made.revision });
    expect(saved).toMatchObject({ name: 'Sparring', publicKey: made.publicKey, revision: 2, run: { status: 'idle', startedAt: null, elapsedMs: 0, revision: 3 } });
    await expect(service.update(context(g), made.id, { ...settings, revision: 1 })).rejects.toMatchObject({ name: 'RevisionConflictError' });
    const audits = await db.forGym(g.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'timer.updated')));
    expect(audits).toHaveLength(1);
  });
  it('deletes with the current revision only', async () => {
    const g = await gym(), made = await service.create(context(g), settings);
    await expect(service.remove(context(g), made.id, { revision: 9 })).rejects.toMatchObject({ name: 'RevisionConflictError' });
    expect(await service.remove(context(g), made.id, { revision: made.revision })).toEqual({ id: made.id });
    expect(await service.list(g.gymId)).toEqual([]);
    await expect(service.read(g.gymId, made.id)).rejects.toMatchObject({ code: 'not_found' });
  });
  it('gives a timer a new public key, keeping its run, and audits it without either key', async () => {
    const g = await gym(), real = createTimerService({ scope: db.forGym, clock });
    const made = await real.create(context(g), settings);
    const running = await real.run(g.gymId, made.id, { action: 'start', runRevision: 1 });
    await expect(real.newPublicKey(context(g), made.id, { revision: 9 })).rejects.toMatchObject({ name: 'RevisionConflictError' });
    const moved = await real.newPublicKey(context(g), made.id, { revision: made.revision });
    expect(moved.publicKey).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(moved.publicKey).not.toBe(made.publicKey);
    expect(moved).toMatchObject({ ...settings, revision: made.revision + 1, run: running.run });
    expect(await real.list(g.gymId)).toEqual([moved]);
    const audits = await db.forGym(g.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, 'timer.public_key_changed')));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ targetId: made.id, actorUserId: g.user.id });
    for (const key of [made.publicKey, moved.publicKey]) expect(JSON.stringify(audits[0])).not.toContain(key);
  });
  it('runs start, pause, resume and reset, and refuses a stale run revision', async () => {
    const g = await gym(), made = await service.create(context(g), settings);
    const running = await service.run(g.gymId, made.id, { action: 'start', runRevision: 1 });
    expect(running.run).toMatchObject({ status: 'running', startedAt: '2026-12-02T18:00:00.000Z' });
    clock.advance(12_000);
    const paused = await service.run(g.gymId, made.id, { action: 'pause', runRevision: 2 });
    expect(paused.run).toMatchObject({ status: 'paused', elapsedMs: 12_000, startedAt: null });
    await expect(service.run(g.gymId, made.id, { action: 'resume', runRevision: 2 })).rejects.toMatchObject({ name: 'RevisionConflictError' });
    const resumed = await service.run(g.gymId, made.id, { action: 'resume', runRevision: 3 });
    expect(resumed.run).toMatchObject({ status: 'running', elapsedMs: 12_000 });
    const reset = await service.run(g.gymId, made.id, { action: 'reset', runRevision: 4 });
    expect(reset.run).toMatchObject({ status: 'idle', elapsedMs: 0, startedAt: null, revision: 5 });
  });
});

describe('the staff timer routes', () => {
  it('lets a coach create, read, run, save and delete a timer', async () => {
    const g = await gym(), app = server(g, staff(g));
    const created = await send(app, 'POST', '/api/timers', settings);
    expect(created.status).toBe(201);
    const timer = roundTimerResponseSchema.parse(await created.json()).data;
    const listed = roundTimerListResponseSchema.parse(await (await send(app, 'GET', '/api/timers')).json());
    expect(listed.data.map((t) => t.id)).toEqual([timer.id]);
    expect(listed.serverTime).toBe(clock.now().toISOString());
    expect((await send(app, 'GET', '/api/timers/' + timer.id)).status).toBe(200);
    const ran = await send(app, 'POST', `/api/timers/${timer.id}/run`, { action: 'start', runRevision: 1 });
    expect(ran.status).toBe(200);
    expect((await ran.json() as { data: RoundTimer }).data.run.status).toBe('running');
    expect((await send(app, 'POST', `/api/timers/${timer.id}/run`, { action: 'pause', runRevision: 1 })).status).toBe(409);
    expect((await send(app, 'POST', `/api/timers/${timer.id}/run`, { action: 'start', runRevision: 2 })).status).toBe(409);
    expect((await send(app, 'PUT', '/api/timers/' + timer.id, { ...settings, revision: 5 })).status).toBe(409);
    const saved = await send(app, 'PUT', '/api/timers/' + timer.id, { ...settings, name: 'Open mat', revision: 1 });
    expect((await saved.json() as { data: RoundTimer }).data).toMatchObject({ name: 'Open mat', run: { status: 'idle' } });
    expect((await send(app, 'DELETE', '/api/timers/' + timer.id, { revision: 2 })).status).toBe(200);
    expect((await send(app, 'GET', '/api/timers/' + timer.id)).status).toBe(404);
  });
  it('lets a coach give a timer a new public address, which ends the old one at once', async () => {
    const g = await gym(), app = server(g, staff(g)), made = await service.create(context(g), settings);
    await service.run(g.gymId, made.id, { action: 'start', runRevision: 1 });
    for (const path of ['/timer/' + made.publicKey, `/timer/${made.publicKey}/state`]) expect((await send(app, 'GET', path)).status, path).toBe(200);
    expect((await send(app, 'POST', `/api/timers/${made.id}/public-key`, { revision: 7 })).status).toBe(409);
    const response = await send(app, 'POST', `/api/timers/${made.id}/public-key`, { revision: made.revision });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const moved = roundTimerResponseSchema.parse(await response.json()).data;
    expect(moved.publicKey).not.toBe(made.publicKey);
    expect(moved.run).toMatchObject({ status: 'running', revision: 2 });
    for (const path of ['/timer/' + made.publicKey, `/timer/${made.publicKey}/state`]) expect((await send(app, 'GET', path)).status, path).toBe(404);
    expect((await send(app, 'GET', '/timer/' + moved.publicKey)).status).toBe(200);
    const state = await send(app, 'GET', `/timer/${moved.publicKey}/state`);
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({ data: { name: 'Rounds', run: { status: 'running', revision: 2 } } });
    expect((await send(app, 'POST', `/api/timers/${made.id}/public-key`, { revision: made.revision })).status).toBe(409);
  });
  it('refuses front desk and members, and answers 401 with no sign-in', async () => {
    const g = await gym(), made = await service.create(context(g), settings);
    const desk = server(g, staff(g, 'front_desk'));
    for (const [method, path, body] of [['GET', '/api/timers'], ['POST', '/api/timers', settings], ['GET', '/api/timers/' + made.id],
      ['PUT', '/api/timers/' + made.id, { ...settings, revision: 1 }], ['DELETE', '/api/timers/' + made.id, { revision: 1 }],
      ['POST', `/api/timers/${made.id}/run`, { action: 'start', runRevision: 1 }], ['POST', `/api/timers/${made.id}/public-key`, { revision: 1 }]] as const)
      expect((await send(desk, method, path, body)).status, `${method} ${path}`).toBe(403);
    expect((await send(server(g, { kind: 'anonymous' }), 'GET', '/api/timers')).status).toBe(401);
    expect((await send(server(g, { kind: 'anonymous' }), 'POST', `/api/timers/${made.id}/public-key`, { revision: 1 })).status).toBe(401);
    expect(await service.list(g.gymId)).toEqual([made]);
  });
  it('answers 404 for another gym\'s timer on every route and changes nothing there', async () => {
    const a = await gym(), b = await gym(), theirs = await service.create(context(b), settings), app = server(a, staff(a));
    for (const [method, path, body] of [['GET', '/api/timers/' + theirs.id], ['PUT', '/api/timers/' + theirs.id, { ...settings, revision: 1 }],
      ['DELETE', '/api/timers/' + theirs.id, { revision: 1 }], ['POST', `/api/timers/${theirs.id}/run`, { action: 'start', runRevision: 1 }],
      ['POST', `/api/timers/${theirs.id}/public-key`, { revision: 1 }]] as const)
      expect((await send(app, method, path, body)).status, `${method} ${path}`).toBe(404);
    expect((await (await send(app, 'GET', '/api/timers')).json() as { data: unknown[] }).data).toEqual([]);
    const [row] = await db.forGym(b.gymId, (tx) => tx.select().from(roundTimers).where(eq(roundTimers.id, theirs.id)));
    expect(row).toMatchObject({ name: 'Rounds', runStatus: 'idle', revision: 1, publicKey: theirs.publicKey });
  });
  it('refuses the 51st timer with a conflict', async () => {
    const g = await gym(), app = server(g, staff(g));
    for (let i = 0; i < roundTimerLimit; i++) await factory('roundTimers', g.gymId);
    expect((await send(app, 'POST', '/api/timers', settings)).status).toBe(409);
  });
});
