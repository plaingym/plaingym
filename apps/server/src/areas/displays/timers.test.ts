// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, roundTimers, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { timerStateResponseSchema } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { TestClock } from '../../core/clock.js';
import { authorize } from '../staff/auth.permissions.js';
import { createTimerScreens } from '../timers/screen.js';
import { createTimerScreenRoutes } from '../timers/screen.routes.js';
import { createHubRoutes } from './hub.routes.js';
import { createDisplayLinkService, createDisplayMiddleware } from './link.js';
import { createDisplayTimerRoutes, createTimerTiles } from './timers.routes.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-02T18:00:00Z');
const links = createDisplayLinkService({ scope: db.forGym, clock });
const screens = createTimerScreens({ scope: db.forGym, clock });
async function gym(name = 'Harbour Gym', locale: { language?: string; region?: string } = {}) {
  const gymId = uuidv7(); await factory('gyms', gymId, { name, ...locale });
  const user = await factory('authUser', gymId);
  const timer = await factory('roundTimers', gymId, { name: 'Intervals', rounds: 8, roundSeconds: 20, restSeconds: 10, prepSeconds: 0, warningSeconds: 0,
    createdAt: new Date('2026-12-01T10:00:00Z') });
  const link = await links.create({ gymId, actor: { kind: 'user', userId: user.id as string } }, { revision: 0 });
  return { gymId, key: timer.publicKey as string, token: link.link!.token, locale };
}
type Gym = Awaited<ReturnType<typeof gym>>;
function server(g: Gym) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId: g.gymId, timezone: 'UTC', enabledModules: new Set(), ...g.locale }, principal: { kind: 'anonymous' }, clock,
      requestId: 'display-timer-test', clientIp: '203.0.113.8' });
    await next();
  });
  app.onError(errorHandler);
  const access = createDisplayMiddleware({ links, store: () => undefined });
  const routes = [...createDisplayTimerRoutes({ access, screens, scope: db.forGym }), ...createTimerScreenRoutes({ screens, scope: db.forGym }),
    ...createHubRoutes({ access, providers: [createTimerTiles(screens)], scope: db.forGym })];
  createServerRegistry({ routes }).mount(app, authorize, () => new Set());
  return app;
}
const post = (app: OpenAPIHono<RequestEnvironment>, path: string, body: unknown) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const runPath = (g: Gym, key = g.key, token = g.token) => `/display/${token}/timers/${key}/run`;
const stateOf = async (app: OpenAPIHono<RequestEnvironment>, g: Gym) =>
  timerStateResponseSchema.parse(await (await app.request(`/timer/${g.key}/state`)).json()).data;

