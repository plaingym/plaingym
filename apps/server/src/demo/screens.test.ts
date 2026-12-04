// SPDX-License-Identifier: AGPL-3.0-only
import { OpenAPIHono } from '@hono/zod-openapi';
import { beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createDisplayDocumentService } from '../areas/displays/documents.js';
import { createLeaderboardSettingsService } from '../areas/displays/leaderboard.js';
import { createDisplayLinkService } from '../areas/displays/link.js';
import { authorize } from '../areas/staff/auth.permissions.js';
import { createGymDeleteService } from '../areas/settings/gym-delete.js';
import { createTimerService } from '../areas/timers/service.js';
import { TestClock } from '../core/clock.js';
import type { RequestEnvironment } from '../core/context.js';
import { errorHandler } from '../core/errors.js';
import { createServerRegistry, type RouteRegistration } from '../core/registry.js';
import { parseEncryptionKey } from '../core/secrets.js';
import { createAccountService } from '../infra/auth/accounts.js';
import { authConfig } from '../infra/auth/config.js';
import { createAuthService } from '../infra/auth/service.js';
import { FakeUploads } from '../infra/storage/index.js';
import type { DemoConfig } from './config.js';
import { createDemoRoutes, leaderboardPictureVariants, routes as disabledRoutes } from './demo.routes.js';
import { createLandingAssets } from './landing.assets.js';
import screenshots from './screenshots.json' with { type: 'json' };
import { createDemoIdentities } from './identities.js';
import { demoScreens } from './screens.js';
import { displaysSeed } from './seed/displays.js';
import { foundationSeed } from './seed/foundation.js';
import { runSeeds } from './seed/index.js';
import { createDemoService } from './service.js';

const db = useTestDatabase();
const clock = new TestClock('2026-12-02T12:00:00Z');
const config: DemoConfig = { enabled: true, domain: 'demo.example.test', maxSandboxes: 50 };
const authentication = authConfig({ AUTH_SECRET: 'demo-screens-test-secret-with-32-characters', TENANCY: 'multi', AUTH_PASSWORD_LOGIN: 'off', NODE_ENV: 'production' }, true);
const uploads = new Map<string, FakeUploads>();
const uploadsFor = async (gymId: string) => {
  if (!uploads.has(gymId)) uploads.set(gymId, new FakeUploads(gymId, clock));
  return uploads.get(gymId)!;
};
const identities = createDemoIdentities({ config, authConfig: authentication, clock, scope: db.forGym,
  accounts: createAccountService(authentication, () => db.system.db),
  authFactory: (options) => createAuthService({ ...options, database: () => db.system.db }) });
const service = createDemoService({ config, key: parseEncryptionKey('cd'.repeat(32)), clock, scope: db.forGym, system: db.forSystem, identities,
  deletion: createGymDeleteService({ clock, scope: db.forGym, system: db.forSystem, removeUploads: async () => {} }),
  seed: (context) => runSeeds(context, [foundationSeed({ scope: db.forGym, clock }),
    displaysSeed({ scope: db.forGym, clock, uploadsFor })]) });
const routes = createDemoRoutes(service, { installOrigin: 'https://demo.example.test', scope: db.forGym });

function appFor(gymId: string, registrations: readonly RouteRegistration[] = routes) {
  const app = new OpenAPIHono<RequestEnvironment>();
  app.use('*', async (c, next) => {
    c.set('context', { gym: { gymId, timezone: 'UTC', enabledModules: new Set<string>() }, principal: { kind: 'anonymous' }, clock, requestId: 'demo-screens' });
    await next();
  });
  app.onError(errorHandler);
  createServerRegistry({ routes: registrations }).mount(app, authorize, new Set());
  return app;
}
const open = (gymId: string, screen: string, registrations?: readonly RouteRegistration[]) =>
  appFor(gymId, registrations).request(`/api/demo/screens/${screen}`);
/** The display pages as the gym's own services name them now. */
async function pagesOf(gymId: string) {
  const { link } = await createDisplayLinkService({ scope: db.forGym }).read(gymId);
  const documents = await createDisplayDocumentService({ scope: db.forGym }).list(gymId);
  const timers = await createTimerService({ scope: db.forGym }).list(gymId);
  const hub = `/display/${link!.token}`;
  return { display: hub, leaderboard: `${hub}/leaderboard`,
    creed: `${hub}/documents/${documents.find((document) => document.title === 'Student creed')!.id}`,
    timer: `${hub}/timers/${timers.find((timer) => timer.name === 'BJJ rounds')!.publicKey}` };
}
async function expectPages(gymId: string, pages: Record<string, string>) {
  for (const screen of demoScreens) {
    const response = await open(gymId, screen);
    expect([screen, response.status, response.headers.get('location')]).toEqual([screen, 302, pages[screen]]);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  }
}

