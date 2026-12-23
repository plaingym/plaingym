// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, RevisionConflictError, uuidv7, websiteDesigns } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports, database/system-tables -- A maintenance connection shows that the queries name the gym themselves.
import { openConnection, scopedDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { staffRoles, type StaffRole } from '@plaingym/shared';
import type { WebsiteDesignState } from '@plaingym/shared/contracts';
import { createApp } from '../../app.js';
import { areaContributions } from '../../core/registry-areas.js';
import { enabledModules } from '../../core/modules.js';
import { TestClock } from '../../core/clock.js';
import type { Principal } from '../../core/context.js';
import { authorize } from '../../areas/staff/auth.permissions.js';
import { createGymSettingsAccessor, createSettingsService } from '../../areas/settings/settings.js';
import { configurePublicPages } from '../../public/pages/pages.routes.js';
import { createWaiversService } from '../../areas/waivers/waivers.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { demoUploads } from '../../demo/uploads.js';
import { websiteModule } from './index.js';
import { createWebsiteRoutes, createWebsiteSettingsRoutes } from './routes.js';
import { createWebsiteService } from './service.js';
import { createDesignService, readSiteDesign } from './design.service.js';
import { designGuardCss, sourceGuardCss } from './design.css.js';
import { sourceGuardVersion } from './site.page.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-14T12:00:00Z');
const origin = 'https://north.example.test', gymA = uuidv7(), gymB = uuidv7();
const uploads = new Map([gymA, gymB].map((id) => [id, new FakeUploads(id, clock)]));
const uploadsFor = async (id: string) => uploads.get(id)!;
const settings = createSettingsService({ scope: db.forGym, clock });
const gymSettings = createGymSettingsAccessor({ scope: db.forGym, clock });
const service = createWebsiteService({ scope: db.forGym, clock, uploadsFor });
const designs = createDesignService({ scope: db.forGym, clock, uploadsFor });
const users = new Map<string, Map<StaffRole, string>>();
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1]);
const woff2 = Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(40, 1)]);
let publicDirectory = '';

beforeAll(async () => {
  await factory('gyms', gymA, { name: 'North Gym', websiteEnabled: true });
  await factory('gyms', gymB, { name: 'South Gym', websiteEnabled: true });
  for (const gym of [gymA, gymB]) {
    const roles = new Map<StaffRole, string>();
    for (const role of staffRoles) roles.set(role, (await factory('staffRoles', gym, { role })).userId);
    users.set(gym, roles);
  }
  publicDirectory = await mkdtemp(join(tmpdir(), 'plaingym-design-'));
  await writeFile(join(publicDirectory, 'index.html'), '<!doctype html><title>Portal app</title>');
  configurePublicPages({ scope: db.forGym, clock, uploadsFor, stylesheet: async () => '/* css */', notifyStaff: async () => {},
    waivers: createWaiversService({ scope: db.forGym, clock, uploadsFor }) });
  return () => rm(publicDirectory, { recursive: true, force: true });
});

const staff = (gymId: string, role: StaffRole = 'owner', principalGym = gymId): Principal =>
  ({ kind: 'staff', gymId: principalGym, userId: users.get(principalGym)!.get(role)!, roles: [role] });
function app(gymId = gymA, principal: Principal = { kind: 'anonymous' }, designService = designs) {
  const options = { service, designs: designService, origin: () => origin };
  const website = { ...websiteModule, routes: createWebsiteRoutes(options), settingsRoutes: createWebsiteSettingsRoutes(options) };
  return createApp({ skipSetup: true, clock, authorize, publicDirectory, contributions: { ...areaContributions, modules: [website] }, origin,
    rateLimit: { limit: 10_000 },
    resolveGym: async (ctx, next) => {
      const gym = await gymSettings.get(gymId);
      ctx.set('context', { ...ctx.get('context'), gym: { gymId, timezone: gym.timezone, enabledModules: enabledModules(gym) } }); await next();
    },
    session: async (ctx, next) => { ctx.set('context', { ...ctx.get('context'), principal }); await next(); } });
}
const get = (path: string, target = app()) => target.request(origin + path, { headers: { accept: 'text/html' } });
const send = (method: string, path: string, body: unknown, target = app(gymA, staff(gymA))) =>
  target.request(origin + path, { method, body: JSON.stringify(body),
    headers: { origin, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(JSON.stringify(body))) } });
