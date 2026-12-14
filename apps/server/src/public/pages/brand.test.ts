// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { OpenAPIHono } from '@hono/zod-openapi';
import { auditEvents, uuidv7, RevisionConflictError } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError, errorResponse, type StaffRole } from '@plaingym/shared';
import { gymSettingsResponseSchema, maxDisplayBackgroundBytes } from '@plaingym/shared/contracts';
import { locales } from '@plaingym/shared/locales';
import { createTranslator } from '@plaingym/shared';
import { createApp } from '../../app.js';
import { areaContributions } from '../../core/registry-areas.js';
import { createServerRegistry } from '../../core/registry.js';
import { errorHandler } from '../../core/errors.js';
import { TestClock } from '../../core/clock.js';
import type { Principal, RequestEnvironment } from '../../core/context.js';
import { authorize } from '../../areas/staff/auth.permissions.js';
import { createSettingsService } from '../../areas/settings/settings.js';
import { createSettingsRoutes } from '../../areas/settings/settings.routes.js';
import { createDisplayLinkService, createDisplayMiddleware } from '../../areas/displays/link.js';
import { createHubRoutes } from '../../areas/displays/hub.routes.js';
import { timerScreenPage, type TimerScreenPageInput } from '../../areas/timers/screen.page.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { demoSignaturePng } from '../../demo/seed/waivers-image.js';
import { linkPage } from '../links/page.js';
import { configurePublicPages, createPublicRoutes } from './pages.routes.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-14T12:00:00Z');
const origin = 'https://gym.example.test', png = demoSignaturePng();
const settings = createSettingsService({ scope: db.forGym, clock });
const roles = (role: StaffRole, gymId: string, userId: string): Principal => ({ kind: 'staff', gymId, userId, roles: [role] });

/** The public pages with these gyms' files; nothing here signs a waiver or joins, so the rest is left out. */
const configure = (uploadsFor: (id: string) => Promise<FakeUploads>) => configurePublicPages({ scope: db.forGym, clock, uploadsFor,
  stylesheet: async () => '', notifyStaff: async () => {} } as unknown as Parameters<typeof configurePublicPages>[0]);

