// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { displayPagePath, leaderboardStyles, type LeaderboardStyle } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { TestClock } from '../../core/clock.js';
import { withDemoGym } from '../../demo/request.js';
import { authorize } from '../staff/auth.permissions.js';
import { createLeaderboardSettingsService } from './leaderboard.js';
import { createLeaderboardRoutes } from './leaderboard.routes.js';
import { createDisplayLinkService, createDisplayMiddleware } from './link.js';

const timezone = 'UTC', clock = new TestClock('2026-12-02T12:00:00Z');
const db = useTestDatabase(), factory = createFactories(db);
const links = createDisplayLinkService({ scope: db.forGym, clock }), settings = createLeaderboardSettingsService({ scope: db.forGym, clock });

/** A gym with its leaderboard on in `style`, one member with check-ins, and its display link's token. */
async function gym(style: LeaderboardStyle) {
  const gymId = uuidv7(); await factory('gyms', gymId, { name: 'Harbour Gym', timezone });
  const user = await factory('authUser', gymId), actor = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  await settings.update(actor, { enabled: true, includeMinors: false, style, revision: (await settings.read(gymId)).revision });
  const household = await factory('households', gymId);
  const member = await factory('members', gymId, { status: 'active', dateOfBirth: '1990-05-01', householdId: String(household.id), firstName: 'Rosa' });
  await factory('attendances', gymId, { memberId: String(member.id), occurredAt: new Date('2026-12-01T18:00:00Z'), source: 'kiosk' });
  const token = (await links.create(actor, { revision: (await links.read(gymId)).revision })).link!.token;
  return { gymId, token };
}
/** The request's gym as the demo request guard holds it in demo mode: `sandbox` with a demo sandbox's settings. */
const guarded = (gymId: string, sandbox: boolean) => ({ id: gymId, settings: sandbox
  ? { demo: { sandbox: true, ready: true, kind: 'showcase', expiresAt: '2099-01-01T00:00:00.000Z' } } : {} }) as unknown as Parameters<typeof withDemoGym>[0];

/** The display routes, behind the demo request guard's snapshot when `demo` says so (demo mode), else without it. */
function server(gymId: string, demo?: { sandbox: boolean }) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (ctx, next) => {
    ctx.set('context', { gym: { gymId, timezone, enabledModules: new Set() }, principal: { kind: 'anonymous' }, clock, requestId: 'switcher-test' });
    await (demo ? withDemoGym(guarded(gymId, demo.sandbox), next) : next());
  });
  app.onError(errorHandler);
  const access = createDisplayMiddleware({ links, store: () => undefined });
  createServerRegistry({ routes: createLeaderboardRoutes({ access, scope: db.forGym, clock, settings }) }).mount(app, authorize, () => new Set());
  return app;
}
async function page(app: OpenAPIHono<RequestEnvironment>, path: string) {
  const response = await app.request(path);
  expect(response.status).toBe(200);
  return response.text();
}
const board = (html: string) => /data-board="([a-z_]+)"/.exec(html)?.[1];
const refreshUrl = (html: string) => /data-refresh-url="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');
const current = (html: string) => [...html.matchAll(/<a [^>]*aria-current="page"[^>]*data-style="([a-z_]+)"|<a [^>]*data-style="([a-z_]+)"[^>]*aria-current="page"/g)]
  .map((match) => match[1] ?? match[2]);
const writes = async (gymId: string) => (await db.forGym(gymId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.gymId, gymId)))).length;

describe('the leaderboard style switcher', () => {
  it('has no switcher outside demo mode, where the address changes nothing and only the gym\'s setting decides', async () => {
    const { gymId, token } = await gym('list'), path = displayPagePath(token, 'leaderboard'), app = server(gymId);
    for (const style of ['race', 'pulse', 'unknown'] as const) {
      const html = await page(app, `${path}?style=${style}`);
      expect(board(html), style).toBe('list');
      expect(html).not.toContain('data-style-switcher');
      expect(refreshUrl(html)).toBe(path);
    }
  });

  it('has no switcher for a gym of a demo install that isn\'t a demo sandbox', async () => {
    const { gymId, token } = await gym('pips'), path = displayPagePath(token, 'leaderboard');
    const html = await page(server(gymId, { sandbox: false }), `${path}?style=race`);
    expect(board(html)).toBe('pips');
    expect(html).not.toContain('data-style-switcher');
  });

  it('in a demo gym, shows every style the switcher offers for that visitor, kept by the refresh, saving nothing', async () => {
    const { gymId, token } = await gym('podium'), path = displayPagePath(token, 'leaderboard'), app = server(gymId, { sandbox: true });
    const before = { settings: await settings.read(gymId), audits: await writes(gymId) };

    const plain = await page(app, path);
    expect(board(plain)).toBe('podium');
    expect(refreshUrl(plain)).toBe(path);
    expect(current(plain)).toEqual(['podium']);
    const offered = [...plain.matchAll(/<a [^>]*href="([^"]+)"[^>]*data-style="([a-z_]+)"/g)].map((match) => [match[2], match[1]]);
    expect(offered).toEqual(leaderboardStyles.map((style) => [style, `${path}?style=${style}`]));
    // Each a touch target of at least 44 px, in a row that wraps.
    expect(plain).toMatch(/<a [^>]*class="[^"]*min-h-11[^"]*"[^>]*data-style="list"|<a [^>]*data-style="list"[^>]*class="[^"]*min-h-11/);
    expect(plain).toContain('flex-wrap');

    for (const style of leaderboardStyles) {
      const html = await page(app, `${path}?style=${style}`);
      expect(board(html), style).toBe(style);
      expect(current(html), style).toEqual([style]);
      // The page's own read every minute asks for the same style.
      expect(refreshUrl(html), style).toBe(`${path}?style=${style}`);
      expect(board(await page(app, refreshUrl(html)!)), style).toBe(style);
    }
    // A style this version doesn't have shows the gym's own.
    expect(board(await page(app, `${path}?style=unknown`))).toBe('podium');
    expect(await settings.read(gymId)).toEqual(before.settings);
    expect(await writes(gymId)).toBe(before.audits);
  });
});