const state = async (response: Response) => { expect(response.status, await response.clone().text()).toBe(200); return (await response.json() as { data: WebsiteDesignState }).data; };
const designFiles = async (gymId = gymA) => (await uploads.get(gymId)!.list(`${gymId}/website/design/`)).filter((file) => !file.deletedAt);
const owner = { gymId: gymA, actor: { kind: 'system' as const } };
/** Clears gym A's designs between tests (what is published, the previous version and the draft) and their files. */
async function clear() {
  await db.forGym(gymA, (tx) => tx.delete(websiteDesigns));
  for (const file of await designFiles()) await uploads.get(gymA)!.markDeleted(file.key);
}
const stylesheetLink = (html: string) => /<link rel="stylesheet" href="(\/website\/style\.css\?v=[0-9a-f]{12})"\/>/.exec(html)?.[1];

describe('the design API', () => {
  it('lets only owners and admins read and change the design, on every route', async () => {
    const cases: [string, string, unknown][] = [['GET', '/api/website/design', null], ['PUT', '/api/website/design', { revision: null, mode: 'extend' }],
      ['DELETE', '/api/website/design', { revision: 1 }], ['POST', '/api/website/design/assets', { revision: null, name: 'a.png', base64: png.toString('base64') }],
      ['DELETE', '/api/website/design/assets', { revision: 1, name: 'a.png' }], ['POST', '/api/website/design/publish', { revision: 1 }],
      ['POST', '/api/website/design/rollback', { publishedId: null }], ['POST', '/api/website/design/reset', { publishedId: null }],
      // Refused after the permission check, so the sweep saves no HTML (a later test counts the audit events).
      ['PUT', '/api/website/design/partials', { revision: null, name: 'header', html: '<form></form>' }],
      ['PUT', '/api/website/design/pages', { revision: null, slug: 'kids', title: 'Kids' }],
      ['DELETE', '/api/website/design/pages', { revision: 1, place: 0, slug: 'kids' }], ['GET', '/api/website/design/preview?p=kids', null],
      ['GET', '/api/website/design/preview', null], ['GET', '/api/website/design/preview/0123456789ab/style.css', null],
      ['GET', '/api/website/design/preview/0123456789ab/assets/0123456789abcdef0123456789abcdef.png', null], ['GET', '/api/website/theme.css', null],
      ['GET', '/api/website/source-link.css', null]];
    for (const role of staffRoles) {
      const target = app(gymA, staff(gymA, role)), allowed = role === 'owner' || role === 'admin';
      for (const [method, path, body] of cases) {
        await clear();
        const response = method === 'GET' ? await get(path, target) : await send(method, path, body, target);
        if (allowed) expect(response.status, `${role} ${method} ${path}`).not.toBe(403);
        else expect(response.status, `${role} ${method} ${path}`).toBe(403);
      }
    }
    const anonymous = app(gymA);
    for (const [method, path, body] of cases)
      expect((method === 'GET' ? await get(path, anonymous) : await send(method, path, body, anonymous)).status, path).toBe(401);
  });

  it('saves a draft from a stylesheet and its assets, previews it, and publishes, rolls back and resets what the website serves', async () => {
    await clear();
    let design = await state(await send('POST', '/api/website/design/assets', { revision: null, name: 'hero.png', base64: png.toString('base64') }));
    design = await state(await send('POST', '/api/website/design/assets', { revision: design.draft!.revision, name: 'Brand.woff2', base64: woff2.toString('base64') }));
    const css = '@font-face{font-family:Brand;src:url(Brand.woff2) format("woff2")}\n.hero{background:url("hero.png")}\nbody{font-family:Brand}';
    design = await state(await send('PUT', '/api/website/design', { revision: design.draft!.revision, mode: 'extend', css }));
    expect(design.draft).toMatchObject({ status: 'draft', mode: 'extend', cssBytes: css.length, publishedAt: null });
    expect(design.draft!.assets.map((asset) => [asset.name, asset.contentType])).toEqual([['hero.png', 'image/png'], ['Brand.woff2', 'font/woff2']]);
    expect(design.published).toBeNull();
    // Nothing is public yet: the website keeps the default theme.
    expect(stylesheetLink(await (await get('/')).text())).toBeUndefined();
    expect((await get('/website/style.css')).status).toBe(404);

    // The draft's preview, for staff only.
    const preview = await get('/api/website/design/preview?page=plans', app(gymA, staff(gymA)));
    expect(preview.status).toBe(200);
    expect(preview.headers.get('cache-control')).toBe('no-store');
    const previewHtml = await preview.text(), previewCss = /href="(\/api\/website\/design\/preview\/[0-9a-f]{12}\/)style\.css"/.exec(previewHtml)?.[1];
    expect(previewHtml).toContain('href="/public/pages/styles.css"');
    expect(previewCss).toBeTruthy();
    const draftCss = await (await get(previewCss + 'style.css', app(gymA, staff(gymA)))).text();
    const hero = design.draft!.assets.find((asset) => asset.name === 'hero.png')!.file;
    expect(draftCss).toContain(`url(assets/${hero})`);
    // The stylesheet's relative asset address resolves below its own folder.
    const draftAsset = await get(previewCss + 'assets/' + hero, app(gymA, staff(gymA)));
    expect(draftAsset.status).toBe(200);
    expect(Buffer.from(await draftAsset.arrayBuffer())).toEqual(png);
    expect((await get('/website/assets/' + hero)).status).toBe(404);

    const first = await state(await send('POST', '/api/website/design/publish', { revision: design.draft!.revision }));
    expect(first.draft).toBeNull();
    expect(first.published).toMatchObject({ status: 'published', publishedAt: clock.now().toISOString() });
    const link = stylesheetLink(await (await get('/')).text())!;
    expect(link).toBeTruthy();
    const served = await get(link);
    expect(served.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(served.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect((await get('/website/style.css?v=000000000000')).headers.get('cache-control')).toBe('no-cache');
    expect(await served.text()).toBe(draftCss);
    const asset = await get('/website/assets/' + hero);
    expect(asset.headers.get('content-type')).toBe('image/png');
    expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(asset.headers.get('x-content-type-options')).toBe('nosniff');

    // A second version replaces the theme; publishing keeps the first as the previous one.
    let next = await state(await send('PUT', '/api/website/design', { revision: null, mode: 'replace', css: 'body{color:#123456}' }));
    expect(next.draft!.assets.map((item) => item.name)).toEqual(['hero.png', 'Brand.woff2']);
    next = await state(await send('POST', '/api/website/design/publish', { revision: next.draft!.revision }));
    expect(next.previous!.id).toBe(first.published!.id);
    const replaced = await (await get('/')).text(), replacedLink = stylesheetLink(replaced)!;
    expect(replaced).not.toContain('/public/pages/styles.css');
    expect(replaced).not.toContain('/website/theme.css');
    const replacedCss = await (await get(replacedLink)).text();
    expect(replacedCss).toContain('box-sizing:border-box');
    expect(replacedCss).toContain('body{color:#123456}');
    // The skip link stays off screen until focused in both modes, by a rule that loads after the design's own CSS.
    const skipLink = '<a href="#main" class="pg-skip-link sr-only focus:not-sr-only focus:block focus:p-3">';
    for (const page of [previewHtml, replaced]) expect(page).toContain(skipLink);
    const skipRule = '.pg-skip-link:not(:focus):not(#pg-keep){position:absolute;width:1px;height:1px;';
    expect(draftCss).toContain('body{font-family:Brand}');
    expect(draftCss.indexOf(skipRule)).toBeGreaterThan(draftCss.indexOf('body{font-family:Brand}'));
    expect(replacedCss.indexOf(skipRule)).toBeGreaterThan(replacedCss.indexOf('body{color:#123456}'));
    expect(replacedCss).toContain('.pg-skip-link:focus{display:block;padding:.75rem}');
    // After every design, whatever its mode, the skip link's rule.
    for (const css of [draftCss, replacedCss]) expect(css.endsWith(designGuardCss)).toBe(true);
    // With a design's stylesheet, in both modes, the Source code link is in a strip that ends the page, out of the
    // footer's list, and the strip's guard loads before every other stylesheet.
    const strip = '<ul class="pg-source"><li><a href="/source">Source code</a></li></ul></body>';
    for (const [page, guard] of [[previewHtml, '/api/website/source-link.css'], [replaced, `/website/source-link.css?v=${sourceGuardVersion}`]] as const) {
      expect(page).toContain(strip);
      expect(page.split('href="/source"')).toHaveLength(2);
      expect(/<link rel="stylesheet" href="([^"]+)"/.exec(page)![1]).toBe(guard);
    }
    const guard = await get(`/website/source-link.css?v=${sourceGuardVersion}`);
    expect(guard.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(guard.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(await guard.text()).toBe(sourceGuardCss);
    expect((await get('/website/source-link.css?v=older')).headers.get('cache-control')).toBe('no-cache');

    // Roll back serves the first version again, and can itself be undone.
    const rolled = await state(await send('POST', '/api/website/design/rollback', { publishedId: next.published!.id }));
    expect(rolled.published!.id).toBe(first.published!.id);
    expect(rolled.previous!.id).toBe(next.published!.id);
    expect(stylesheetLink(await (await get('/')).text())).toBe(link);
    // A repeated click names a design that is no longer published.
    expect((await send('POST', '/api/website/design/rollback', { publishedId: next.published!.id })).status).toBe(409);

    // Reset to default: the default theme alone, and the design kept as the previous one.
    const reset = await state(await send('POST', '/api/website/design/reset', { publishedId: rolled.published!.id }));
    expect(reset.published).toBeNull();
    expect(reset.previous!.id).toBe(first.published!.id);
    const plain = await (await get('/')).text();
    expect(stylesheetLink(plain)).toBeUndefined();
    expect(plain).toContain('href="/public/pages/styles.css"');
    // Without a design's stylesheet the link is in the footer's list, and no strip or guard is sent.
    expect(plain).toContain('<a href="/source" class="pg-link ');
    expect(plain).not.toContain('pg-source'); expect(plain).not.toContain('source-link.css');
    expect((await get(link)).status).toBe(404);
    expect((await get('/website/assets/' + hero)).status).toBe(404);
    // The second version was dropped by the reset, but its files stay while the kept version names them.
    expect((await designFiles()).length).toBe(3);
    const audited = await db.forGym(gymA, (tx) => tx.select({ action: auditEvents.action }).from(auditEvents).where(eq(auditEvents.targetType, 'website_design')));
    expect(new Set(audited.map((row) => row.action))).toEqual(new Set(['website.design.asset_saved', 'website.design.saved', 'website.design.published',
      'website.design.rolled_back', 'website.design.reset']));
  });

  it('refuses to publish a draft with neither a stylesheet nor HTML, and publishes one with HTML alone', async () => {
    await clear();
    const before = await designs.publish(owner, { revision: (await designs.save(owner, { revision: null, mode: 'extend', css: 'body{color:red}' })).draft!.revision });
    // A draft of files and a mode alone would change nothing a page shows.
    let design = await designs.uploadAsset(owner, { revision: null, name: 'logo.png', base64: png.toString('base64') });
    design = await designs.save(owner, { revision: design.draft!.revision, mode: 'replace', css: '' });
    expect(design.draft!.cssBytes).toBeNull();
    const refused = await send('POST', '/api/website/design/publish', { revision: design.draft!.revision });
    expect(refused.status).toBe(409);
    expect((await refused.json() as { error: { details: Record<string, string[]> } }).error.details).toEqual({ design: ['empty'] });
    const kept = await designs.state(gymA);
    expect(kept.published!.id).toBe(before.published!.id); expect(kept.draft!.revision).toBe(design.draft!.revision);
    // HTML alone is a design: a footer of its own, on the default theme.
    design = await designs.savePartial(owner, { revision: design.draft!.revision, name: 'footer', html: '<p>Our own footer</p>' });
    design = await state(await send('POST', '/api/website/design/publish', { revision: design.draft!.revision }));
    expect(design.published!.partials.map((part) => part.name)).toEqual(['footer']);
    expect(design.previous!.id).toBe(before.published!.id);
    expect(await (await get('/')).text()).toContain('<p>Our own footer</p>');
  });

  it.each([
    ['@import', '@import "x.css";', 'import'], ['an external address', '.a{background:url(https://example.org/x.png)}', 'url'],
    ['an address that is not an asset', '.a{background:url(other.png)}', 'url'], ['expression()', '.a{width:expression(alert(1))}', 'script'],
    ['behavior', '.a{behavior:url(x.htc)}', 'script'], ['-moz-binding', '.a{-moz-binding:url(x.xml)}', 'script'],
    ['the end of a style element', '.a{color:red}</style>', 'style_end'], ['a stylesheet over 200 KB', '.a{content:"' + 'é'.repeat(110 * 1024) + '"}', 'too_large'],
  ])('refuses %s and stores nothing', async (_name, css, reason) => {
    await clear();
    const response = await send('PUT', '/api/website/design', { revision: null, mode: 'extend', css });
    expect(response.status).toBe(400);
    expect((await response.json() as { error: { details: { css: string[] } } }).error.details.css).toEqual([reason]);
    expect(await designFiles()).toEqual([]);
    expect(await db.forGym(gymA, (tx) => tx.select().from(websiteDesigns))).toEqual([]);
  });

  // The depth at which the check runs out of stack depends on the stack's size, so a range of them is saved.
  it('saves a deeply nested stylesheet or answers its refusal, never a server error', async () => {
    const statuses = new Set<number>();
    for (const depth of [100, 1000, 2000, 3000, 4000, 6000, 20_000]) {
      await clear();
      const response = await send('PUT', '/api/website/design', { revision: null, mode: 'extend', css: 'a{width:' + '('.repeat(depth) + '1' + ')'.repeat(depth) + '}' });
      statuses.add(response.status);
      if (response.status === 200) continue;
      expect(response.status, `depth ${depth}`).toBe(400);
      expect((await response.json() as { error: { details: { css: string[] } } }).error.details.css).toEqual(['parse']);
      expect(await designFiles()).toEqual([]);
    }
    expect([...statuses].sort()).toEqual([200, 400]);
  });

  it.each([
    ['an asset over 2 MB', 'big.png', Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)])],
    ['an asset whose bytes are not its type', 'fake.png', Buffer.from('<svg onload="alert(1)"/>')],
    ['a font that is not WOFF2', 'font.woff2', png],
  ])('refuses %s and stores nothing', async (_name, name, bytes) => {
    await clear();
    expect((await send('POST', '/api/website/design/assets', { revision: null, name, base64: bytes.toString('base64') })).status).toBe(400);
    expect(await designFiles()).toEqual([]);
    expect(await db.forGym(gymA, (tx) => tx.select().from(websiteDesigns))).toEqual([]);
  });

  it('refuses an asset name that is not a plain file name, and removing an asset the stylesheet uses', async () => {
    await clear();
    for (const name of ['../x.png', 'x.svg', 'a/b.png', 'x.png?y'])
      expect((await send('POST', '/api/website/design/assets', { revision: null, name, base64: png.toString('base64') })).status, name).toBe(400);
    let design = await state(await send('POST', '/api/website/design/assets', { revision: null, name: 'bg.png', base64: png.toString('base64') }));
    design = await state(await send('PUT', '/api/website/design', { revision: design.draft!.revision, mode: 'extend', css: 'body{background:url(bg.png)}' }));
    const inUse = await send('DELETE', '/api/website/design/assets', { revision: design.draft!.revision, name: 'bg.png' });
    expect(inUse.status).toBe(409);
    design = await state(await send('PUT', '/api/website/design', { revision: design.draft!.revision, mode: 'extend', css: '' }));
    expect(design.draft!.cssBytes).toBeNull();
    design = await state(await send('DELETE', '/api/website/design/assets', { revision: design.draft!.revision, name: 'bg.png' }));
    expect(design.draft!.assets).toEqual([]);
    // A stale revision is refused; discarding the draft releases its files.
    expect((await send('DELETE', '/api/website/design', { revision: design.draft!.revision - 1 })).status).toBe(409);
    await state(await send('DELETE', '/api/website/design', { revision: design.draft!.revision }));
    expect(await designFiles()).toEqual([]);
    // With no design at all a removal names a draft that is gone.
    expect((await send('DELETE', '/api/website/design/assets', { revision: null, name: 'bg.png' })).status).toBe(400);
    expect((await send('DELETE', '/api/website/design/assets', { revision: 1, name: 'bg.png' })).status).toBe(409);
  });

  it('says in the read when a stored stylesheet no longer passes the check, for the draft and the published design', async () => {
    await clear(); await db.forGym(gymB, (tx) => tx.delete(websiteDesigns));
    let design = await state(await send('PUT', '/api/website/design', { revision: null, mode: 'extend', css: 'body{color:#111111}' }));
    await state(await send('POST', '/api/website/design/publish', { revision: design.draft!.revision }));
    design = await state(await send('PUT', '/api/website/design', { revision: null, mode: 'replace', css: 'body{color:#222222}' }));
    expect(design.draft!.cssRefusal).toBeUndefined();
    expect(design.published!.cssRefusal).toBeUndefined();
    // A stylesheet stored before the check was tightened: a substitution inside an image function.
    const legacy = async (name: string, text: string, status: 'draft' | 'published') => {
      const bytes = new TextEncoder().encode(text), key = `${gymA}/website/design/${name}.css`;
      await uploads.get(gymA)!.put(key, bytes, 'text/css');
      await db.forGym(gymA, (tx) => tx.update(websiteDesigns).set({ cssKey: key, cssHash: createHash('sha256').update(bytes).digest('hex'), cssBytes: bytes.length })
        .where(eq(websiteDesigns.status, status)));
    };
    await legacy('legacy-draft', '.a{background:image-set(var(--x) 1x)}', 'draft');
    await legacy('legacy-live', 'body{color:#333333}\n.b{background:-webkit-image-set(var(--y) 1x)}', 'published');
    const refused = await state(await get('/api/website/design', app(gymA, staff(gymA))));
    expect(refused.draft!.cssRefusal).toEqual({ reason: 'url', line: 1 });
    expect(refused.published!.cssRefusal).toEqual({ reason: 'url', line: 2 });
    // Serving is unchanged: the website's stylesheet answers 400, and another gym sees nothing of this.
    expect((await get('/website/style.css')).status).toBe(400);
    const other = await state(await get('/api/website/design', app(gymB, staff(gymB))));
    expect(other.draft).toBeNull(); expect(other.published).toBeNull();
    // A stylesheet that passes again (a fixed upload) clears the notice.
    design = await state(await send('PUT', '/api/website/design', { revision: refused.draft!.revision, mode: 'replace', css: 'body{color:#444444}' }));
    expect(design.draft!.cssRefusal).toBeUndefined();
    expect(design.published!.cssRefusal).toEqual({ reason: 'url', line: 2 });
  });

  it('refuses uploads in a demo sandbox, storing nothing', async () => {
    await clear();
    const sandbox = createDesignService({ scope: db.forGym, clock, uploadsFor: async (id) => demoUploads(uploads.get(id)!) });
    const target = app(gymA, staff(gymA), sandbox);
    expect((await send('POST', '/api/website/design/assets', { revision: null, name: 'a.png', base64: png.toString('base64') }, target)).status).toBe(403);
    expect((await send('PUT', '/api/website/design', { revision: null, mode: 'extend', css: 'body{color:red}' }, target)).status).toBe(403);
    expect(await designFiles()).toEqual([]);
    expect(await db.forGym(gymA, (tx) => tx.select().from(websiteDesigns))).toEqual([]);
  });

  it('lets a demo sandbox save HTML and publish it, checked like any gym\'s', async () => {
    await clear();
    const sandbox = createDesignService({ scope: db.forGym, clock, uploadsFor: async (id) => demoUploads(uploads.get(id)!) });
    const target = app(gymA, staff(gymA), sandbox), page = { slug: 'kids', title: 'Kids' };
    expect((await send('PUT', '/api/website/design/pages', { ...page, revision: null, html: '<script>x</script>' }, target)).status).toBe(400);
    const saved = await state(await send('PUT', '/api/website/design/pages', { ...page, revision: null, html: '<p>Ages 4 to 12.</p>' }, target));
    await state(await send('POST', '/api/website/design/publish', { revision: saved.draft!.revision }, target));
    expect(await (await get('/p/kids')).text()).toContain('Ages 4 to 12.');
    expect(await designFiles()).toEqual([]);
  });
});