async function fixture() {
  const gymId = uuidv7(), otherGym = uuidv7();
  await factory('gyms', gymId, { name: 'Harbour Gym', branding: { primaryColor: '#155e55' } });
  await factory('gyms', otherGym, { name: 'Other Gym', branding: { primaryColor: '#000080' } });
  const user = await factory('authUser', gymId);
  const uploads = new Map([gymId, otherGym].map((id) => [id, new FakeUploads(id, clock)]));
  const service = configure(async (id) => uploads.get(id)!);
  const app = (resolved = gymId, principal: Principal = { kind: 'anonymous' }) => createApp({ skipSetup: true, clock, authorize,
    contributions: areaContributions, origin, rateLimit: { limit: 10_000 },
    resolveGym: async (ctx, next) => { ctx.set('context', { ...ctx.get('context'), gym: { gymId: resolved, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
    session: async (ctx, next) => { ctx.set('context', { ...ctx.get('context'), principal }); await next(); } });
  const get = (path: string, resolved = gymId) => app(resolved).request(origin + path);
  // The upload route takes a large body, so the app wants its length declared, as a browser does.
  const send = (method: 'POST' | 'DELETE', body: unknown, principal: Principal = roles('owner', gymId, user.id), resolved = gymId) => {
    const text = JSON.stringify(body);
    return app(resolved, principal).request(origin + '/api/settings/display-background', { method,
      headers: { origin, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }, body: text });
  };
  const revision = async () => (await settings.get(gymId)).revision;
  const image = async (bytes = png, contentType = 'image/png') => ({ revision: await revision(), contentType, base64: bytes.toString('base64') });
  const actor = { gymId, actor: { kind: 'user' as const, userId: user.id } };
  const brand = async (branding: Record<string, unknown>) => settings.update(actor, 'general',
    { revision: await revision(), branding: { ...(await settings.get(gymId)).branding, ...branding } });
  const audits = () => db.forGym(gymId, (tx) => tx.select().from(auditEvents));
  return { gymId, otherGym, user, uploads, service, app, get, send, revision, image, actor, brand, audits };
}
const key = async (gymId: string) => (await settings.get(gymId)).branding.displayBackgroundKey;
const versionOf = (value: string) => value.split('/').at(-1)!;
describe('saving brand tokens', () => {
  function server(gymId: string, userId: string) {
    const app = new OpenAPIHono<RequestEnvironment>();
    app.use('*', async (c, next) => {
      c.set('context', { gym: { gymId, timezone: 'UTC', enabledModules: new Set() }, principal: roles('owner', gymId, userId), clock, requestId: 'test' });
      await next();
    });
    app.onError((error, c) => {
      const known = error instanceof RevisionConflictError ? new AppError('conflict', 'The record changed') : error;
      return c.json(errorResponse(known, 'test'), known instanceof AppError ? known.status : 500);
    });
    createServerRegistry({ routes: createSettingsRoutes(settings) }).mount(app, () => async (_c, next) => { await next(); }, new Set());
    return (branding: unknown, revision: number) => app.request('/api/settings', { method: 'PATCH',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ revision, branding }) });
  }

  it('refuses colors that text can\'t be read on, naming the field, and stores nothing', async () => {
    const f = await fixture(), patch = server(f.gymId, f.user.id), before = await settings.get(f.gymId);
    for (const [branding, field] of [[{ backgroundColor: '#777777' }, 'backgroundColor'],
      [{ backgroundColor: '#ffffff', surfaceColor: '#101010' }, 'surfaceColor']] as const) {
      const response = await patch(branding, before.revision);
      expect(response.status).toBe(400);
      expect(JSON.stringify(await response.json())).toContain('branding.' + field);
    }
    expect(await settings.get(f.gymId)).toEqual(before);
  });

  it('saves readable tokens, audited, and keeps the stored display background', async () => {
    const f = await fixture(), patch = server(f.gymId, f.user.id);
    expect((await f.send('POST', await f.image())).status).toBe(200);
    const stored = await key(f.gymId);
    const response = await patch({ primaryColor: '#155e55', accentColor: '#ffff00', headingFont: 'lora', displayBackgroundKey: null }, await f.revision());
    expect(response.status).toBe(200);
    expect(gymSettingsResponseSchema.parse(await response.json()).data.branding)
      .toEqual({ primaryColor: '#155e55', accentColor: '#ffff00', headingFont: 'lora', displayBackgroundKey: stored });
    expect((await f.audits()).map((row) => row.action)).toContain('settings.general.updated');
    expect((await settings.get(f.otherGym)).branding).toEqual({ primaryColor: '#000080' });
  });
});

describe('the display background', () => {
  it('is uploaded and removed by owners and admins only', async () => {
    const f = await fixture();
    for (const role of ['coach', 'front_desk'] as const) {
      expect((await f.send('POST', await f.image(), roles(role, f.gymId, f.user.id))).status).toBe(403);
      expect((await f.send('DELETE', { revision: await f.revision() }, roles(role, f.gymId, f.user.id))).status).toBe(403);
    }
    expect((await f.send('POST', await f.image(), { kind: 'anonymous' })).status).toBe(401);
    expect(await f.uploads.get(f.gymId)!.list()).toEqual([]);
    for (const role of ['owner', 'admin'] as const) {
      expect((await f.send('POST', await f.image(), roles(role, f.gymId, f.user.id))).status).toBe(200);
      expect((await f.send('DELETE', { revision: await f.revision() }, roles(role, f.gymId, f.user.id))).status).toBe(200);
    }
    expect(await key(f.gymId)).toBeNull();
  });

  it('stores a new image under the gym, releases the one it replaces and audits each change', async () => {
    const f = await fixture(), files = () => f.uploads.get(f.gymId)!.list();
    expect((await f.send('POST', await f.image())).status).toBe(200);
    const first = (await key(f.gymId))!;
    expect(first.startsWith(f.gymId + '/brand/display/')).toBe(true);
    expect((await f.send('POST', await f.image())).status).toBe(200);
    const second = (await key(f.gymId))!;
    expect((await files()).map((file) => [file.key, !!file.deletedAt])).toEqual(expect.arrayContaining([[first, true], [second, false]]));
    expect((await f.send('DELETE', { revision: await f.revision() })).status).toBe(200);
    expect((await files()).every((file) => file.deletedAt)).toBe(true);
    expect((await f.audits()).filter((row) => row.action === 'settings.display_background.updated')).toHaveLength(3);
  });

  it('refuses a stale save, a file that isn\'t the image it names and one that is too large, storing none', async () => {
    const f = await fixture();
    expect((await f.send('POST', { ...await f.image(), revision: 99 })).status).toBe(409);
    expect((await f.send('POST', await f.image(png, 'image/jpeg'))).status).toBe(400);
    expect((await f.send('POST', await f.image(Buffer.from('<svg/>'), 'image/png'))).status).toBe(400);
    const large = Buffer.concat([png, Buffer.alloc(maxDisplayBackgroundBytes)]);
    expect((await f.send('POST', await f.image(large))).status).toBe(400);
    expect(await f.uploads.get(f.gymId)!.list()).toEqual([]);
    expect(await key(f.gymId)).toBeUndefined();
  });

  it('is served only as the current image of the gym the hostname names', async () => {
    const f = await fixture();
    expect((await f.send('POST', await f.image())).status).toBe(200);
    const path = '/public/pages/display-background/' + versionOf((await key(f.gymId))!);
    const response = await f.get(path);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(response.headers.get('Cache-Control')).toContain('immutable');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    expect((await f.get(path, f.otherGym)).status).toBe(404);
    expect((await f.send('POST', await f.image())).status).toBe(200);
    expect((await f.get(path)).status).toBe(404);
  });

  it('is out of reach of another gym\'s staff', async () => {
    const f = await fixture(), other = await fixture();
    // The public pages were last configured for the second fixture: configure them for the first gym's files again.
    configure(async (id) => (f.uploads.get(id) ?? other.uploads.get(id))!);
    const foreign = roles('owner', other.gymId, other.user.id);
    expect((await f.send('POST', await f.image(), foreign)).status).toBe(403);
    expect((await f.send('DELETE', { revision: await f.revision() }, foreign)).status).toBe(403);
    expect(await key(f.gymId)).toBeUndefined();
    expect(await other.uploads.get(other.gymId)!.list()).toEqual([]);
    // Its own save lands in its own folder, and its image is not served on this gym's hostname.
    expect((await f.send('POST', { ...await other.image(), revision: (await settings.get(other.gymId)).revision }, foreign, other.gymId)).status).toBe(200);
    expect(await key(f.gymId)).toBeUndefined();
    expect((await f.get('/public/pages/display-background/' + versionOf((await key(other.gymId))!))).status).toBe(404);
  });
});

describe('the screens a gym\'s brand reaches', () => {
  const tokens = { accentColor: '#9a3412', backgroundColor: '#0b0b0b', surfaceColor: '#161616', headingFont: 'oswald', cornerRadius: 'square' };

  it('serves each kind of screen its stylesheet, and leaves a gym without tokens as before', async () => {
    const f = await fixture();
    await f.brand(tokens);
    expect((await f.send('POST', await f.image())).status).toBe(200);
    const css = async (screen: string, gymId = f.gymId) => {
      const response = await f.get('/public/pages/theme.css' + screen, gymId);
      expect(response.headers.get('Content-Type')).toContain('text/css');
      return response.text();
    };
    for (const screen of ['', '?screen=display', '?screen=app']) {
      const found = await css(screen);
      expect(found).toContain('--color-background:#0b0b0b');
      expect(found).toContain("'Brand oswald'");
      expect(found.includes('display-background')).toBe(screen === '?screen=display');
    }
    expect(await css('?screen=unknown')).toBe(await css(''));
    expect(await css('', f.otherGym)).not.toContain('--color-background');
    expect(await css('?screen=display', f.otherGym)).toBe(await css('', f.otherGym));
    expect(await css('?screen=app', f.otherGym)).toBe('');
  });

  it('fixes the core pages light or dark, with fonts allowed from the app only', async () => {
    const f = await fixture();
    expect(await (await f.get('/trial')).text()).toContain('class="theme-system"');
    await f.brand(tokens);
    const response = await f.get('/trial');
    const page = await response.text();
    expect(page).toContain('<html lang="en" class="dark">');
    expect(page).toContain('<meta name="color-scheme" content="dark"/>');
    expect(response.headers.get('Content-Security-Policy')).toContain("font-src 'self'");
    expect(await (await f.get('/trial', f.otherGym)).text()).toContain('class="theme-system"');
  });

  it('gives signed links, the display hub and timer screens the same', async () => {
    const t = createTranslator(locales.en!);
    const link = { t, state: 'unavailable' as const, now: clock.now(), timezone: 'UTC' };
    expect(String(linkPage({ ...link, scheme: 'dark' }))).toContain('class="dark"');
    expect(String(linkPage(link))).toContain('class="theme-system"');
    const state: TimerScreenPageInput['state'] = { name: 'Rounds', rounds: 4, roundSeconds: 120, restSeconds: 30, prepSeconds: 10,
      warningSeconds: 10, run: { status: 'idle', startedAt: null, elapsedMs: 0, revision: 1 }, serverTime: '2026-12-14T12:00:00.000Z' };
    const timer = timerScreenPage({ gymName: 'Harbour Gym', scheme: 'light', state, statePath: '/timer/k/state', t });
    expect(timer).toContain('class="light"');
    expect(timer).toContain('href="/public/pages/theme.css?screen=display"');

    const f = await fixture();
    const links = createDisplayLinkService({ scope: db.forGym, clock });
    const token = (await links.create(f.actor, { revision: 0 })).link!.token;
    const app = new OpenAPIHono<RequestEnvironment>();
    app.use('*', async (ctx, next) => {
      ctx.set('context', { gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() }, principal: { kind: 'anonymous' }, clock,
        requestId: 'test', clientIp: '203.0.113.9' });
      await next();
    });
    app.onError(errorHandler);
    const access = createDisplayMiddleware({ links, store: () => undefined });
    createServerRegistry({ routes: createHubRoutes({ access, providers: [], scope: db.forGym }) }).mount(app, authorize, () => new Set());
    const hub = async () => (await app.request('/display/' + token)).text();
    expect(await hub()).toContain('class="theme-system"');
    await f.brand({ displayScheme: 'light' });
    const page = await hub();
    expect(page).toContain('class="light"');
    expect(page).toContain('href="/public/pages/theme.css?screen=display"');
  });

  it('serves the bundled fonts by their own names', async () => {
    const f = await fixture(), asked: string[] = [];
    const app = new OpenAPIHono<RequestEnvironment>();
    app.use('*', async (ctx, next) => {
      ctx.set('context', { gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() }, principal: { kind: 'anonymous' }, clock, requestId: 'test' });
      await next();
    });
    app.onError(errorHandler);
    createServerRegistry({ routes: createPublicRoutes({ service: f.service, font: async (file) => { asked.push(file); return new Uint8Array([1, 2]); } }) })
      .mount(app, authorize, () => new Set());
    const response = await app.request('/public/pages/fonts/lora-latin-ext.woff2');
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('font/woff2');
    expect(response.headers.get('Cache-Control')).toContain('max-age=');
    expect((await app.request('/public/pages/fonts/..%2Fsecret.woff2')).status).not.toBe(200);
    expect(asked).toEqual(['lora-latin-ext.woff2']);
  });
});