describe("the display link's timer page", () => {
  it('shows the timer with Start, Pause, Resume and Reset, posting to its run action', async () => {
    const g = await gym(), response = await server(g).request(`/display/${g.token}/timers/${g.key}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('content-security-policy')).toContain("form-action 'none'");
    const html = await response.text();
    for (const action of ['start', 'pause', 'resume', 'reset']) expect(html).toContain(`data-action="${action}"`);
    expect(html).toContain(`data-run-url="${runPath(g)}"`);
    expect(html).toContain(`data-state-url="/timer/${g.key}/state"`);
    expect(html).toContain(`href="/display/${g.token}"`);
  });
  it('is in Portuguese at a pt-BR gym, as are the display hub and the timer\'s public screen', async () => {
    const g = await gym('Academia do Porto', { language: 'pt-BR', region: 'BR' }), app = server(g);
    const page = async (path: string) => (await app.request(path)).text();
    const hub = await page(`/display/${g.token}`);
    expect(hub).toContain('<html lang="pt-BR"');
    expect(hub).toContain('Tela da academia');
    for (const path of [`/display/${g.token}/timers/${g.key}`, `/timer/${g.key}`]) {
      const html = await page(path);
      expect(html, path).toContain('<html lang="pt-BR"');
      expect(html, path).toContain('data-locale="pt-BR"');
      expect(html, path).toContain('Pronto');
      expect(html, path).toContain('descanso');
      expect(html, path).not.toContain('Tap to enable sound');
    }
    expect(await page(`/display/${g.token}/timers/${g.key}`)).toContain('Iniciar');
  });
  it('is not found for a wrong token, or a timer of another gym', async () => {
    const a = await gym(), b = await gym('Other Gym'), app = server(a);
    expect((await app.request(`/display/${b.token}/timers/${a.key}`)).status).toBe(404);
    expect((await app.request(`/display/${a.token}/timers/${b.key}`)).status).toBe(404);
    expect((await app.request(`/display/${a.token}/timers/${'B'.repeat(22)}`)).status).toBe(404);
  });
});

describe("the display link's run action", () => {
  it('starts, pauses, resumes and resets the shared run every screen reads, unaudited', async () => {
    const g = await gym(), app = server(g);
    const started = await post(app, runPath(g), { action: 'start', runRevision: 1 });
    expect(started.status).toBe(200);
    expect(started.headers.get('cache-control')).toBe('no-store');
    expect(timerStateResponseSchema.parse(await started.json()).data.run).toMatchObject({ status: 'running', revision: 2 });
    clock.advance(15_000);
    expect((await post(app, runPath(g), { action: 'pause', runRevision: 2 })).status).toBe(200);
    expect((await stateOf(app, g)).run).toMatchObject({ status: 'paused', elapsedMs: 15_000, revision: 3 });
    expect((await post(app, runPath(g), { action: 'resume', runRevision: 3 })).status).toBe(200);
    expect((await stateOf(app, g)).run).toMatchObject({ status: 'running', revision: 4 });
    expect((await post(app, runPath(g), { action: 'reset', runRevision: 4 })).status).toBe(200);
    expect((await stateOf(app, g)).run).toMatchObject({ status: 'idle', elapsedMs: 0, revision: 5 });
    const audits = await db.forGym(g.gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.gymId, g.gymId)));
    expect(audits.filter((row) => !row.action.startsWith('display.link.'))).toEqual([]);
  });
  it('refuses a stale run revision with 409 and changes nothing', async () => {
    const g = await gym(), app = server(g);
    expect((await post(app, runPath(g), { action: 'start', runRevision: 1 })).status).toBe(200);
    const stale = await post(app, runPath(g), { action: 'pause', runRevision: 1 });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.details.reason).toEqual(['revision_conflict']);
    expect((await stateOf(app, g)).run).toMatchObject({ status: 'running', revision: 2 });
    expect((await post(app, runPath(g), { action: 'resume', runRevision: 2 })).status).toBe(409);
  });
  it('takes only the four run actions and nothing else in the body', async () => {
    const g = await gym(), app = server(g);
    for (const body of [{ action: 'delete', runRevision: 1 }, { action: 'start', runRevision: 1, name: 'Renamed' },
      { action: 'start', runRevision: 1, rounds: 1 }, { action: 'start' }]) {
      expect((await post(app, runPath(g), body)).status, JSON.stringify(body)).toBe(400);
    }
    const [row] = await db.forGym(g.gymId, (tx) => tx.select().from(roundTimers).where(eq(roundTimers.publicKey, g.key)));
    expect(row).toMatchObject({ name: 'Intervals', rounds: 8, runStatus: 'idle', runRevision: 1 });
  });
  it("is not found for a wrong or removed token, or another gym's timer, and changes nothing", async () => {
    const a = await gym(), b = await gym('Other Gym'), app = server(a);
    expect((await post(app, runPath(a, a.key, b.token), { action: 'start', runRevision: 1 })).status).toBe(404);
    expect((await post(app, runPath(a, b.key), { action: 'start', runRevision: 1 })).status).toBe(404);
    expect((await post(server(b), runPath(b, a.key), { action: 'start', runRevision: 1 })).status).toBe(404);
    const user = await factory('authUser', a.gymId);
    await links.remove({ gymId: a.gymId, actor: { kind: 'user', userId: user.id as string } }, { revision: 1 });
    expect((await post(app, runPath(a), { action: 'start', runRevision: 1 })).status).toBe(404);
    for (const g of [a, b]) {
      const [row] = await db.forGym(g.gymId, (tx) => tx.select().from(roundTimers).where(eq(roundTimers.publicKey, g.key)));
      expect(row!.runStatus).toBe('idle');
    }
  });
});

describe("the timers' hub tiles", () => {
  it("shows a tile for each of the gym's own timers, linking its page under the link", async () => {
    const a = await gym(), b = await gym('Other Gym');
    await factory('roundTimers', a.gymId, { name: 'Long rounds', rounds: 5, roundSeconds: 300, restSeconds: 60, createdAt: new Date('2026-12-01T11:00:00Z') });
    const html = await (await server(a).request(`/display/${a.token}`)).text();
    expect(html).toContain('Intervals');
    expect(html).toContain('8 × 0:20, rest 0:10');
    expect(html).toContain('Long rounds');
    expect(html).toContain(`href="/display/${a.token}/timers/${a.key}"`);
    expect(html).not.toContain(b.key);
    expect(html.indexOf('Intervals')).toBeLessThan(html.indexOf('Long rounds'));
  });
});
