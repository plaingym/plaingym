// SPDX-License-Identifier: AGPL-3.0-only
// The design kit, the warnings an upload answers with, and an uploaded font as the brand's font.
import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '@hono/zod-openapi';
import { RevisionConflictError, uuidv7 } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import type { WebsiteDesignState } from '@plaingym/shared/contracts';
import { createApp } from '../../app.js';
import { createLanguageMiddleware } from '../../core/language.js';
import { areaContributions } from '../../core/registry-areas.js';
import { enabledModules } from '../../core/modules.js';
import { TestClock } from '../../core/clock.js';
import type { Principal } from '../../core/context.js';
import { authorize } from '../../areas/staff/auth.permissions.js';
import { createGymSettingsAccessor, createSettingsService } from '../../areas/settings/settings.js';
import { createBrandFonts } from '../../areas/settings/brand-fonts.js';
import { configurePublicPages } from '../../public/pages/pages.routes.js';
import { createWaiversService } from '../../areas/waivers/waivers.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { websiteModule } from './index.js';
import { createWebsiteRoutes, createWebsiteSettingsRoutes } from './routes.js';
import { createWebsiteService } from './service.js';
import { createDesignService } from './design.service.js';
import contract from './structure-contract.json' with { type: 'json' };
import { designGuardCss, sourceGuardCss } from './design.css.js';

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-12-14T12:00:00Z');
const origin = 'https://north.example.test', gymA = uuidv7(), gymB = uuidv7();
const uploads = new Map([gymA, gymB].map((id) => [id, new FakeUploads(id, clock)]));
const uploadsFor = async (id: string) => uploads.get(id)!;
const designs = createDesignService({ scope: db.forGym, clock, uploadsFor });
const fonts = createBrandFonts({ clock, uploadsFor, find: designs.font });
const settings = createSettingsService({ scope: db.forGym, clock, fonts });
const gymSettings = createGymSettingsAccessor({ scope: db.forGym, clock });
const service = createWebsiteService({ scope: db.forGym, clock, uploadsFor });
const users = new Map<string, string>();
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1]);
const woff2 = Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(40, 1)]), otherWoff2 = Buffer.concat([Buffer.from('wOF2'), Buffer.alloc(40, 2)]);
let publicDirectory = '';

beforeAll(async () => {
  await factory('gyms', gymA, { name: 'North Gym', websiteEnabled: true, branding: { primaryColor: '#155e55' } });
  await factory('gyms', gymB, { name: 'South Gym', websiteEnabled: true });
  for (const gym of [gymA, gymB]) users.set(gym, (await factory('staffRoles', gym, { role: 'owner' })).userId);
  await factory('programs', gymA, { name: 'North Judo' });
  await factory('programs', gymB, { name: 'South Karate' });
  await factory('members', gymA, { firstName: 'Privatefirst', lastName: 'Privatelast' });
  publicDirectory = await mkdtemp(join(tmpdir(), 'plaingym-kit-'));
  await writeFile(join(publicDirectory, 'index.html'), '<!doctype html><title>Portal app</title>');
  configurePublicPages({ scope: db.forGym, clock, uploadsFor, stylesheet: async () => '/* css */', notifyStaff: async () => {},
    waivers: createWaiversService({ scope: db.forGym, clock, uploadsFor }) });
  return () => rm(publicDirectory, { recursive: true, force: true });
});

const staff = (gymId: string): Principal => ({ kind: 'staff', gymId, userId: users.get(gymId)!, roles: ['owner'] });
function app(gymId = gymA, principal: Principal = { kind: 'anonymous' }) {
  const options = { service, designs, origin: () => origin, stylesheet: async () => '/* the default theme */' };
  const website = { ...websiteModule, routes: createWebsiteRoutes(options), settingsRoutes: createWebsiteSettingsRoutes(options) };
  return createApp({ skipSetup: true, clock, authorize, publicDirectory, contributions: { ...areaContributions, modules: [website] }, origin,
    rateLimit: { limit: 10_000 }, language: createLanguageMiddleware({ ownLanguage: async () => undefined }),
    resolveGym: async (ctx, next) => {
      const gym = await gymSettings.get(gymId);
      ctx.set('context', { ...ctx.get('context'), gym: { gymId, timezone: gym.timezone, enabledModules: enabledModules(gym) } }); await next();
    },
    session: async (ctx, next) => { ctx.set('context', { ...ctx.get('context'), principal }); await next(); } });
}
const get = (path: string, target = app()) => target.request(origin + path, { headers: { accept: 'text/html' } });
const owner = (gymId: string) => ({ gymId, actor: { kind: 'system' as const } });

