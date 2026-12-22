// SPDX-License-Identifier: AGPL-3.0-only
import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, uuidv7, websiteDesigns } from '@plaingym/db';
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
import { websiteModule } from './index.js';
import { createWebsiteRoutes, createWebsiteSettingsRoutes } from './routes.js';
import { createWebsiteService } from './service.js';
import { createDesignService } from './design.service.js';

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
let publicDirectory = '';

beforeAll(async () => {
  await factory('gyms', gymA, { name: 'North Gym', websiteEnabled: true, address: { line1: '1 Main St', city: 'Northville', country: 'US' } });
  await factory('gyms', gymB, { name: 'South Gym', websiteEnabled: true });
  for (const [gymId, phone] of [[gymA, '+1 604 555 0100'], [gymB, '+1 604 555 0199']] as const)
    await service.update({ gymId, actor: { kind: 'system' } }, { revision: (await service.settings(gymId)).revision, tagline: 'Train with us', about: '',
      phone, email: 'hello@example.test', accentColor: null, primaryColor: null, photos: [] });
  for (const gym of [gymA, gymB]) {
    const roles = new Map<StaffRole, string>();
    for (const role of staffRoles) roles.set(role, (await factory('staffRoles', gym, { role })).userId);
    users.set(gym, roles);
  }
  // Gym A's data the blocks show; gym B's must never appear on gym A's pages.
  const coach = await factory('staffProfiles', gymA, { displayName: 'Coach Ana', bio: 'Teaches the kids.', isPublic: true });
  const kids = await factory('programs', gymA, { name: 'Kids grappling' });
  const lesson = await factory('classTemplates', gymA, { name: 'Little grapplers', weekday: 1, localStartTime: '16:00', durationMinutes: 45, coachId: coach.id });
  await factory('classTemplatePrograms', gymA, { templateId: lesson.id, programId: kids.id });
  await factory('plans', gymA, { name: 'Kids monthly', amountCents: 8_000, interval: 'monthly' });
  await factory('staffProfiles', gymB, { displayName: 'South Coach', isPublic: true });
  await factory('programs', gymB, { name: 'South program' });
  await factory('classTemplates', gymB, { name: 'South class' });
  await factory('plans', gymB, { name: 'South plan' });
  publicDirectory = await mkdtemp(join(tmpdir(), 'plaingym-partials-'));
  await writeFile(join(publicDirectory, 'index.html'), '<!doctype html><title>Portal app</title>');
  configurePublicPages({ scope: db.forGym, clock, uploadsFor, stylesheet: async () => '/* css */', notifyStaff: async () => {},
    waivers: createWaiversService({ scope: db.forGym, clock, uploadsFor }) });
  return () => rm(publicDirectory, { recursive: true, force: true });
});

const staff = (gymId: string, role: StaffRole = 'owner', principalGym = gymId): Principal =>
  ({ kind: 'staff', gymId: principalGym, userId: users.get(principalGym)!.get(role)!, roles: [role] });
