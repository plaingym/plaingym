// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { timerStateResponseSchema } from '@plaingym/shared/contracts';
import { timerPhaseAt } from '@plaingym/shared/timer-phase';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { TestClock } from '../../core/clock.js';
import { rateLimit } from '../../core/rate-limit.js';
import { authorize } from '../staff/auth.permissions.js';
import { createTimerRuns } from './run.js';
import { clockText, createTimerScreens } from './screen.js';
import { timerScreenScriptPath } from './screen.page.js';
import { createTimerScreenRoutes, timerScreenScriptFile, timerStateLimit } from './screen.routes.js';
import { buildTimerScreenScript } from './screen.build.mjs';
import { cachedLinkAsset } from '../../public/links/assets.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-02T18:00:00Z');
const shape = { rounds: 3, roundSeconds: 180, restSeconds: 60, prepSeconds: 10, warningSeconds: 30 };
async function gym(name = 'Harbour Gym') {
  const gymId = uuidv7(); await factory('gyms', gymId, { name });
  const timer = await factory('roundTimers', gymId, { name: 'Evening rounds', ...shape });
  return { gymId, key: timer.publicKey as string };
}
function server(gymId: string, options: { stateLimit?: number; principal?: Principal; script?: () => Promise<string> } = {}) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId, timezone: 'UTC', enabledModules: new Set() }, principal: options.principal ?? { kind: 'anonymous' }, clock,
      requestId: 'timer-test', clientIp: ctx.req.header('x-test-address') ?? '203.0.113.9' });
    await next();
  });
  app.onError(errorHandler);
  const routes = createTimerScreenRoutes({ scope: db.forGym, clock, ...(options.script ? { script: options.script } : {}),
    ...(options.stateLimit ? { stateLimit: rateLimit({ limit: options.stateLimit }) } : {}) });
  createServerRegistry({ routes }).mount(app, authorize, () => new Set());
  return app;
}
const runs = createTimerRuns({ scope: db.forGym, clock });
const privateHeaders = (response: Response) => {
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-robots-tag')).toBe('noindex, nofollow');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
};

describe('the public timer page', () => {
  it('shows the timer with no controls, unindexed, under the strict policy', async () => {
    const g = await gym(), response = await server(g.gymId).request('/timer/' + g.key);
    expect(response.status).toBe(200);
    privateHeaders(response);
    const csp = response.headers.get('content-security-policy')!;
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain('unsafe-inline');
    const html = await response.text();
    expect(html).toContain('<meta name="robots" content="noindex, nofollow"/>');
    expect(html).toContain('<meta name="referrer" content="no-referrer"/>');
    expect(html).toContain('Evening rounds');
    expect(html).toContain('Harbour Gym');
    expect(html).toContain(`src="${timerScreenScriptPath}"`);
    expect(html).toContain(`data-state-url="/timer/${g.key}/state"`);
    expect(html).not.toContain('data-run-url');
    expect(html).not.toContain('data-action=');
    expect(html).not.toMatch(/<script>|<script\s[^>]*>[^<]/i);
    expect(html).toContain('>3:00<');
    expect(html).toContain('3 × 3:00, rest 1:00');
  });
  it('shows the run as it stands when the page opens', async () => {
    const g = await gym();
    await runs.apply(g.gymId, { publicKey: g.key }, { action: 'start', runRevision: 1 });
    clock.advance(25_000);
    const html = await (await server(g.gymId).request('/timer/' + g.key)).text();
    expect(html).toContain('data-phase="round"');
    expect(html).toContain('Round 1 of 3');
    expect(html).toContain('>2:45<');
  });
  it('is not found for an unknown, malformed or another gym\'s key, alike', async () => {
    const a = await gym(), b = await gym('Other Gym'), app = server(a.gymId);
    for (const key of [b.key, 'A'.repeat(22), 'short', 'not%20a%20key']) {
      for (const path of ['/timer/' + key, '/timer/' + key + '/state']) {
        const response = await app.request(path);
        expect(response.status, path).toBe(404);
        expect(await response.text(), path).not.toContain('Other Gym');
      }
    }
  });
  it('is the same for a signed-in staff member: no controls', async () => {
    const g = await gym();
    const html = await (await server(g.gymId, { principal: { kind: 'staff', gymId: g.gymId, userId: uuidv7(), roles: ['owner'] } })
      .request('/timer/' + g.key)).text();
    expect(html).not.toContain('data-run-url');
  });
});