describe('isolation and the other surfaces', () => {
  it('names the gym in every read and lock of a design, also where row-level security doesn\'t apply', async () => {
    await clear();
    await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids', html: '<p>North</p>' });
    const published = await designs.publish(owner, { revision: (await designs.state(gymA)).draft!.revision });
    const draft = await designs.save(owner, { revision: null, mode: 'extend', css: 'body{color:red}' });
    // The maintenance role bypasses row-level security, so only the queries' own conditions keep the gyms apart.
    const open = openConnection(db.maintenanceUrl, 1), scope = scopedDatabase(open.db).forGym;
    try {
      const unguarded = createDesignService({ scope, clock, uploadsFor }), south = { gymId: gymB, actor: { kind: 'system' as const } };
      expect(await unguarded.state(gymB)).toEqual({ draft: null, published: null, previous: null });
      expect(await scope(gymB, (tx) => readSiteDesign(tx, gymB, { preview: true }))).toBeNull();
      for (const status of ['published', 'preview'] as const) await expect(unguarded.stylesheet(gymB, status)).rejects.toMatchObject({ code: 'not_found' });
      await expect(unguarded.publish(south, { revision: draft.draft!.revision })).rejects.toBeInstanceOf(RevisionConflictError);
      await expect(unguarded.reset(south, { publishedId: published.published!.id })).rejects.toBeInstanceOf(RevisionConflictError);
      // Gym A's draft doesn't stand in the way of gym B's first one.
      const own = await unguarded.savePage(south, { revision: null, slug: 'adults', title: 'Adults', html: '<p>South</p>' });
      expect(own.draft!.pages.map((page) => page.slug)).toEqual(['adults']);
      await unguarded.discard(south, { revision: own.draft!.revision });
    } finally { await open.close(); }
    expect(await designs.state(gymA)).toEqual(draft);
  });

  it('never shows a gym another gym\'s design or assets', async () => {
    await clear();
    let design = await designs.uploadAsset(owner, { revision: null, name: 'logo.png', base64: png.toString('base64') });
    design = await designs.save(owner, { revision: design.draft!.revision, mode: 'extend', css: 'body{background:url(logo.png)}' });
    const file = design.draft!.assets[0]!.file;
    const draft = await designs.state(gymA);
    // Gym B's own staff see nothing of gym A's draft, and gym A's staff are refused on gym B's host.
    expect((await state(await get('/api/website/design', app(gymB, staff(gymB))))).draft).toBeNull();
    const version = /preview\/([0-9a-f]{12})\/style\.css/.exec(await (await get('/api/website/design/preview', app(gymA, staff(gymA)))).text())![1]!;
    expect((await get(`/api/website/design/preview/${version}/assets/${file}`, app(gymA, staff(gymA)))).status).toBe(200);
    expect((await get(`/api/website/design/preview/${version}/assets/${file}`, app(gymB, staff(gymB)))).status).toBe(404);
    expect((await get(`/api/website/design/preview/${version}/style.css`, app(gymB, staff(gymB)))).status).toBe(404);
    // Without a draft of its own, gym B's preview is its own website as served, with no design.
    const other = await (await get('/api/website/design/preview', app(gymB, staff(gymB)))).text();
    expect(other).toContain('South Gym'); expect(other).not.toContain('/api/website/design/preview/'); expect(other).not.toContain('North Gym');
    expect([403, 404]).toContain((await get('/api/website/design', app(gymB, staff(gymA)))).status);
    expect((await send('POST', '/api/website/design/publish', { revision: draft.draft!.revision }, app(gymB, staff(gymB)))).status).toBe(409);
    await designs.publish(owner, { revision: draft.draft!.revision });
    const link = stylesheetLink(await (await get('/')).text())!;
    expect((await get(link)).status).toBe(200);
    expect((await get('/website/assets/' + file)).status).toBe(200);
    // Gym B's host never serves gym A's stylesheet or asset, and its pages keep the default theme.
    expect((await get(link, app(gymB))).status).toBe(404);
    expect((await get('/website/assets/' + file, app(gymB))).status).toBe(404);
    expect(stylesheetLink(await (await get('/', app(gymB))).text())).toBeUndefined();
    // A session from another gym is refused on gym A's host, and gym A's design stays published.
    expect([403, 404]).toContain((await get('/api/website/design', app(gymA, staff(gymA, 'owner', gymB)))).status);
    const published = (await designs.state(gymA)).published!.id;
    expect([403, 404]).toContain((await send('POST', '/api/website/design/reset', { publishedId: published }, app(gymA, staff(gymA, 'owner', gymB)))).status);
    expect((await designs.state(gymA)).published!.id).toBe(published);
  });

  it('loads a design only on website pages, under a policy with styles, images and fonts from the app alone', async () => {
    await clear();
    const draft = await designs.save(owner, { revision: null, mode: 'replace', css: 'body{color:red}' });
    await designs.publish(owner, { revision: draft.draft!.revision });
    const page = await get('/');
    const policy = page.headers.get('content-security-policy')!;
    for (const directive of ["default-src 'none'", "style-src 'self'", "img-src 'self'", "font-src 'self'", "frame-ancestors 'none'"]) expect(policy).toContain(directive);
    expect(policy).not.toContain('unsafe-inline');
    expect(policy).not.toMatch(/script-src[^;]*'self'/);
    expect(stylesheetLink(await page.text())).toBeTruthy();
    for (const path of ['/join', '/trial', '/drop-in', '/portal', '/admin', '/kiosk']) {
      const response = await get(path), html = await response.text();
      expect(html, path).not.toContain('/website/style.css');
      expect(html, path).not.toContain('/website/assets/');
    }
  });

  it('answers 404 for the public stylesheet and assets while the website is off, and keeps the preview for staff', async () => {
    await clear();
    const draft = await designs.save(owner, { revision: null, mode: 'extend', css: 'body{color:red}' });
    await designs.publish(owner, { revision: draft.draft!.revision });
    const link = stylesheetLink(await (await get('/')).text())!;
    await designs.save(owner, { revision: null, mode: 'extend', css: 'body{color:blue}' });
    const toggle = async (on: boolean) => settings.update({ gymId: gymA, actor: { kind: 'system' } }, 'general',
      { websiteEnabled: on, revision: (await settings.get(gymA)).revision });
    await toggle(false);
    try {
      expect((await get(link)).status).toBe(404);
      expect((await get('/api/website/design/preview', app(gymA, staff(gymA)))).status).toBe(200);
    } finally { await toggle(true); }
  });
});