let copy: string, other: string, showcase: string, pooled: string;
beforeAll(async () => {
  copy = (await service.create()).gymId;
  other = (await service.create()).gymId;
  showcase = (await service.reserve('showcase')).gymId; await service.prepare(showcase);
  pooled = (await service.reserve('pool')).gymId; await service.prepare(pooled);
}, 90_000);

describe('the links to a demo gym’s displays', () => {
  it('leads each private copy and the showcase to pages under its own display link', async () => {
    const pages = await Promise.all([copy, other, showcase].map(pagesOf));
    expect(new Set(pages.map((page) => page.display)).size).toBe(3);
    await expectPages(copy, pages[0]!);
    await expectPages(other, pages[1]!);
    await expectPages(showcase, pages[2]!);
  });
  it('leads the leaderboard\'s link with a board style to the page in that style, and every other link without one', async () => {
    const pages = await pagesOf(showcase);
    for (const style of ['race', 'week_grid'] as const)
      expect((await open(showcase, `leaderboard?style=${style}`)).headers.get('location')).toBe(`${pages.leaderboard}?style=${style}`);
    expect((await open(showcase, 'display?style=race')).headers.get('location')).toBe(pages.display);
  });
  it('leads a link with a board style it doesn\'t know to the page without one', async () => {
    const pages = await pagesOf(showcase);
    for (const [link, page] of [['leaderboard?style=x', pages.leaderboard], ['leaderboard?style=', pages.leaderboard], ['display?style=x', pages.display]] as const) {
      const response = await open(showcase, link);
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(page);
    }
  });
  it('serves the start page\'s podium picture in each theme and density on a live demo gym\'s own host', async () => {
    const pictures = Object.fromEntries(leaderboardPictureVariants.map((variant) => {
      const [theme, density] = variant.split('-') as ['light' | 'dark', string];
      return [variant, screenshots.displays[theme][density === '1x' ? 0 : 1]];
    }));
    for (const variant of leaderboardPictureVariants) {
      const response = await appFor(copy).request(`/api/demo/leaderboard-picture/${variant}`);
      expect([variant, response.status, response.headers.get('content-type')]).toEqual([variant, 200, 'image/webp']);
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect(new TextDecoder().decode(bytes.subarray(8, 12))).toBe('WEBP');
      expect(bytes).toEqual(new Uint8Array((await createLandingAssets().asset(pictures[variant]!))!));
    }
    expect((await appFor(pooled).request('/api/demo/leaderboard-picture/light-1x')).status).toBe(404);
    expect((await appFor(copy).request('/api/demo/leaderboard-picture/sepia-1x')).status).toBe(400);
    expect((await appFor(copy, disabledRoutes).request('/api/demo/leaderboard-picture/light-1x')).status).toBe(404);
  });
  it('answers 404 outside a live demo gym and outside demo mode', async () => {
    for (const gymId of [pooled, uuidv7()]) {
      const response = await open(gymId, 'display');
      expect(response.status).toBe(404);
      expect(response.headers.get('location')).toBeNull();
    }
    expect((await open(copy, 'display', disabledRoutes)).status).toBe(404);
    // Outside demo mode the route doesn't exist, whatever is asked of it.
    expect((await open(copy, uuidv7(), disabledRoutes)).status).toBe(404);
    expect((await open(copy, 'settings')).status).toBe(400);
  });
  it('falls back when the owner of a copy has changed its displays', async () => {
    const before = await pagesOf(other), actor = { gymId: other, actor: { kind: 'system' as const } };
    const timers = createTimerService({ scope: db.forGym, clock });
    const [rounds, tabata] = await timers.list(other);
    await timers.remove(actor, rounds!.id, { revision: rounds!.revision });
    const documents = createDisplayDocumentService({ scope: db.forGym, clock, uploadsFor });
    const creed = (await documents.list(other))[0]!;
    await documents.remove(actor, creed.id, { revision: creed.revision });
    const leaderboard = createLeaderboardSettingsService({ scope: db.forGym, clock });
    await leaderboard.update(actor, { ...await leaderboard.read(other), enabled: false });
    await expectPages(other, { display: before.display, leaderboard: before.display, creed: before.display,
      timer: `${before.display}/timers/${tabata!.publicKey}` });
    await timers.remove(actor, tabata!.id, { revision: tabata!.revision });
    expect((await open(other, 'timer')).headers.get('location')).toBe(before.display);
    const link = createDisplayLinkService({ scope: db.forGym, clock });
    await link.remove(actor, { revision: (await link.read(other)).revision });
    await expectPages(other, { display: '/demo', leaderboard: '/demo', creed: '/demo', timer: '/demo' });
  });
});