describe('the timer state', () => {
  it('answers the settings, the run and the server\'s time, without IDs, never cached', async () => {
    const g = await gym();
    await runs.apply(g.gymId, { publicKey: g.key }, { action: 'start', runRevision: 1 });
    clock.advance(70_000);
    const response = await server(g.gymId).request(`/timer/${g.key}/state`);
    expect(response.status).toBe(200);
    privateHeaders(response);
    const { data } = timerStateResponseSchema.parse(await response.json());
    expect(data).toMatchObject({ name: 'Evening rounds', ...shape, serverTime: clock.now().toISOString(),
      run: { status: 'running', elapsedMs: 0, revision: 2 } });
    expect(JSON.stringify(data)).not.toContain(g.gymId);
    expect(timerPhaseAt(data, data.run, Date.parse(data.serverTime))).toMatchObject({ phase: 'round', round: 1, secondsLeft: 120 });
  });
  it('follows a pause and a resume made anywhere', async () => {
    const g = await gym(), app = server(g.gymId);
    const read = async () => timerStateResponseSchema.parse(await (await app.request(`/timer/${g.key}/state`)).json()).data;
    await runs.apply(g.gymId, { publicKey: g.key }, { action: 'start', runRevision: 1 });
    clock.advance(20_000);
    await runs.apply(g.gymId, { publicKey: g.key }, { action: 'pause', runRevision: 2 });
    clock.advance(60_000);
    expect((await read()).run).toMatchObject({ status: 'paused', elapsedMs: 20_000, revision: 3 });
    await runs.apply(g.gymId, { publicKey: g.key }, { action: 'resume', runRevision: 3 });
    expect((await read()).run).toMatchObject({ status: 'running', elapsedMs: 20_000, startedAt: clock.now().toISOString(), revision: 4 });
  });
  it('limits reads per address, above ten screens each reading every second', async () => {
    expect(timerStateLimit).toBeGreaterThan(10 * 60);
    const g = await gym(), app = server(g.gymId, { stateLimit: 3 });
    for (let i = 0; i < 3; i++) expect((await app.request(`/timer/${g.key}/state`)).status).toBe(200);
    expect((await app.request(`/timer/${g.key}/state`)).status).toBe(429);
    expect((await app.request(`/timer/${g.key}/state`, { headers: { 'x-test-address': '198.51.100.4' } })).status).toBe(200);
  });
  it('lists the gym\'s own timers only, for the hub', async () => {
    const a = await gym(), b = await gym('Other Gym');
    const screens = createTimerScreens({ scope: db.forGym, clock });
    expect((await screens.list(a.gymId)).map((timer) => timer.publicKey)).toEqual([a.key]);
    expect((await screens.list(b.gymId)).map((timer) => timer.publicKey)).toEqual([b.key]);
  });
});

describe('the timer screen script', () => {
  it('serves the built script as JavaScript, never cached', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'plaingym-timer-screen-'));
    try {
      await buildTimerScreenScript(directory);
      const file = join(directory, basename(timerScreenScriptFile));
      const g = await gym(), response = await server(g.gymId, { script: cachedLinkAsset(file) }).request(timerScreenScriptPath);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
      privateHeaders(response);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await response.text()).toBe(await readFile(file, 'utf8'));
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

describe('clock text', () => {
  it('shows minutes and seconds, and hours from an hour on', () => {
    expect([0, 9, 60, 185, 3599, 3600, 9005].map(clockText)).toEqual(['0:00', '0:09', '1:00', '3:05', '59:59', '1:00:00', '2:30:05']);
  });
});