/** The files of a zip whose entries are stored without compression, read from its central directory. */
function unzip(zip: Buffer): Map<string, Buffer> {
  const end = zip.length - 22, count = zip.readUInt16LE(end + 10), files = new Map<string, Buffer>();
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  for (let at = zip.readUInt32LE(end + 16), i = 0; i < count; i++) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const size = zip.readUInt32LE(at + 24), nameLength = zip.readUInt16LE(at + 28), local = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength), start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    files.set(name, zip.subarray(start, start + size));
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return files;
}
async function kit(gymId = gymA) {
  const response = await get('/api/website/design/kit', app(gymId, staff(gymId)));
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get('content-type')).toBe('application/zip');
  expect(response.headers.get('content-disposition')).toBe('attachment; filename="website-design-kit.zip"');
  expect(response.headers.get('cache-control')).toBe('no-store');
  return unzip(Buffer.from(await response.arrayBuffer()));
}
const pages = ['home', 'programs', 'schedule', 'plans', 'coaches', 'contact'].map((page) => `pages/${page}.html`);
const fixed = ['README.md', 'site.css', 'structure-contract.json', 'reference/default-theme.css', 'reference/gym-colors.css', 'reference/base.css', 'reference/guard.css',
  'reference/source-link.css', ...pages];