function app(gymId = gymA, principal: Principal = { kind: 'anonymous' }) {
  const options = { service, designs, origin: () => origin };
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
const refusal = async (response: Response) => (await response.json() as { error: { details: Record<string, string[]> } }).error.details;
const owner = { gymId: gymA, actor: { kind: 'system' as const } };
const clear = (gymId = gymA) => db.forGym(gymId, (tx) => tx.delete(websiteDesigns));
/** How a removal names a page the draft holds. */
const named = (design: WebsiteDesignState, slug: string) => ({ place: design.draft!.pages.find((page) => page.slug === slug)!.place, slug });
const html = async (response: Response) => { expect(response.status).toBe(200); return response.text(); };
const header = '<p class="top">{{gym.name}} · <a href="{{links.phone}}">{{gym.phone}}</a></p>';
const footer = '<p>Visit us at {{gym.address}}</p><div>{{actions}}</div>';
const hero = '<h1>Welcome to {{gym.name}}</h1><p><a href="{{links.trial}}">Try a class</a> or <a href="{{links.join}}">join</a></p>';
const kidsPage = '<h2>For kids</h2><p>Ages 4 to 12 at {{gym.name}}.</p>{{schedule}}<section>{{plans}}</section>{{coaches}}{{programs}}';

describe('partials and extra pages', () => {
  it('saves them to the draft, previews them filled from the gym\'s data, and serves the page only once published', async () => {
    await clear();
    let design = await state(await send('PUT', '/api/website/design/partials', { revision: null, name: 'header', html: header }));
    design = await state(await send('PUT', '/api/website/design/partials', { revision: design.draft!.revision, name: 'footer', html: footer }));
    design = await state(await send('PUT', '/api/website/design/partials', { revision: design.draft!.revision, name: 'hero', html: hero }));
    design = await state(await send('PUT', '/api/website/design/pages', { revision: design.draft!.revision, slug: 'kids', title: ' Kids program ', html: kidsPage }));
    expect(design.draft!.partials.map((partial) => partial.name)).toEqual(['header', 'footer', 'hero']);
    expect(design.draft!.pages).toEqual([{ place: 0, slug: 'kids', title: 'Kids program', bytes: new TextEncoder().encode(kidsPage).length }]);

    // The preview fills the placeholders and blocks with gym A's own data, and lists the page in the navigation.
    const preview = await html(await get('/api/website/design/preview?p=kids', app(gymA, staff(gymA))));
    for (const text of ['<h1 class="pg-title text-3xl font-bold break-words">Kids program</h1>', '<p>Ages 4 to 12 at North Gym.</p>', 'Little grapplers',
      'Kids grappling', 'Kids monthly', '$80.00', 'Coach Ana', 'pg-block pg-block-schedule', 'pg-partial pg-partial-page',
      '<p class="top">North Gym · <a href="tel:+16045550100">+1 604 555 0100</a></p>', '<p>Visit us at 1 Main St, Northville, United States</p>',
      // The preview's menu stays in the preview; its canonical address is still the public page's.
      '<a href="/api/website/design/preview?p=kids" class="pg-nav-link', 'href="/api/website/design/preview?p=kids&amp;lang=pt-BR"',
      '<title>Kids program · North Gym</title>', '<link rel="canonical" href="https://north.example.test/p/kids"/>'])
      expect(preview).toContain(text);
    for (const text of ['South', 'pg-brand', 'pg-footer-contact', '{{']) expect(preview).not.toContain(text);
    const home = await html(await get('/api/website/design/preview', app(gymA, staff(gymA))));
    expect(home).toContain('<h1>Welcome to North Gym</h1><p><a href="/trial">Try a class</a> or <a href="/join">join</a></p>');
    expect(home).toContain('pg-hero pg-partial pg-partial-hero');
    expect(home).not.toContain('pg-hero-text');
    // The built-in pages keep the app's own content, with the header and footer partials around it.
    expect(await html(await get('/api/website/design/preview?page=plans', app(gymA, staff(gymA))))).toContain('pg-partial-header');

    // Nothing is public before publishing.
    expect((await get('/p/kids')).status).toBe(404);
    const before = await html(await get('/'));
    expect(before).not.toContain('pg-partial'); expect(before).not.toContain('/p/kids');
    expect(await (await get('/sitemap.xml')).text()).not.toContain('/p/kids');

    await state(await send('POST', '/api/website/design/publish', { revision: design.draft!.revision }));
    const page = await get('/p/kids');
    const policy = page.headers.get('content-security-policy')!;
    expect(policy).toContain("default-src 'none'"); expect(policy).toContain("img-src 'self'"); expect(policy).not.toContain('unsafe-inline');
    expect(policy).not.toMatch(/script-src[^;]*'self'/);
    const published = await html(page);
    expect(published).toContain('Little grapplers'); expect(published).toContain('aria-current="page"');
    expect(await html(await get('/'))).toContain('<h1>Welcome to North Gym</h1>');
    expect(await (await get('/sitemap.xml')).text()).toContain('<loc>https://north.example.test/p/kids</loc>');
    expect((await get('/p/other')).status).toBe(404);
    expect((await get('/p/..%2Fadmin')).status).toBe(404);

    const audited = await db.forGym(gymA, (tx) => tx.select({ action: auditEvents.action }).from(auditEvents).where(eq(auditEvents.targetType, 'website_design')));
    expect(new Set(audited.map((row) => row.action))).toEqual(new Set(['website.design.partial_saved', 'website.design.page_saved', 'website.design.published']));
  });

  it('renames, replaces and removes a page and a partial in the draft', async () => {
    await clear();
    let design = await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids', html: '<p>One</p>' });
    design = await designs.savePage(owner, { revision: design.draft!.revision, slug: 'adults', title: 'Adults', html: '<p>Two</p>' });
    design = await state(await send('PUT', '/api/website/design/pages', { revision: design.draft!.revision, slug: 'kids', title: 'Kids club' }));
    expect(design.draft!.pages.map((page) => [page.slug, page.title])).toEqual([['kids', 'Kids club'], ['adults', 'Adults']]);
    design = await state(await send('PUT', '/api/website/design/pages', { revision: design.draft!.revision, slug: 'kids', title: 'Kids club', html: '<p>Three</p>' }));
    expect(await html(await get('/api/website/design/preview?p=kids', app(gymA, staff(gymA))))).toContain('<p>Three</p>');
    const kids = named(design, 'kids');
    design = await state(await send('DELETE', '/api/website/design/pages', { revision: design.draft!.revision, ...kids }));
    expect(design.draft!.pages.map((page) => page.slug)).toEqual(['adults']);
    expect((await get('/api/website/design/preview?p=kids', app(gymA, staff(gymA)))).status).toBe(404);
    // Its place holds another page now, which the old name doesn't remove.
    expect((await send('DELETE', '/api/website/design/pages', { revision: design.draft!.revision, ...kids })).status).toBe(404);
    design = await designs.savePartial(owner, { revision: design.draft!.revision, name: 'footer', html: '<p>Bye</p>' });
    design = await state(await send('PUT', '/api/website/design/partials', { revision: design.draft!.revision, name: 'footer', html: '  ' }));
    expect(design.draft!.partials).toEqual([]);
    expect((await send('PUT', '/api/website/design/pages', { revision: design.draft!.revision - 1, slug: 'x', title: 'X', html: '<p>x</p>' })).status).toBe(409);
  });

  it.each([
    ['a script', '<p>Hi</p><script>alert(1)</script>', 'script'], ['an event handler', '<img src="/website/x" onerror="alert(1)">', 'handler'],
    ['a style attribute', '<p style="display:none">x</p>', 'style'], ['a form', '<form action="/join"><input name="email"></form>', 'form'],
    ['an iframe', '<iframe src="https://example.org"></iframe>', 'embed'], ['an object', '<object data="x"></object>', 'embed'],
    ['a javascript: link', '<a href="javascript:alert(1)">x</a>', 'url'], ['an image from another site', '<img src="https://example.org/x.png" alt="">', 'image'],
    ['an unknown placeholder', '<p>{{gym.password}}</p>', 'placeholder'], ['a list block in a partial', '<div>{{plans}}</div>', 'placeholder_place'],
  ])('refuses a partial with %s and stores nothing', async (_name, source, reason) => {
    await clear();
    const response = await send('PUT', '/api/website/design/partials', { revision: null, name: 'header', html: source });
    expect(response.status).toBe(400);
    expect((await refusal(response)).html).toEqual([reason]);
    expect(await db.forGym(gymA, (tx) => tx.select().from(websiteDesigns))).toEqual([]);
  });

  it('refuses a new page without HTML, an eleventh page, a bad address, and an image or asset removal the draft can\'t keep', async () => {
    await clear();
    const missing = await send('PUT', '/api/website/design/pages', { revision: null, slug: 'kids', title: 'Kids' });
    expect(missing.status).toBe(400); expect((await refusal(missing)).page).toEqual(['html']);
    expect(await db.forGym(gymA, (tx) => tx.select().from(websiteDesigns))).toEqual([]);
    for (const slug of ['Kids', 'kids/x', '-kids', 'kids--x', '../admin', 'a'.repeat(41)])
      expect((await send('PUT', '/api/website/design/pages', { revision: null, slug, title: 'Kids', html: '<p>x</p>' })).status, slug).toBe(400);
    let design = await designs.uploadAsset(owner, { revision: null, name: 'kids.png', base64: png.toString('base64') });
    const unknown = await send('PUT', '/api/website/design/pages', { revision: design.draft!.revision, slug: 'kids', title: 'Kids', html: '<img src="other.png" alt="">' });
    expect((await refusal(unknown)).html).toEqual(['image']);
    for (let n = 1; n <= 10; n++)
      design = await designs.savePage(owner, { revision: design.draft!.revision, slug: 'page-' + n, title: 'Page ' + n, html: n === 1 ? '<img src="kids.png" alt="">' : '<p>x</p>' });
    const eleventh = await send('PUT', '/api/website/design/pages', { revision: design.draft!.revision, slug: 'page-11', title: 'Page 11', html: '<p>x</p>' });
    expect(eleventh.status).toBe(409); expect((await refusal(eleventh)).page).toEqual(['count']);
    const inUse = await send('DELETE', '/api/website/design/assets', { revision: design.draft!.revision, name: 'kids.png' });
    expect(inUse.status).toBe(409); expect((await refusal(inUse)).asset).toEqual(['in_use_html']);
    expect(await html(await get('/api/website/design/preview?p=page-1', app(gymA, staff(gymA)))))
      .toMatch(/<img src="\/api\/website\/design\/preview\/[0-9a-f]{12}\/assets\/[0-9a-f]{32}\.png" alt=""\/?>/);
  });

  it('rolls back and resets the pages and partials with the rest of the design', async () => {
    await clear();
    let design = await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids', html: '<p>Kids page</p>' });
    await designs.publish(owner, { revision: design.draft!.revision });
    // The next draft starts from the published design: it drops the kids page and adds another, with a header.
    design = await designs.removePage(owner, { revision: (await designs.savePartial(owner, { revision: null, name: 'header', html: '<p>New header</p>' })).draft!.revision, place: 0, slug: 'kids' });
    design = await designs.savePage(owner, { revision: design.draft!.revision, slug: 'adults', title: 'Adults', html: '<p>Adults page</p>' });
    design = await designs.publish(owner, { revision: design.draft!.revision });
    expect((await get('/p/kids')).status).toBe(404);
    expect(await html(await get('/p/adults'))).toContain('<p>New header</p>');
    design = await designs.rollback(owner, { publishedId: design.published!.id });
    expect(await html(await get('/p/kids'))).toContain('<p>Kids page</p>');
    expect((await get('/p/adults')).status).toBe(404);
    expect(await html(await get('/'))).toContain('pg-brand');
    await designs.reset(owner, { publishedId: design.published!.id });
    expect((await get('/p/kids')).status).toBe(404);
    expect(await html(await get('/'))).not.toContain('/p/');
  });

  it('keeps a stored partial and page this release can\'t read through every save, and shows the rest', async () => {
    await clear();
    await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids', html: '<p>Kids page</p>' });
    // As a newer release could write them: a footer whose HTML isn't text, a page with a longer title, and keys of its own.
    const footer = { html: { blocks: ['<p>Newer footer</p>'] } }, banner = { html: '<p>Banner</p>' };
    const adults = { slug: 'adults', title: 'A'.repeat(60), html: '<p>Adults page</p>' };
    await db.forGym(gymA, (tx) => tx.update(websiteDesigns).set({ parts: { partials: { footer, banner },
      pages: [adults, { slug: 'kids', title: 'Kids', html: '<p>Kids page</p>' }], layout: 'wide' } }).where(eq(websiteDesigns.status, 'draft')));
    let design = await designs.state(gymA);
    expect(design.draft!.partials).toEqual([]);
    expect(design.draft!.pages.map((page) => page.slug)).toEqual(['kids']);
    design = await designs.savePartial(owner, { revision: design.draft!.revision, name: 'header', html: '<p>Header</p>' });
    design = await designs.savePage(owner, { revision: design.draft!.revision, slug: 'kids', title: 'Kids classes', html: '<p>Kids again</p>' });
    design = await designs.savePage(owner, { revision: design.draft!.revision, slug: 'teens', title: 'Teens', html: '<p>Teens page</p>' });
    design = await designs.removePage(owner, { revision: design.draft!.revision, ...named(design, 'teens') });
    design = await designs.savePartial(owner, { revision: design.draft!.revision, name: 'hero', html: '' });
    expect(design.draft!.partials.map((part) => part.name)).toEqual(['header']);
    expect(design.draft!.pages.map((page) => [page.slug, page.title])).toEqual([['kids', 'Kids classes']]);
    const [row] = await db.forGym(gymA, (tx) => tx.select({ parts: websiteDesigns.parts }).from(websiteDesigns).where(eq(websiteDesigns.status, 'draft')));
    expect(row!.parts).toEqual({ partials: { footer, banner, header: { html: '<p>Header</p>' } },
      pages: [adults, { slug: 'kids', title: 'Kids classes', html: '<p>Kids again</p>' }], layout: 'wide' });
    // The preview shows what this release reads and leaves the rest out.
    const preview = await html(await get('/api/website/design/preview?p=kids', app(gymA, staff(gymA))));
    expect(preview).toContain('<p>Kids again</p>'); expect(preview).toContain('<p>Header</p>');
    expect(preview).not.toContain('Newer footer'); expect(preview).not.toContain('/p/adults');
    expect((await get('/api/website/design/preview?p=adults', app(gymA, staff(gymA)))).status).toBe(404);
  });

  it('leaves out a stored part a check refuses, and never renders its text', async () => {
    await clear();
    const design = await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids', html: '<p>Kids page</p>' });
    await designs.publish(owner, { revision: design.draft!.revision });
    // As a part written by a release whose check allowed more would be: stored without passing today's check.
    await db.forGym(gymA, (tx) => tx.update(websiteDesigns).set({ parts: { partials: { header: { html: '<p>Stored</p><script>alert(1)</script>' } },
      pages: [{ slug: 'kids', title: 'Kids', html: '<iframe src="https://example.org"></iframe>' }] } }).where(eq(websiteDesigns.status, 'published')));
    const home = await html(await get('/'));
    expect(home).toContain('pg-brand'); expect(home).not.toContain('Stored'); expect(home.toLowerCase()).not.toContain('alert(1)');
    // The page is gone everywhere: its address, the navigation and the sitemap.
    expect((await get('/p/kids')).status).toBe(404);
    expect(home).not.toContain('/p/kids');
    expect(await (await get('/sitemap.xml')).text()).not.toContain('/p/kids');
  });
});

describe('moving a page', () => {
  const move = (revision: number, slug: string, direction: 'up' | 'down', target = app(gymA, staff(gymA))) =>
    send('POST', '/api/website/design/pages/move', { revision, slug, direction }, target);
  const order = (design: WebsiteDesignState) => design.draft!.pages.map((page) => page.slug);
  const menu = (page: string) => [...page.matchAll(/href="\/p\/([a-z-]+)"/g)].map((match) => match[1]);

  it('moves a page each way, refuses the ends and a stale revision, and shows the order in the menu once published', async () => {
    await clear();
    let design = await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids', html: '<p>One</p>' });
    for (const slug of ['teens', 'adults']) design = await designs.savePage(owner, { revision: design.draft!.revision, slug, title: slug, html: '<p>x</p>' });
    const before = design.draft!.pages;
    design = await state(await move(design.draft!.revision, 'adults', 'up'));
    expect(order(design)).toEqual(['kids', 'adults', 'teens']);
    design = await state(await move(design.draft!.revision, 'kids', 'down'));
    expect(order(design)).toEqual(['adults', 'kids', 'teens']);
    // The pages themselves are unchanged; only their places in the stored list are.
    const unplaced = (pages: typeof before) => pages.map(({ slug, title, bytes }) => ({ slug, title, bytes })).sort((a, b) => a.slug.localeCompare(b.slug));
    expect(unplaced(design.draft!.pages)).toEqual(unplaced(before));
    const preview = menu(await html(await get('/api/website/design/preview?p=kids', app(gymA, staff(gymA))))
      .then((text) => text.replaceAll('/api/website/design/preview?p=', '/p/')));
    expect(preview.slice(0, 3)).toEqual(['adults', 'kids', 'teens']);
    // Both ends refuse, and change nothing.
    expect((await move(design.draft!.revision, 'adults', 'up')).status).toBe(409);
    expect((await move(design.draft!.revision, 'teens', 'down')).status).toBe(409);
    expect((await move(design.draft!.revision, 'nobody', 'down')).status).toBe(404);
    expect((await move(design.draft!.revision - 1, 'kids', 'up')).status).toBe(409);
    expect(order(await state(await get('/api/website/design', app(gymA, staff(gymA)))))).toEqual(['adults', 'kids', 'teens']);
    // Only the draft moved: the website shows nothing until publishing.
    expect(menu(await html(await get('/')))).toEqual([]);
    await designs.publish(owner, { revision: design.draft!.revision });
    expect(menu(await html(await get('/'))).slice(0, 3)).toEqual(['adults', 'kids', 'teens']);
    // Moving after publishing starts a draft and leaves the published order alone.
    expect(order(await state(await move(null as unknown as number, 'teens', 'up')))).toEqual(['adults', 'teens', 'kids']);
    expect(menu(await html(await get('/'))).slice(0, 3)).toEqual(['adults', 'kids', 'teens']);
    const audited = await db.forGym(gymA, (tx) => tx.select({ action: auditEvents.action }).from(auditEvents).where(eq(auditEvents.targetType, 'website_design')));
    expect(audited.map((row) => row.action)).toContain('website.design.page_moved');
  });

  it('carries a stored page it can\'t read and keeps the readable pages in the order asked for', async () => {
    await clear();
    const first = await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids', html: '<p>One</p>' });
    await designs.savePage(owner, { revision: first.draft!.revision, slug: 'adults', title: 'Adults', html: '<p>Two</p>' });
    const unreadable = { slug: 'future', title: 'x'.repeat(500), html: '<p>Newer</p>', extra: true };
    await db.forGym(gymA, async (tx) => {
      const [row] = await tx.select().from(websiteDesigns);
      const parts = row!.parts as { pages: unknown[] };
      await tx.update(websiteDesigns).set({ parts: { ...parts, pages: [parts.pages[0], unreadable, parts.pages[1]] } }).where(eq(websiteDesigns.id, row!.id));
    });
    const stored = async () => (await db.forGym(gymA, (tx) => tx.select().from(websiteDesigns)))[0]!.parts as { pages: { slug: string }[] };
    const current = await state(await get('/api/website/design', app(gymA, staff(gymA))));
    expect(order(await state(await move(current.draft!.revision, 'adults', 'up')))).toEqual(['adults', 'kids']);
    expect((await stored()).pages.map((page) => page.slug)).toEqual(['adults', 'future', 'kids']);
    expect((await stored()).pages[1]).toEqual(unreadable);
  });

  it('lists a stored page it can\'t read, removes it by place and slug, and then saves a new page', async () => {
    await clear(); await clear(gymB);
    const first = await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids', html: '<p>One</p>' });
    await designs.publish(owner, { revision: first.draft!.revision });
    // The published design holds a page a newer release wrote; a draft started from it carries it along.
    const unreadable = { slug: 'future', title: 'x'.repeat(500), html: '<p>Newer</p>', extra: true };
    await db.forGym(gymA, async (tx) => {
      const [row] = await tx.select().from(websiteDesigns);
      await tx.update(websiteDesigns).set({ parts: { ...(row!.parts as object), pages: [...(row!.parts as { pages: unknown[] }).pages, unreadable] } }).where(eq(websiteDesigns.id, row!.id));
    });
    let design = await designs.savePage(owner, { revision: null, slug: 'p1', title: 'P1', html: '<p>1</p>' });
    for (let at = 2; at <= 8; at += 1) design = await designs.savePage(owner, { revision: design.draft!.revision, slug: 'p' + at, title: 'P' + at, html: '<p>x</p>' });
    expect(design.draft!.pages).toHaveLength(9);
    const future = { place: 1, slug: 'future' };
    expect(design.draft!.unreadablePages).toEqual([future]);
    expect(design.published!.unreadablePages).toEqual([future]);
    // Ten stored pages, nine readable: a new page is over the limit until the unreadable one goes.
    await expect(designs.savePage(owner, { revision: design.draft!.revision, slug: 'p9', title: 'P9', html: '<p>x</p>' }))
      .rejects.toMatchObject({ details: { page: ['count'] } });
    design = await designs.state(gymA);
    // Another gym's staff can't remove it, and gym B reads no such page.
    expect((await send('DELETE', '/api/website/design/pages', { revision: design.draft!.revision, ...future }, app(gymB, staff(gymB)))).status).toBe(409);
    expect((await designs.state(gymB)).draft).toBeNull();
    // A stale revision is a conflict; the right one removes the entry and only from the draft.
    expect((await send('DELETE', '/api/website/design/pages', { revision: design.draft!.revision - 1, ...future })).status).toBe(409);
    expect((await send('DELETE', '/api/website/design/pages', { revision: design.draft!.revision, place: 1, slug: 'missing' })).status).toBe(404);
    expect((await send('DELETE', '/api/website/design/pages', { revision: design.draft!.revision, place: 99, slug: 'future' })).status).toBe(404);
    design = await state(await send('DELETE', '/api/website/design/pages', { revision: design.draft!.revision, ...future }));
    expect(design.draft!.unreadablePages).toBeUndefined();
    expect(design.draft!.pages.map((page) => page.slug)).toEqual(['kids', ...Array.from({ length: 8 }, (_, at) => 'p' + (at + 1))]);
    expect(design.published!.unreadablePages).toEqual([future]);
    expect(design.published!.pages.map((page) => page.slug)).toEqual(['kids']);
    design = await designs.savePage(owner, { revision: design.draft!.revision, slug: 'p9', title: 'P9', html: '<p>x</p>' });
    expect(design.draft!.pages).toHaveLength(10);
  });

  it('removes only the named entry: one of two with a slug, one with an overlong slug, and one without', async () => {
    await clear();
    await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids', html: '<p>Kids page</p>' });
    const kids = { slug: 'kids', title: 'Kids', html: '<p>Kids page</p>' }, newer = { ...kids, title: 'x'.repeat(500) };
    const long = { ...newer, slug: 'y'.repeat(300) }, nameless = { title: 'Newer', html: '<p>Newer</p>' };
    await db.forGym(gymA, (tx) => tx.update(websiteDesigns).set({ parts: { pages: [newer, kids, long, nameless] } }).where(eq(websiteDesigns.status, 'draft')));
    const stored = async () => (await db.forGym(gymA, (tx) => tx.select({ parts: websiteDesigns.parts }).from(websiteDesigns)))[0]!.parts;
    let design = await designs.state(gymA);
    expect(design.draft!.pages.map((page) => [page.place, page.slug])).toEqual([[1, 'kids']]);
    expect(design.draft!.unreadablePages).toEqual([{ place: 0, slug: 'kids' }, { place: 2, slug: 'y'.repeat(200) }, { place: 3, slug: null }]);
    const remove = async (entry: { place: number; slug: string | null }) =>
      state(await send('DELETE', '/api/website/design/pages', { revision: design.draft!.revision, ...entry }));
    // The unreadable page goes; the readable one with its slug stays.
    design = await remove(design.draft!.unreadablePages![0]!);
    expect(await stored()).toEqual({ pages: [kids, long, nameless] });
    design = await remove(design.draft!.unreadablePages![1]!);
    expect(await stored()).toEqual({ pages: [kids, long] });
    design = await remove(design.draft!.unreadablePages![0]!);
    expect(await stored()).toEqual({ pages: [kids] });
    expect(design.draft!.unreadablePages).toBeUndefined();
  });

  it('never moves another gym\'s pages', async () => {
    await clear(); await clear(gymB);
    let design = await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids', html: '<p>One</p>' });
    design = await designs.savePage(owner, { revision: design.draft!.revision, slug: 'adults', title: 'Adults', html: '<p>Two</p>' });
    expect((await move(design.draft!.revision, 'adults', 'up', app(gymB, staff(gymB)))).status).toBe(409);
    expect([403, 404]).toContain((await move(design.draft!.revision, 'adults', 'up', app(gymA, staff(gymA, 'owner', gymB)))).status);
    expect((await move(design.draft!.revision, 'adults', 'up', app(gymA, staff(gymA, 'coach')))).status).toBe(403);
    expect(order(await state(await get('/api/website/design', app(gymA, staff(gymA)))))).toEqual(['kids', 'adults']);
  });
});

describe('isolation', () => {
  it('never shows a gym another gym\'s partials or pages', async () => {
    await clear(); await clear(gymB);
    let design = await designs.savePartial(owner, { revision: null, name: 'header', html: '<p>North only header</p>' });
    design = await designs.savePage(owner, { revision: design.draft!.revision, slug: 'kids', title: 'North kids', html: '<p>North kids page</p>' });
    // Gym B's staff see none of gym A's draft, and their preview of the same address finds no page.
    expect((await state(await get('/api/website/design', app(gymB, staff(gymB))))).draft).toBeNull();
    expect((await get('/api/website/design/preview?p=kids', app(gymB, staff(gymB)))).status).toBe(404);
    const preview = await html(await get('/api/website/design/preview', app(gymB, staff(gymB))));
    expect(preview).not.toContain('North'); expect(preview).not.toContain('/p/kids');
    // Gym B's staff can't change gym A's draft from gym B's host: a revision there names no draft of theirs.
    expect((await send('DELETE', '/api/website/design/pages', { revision: design.draft!.revision, ...named(design, 'kids') }, app(gymB, staff(gymB)))).status).toBe(409);
    // A session from another gym is refused on gym A's host.
    expect([403, 404]).toContain((await send('PUT', '/api/website/design/pages', { revision: design.draft!.revision, slug: 'kids', title: 'Taken' },
      app(gymA, staff(gymA, 'owner', gymB)))).status);
    expect([403, 404]).toContain((await get('/api/website/design/preview?p=kids', app(gymA, staff(gymA, 'owner', gymB)))).status);
    await designs.publish(owner, { revision: design.draft!.revision });
    expect(await html(await get('/p/kids'))).toContain('North kids page');
    // Gym B's host never serves gym A's page or partial, and its own same-named page is its own.
    expect((await get('/p/kids', app(gymB))).status).toBe(404);
    expect(await html(await get('/', app(gymB)))).not.toContain('North only header');
    const south = await designs.savePage({ gymId: gymB, actor: { kind: 'system' } }, { revision: null, slug: 'kids', title: 'South kids', html: '<p>{{gym.name}} kids</p>' });
    await designs.publish({ gymId: gymB, actor: { kind: 'system' } }, { revision: south.draft!.revision });
    const southPage = await html(await get('/p/kids', app(gymB)));
    expect(southPage).toContain('<p>South Gym kids</p>'); expect(southPage).not.toContain('North');
    expect(await html(await get('/p/kids'))).toContain('North kids page');
  });

  it('answers 404 for the pages while the website is off, and keeps the preview for staff', async () => {
    await clear();
    const design = await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids', html: '<p>Kids page</p>' });
    await designs.publish(owner, { revision: design.draft!.revision });
    await designs.savePage(owner, { revision: null, slug: 'kids', title: 'Kids', html: '<p>Draft kids page</p>' });
    const toggle = async (on: boolean) => settings.update({ gymId: gymA, actor: { kind: 'system' } }, 'general',
      { websiteEnabled: on, revision: (await settings.get(gymA)).revision });
    await toggle(false);
    try {
      expect((await get('/p/kids')).status).toBe(404);
      expect(await html(await get('/api/website/design/preview?p=kids', app(gymA, staff(gymA))))).toContain('Draft kids page');
    } finally { await toggle(true); }
  });
});