describe('the draft preview while the website is off', () => {
  const setWebsite = async (on: boolean) => settings.update({ gymId: gymA, actor: { kind: 'system' } }, 'general',
    { websiteEnabled: on, revision: (await settings.get(gymA)).revision });
  const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
  /** Every address a page loads or links on the gym's own site, its metadata aside. */
  const addresses = (html: string) => [...html.matchAll(/ (?:href|src)="(\/[^"]*)"/g)].map((match) => match[1]!.replaceAll('&amp;', '&'));

  it('loads the gym\'s colors and photos, and keeps its menu and the draft\'s pages in the preview', async () => {
    await clear();
    const current = await service.settings(gymA);
    await service.update(owner, { revision: current.revision, tagline: current.tagline, about: current.about, phone: current.phone, email: current.email,
      accentColor: current.accentColor, primaryColor: '#ffcc00', photos: current.photos });
    const uploaded = await service.uploadPhoto(owner, { revision: (await service.settings(gymA)).revision, contentType: 'image/jpeg',
      base64: jpeg.toString('base64'), alt: 'The mats' });
    const photoId = uploaded.photos.at(-1)!.id;
    const design = await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids classes', html: '<p>Ages 4 to 12.</p>' });
    await designs.savePartial(owner, { revision: design.draft!.revision, name: 'header', html: '<a href="{{links.home}}" class="club-brand">{{gym.name}}</a>' });
    await setWebsite(false);
    try {
      const target = app(gymA, staff(gymA)), home = await (await get('/api/website/design/preview', target)).text();
      // The public addresses answer 404 while the website is off, so the preview names none of them.
      expect((await get('/website/theme.css')).status).toBe(404);
      expect(home).not.toMatch(/ (?:href|src)="\/website\//);
      const theme = addresses(home).find((address) => address.startsWith('/api/website/theme.css?v='))!;
      const colors = await get(theme, target);
      expect(colors.status).toBe(200);
      expect(colors.headers.get('content-type')).toContain('text/css');
      expect(colors.headers.get('cache-control')).toBe('no-store');
      expect(await colors.text()).toContain('--color-primary:#ffcc00');
      expect(addresses(home)).toContain('/api/website/photos/' + photoId);
      expect((await get('/api/website/photos/' + photoId, target)).status).toBe(200);
      // The menu, and the header's own home link, stay in the preview, the page only the draft has included.
      for (const link of ['/api/website/design/preview?p=kids', '/api/website/design/preview?page=schedule', '/api/website/design/preview?page=contact'])
        expect(addresses(home)).toContain(link);
      expect(home).toContain('<a href="/api/website/design/preview" class="club-brand">North Gym</a>');
      const kids = await get('/api/website/design/preview?p=kids', target), page = await kids.text();
      expect(kids.status).toBe(200);
      expect(page).toContain('Ages 4 to 12.');
      expect(page).toMatch(/href="\/api\/website\/design\/preview\?p=kids" class="[^"]*" aria-current="page"/);
      // Every address a preview page names on the gym's own site answers there, for staff.
      for (const address of new Set([...addresses(home), ...addresses(page)]))
        if (address.startsWith('/api/')) expect((await get(address, target)).status, address).toBe(200);
      expect((await get('/p/kids')).status).toBe(404);
    } finally { await setWebsite(true); }
  });

  it('loads the published design\'s stylesheet when there is no draft', async () => {
    await clear();
    const draft = await designs.save(owner, { revision: null, mode: 'extend', css: 'body{color:red}' });
    await designs.publish(owner, { revision: draft.draft!.revision });
    await setWebsite(false);
    try {
      const target = app(gymA, staff(gymA)), html = await (await get('/api/website/design/preview', target)).text();
      const link = addresses(html).find((address) => /^\/api\/website\/design\/preview\/[0-9a-f]{12}\/style\.css$/.test(address))!;
      const css = await get(link, target);
      expect(css.status).toBe(200);
      expect(await css.text()).toContain('color:red');
    } finally { await setWebsite(true); }
  });

  it('serves the preview\'s colors only to the staff of the gym on its own host', async () => {
    expect([403, 404]).toContain((await get('/api/website/theme.css', app(gymA, staff(gymA, 'owner', gymB)))).status);
    expect([403, 404]).toContain((await get('/api/website/theme.css', app(gymB, staff(gymA)))).status);
    expect(await (await get('/api/website/theme.css', app(gymB, staff(gymB)))).text()).not.toContain('#ffcc00');
  });
});