describe('the design kit', () => {
  it('holds the instructions, a starter stylesheet, the contract, the default theme and each page with the gym\'s content', async () => {
    const files = await kit(), text = (name: string) => files.get(name)!.toString('utf8');
    expect([...files.keys()].sort()).toEqual([...fixed].sort());
    expect(text('README.md')).toContain('# Website design kit: North Gym');
    expect(text('README.md')).toContain('Edit only site.css');
    expect(text('README.md')).toContain('site.css loads after reference/default-theme.css');
    expect(text('site.css')).toMatch(/^\/\* .+ \*\/\n$/);
    expect(JSON.parse(text('structure-contract.json'))).toEqual(contract);
    expect(text('reference/default-theme.css')).toBe('/* the default theme */');
    expect(text('reference/gym-colors.css')).toContain('--color-primary:#155e55');
    const programs = text('pages/programs.html');
    expect(programs).toContain('North Judo');
    expect(programs).toContain('href="../reference/default-theme.css"');
    expect(programs).toContain('href="../reference/gym-colors.css"');
    expect(programs).toContain('href="../site.css"');
    // Links between the website's pages stay inside the kit; the rest of the gym's site keeps its full address.
    expect(programs).toContain('href="schedule.html"');
    expect(programs).toContain('href="home.html"');
    expect(programs).toContain(`href="${origin}/join"`);
    expect(programs).not.toMatch(/ (href|src)="\//);
    // Nothing of another gym, and nothing about a member.
    const everything = [...files.values()].map(String).join('\n');
    for (const hidden of ['South', 'Privatefirst', 'Privatelast']) expect(everything).not.toContain(hidden);
  });

  it('holds the draft\'s stylesheet and files as uploaded, and follows how the draft loads', async () => {
    const asset = await designs.uploadAsset(owner(gymA), { revision: null, name: 'hero.png', base64: png.toString('base64') });
    const css = '.pg-hero{background:url(hero.png)}';
    const draft = await designs.save(owner(gymA), { revision: asset.draft!.revision, mode: 'replace', css });
    const files = await kit();
    expect([...files.keys()].sort()).toEqual([...fixed, 'hero.png'].sort());
    expect(files.get('site.css')!.toString()).toBe(css);
    expect(files.get('hero.png')).toEqual(png);
    const home = files.get('pages/home.html')!.toString();
    expect(home.indexOf('href="../reference/base.css"')).toBeGreaterThan(0);
    expect(home.indexOf('href="../site.css"')).toBeGreaterThan(home.indexOf('href="../reference/base.css"'));
    // The skip link's rule loads after the gym's stylesheet and the Source code strip's guard before every other, as on
    // the website.
    expect(home.indexOf('href="../reference/guard.css"')).toBeGreaterThan(home.indexOf('href="../site.css"'));
    expect(files.get('reference/guard.css')!.toString()).toBe(designGuardCss);
    expect(home.indexOf('href="../reference/source-link.css"')).toBeGreaterThan(0);
    expect(home.indexOf('href="../reference/source-link.css"')).toBeLessThan(home.indexOf('href="../reference/base.css"'));
    expect(files.get('reference/source-link.css')!.toString()).toBe(sourceGuardCss);
    expect(home).toContain(`<ul class="pg-source"><li><a href="${origin}/source">Source code</a></li></ul></body>`);
    expect(home).not.toContain('default-theme.css');
    expect(files.get('README.md')!.toString()).toContain('site.css replaces the default theme');
    // The other gym's kit holds none of it.
    const other = await kit(gymB);
    expect([...other.keys()].sort()).toEqual([...fixed].sort());
    expect([...other.values()].map(String).join('\n')).not.toContain('pg-hero{');
    // With no draft, the kit holds the published design.
    await designs.publish(owner(gymA), { revision: draft.draft!.revision });
    expect((await kit()).get('site.css')!.toString()).toBe(css);
  });

  it('is written in the language of the request, though the zip is read after the request was answered', async () => {
    const response = await get('/api/website/design/kit?lang=pt-BR', app(gymA, staff(gymA)));
    expect(response.status).toBe(200);
    const files = unzip(Buffer.from(await response.arrayBuffer()));
    expect(files.get('README.md')!.toString()).toContain('# Kit de design do site: North Gym');
    expect(files.get('pages/home.html')!.toString()).toContain('<html lang="pt-BR"');
    expect(files.get('pages/contact.html')!.toString()).toContain('<html lang="pt-BR"');
  });

  it('is refused without a staff session', async () => {
    expect((await get('/api/website/design/kit')).status).toBe(401);
  });
});

describe('upload warnings', () => {
  it('keeps a stylesheet and answers what is worth checking, until the draft is published', async () => {
    const save = async (css: string, revision: number | null): Promise<WebsiteDesignState> => {
      const response = await app(gymB, staff(gymB)).request(origin + '/api/website/design', { method: 'PUT',
        headers: { origin, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(JSON.stringify({ revision, mode: 'extend', css }))) },
        body: JSON.stringify({ revision, mode: 'extend', css }) });
      expect(response.status, await response.clone().text()).toBe(200);
      return (await response.json() as { data: WebsiteDesignState }).data;
    };
    const saved = await save('.hero{color:#999;background:#fff}', null);
    expect(saved.draft!.cssBytes).toBeGreaterThan(0);
    expect(saved.warnings).toEqual([{ kind: 'selector', name: '.hero', line: 1 },
      { kind: 'contrast', selector: '.hero', ratio: 2.8, minimum: 4.5, line: 1 }]);
    expect((await designs.state(gymB)).warnings).toEqual(saved.warnings);
    const clean = await save('.pg-hero{color:#000;background:#fff}', saved.draft!.revision);
    expect(clean.warnings).toBeUndefined();
    const again = await save('.hero{margin:0}', clean.draft!.revision);
    expect((await designs.publish(owner(gymB), { revision: again.draft!.revision })).warnings).toBeUndefined();
  });

  it('says nothing about a class or ID the draft\'s own HTML uses', async () => {
    const partial = await designs.savePartial(owner(gymA), { revision: (await designs.state(gymA)).draft?.revision ?? null, name: 'footer',
      html: '<p class="north-strip" id="hours">Open daily</p>' });
    const saved = await designs.save(owner(gymA), { revision: partial.draft!.revision, mode: 'extend',
      css: '.north-strip{margin:0}\n#hours{margin:0}\n.south-strip{margin:0}' });
    expect(saved.warnings).toEqual([{ kind: 'selector', name: '.south-strip', line: 3 }]);
    // Without the partial, its names are flagged again.
    const removed = await designs.savePartial(owner(gymA), { revision: saved.draft!.revision, name: 'footer', html: '' });
    expect(removed.warnings?.map((warning) => warning.kind === 'selector' ? warning.name : null)).toEqual(['.north-strip', '#hours', '.south-strip']);
    await designs.discard(owner(gymA), { revision: removed.draft!.revision });
  });
});

describe('an uploaded font as the brand\'s font', () => {
  const choose = async (branding: Record<string, unknown>, gymId = gymA) => settings.update(owner(gymId), 'general',
    { revision: (await settings.get(gymId)).revision, branding });
  const copies = async (gymId = gymA) => (await uploads.get(gymId)!.list(`${gymId}/brand/fonts/`)).filter((file) => !file.deletedAt);
  const themeCss = async (screen: string, gymId = gymA) => (await get(`/public/pages/theme.css?screen=${screen}`, app(gymId))).text();
  let choice = '';

  it('keeps the brand\'s own copy and applies it on the public pages, the portal and kiosk and the displays', async () => {
    const state = await designs.uploadAsset(owner(gymA), { revision: null, name: 'Club.woff2', base64: woff2.toString('base64') });
    const file = state.draft!.assets.find((asset) => asset.name === 'Club.woff2')!.file;
    choice = 'upload:' + file.slice(0, 32);
    const saved = await choose({ primaryColor: '#155e55', headingFont: choice, bodyFont: choice,
      uploadedFonts: [{ id: 'f'.repeat(32), name: 'other.woff2', key: `${gymB}/brand/fonts/${uuidv7()}` }] });
    // One copy serves both fields, and the files a request names are ignored.
    expect(saved.branding.uploadedFonts).toEqual([{ id: file.slice(0, 32), name: 'Club.woff2', key: expect.stringMatching(new RegExp(`^${gymA}/brand/fonts/`)) }]);
    expect(await copies()).toHaveLength(1);
    const version = saved.branding.uploadedFonts![0]!.key.split('/').at(-1)!;
    for (const screen of ['page', 'app', 'display']) {
      const css = await themeCss(screen);
      expect(css, screen).toContain(`src:url(/public/pages/brand-font/${version}) format('woff2')`);
      expect(css, screen).toContain(`h1,h2,h3,legend{font-family:'Brand upload ${file.slice(0, 32)}'`);
      expect(css, screen).not.toContain('Club');
    }
    const served = await get('/public/pages/brand-font/' + version);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('font/woff2');
    expect(Buffer.from(await served.arrayBuffer())).toEqual(woff2);
    // Another gym's host doesn't serve it.
    expect((await get('/public/pages/brand-font/' + version, app(gymB))).status).toBe(404);
    // Discarding the design leaves the brand's copy as it is, and a later save keeps it without copying again.
    await designs.discard(owner(gymA), { revision: (await designs.state(gymA)).draft!.revision });
    const kept = await choose({ primaryColor: '#155e55', headingFont: choice });
    expect(kept.branding.uploadedFonts).toEqual(saved.branding.uploadedFonts);
    expect(await copies()).toHaveLength(1);
    expect((await get('/public/pages/brand-font/' + version)).status).toBe(200);
  });

  it('refuses a font the gym has not uploaded, another gym\'s included, and stores nothing', async () => {
    const theirs = await designs.uploadAsset(owner(gymB), { revision: (await designs.state(gymB)).draft?.revision ?? null,
      name: 'South.woff2', base64: otherWoff2.toString('base64') });
    const id = 'upload:' + theirs.draft!.assets.find((asset) => asset.name === 'South.woff2')!.file.slice(0, 32);
    const before = await settings.get(gymA);
    await expect(choose({ primaryColor: '#155e55', headingFont: choice, bodyFont: id }))
      .rejects.toMatchObject({ code: 'invalid_request', details: { 'branding.bodyFont': ['unknown_font'] } });
    expect(await settings.get(gymA)).toEqual(before);
    expect(await copies()).toHaveLength(1);
  });

  it('releases the copy once no field names it, and refuses a stale save before copying', async () => {
    const gym = await settings.get(gymA);
    await designs.uploadAsset(owner(gymA), { revision: (await designs.state(gymA)).draft?.revision ?? null,
      name: 'New.woff2', base64: otherWoff2.toString('base64') });
    const next = 'upload:' + (await designs.state(gymA)).draft!.assets.find((asset) => asset.name === 'New.woff2')!.file.slice(0, 32);
    await expect(settings.update(owner(gymA), 'general', { revision: gym.revision - 1, branding: { headingFont: next } }))
      .rejects.toBeInstanceOf(RevisionConflictError);
    expect(await copies()).toHaveLength(1);
    const saved = await choose({ primaryColor: '#155e55', headingFont: 'lora' });
    expect(saved.branding.uploadedFonts).toBeUndefined();
    expect(await copies()).toEqual([]);
    expect(await themeCss('page')).not.toContain('brand-font/');
  });
});

describe('the kit\'s pages beside a design\'s own HTML', () => {
  it('show the published header and home banner, and still link the kit\'s stylesheet', async () => {
    const header = await designs.savePartial(owner(gymB),
      { revision: (await designs.state(gymB)).draft?.revision ?? null, name: 'header', html: '<p>South header words</p>' });
    const hero = await designs.savePartial(owner(gymB), { revision: header.draft!.revision, name: 'hero', html: '<h1>South banner words</h1>' });
    await designs.publish(owner(gymB), { revision: hero.draft!.revision });
    const home = (await kit(gymB)).get('pages/home.html')!.toString();
    expect(home).toContain('South header words');
    expect(home).toContain('South banner words');
    expect(home).toContain('href="../site.css"');
    expect(home).not.toContain('/website/style.css');
  });

  it('show the draft\'s partials and one copy per extra page, with the links between them inside the kit', async () => {
    let state = await designs.uploadAsset(owner(gymB), { revision: (await designs.state(gymB)).draft?.revision ?? null, name: 'badge.png',
      base64: png.toString('base64') });
    state = await designs.savePartial(owner(gymB), { revision: state.draft!.revision, name: 'footer',
      html: '<p class="south-footer">Draft footer words <img src="badge.png" alt=""></p>' });
    await designs.savePage(owner(gymB), { revision: state.draft!.revision, slug: 'kids', title: 'Kids classes',
      html: '<p>Draft page words</p><p><a href="/schedule">See the times</a> <a href="{{links.contact}}">Ask us</a></p>{{programs}}' });
    const files = await kit(gymB), text = (name: string) => files.get(name)?.toString() ?? '';
    for (const name of [...fixed, 'badge.png', 'pages/p-kids.html']) expect(files.has(name), name).toBe(true);
    expect([...files.keys()].filter((name) => name.startsWith('pages/'))).toHaveLength(pages.length + 1);
    const home = text('pages/home.html'), kids = text('pages/p-kids.html');
    // The draft's footer, with its image from the kit's own copy, beside the published header.
    for (const shown of ['Draft footer words', 'src="../badge.png"', 'South header words', 'href="p-kids.html"']) expect(home).toContain(shown);
    for (const shown of ['<h1 class="pg-title', 'Kids classes', 'Draft page words', 'South Karate', 'href="schedule.html"', 'href="contact.html"',
      'href="p-kids.html" class="pg-nav-link']) expect(kids).toContain(shown);
    expect(kids).toContain('aria-current="page"');
    expect(kids).not.toMatch(/ (href|src)="\//);
    expect(kids).not.toContain('/api/');
    expect([...files.values()].map(String).join('\n')).not.toContain('North');
  });
});
