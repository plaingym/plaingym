// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- A test fixture stores branding that no app write accepts.
import { auditEvents, gyms, uuidv7, RevisionConflictError } from '@plaingym/db';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { staffRoles, type StaffRole } from '@plaingym/shared';
import { createApp } from '../../app.js';
import { areaContributions } from '../../core/registry-areas.js';
import { enabledModules } from '../../core/modules.js';
import { TestClock } from '../../core/clock.js';
import type { Principal } from '../../core/context.js';
import { authorize } from '../../areas/staff/auth.permissions.js';
import { createGymSettingsAccessor, createSettingsService } from '../../areas/settings/settings.js';
import { createModuleSettings } from '../../areas/settings/module-settings.js';
import { configurePublicPages } from '../../public/pages/pages.routes.js';
import { logoVersion } from '../../public/short-hash.js';
import { setLogSink } from '../../core/log.js';
import { zonedInstant } from '@plaingym/shared/time';
import { createWaiversService } from '../../areas/waivers/waivers.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { websiteModule } from './index.js';
import { createWebsiteRoutes, createWebsiteSettingsRoutes } from './routes.js';
import { createWebsiteService } from './service.js';
import { sitePages, pagePath } from './site.page.js';
import { createLanguageMiddleware, createOwnLanguageReader } from '../../core/language.js';
import portugueseSite from '../../../../../locales/pt-BR/website/site.json' with { type: 'json' };

const db = useTestDatabase(), factory = createFactories(db), clock = new TestClock('2026-11-03T12:00:00Z');
const origin = 'https://north.example.test', gymA = uuidv7(), gymB = uuidv7();
const uploads = new Map([gymA, gymB].map((id) => [id, new FakeUploads(id, clock)]));
const uploadsFor = async (id: string) => uploads.get(id)!;
const settings = createSettingsService({ scope: db.forGym, clock });
/** What the tenant resolver reads: the settings plus the private lessons switch. */
const gymSettings = createGymSettingsAccessor({ scope: db.forGym, clock });
const service = createWebsiteService({ scope: db.forGym, clock, uploadsFor });
const users = new Map<StaffRole, string>();
const jpeg = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1]);
const owner = (gymId = gymA): Principal => ({ kind: 'staff', gymId, userId: users.get('owner')!, roles: ['owner'] });
let publicDirectory = '';
const ids: Record<string, string> = {};

beforeAll(async () => {
  await factory('gyms', gymA, { name: 'North <Gym>', timezone: 'America/Vancouver', websiteEnabled: true,
    address: { line1: '12 Mat Street', city: 'Vancouver', region: 'BC', postalCode: 'V5K 0A1', country: 'CA' } });
  await factory('gyms', gymB, { name: 'Private Other Gym', websiteEnabled: true, address: { line1: '99 Hidden Road' } });
  for (const role of staffRoles) users.set(role, (await factory('staffRoles', gymA, { role })).userId);
  const coach = await factory('staffProfiles', gymA, { displayName: 'Coach Public', bio: 'Teaches <fundamentals>.', rank: 'Senior coach', isPublic: true, photoKey: `${gymA}/staff/coach.jpg` });
  const hidden = await factory('staffProfiles', gymA, { displayName: 'Coach Hidden', isPublic: false, photoKey: `${gymA}/staff/hidden.jpg` });
  await uploads.get(gymA)!.put(`${gymA}/staff/coach.jpg`, jpeg, 'image/jpeg');
  await uploads.get(gymA)!.put(`${gymA}/staff/hidden.jpg`, jpeg, 'image/jpeg');
  const fundamentals = await factory('programs', gymA, { name: 'Fundamentals' });
  await factory('programs', gymA, { name: 'Retired program', active: false });
  const monday = await factory('classTemplates', gymA, { name: 'Morning basics', weekday: 1, localStartTime: '06:30', durationMinutes: 60, coachId: coach.id });
  await factory('classTemplatePrograms', gymA, { templateId: monday.id, programId: fundamentals.id });
  const sunday = await factory('classTemplates', gymA, { name: 'Sunday open mat', weekday: 0, localStartTime: '10:00', durationMinutes: 90, coachId: hidden.id });
  const openTag = await factory('classTags', gymA, { name: 'Open training' }), giTag = await factory('classTags', gymA, { name: 'Gi' });
  for (const tag of [openTag, giTag]) await factory('classTemplateTags', gymA, { templateId: sunday.id, tagId: tag.id });
  const taxed = await factory('plans', gymA, { name: 'Unlimited', amountCents: 12_000, interval: 'monthly', signupFeeCents: 5000 });
  const tax = await factory('taxRates', gymA, { name: 'Sales tax', rateMillionths: 50_000 });
  await factory('planTaxRates', gymA, { planId: taxed.id, taxRateId: tax.id });
  await factory('plans', gymA, { name: 'Yearly', amountCents: 99_000, interval: 'annual', trialDays: 7 });
  await factory('plans', gymA, { name: 'Archived plan', amountCents: 1000, active: false });
  const otherCoach = await factory('staffProfiles', gymB, { displayName: 'Other Gym Coach', isPublic: true, photoKey: `${gymB}/staff/other.jpg` });
  await uploads.get(gymB)!.put(`${gymB}/staff/other.jpg`, jpeg, 'image/jpeg');
  await factory('programs', gymB, { name: 'Other Gym Program' });
  await factory('classTemplates', gymB, { name: 'Other Gym Class' });
  await factory('plans', gymB, { name: 'Other Gym Plan' });
  Object.assign(ids, { coach: coach.id, hidden: hidden.id, otherCoach: otherCoach.id });
  publicDirectory = await mkdtemp(join(tmpdir(), 'plaingym-website-'));
  await writeFile(join(publicDirectory, 'index.html'), '<!doctype html><title>Portal app</title>');
  configurePublicPages({ scope: db.forGym, clock, uploadsFor, stylesheet: async () => '/* css */', notifyStaff: async () => {},
    waivers: createWaiversService({ scope: db.forGym, clock, uploadsFor }) });
  return () => rm(publicDirectory, { recursive: true, force: true });
});

/** The real composition: area routes plus the module, with each request's modules read from the gym, as the tenant resolver does. */
const language = createLanguageMiddleware({ ownLanguage: createOwnLanguageReader(db.forGym) });
/** With `spoken`, the app also resolves each request's language, as it does for a gym with those settings. */
function app(gymId = gymA, principal: Principal = { kind: 'anonymous' }, permissions = authorize,
  spoken?: { language: string; region: string; languageSwitcher?: boolean }) {
  const website = { ...websiteModule, routes: createWebsiteRoutes({ service, origin: () => origin }),
    settingsRoutes: createWebsiteSettingsRoutes({ service }) };
  return createApp({ skipSetup: true, clock, authorize: permissions, publicDirectory, contributions: { ...areaContributions, modules: [website] }, origin,
    rateLimit: { limit: 10_000 },
    resolveGym: async (ctx, next) => {
      const gym = await gymSettings.get(gymId);
      ctx.set('context', { ...ctx.get('context'), gym: { gymId, timezone: gym.timezone, enabledModules: enabledModules(gym), ...spoken } }); await next();
    },
    session: async (ctx, next) => {
      ctx.set('context', { ...ctx.get('context'), principal });
      if (spoken) await language(ctx, next); else await next();
    } });
}
const get = (path: string, target = app()) => target.request(origin + path, { headers: { accept: 'text/html' } });
const send = (method: string, path: string, body: unknown, target = app(gymA, owner())) =>
  target.request(origin + path, { method, headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const revision = async (gymId = gymA) => (await settings.get(gymId)).revision;
/** The fields a save sends back, without the read-only logo fields. */
const editable = ({ logo: _logo, logoVersion: _logoVersion, ...rest }: Awaited<ReturnType<typeof service.settings>>) => rest;
async function toggle(gymId: string, on: boolean) {
  await settings.update({ gymId, actor: { kind: 'system' } }, 'general', { websiteEnabled: on, revision: await revision(gymId) });
}
it.each([true, false])('links private lessons from the served website only while they are on (%s)', async (on) => {
  const setPrivates = (value: boolean) => db.forGym(gymA, (tx) => tx.update(gyms).set({ privateLessonsEnabled: value }).where(eq(gyms.id, gymA)));
  await setPrivates(on);
  try {
    for (const path of ['/', '/plans', '/programs']) {
      const html = await (await get(path)).text();
      expect(html.split('href="/privates"').length - 1).toBe(on ? (path === '/plans' ? 2 : 1) : 0); // footer on every page, plus the button where drop-in is
    }
  } finally { await setPrivates(false); }
});
const websitePaths = [...sitePages.map(pagePath), '/sitemap.xml', '/robots.txt', '/website/theme.css'];

it.each(staffRoles.flatMap(role => [true, false].map(on => ({ role, on }))))('checks all five website settings permissions: $role, enabled=$on', async ({ role, on }) => {
  await toggle(gymA, on);
  const before = editable(await service.settings(gymA));
  const target = app(gymA, { kind: 'staff', gymId: gymA, userId: users.get(role)!, roles: [role] });
  const allowed = role === 'owner' || role === 'admin';
  const cases = [['GET', '/api/website'], ['PUT', '/api/website'], ['POST', '/api/website/logo'],
    ['DELETE', '/api/website/logo'], ['POST', '/api/website/photos']] as const;
  try {
    for (const [method, path] of cases) {
      const body = method === 'PUT' ? editable(await service.settings(gymA))
        : method === 'DELETE' ? { revision: await revision() }
        : { revision: await revision(), contentType: 'image/jpeg', base64: jpeg.toString('base64'), ...(path.endsWith('/photos') ? { alt: 'Role check' } : {}) };
      const response = method === 'GET' ? await get(path, target) : await send(method, path, body, target);
      expect(response.status, method + ' ' + path).toBe(allowed ? 200 : 403);
    }
  } finally {
    const context = { gymId: gymA, actor: { kind: 'system' as const } };
    await service.update(context, { ...before, revision: await revision() });
    if ((await service.settings(gymA)).logo) await service.removeLogo(context, { revision: await revision() });
    await toggle(gymA, true);
  }
});

describe('the module toggle', () => {
  it.each([true, false])('serves private previews only to administrators of this gym, enabled=%s', async on => {
    const before = editable(await service.settings(gymA));
    const uploaded = await service.uploadPhoto({ gymId: gymA, actor: { kind: 'system' } },
      { revision: await revision(), contentType: 'image/jpeg', base64: jpeg.toString('base64'), alt: 'Private mats' });
    const photoId = uploaded.photos.at(-1)!.id, path = '/api/website/photos/' + photoId;
    await toggle(gymA, on);
    try {
      for (const role of staffRoles) {
        const response = await get(path, app(gymA, { kind: 'staff', gymId: gymA, userId: users.get(role)!, roles: [role] }));
        expect(response.status, role).toBe(role === 'owner' || role === 'admin' ? 200 : 403);
        if (response.ok) {
          expect(response.headers.get('cache-control')).toBe('no-store');
          expect(response.headers.get('content-type')).toBe('image/jpeg');
          expect(response.headers.get('x-content-type-options')).toBe('nosniff');
          expect(Buffer.from(await response.arrayBuffer())).toEqual(jpeg);
        }
      }
      expect((await get(path)).status).toBe(401);
      expect((await get(path, app(gymA, { kind: 'member', userId: uuidv7(), scope: { gymId: gymA, householdId: uuidv7(), role: 'payer' } }))).status).toBe(403);
      expect((await get(path, app(gymB, owner(gymB)))).status).toBe(404);
      expect((await get(path, app(gymB, owner(gymA)))).status).toBe(403);
      const allowAll: typeof authorize = () => async (_c, next) => { await next(); };
      expect((await get(path, app(gymB, owner(gymA), allowAll))).status).toBe(404);
      expect((await get('/api/website/photos/' + uuidv7(), app(gymA, owner()))).status).toBe(404);
      expect((await get('/api/website/photos/not-an-id', app(gymA, owner()))).status).toBe(400);
      await service.update({ gymId: gymA, actor: { kind: 'system' } }, { ...before, revision: await revision() });
      expect((await get(path, app(gymA, owner()))).status).toBe(404);
    } finally {
      await service.update({ gymId: gymA, actor: { kind: 'system' } }, { ...before, revision: await revision() });
      await toggle(gymA, true);
    }
  });

  it('keeps preparation private while off and publishes the prepared text and photo only when enabled', async () => {
    const photo = await service.uploadPhoto({ gymId: gymA, actor: { kind: 'system' } }, { revision: await revision(), contentType: 'image/jpeg', base64: jpeg.toString('base64'), alt: 'Mats' });
    await toggle(gymA, false);
    try {
      const off = app(gymA, owner());
      const root = await get('/', off);
      expect(root.status).toBe(302); expect(root.headers.get('location')).toBe('/portal');
      for (const path of [...websitePaths.filter((path) => path !== '/'), `/website/photos/${photo.photos[0]!.id}`, `/website/coaches/${ids.coach}/photo`])
        expect((await get(path, off)).status, path).toBe(404);
      const draft = editable(await service.settings(gymA));
      expect((await get('/api/website', off)).status).toBe(200);
      expect((await send('PUT', '/api/website', { ...draft, tagline: 'Prepared before publishing' }, off)).status).toBe(200);
      expect((await get('/api/website')).status).toBe(401);
      expect((await get('/website/photos/' + photo.photos[0]!.id)).status).toBe(404);
      for (const path of ['/trial', '/drop-in']) expect((await get(path, off)).status, path).toBe(200);
      const portal = await get('/portal', off);
      expect(portal.status).toBe(200); expect(await portal.text()).toContain('Portal app');
    } finally { await toggle(gymA, true); }
    const on = app(gymA, owner());
    const published = await get('/', on);
    expect(published.status).toBe(200);
    expect(await published.text()).toContain('Prepared before publishing');
    expect((await get('/website/photos/' + photo.photos[0]!.id)).status).toBe(200);
    for (const path of websitePaths) expect((await get(path, on)).status, path).toBe(200);
    for (const path of ['/trial', '/drop-in', '/portal']) expect((await get(path, on)).status, path).toBe(200);
    await service.update({ gymId: gymA, actor: { kind: 'system' } }, { ...editable(await service.settings(gymA)), photos: [] });
  });

  it('checks the toggle on every request: one gym on and another off at the same time', async () => {
    await toggle(gymB, false);
    try {
      expect((await get('/', app(gymB))).status).toBe(302);
      expect((await get('/programs', app(gymB))).status).toBe(404);
      expect((await get('/programs', app(gymA))).status).toBe(200);
    } finally { await toggle(gymB, true); }
  });
});

describe('the pages', () => {
  beforeAll(async () => {
    await service.update({ gymId: gymA, actor: { kind: 'system' } }, { revision: await revision(), tagline: 'Train with <friends>', about: 'Open since 2010.\nAll levels welcome.',
      phone: '+1 (604) 555-0100', email: 'hello@north.example.test', accentColor: '#112233', primaryColor: '#ffcc00', photos: [] });
    await service.uploadPhoto({ gymId: gymA, actor: { kind: 'system' } }, { revision: await revision(), contentType: 'image/jpeg', base64: jpeg.toString('base64'), alt: 'The mats' });
  });
  const html = async (path: string, target = app()) => {
    const response = await get(path, target);
    expect(response.status, path).toBe(200);
    return { body: await response.text(), headers: response.headers };
  };

  it('render every page under a nonce policy with no inline script, handler or style', async () => {
    for (const path of sitePages.map(pagePath)) {
      const { body, headers } = await html(path);
      const policy = headers.get('content-security-policy')!;
      expect(policy, path).toMatch(/default-src 'none'/);
      expect(policy, path).not.toContain('unsafe-inline');
      expect(policy, path).toContain("frame-ancestors 'none'");
      expect(policy, path).toMatch(/; report-uri \/csp-report; report-to csp$/);
      expect(headers.get('reporting-endpoints'), path).toBe('csp="/csp-report"');
      const nonce = /script-src 'nonce-([^']+)'/.exec(policy)?.[1];
      expect(nonce, path).toBeTruthy();
      for (const [, attributes] of body.matchAll(/<script\b([^>]*)>/gi)) {
        expect(attributes, path).toContain(`nonce="${nonce}"`);
        expect(attributes, path).toContain('type="application/ld+json"');
      }
      expect(body, path).not.toMatch(/\son[a-z]+=/i);
      expect(body, path).not.toMatch(/\sstyle=/i);
      expect(body, path).toContain('href="/source"'); expect(body, path).toContain('<span class="sr-only">Version </span>');
      expect(body, path).toContain('href="/portal"');
      expect(body, path).toContain('name="viewport"');
      expect(body, path).toContain(`<link rel="canonical" href="${origin}${path}"/>`);
      expect(body, path).not.toContain('noindex');
      expect(body, path).toContain('North &lt;Gym&gt;');
      expect(body, path).not.toContain('North <Gym>');
      expect(headers.get('x-frame-options'), path).toBe('DENY');
    }
    // A fresh nonce for each response.
    const [first, second] = await Promise.all([get('/'), get('/')]);
    expect(first.headers.get('content-security-policy')).not.toBe(second.headers.get('content-security-policy'));
  });

  it('show the home page with its call to action, about text, photos, programs and structured data', async () => {
    const { body } = await html('/');
    for (const href of ['/trial', '/join', '/portal', '/drop-in', '/programs', '/schedule', '/plans', '/coaches', '/contact']) expect(body).toContain(`href="${href}"`);
    expect(body).toContain('Train with &lt;friends&gt;');
    expect(body).toContain('Open since 2010.\nAll levels welcome.');
    expect(body).toContain('Fundamentals'); expect(body).not.toContain('Retired program');
    expect(body).toMatch(/<img src="\/website\/photos\/[0-9a-f-]+" alt="The mats"/);
    expect(body).toContain('<meta name="description" content="Train with &lt;friends&gt;"/>');
    const data = JSON.parse(/<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/s.exec(body)![1]!);
    expect(data).toMatchObject({ '@context': 'https://schema.org', '@type': 'LocalBusiness', name: 'North <Gym>', url: origin + '/',
      telephone: '+1 (604) 555-0100', email: 'hello@north.example.test', description: 'Train with <friends>',
      address: { '@type': 'PostalAddress', streetAddress: '12 Mat Street', addressLocality: 'Vancouver', addressRegion: 'BC', postalCode: 'V5K 0A1', addressCountry: 'CA' } });
    expect(data.image[0]).toMatch(new RegExp('^' + origin + '/website/photos/'));
    // The data block can't be closed early by gym text.
    expect(/<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/s.exec(body)![1]).not.toContain('<');
  });

  it('list programs with their classes, and the weekly schedule Monday first with only public coaches named', async () => {
    const programs = (await html('/programs')).body;
    expect(programs).toContain('Fundamentals'); expect(programs).toContain('Monday, 6:30 AM–7:30 AM');
    expect(programs).not.toContain('Retired program');
    const schedule = (await html('/schedule')).body;
    expect(schedule.indexOf('Monday')).toBeLessThan(schedule.indexOf('Sunday'));
    expect(schedule).toContain('10:00 AM–11:30 AM');
    // A class shows its tags, in name order, where it once showed a type label.
    expect(schedule).toMatch(/Sunday open mat<span[^>]*>Gi<\/span><span[^>]*>Open training<\/span>/);
    expect(schedule).not.toMatch(/Morning basics<span/);
    expect(schedule).toContain('With Coach Public'); expect(schedule).not.toContain('Coach Hidden');
    expect(schedule).toContain('America/Vancouver');
  });

  it('list active plans in the gym currency with tax, fees and trials, and public coaches only', async () => {
    const plans = (await html('/plans')).body;
    expect(plans).toContain('$120.00 per month + tax'); expect(plans).toContain('Sign-up fee: $50.00');
    expect(plans).toContain('$990.00 per year'); expect(plans).toContain('Free trial days: 7');
    expect(plans).not.toContain('Archived plan');
    const coaches = (await html('/coaches')).body;
    expect(coaches).toContain('Coach Public'); expect(coaches).toContain('Teaches &lt;fundamentals&gt;.'); expect(coaches).toContain('Senior coach');
    expect(coaches).toContain(`/website/coaches/${ids.coach}/photo`); expect(coaches).not.toContain('Coach Hidden');
  });

  it('give the location and contact details with tel, mailto and map links', async () => {
    const { body } = await html('/contact');
    expect(body).toContain('href="tel:+16045550100"'); expect(body).toContain('href="mailto:hello@north.example.test"');
    expect(body).toContain('https://www.openstreetmap.org/search?query=12%20Mat%20Street');
    expect(body).toContain('application/ld+json');
  });

  it('publish a sitemap, robots rules and a validated theme', async () => {
    const sitemap = await get('/sitemap.xml');
    expect(sitemap.headers.get('content-type')).toContain('application/xml');
    const xml = await sitemap.text();
    for (const path of sitePages.map(pagePath)) expect(xml).toContain(`<loc>${origin}${path}</loc>`);
    expect(xml).not.toContain('/trial');
    const robots = await (await get('/robots.txt')).text();
    expect(robots).toContain(`Sitemap: ${origin}/sitemap.xml`); expect(robots).toContain('Disallow: /admin');
    const theme = await (await get('/website/theme.css')).text();
    expect(theme).toBe(':root{--color-primary:#ffcc00;--color-primary-foreground:#000000;--color-secondary:#fffae6;--color-secondary-foreground:#000000}');
  });

  it('serve photos, and a coach photo only while the profile is public', async () => {
    const photo = (await service.settings(gymA)).photos[0]!;
    const response = await get('/website/photos/' + photo.id);
    expect(response.status).toBe(200); expect(response.headers.get('content-type')).toBe('image/jpeg');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(jpeg);
    expect((await get(`/website/coaches/${ids.coach}/photo`)).status).toBe(200);
    expect((await get(`/website/coaches/${ids.hidden}/photo`)).status).toBe(404);
    expect((await get(`/website/photos/${uuidv7()}`)).status).toBe(404);
    expect((await get('/website/photos/not-an-id')).status).toBe(400);
  });

  it('never show another gym: its data, photos and coaches stay on its own host', async () => {
    for (const path of sitePages.map(pagePath)) {
      const { body } = await html(path);
      for (const foreign of ['Private Other Gym', '99 Hidden Road', 'Other Gym Coach', 'Other Gym Program', 'Other Gym Class', 'Other Gym Plan'])
        expect(body, path).not.toContain(foreign);
    }
    const photo = (await service.settings(gymA)).photos[0]!;
    expect((await get('/website/photos/' + photo.id, app(gymB))).status).toBe(404);
    expect((await get(`/website/coaches/${ids.otherCoach}/photo`, app(gymA))).status).toBe(404);
    expect((await get(`/website/coaches/${ids.coach}/photo`, app(gymB))).status).toBe(404);
    const other = (await html('/', app(gymB))).body;
    expect(other).toContain('Private Other Gym'); expect(other).not.toContain('North &lt;Gym&gt;'); expect(other).not.toContain('The mats');
  });
});

describe('the website in another language', () => {
  const spoken = (settings: { language: string; region: string; languageSwitcher?: boolean }) => app(gymA, { kind: 'anonymous' }, authorize, settings);
  const english = { language: 'en', region: 'CA' };
  const languageCookiePair = (response: Response) => response.headers.getSetCookie().map(line => line.split(';')[0]!)
    .find(pair => pair.split('=')[0]!.replace(/^__Host-/, '') === 'lang');
  const page = async (target: ReturnType<typeof app>, path: string, cookie = '') => {
    const response = await target.request(origin + path, { headers: { accept: 'text/html', ...(cookie ? { cookie } : {}) } });
    expect(response.status, path).toBe(200);
    return response.text();
  };

  it('writes a Portuguese gym\'s chrome in Portuguese on every page, leaving what the gym typed as typed', async () => {
    const server = spoken({ language: 'pt-BR', region: 'BR' });
    for (const path of sitePages.map(pagePath)) {
      const html = await page(server, path);
      expect(html, path).toContain('<html lang="pt-BR"');
      expect(html, path).toContain(portugueseSite['nav.schedule']);
      expect(html, path).toContain('North &lt;Gym&gt;');
      expect(html, path).not.toMatch(/\b(website|public|shell)\/[a-z-]+:[A-Za-z]/);
    }
    expect(await page(server, '/schedule')).toContain('Morning basics');
    expect(await page(server, '/plans')).toContain('Unlimited');
  });

  it('keeps a visitor\'s choice from page to page, and names each language\'s address', async () => {
    const server = spoken(english), first = await page(server, '/');
    expect(first).toContain('<html lang="en"');
    expect(first).toContain(`<link rel="alternate" hreflang="pt-BR" href="${origin}/?lang=pt-BR"/>`);
    expect(first).toContain(`<link rel="alternate" hreflang="x-default" href="${origin}/"/>`);
    expect(first).toContain('href="/?lang=pt-BR"');
    const chosen = await server.request(origin + '/?lang=pt-BR', { headers: { accept: 'text/html' } });
    expect(await chosen.text()).toContain(`<link rel="canonical" href="${origin}/?lang=pt-BR"/>`);
    const cookie = languageCookiePair(chosen)!;
    const next = await page(server, '/schedule?utm_source=flyer', cookie);
    expect(next).toContain('<html lang="pt-BR"');
    expect(next).toContain(`<link rel="canonical" href="${origin}/schedule"/>`);
    expect(next).toContain('href="/schedule?lang=en"');
    expect(next).not.toContain('utm_source');
  });

  it('offers no switcher, alternates or other language while the gym has the switcher off', async () => {
    const server = spoken({ ...english, languageSwitcher: false }), html = await page(server, '/?lang=pt-BR', 'lang=pt-BR');
    expect(html).toContain('<html lang="en"');
    expect(html).not.toContain('hreflang');
    expect(html).not.toContain('lang=pt-BR');
    expect(html).toContain(`<link rel="canonical" href="${origin}/"/>`);
  });
});

describe('the customization API', () => {
  it('keeps an unset setup color as null through saves and their audit records', async () => {
    const gymId = uuidv7(), branding = { primaryColor: null, logoKey: null };
    await factory('gyms', gymId, { branding });
    const context = { gymId, actor: { kind: 'system' } } as const;
    await service.update(context, editable(await service.settings(gymId)));
    expect((await settings.get(gymId)).branding).toEqual(branding);
    const audits = await db.forGym(gymId, tx => tx.select().from(auditEvents));
    const audit = audits.find(row => row.action === 'settings.module.updated')!;
    expect((audit.before as { branding: unknown }).branding).toEqual(branding);
    expect((audit.after as { branding: unknown }).branding).toEqual(branding);
    await service.update(context, { ...editable(await service.settings(gymId)), primaryColor: '#123456' });
    await service.update(context, { ...editable(await service.settings(gymId)), primaryColor: null });
    expect((await settings.get(gymId)).branding).toEqual(branding);
  });
  it('reads content a newer release added keys to, and a save keeps those keys', async () => {
    const gymId = uuidv7(), photoId = uuidv7();
    const photo = { id: photoId, key: `${gymId}/website/photos/mat.jpg`, contentType: 'image/jpeg', alt: 'Mat', newerKey: 'kept' };
    const content = { tagline: 'Old', about: null, phone: null, email: null, accentColor: '#112233', photos: [photo], newerKey: 'kept' };
    await factory('gyms', gymId, { settings: { modules: { website: content } } });
    const before = await service.settings(gymId);
    expect(before).toMatchObject({ tagline: 'Old', photos: [{ id: photoId, alt: 'Mat' }] });
    expect(JSON.stringify(before)).not.toContain('newerKey');
    await service.update({ gymId, actor: { kind: 'system' } }, { revision: before.revision, tagline: 'New', about: '', phone: '', email: null, accentColor: '#112233',
      primaryColor: null, photos: [{ id: photoId, alt: 'Mats' }] });
    expect((await service.settings(gymId)).accentColor).toBeNull();
    expect((await createModuleSettings({ scope: db.forGym }).get(gymId, 'website')).value).toEqual({ ...content, accentColor: null, tagline: 'New', photos: [{ ...photo, alt: 'Mats' }] });
  });
  it('lets only owners and admins read and change the website', async () => {
    for (const role of staffRoles) {
      const principal: Principal = { kind: 'staff', gymId: gymA, userId: users.get(role)!, roles: [role] };
      const allowed = ['owner', 'admin'].includes(role);
      expect((await get('/api/website', app(gymA, principal))).status, role).toBe(allowed ? 200 : 403);
      expect((await send('PUT', '/api/website', { revision: 1 }, app(gymA, principal))).status, role).toBe(allowed ? 400 : 403);
    }
    expect((await get('/api/website')).status).toBe(401);
    expect((await send('POST', '/api/website/photos', {}, app())).status).toBe(401);
  });

  it.each([true, false])('refuses cross-gym staff sessions on every settings route, enabled=%s', async on => {
    await toggle(gymB, on);
    try {
      const before = await service.settings(gymB);
      const requests = [['GET', '/api/website', undefined], ['PUT', '/api/website', { ...editable(before), tagline: 'Taken over' }],
        ['POST', '/api/website/photos', { revision: before.revision, contentType: 'image/jpeg', base64: jpeg.toString('base64'), alt: '' }],
        ['POST', '/api/website/logo', { revision: before.revision, contentType: 'image/jpeg', base64: jpeg.toString('base64') }],
        ['DELETE', '/api/website/logo', { revision: before.revision }]] as const;
      // The permission check denies it; behind that, each handler answers 404 for a session bound to another gym.
      const allowAll: typeof authorize = () => async (_c, next) => { await next(); };
      for (const [method, path, body] of requests) {
        expect((await send(method, path, body, app(gymB, owner(gymA)))).status, path).toBe(403);
        expect((await send(method, path, body, app(gymB, owner(gymA), allowAll))).status, path).toBe(404);
      }
      expect(await service.settings(gymB)).toEqual(before);
      expect(await uploads.get(gymB)!.list(`${gymB}/website/`)).toHaveLength(0);
    } finally { await toggle(gymB, true); }
  });

  it('saves text and colors under the gym revision, audits the change, and refuses a stale save', async () => {
    type Settings = Awaited<ReturnType<typeof service.settings>>;
    const current = (await (await get('/api/website', app(gymA, owner()))).json() as { data: Settings }).data;
    const saved = await send('PUT', '/api/website', { revision: current.revision, tagline: '  Strong together  ', about: '', phone: null, email: null,
      accentColor: null, primaryColor: '#0055aa', photos: current.photos });
    expect(saved.status).toBe(200);
    const data = editable((await saved.json() as { data: Settings }).data);
    expect(data).toMatchObject({ revision: current.revision + 1, tagline: 'Strong together', about: null, primaryColor: '#0055aa' });
    expect((await settings.get(gymA)).branding.primaryColor).toBe('#0055aa');
    const audits = await db.forGym(gymA, (tx) => tx.select().from(auditEvents));
    expect(audits.some((row) => row.action === 'settings.module.updated' && (row.after as { module: string }).module === 'website')).toBe(true);
    expect((await send('PUT', '/api/website', { ...data, revision: current.revision, tagline: 'Stale' })).status).toBe(409);
    expect((await send('PUT', '/api/website', { ...data, primaryColor: 'red' })).status).toBe(400);
    expect((await send('PUT', '/api/website', { ...data, photos: [{ id: uuidv7(), alt: 'Not uploaded' }] })).status).toBe(404);
  });

  it.each([undefined, 'not-a-color', { legacy: true }, 42])('ignores a legacy accent update value %j', async accentColor => {
    const before = editable(await service.settings(gymA));
    const response = await send('PUT', '/api/website', { ...before, accentColor });
    expect(response.status).toBe(200);
    expect((await response.json() as { data: { accentColor: unknown } }).data.accentColor).toBeNull();
    expect((await service.settings(gymA)).primaryColor).toBe(before.primaryColor);
  });

  it('adds, reorders, describes and removes photos, releasing removed files after the save', async () => {
    const upload = async (bytes: Buffer, contentType: string, alt = 'Photo') => send('POST', '/api/website/photos',
      { revision: await revision(), contentType, base64: bytes.toString('base64'), alt });
    const start = (await service.settings(gymA)).photos.length;
    expect((await upload(png, 'image/png', 'Second')).status).toBe(200);
    expect((await upload(Buffer.from('not an image'), 'image/png')).status).toBe(400);
    expect((await upload(jpeg, 'image/png')).status).toBe(400);
    expect((await upload(Buffer.alloc(600 * 1024, 1), 'image/png')).status).toBe(400);
    const photos = (await service.settings(gymA)).photos;
    expect(photos).toHaveLength(start + 1);
    const [first, second] = [photos[0]!, photos[1]!];
    const keys = ((await createModuleSettings({ scope: db.forGym }).get(gymA, 'website')).value as { photos: { id: string; key: string }[] }).photos;
    expect(keys.every((photo) => photo.key.startsWith(`${gymA}/website/photos/`))).toBe(true);
    const current = editable(await service.settings(gymA));
    const reordered = await send('PUT', '/api/website', { ...current, photos: [{ id: second.id, alt: 'Now first' }] });
    expect(reordered.status).toBe(200);
    expect((await service.settings(gymA)).photos).toEqual([{ id: second.id, alt: 'Now first' }]);
    const removed = keys.find((photo) => photo.id === first.id)!.key;
    expect((await uploads.get(gymA)!.head(removed))?.deletedAt).toBeTruthy();
    expect((await get('/website/photos/' + first.id)).status).toBe(404);
    // At most eight photos.
    for (let i = (await service.settings(gymA)).photos.length; i < 8; i++) expect((await upload(jpeg, 'image/jpeg')).status).toBe(200);
    expect((await upload(jpeg, 'image/jpeg')).status).toBe(409);
    expect((await service.settings(gymA)).photos).toHaveLength(8);
  });

  it('answers a stale save listing a removed photo with the conflict, and a current one naming a missing photo with 404', async () => {
    const gymId = uuidv7();
    await factory('gyms', gymId);
    uploads.set(gymId, new FakeUploads(gymId, clock));
    const context = { gymId, actor: { kind: 'system' } } as const;
    for (const [at, alt] of ['First', 'Second'].entries()) {
      await service.uploadPhoto(context, { revision: at + 1, contentType: 'image/jpeg', base64: jpeg.toString('base64'), alt });
    }
    const stale = editable(await service.settings(gymId));
    expect(stale.photos).toHaveLength(2);
    const saved = await service.update(context, { ...stale, photos: stale.photos.slice(0, 1) });
    await expect(service.update(context, stale)).rejects.toBeInstanceOf(RevisionConflictError);
    expect((await send('PUT', '/api/website', stale, app(gymId, owner(gymId)))).status).toBe(409);
    await expect(service.update(context, { ...editable(saved), photos: [{ id: uuidv7(), alt: 'Not uploaded' }] }))
      .rejects.toMatchObject({ code: 'not_found', message: 'Photo not found' });
    expect(await service.settings(gymId)).toEqual(saved);
    expect(saved.photos).toEqual(stale.photos.slice(0, 1));
  });

  it('uploads and removes the logo, which the core public pages show too', async () => {
    const uploaded = await send('POST', '/api/website/logo', { revision: await revision(), contentType: 'image/png', base64: png.toString('base64') });
    expect(uploaded.status).toBe(200);
    const first = (await settings.get(gymA)).branding.logoKey!;
    expect((await uploaded.json() as { data: { logoVersion: string } }).data.logoVersion).toBe(logoVersion(first));
    expect(first.startsWith(`${gymA}/website/logo/`)).toBe(true);
    expect((await get('/public/pages/logo/' + await revision())).status).toBe(400);
    const image = await get('/public/pages/logo/' + logoVersion(first));
    expect(image.status).toBe(200);
    expect(image.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(await (await get('/')).text()).toContain(`/public/pages/logo/${logoVersion(first)}`);
    const logoOnCorePages = async (key: string) => {
      for (const path of ['/trial', '/drop-in', '/trial/received', '/drop-in/received']) {
        const response = await get(path), html = await response.text();
        expect(response.status, path).toBe(200);
        expect(html, path).toContain(`src="/public/pages/logo/${logoVersion(key)}"`);
      }
    };
    await logoOnCorePages(first);
    const before = await service.settings(gymA);
    await service.update({ gymId: gymA, actor: { kind: 'system' } }, { ...editable(before), tagline: 'New tagline, same logo' });
    await logoOnCorePages(first);
    expect((await service.settings(gymA)).logoVersion).toBe(logoVersion(first));
    const foreign = await get('/api/website', app(gymB, owner(gymB)));
    expect((await foreign.json() as { data: { logoVersion: string | null } }).data.logoVersion).toBeNull();
    expect((await get('/public/pages/logo/' + logoVersion(first), app(gymB))).status).toBe(404);
    expect((await send('POST', '/api/website/logo', { revision: await revision(), contentType: 'image/jpeg', base64: jpeg.toString('base64') })).status).toBe(200);
    expect((await uploads.get(gymA)!.head(first))?.deletedAt).toBeTruthy();
    const second = (await settings.get(gymA)).branding.logoKey!;
    expect(logoVersion(second)).not.toBe(logoVersion(first));
    await logoOnCorePages(second);
    expect((await service.settings(gymA)).logoVersion).toBe(logoVersion(second));
    const removed = await send('DELETE', '/api/website/logo', { revision: await revision() });
    expect(removed.status).toBe(200);
    expect((await removed.json() as { data: { logo: boolean } }).data.logo).toBe(false);
    expect((await settings.get(gymA)).branding.logoKey).toBeNull();
    expect((await service.settings(gymA)).logoVersion).toBeNull();
    expect((await uploads.get(gymA)!.head(second))?.deletedAt).toBeTruthy();
    // A stale upload stores nothing.
    const files = (await uploads.get(gymA)!.list(`${gymA}/website/logo/`)).length;
    expect((await send('POST', '/api/website/logo', { revision: 1, contentType: 'image/png', base64: png.toString('base64') })).status).toBe(409);
    expect((await uploads.get(gymA)!.list(`${gymA}/website/logo/`)).length).toBe(files);
  });
});

describe('follow-ups', () => {
  const system = { gymId: gymA, actor: { kind: 'system' as const } };
  const store = () => uploads.get(gymA)!;
  const restoreLog = { current: undefined as ReturnType<typeof setLogSink> | undefined };
  const capture = () => { const lines: string[] = []; restoreLog.current = setLogSink((line) => { lines.push(line); }); return lines; };
  afterEach(() => { vi.restoreAllMocks(); if (restoreLog.current) { setLogSink(restoreLog.current); restoreLog.current = undefined; } });
  const logoUrlOn = async (path: string) => /<img src="(\/public\/pages\/logo\/[^"]+)"/.exec(await (await get(path)).text())?.[1];
  const uploadLogo = (bytes = png, contentType = 'image/png') => async () =>
    send('POST', '/api/website/logo', { revision: await revision(), contentType, base64: bytes.toString('base64') });
  beforeAll(async () => {
    await service.update(system, { ...editable(await service.settings(gymA)), photos: [] });
    if ((await service.settings(gymA)).logo) await service.removeLogo(system, { revision: await revision() });
  });

  it('keeps the logo address through settings saves, and changes it only with the logo file', async () => {
    expect((await uploadLogo()()).status).toBe(200);
    const url = (await logoUrlOn('/'))!;
    expect(url).toMatch(/^\/public\/pages\/logo\/[0-9a-f]{12}$/);
    expect((await get(url)).status).toBe(200);
    const page = await (await get('/')).text();
    expect(JSON.parse(/<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/s.exec(page)![1]!).logo).toBe(origin + url);
    // Any save moves the gym revision, in this section or another.
    const before = await revision();
    expect((await send('PUT', '/api/website', { ...editable(await service.settings(gymA)), tagline: 'A new tagline' })).status).toBe(200);
    await toggle(gymA, true);
    expect(await revision()).toBeGreaterThan(before);
    expect((await get(url)).status).toBe(200);
    expect(await logoUrlOn('/')).toBe(url);
    // A different file is a different address, and the old one stops answering.
    expect((await uploadLogo(jpeg, 'image/jpeg')()).status).toBe(200);
    const replaced = (await logoUrlOn('/'))!;
    expect(replaced).not.toBe(url);
    expect((await get(replaced)).status).toBe(200);
    expect((await get(url)).status).toBe(404);
    expect((await get('/public/pages/logo/' + 'f'.repeat(12))).status).toBe(404);
    expect((await get('/public/pages/logo/' + 'f'.repeat(12), app(gymB))).status).toBe(404);
    expect((await get(replaced, app(gymB))).status).toBe(404);
  });

  it('keeps the uploaded logo through a save beside a stored color it can\'t read, and releases it on removal', async () => {
    const original = await service.settings(gymA);
    expect((await uploadLogo()()).status).toBe(200);
    const logoKey = (await settings.get(gymA)).branding.logoKey!;
    const stored = async () => (await db.forGym(gymA, (tx) => tx.select({ branding: gyms.branding }).from(gyms).where(eq(gyms.id, gymA))))[0]!.branding;
    try {
      await db.forGym(gymA, (tx) => tx.update(gyms).set({ branding: { logoKey, primaryColor: 'red' } }).where(eq(gyms.id, gymA)));
      // Saved through the service: this file's app resolves each gym from the whole settings, which refuse that color.
      await service.update(system, { ...editable(await service.settings(gymA)), primaryColor: '#123456' });
      expect(await stored()).toEqual({ logoKey, primaryColor: '#123456' });
      expect((await uploads.get(gymA)!.head(logoKey))?.deletedAt).toBeFalsy();
      expect(await logoUrlOn('/')).toBe(`/public/pages/logo/${logoVersion(logoKey)}`);
      expect((await get('/public/pages/logo/' + logoVersion(logoKey))).status).toBe(200);
      expect((await send('DELETE', '/api/website/logo', { revision: await revision() })).status).toBe(200);
      expect((await uploads.get(gymA)!.head(logoKey))?.deletedAt).toBeTruthy();
    } finally {
      // Every later case reads the shared gym's whole settings, so the bad color mustn't outlive a failure here.
      await service.update(system, { ...editable(await service.settings(gymA)), primaryColor: original.primaryColor });
    }
  });

  it('answers a stored logo or photo that is over the size cap with 404', async () => {
    const big = Buffer.concat([png, Buffer.alloc(2_000_001 - png.length)]);
    const logoKey = `${gymA}/website/logo/${uuidv7()}`, photoKey = `${gymA}/website/photos/${uuidv7()}`, photoId = uuidv7();
    await store().put(logoKey, big, 'image/png'); await store().put(photoKey, big, 'image/png');
    const content = createModuleSettings({ scope: db.forGym, clock });
    const original = await content.get(gymA, 'website');
    await content.save(system, 'website', original.revision, ({ value, branding }) => ({
      value: { ...(value as object), photos: [{ id: photoId, key: photoKey, contentType: 'image/png', alt: 'Too big' }] }, branding: { ...branding, logoKey } }));
    try {
      expect((await get('/public/pages/logo/' + logoVersion(logoKey))).status).toBe(404);
      expect((await get('/website/photos/' + photoId)).status).toBe(404);
      expect((await get('/api/website/photos/' + photoId, app(gymA, owner()))).status).toBe(404);
      // Just under the cap is served.
      const fine = `${gymA}/website/logo/${uuidv7()}`;
      await store().put(fine, big.subarray(0, 2_000_000), 'image/png');
      const current = await content.get(gymA, 'website');
      await content.save(system, 'website', current.revision, ({ value, branding }) => ({ value, branding: { ...branding, logoKey: fine } }));
      expect((await get('/public/pages/logo/' + logoVersion(fine))).status).toBe(200);
    } finally {
      const current = await content.get(gymA, 'website');
      await content.save(system, 'website', current.revision, ({ value, branding }) => ({ value: { ...(value as object), photos: [] }, branding: { ...branding, logoKey: null } }));
    }
  });

  it('logs a storage failure after a committed save and reports the save, for the logo and for photos', async () => {
    const lines = capture();
    expect((await uploadLogo()()).status).toBe(200);
    const failing = vi.spyOn(store(), 'markDeleted').mockRejectedValue(new Error('storage unavailable'));
    // Replacing the logo releases the old file, which fails after the save committed.
    const replaced = await uploadLogo(jpeg, 'image/jpeg')();
    expect(replaced.status).toBe(200);
    const body = (await replaced.json() as { data: { revision: number; logo: boolean } }).data;
    expect(body.logo).toBe(true); expect(body.revision).toBe(await revision());
    expect(failing).toHaveBeenCalledTimes(1);
    // The revision it reported is current: the next save is not a conflict.
    expect((await send('PUT', '/api/website', { ...editable(await service.settings(gymA)), tagline: 'After the failure' })).status).toBe(200);
    // Removing a photo from the list does the same.
    expect((await send('POST', '/api/website/photos', { revision: await revision(), contentType: 'image/jpeg', base64: jpeg.toString('base64'), alt: 'Short lived' })).status).toBe(200);
    const removed = await send('PUT', '/api/website', { ...editable(await service.settings(gymA)), photos: [] });
    expect(removed.status).toBe(200);
    expect((await service.settings(gymA)).photos).toEqual([]);
    expect(failing).toHaveBeenCalledTimes(2);
    // Removing the logo too.
    expect((await send('DELETE', '/api/website/logo', { revision: await revision() })).status).toBe(200);
    expect(failing).toHaveBeenCalledTimes(3);
    const logged = lines.filter((line) => line.includes('"event":"website.release_failed"'));
    expect(logged).toHaveLength(3);
    for (const line of logged) { expect(line).toContain(`"gymId":"${gymA}"`); expect(line).not.toContain('storage unavailable'); }
    failing.mockRestore();
    expect((await service.settings(gymA)).logo).toBe(false);
  });

  it('reads the gym once for a page view', async () => {
    const reads = { count: 0 };
    const counting: typeof db.forGym = (gymId, run) => db.forGym(gymId, (tx) => run(new Proxy(tx, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== 'select') return typeof value === 'function' ? value.bind(target) : value;
        return (...args: unknown[]) => {
          const builder = value.apply(target, args);
          return new Proxy(builder, { get(inner, name) {
            const member = Reflect.get(inner, name, inner);
            if (name === 'from') return (table: unknown) => { if ((table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')] === 'gyms') reads.count++; return member.call(inner, table); };
            return typeof member === 'function' ? member.bind(inner) : member;
          } });
        };
      } }) as typeof tx));
    const counted = createWebsiteService({ scope: counting, clock, uploadsFor });
    const site = await counted.site(gymA, ['programs', 'classes', 'sessions', 'plans', 'coaches']);
    expect(site.gym.name).toBe('North <Gym>'); expect(site.plans.length).toBeGreaterThan(0);
    expect(reads.count).toBe(1);
  });

  it('serves theme.css as immutable only for the content hash it names, even after a restore lowers the revision', async () => {
    const themeUrl = async (target = app()) => (await (await get('/', target)).text()).match(/href="(\/website\/theme\.css\?v=([a-f0-9]{12}))"/)![1]!;
    const original = await themeUrl(), before = await service.settings(gymA);
    await service.update({ gymId: gymA, actor: { kind: 'system' } }, { ...editable(before), tagline: 'Unrelated save' });
    expect(await themeUrl()).toBe(original);
    // An independent persisted snapshot models a restored lower revision at the same hostname,
    // without reaching into the settings module's system table. Its next save repeats the cached revision.
    const restoredGym = uuidv7();
    await factory('gyms', restoredGym, { websiteEnabled: true, revision: before.revision - 1 });
    expect(await revision(restoredGym)).toBeLessThan(before.revision);
    await service.update({ gymId: restoredGym, actor: { kind: 'system' } }, { ...editable(await service.settings(restoredGym)),
      primaryColor: before.primaryColor === '#123456' ? '#654321' : '#123456', accentColor: before.accentColor });
    expect(await revision(restoredGym)).toBe(before.revision);
    const restored = app(restoredGym), url = await themeUrl(restored), current = url.split('v=')[1]!;
    expect(url).not.toBe(original);
    const matching = await get('/website/theme.css?v=' + current, restored);
    expect(matching.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(matching.headers.get('content-type')).toContain('text/css');
    const page = await (await get('/', restored)).text();
    expect(page).toContain(`href="/website/theme.css?v=${current}"`);
    for (const path of ['/website/theme.css', original, '/website/theme.css?v=wrong', '/website/theme.css?v=' + await revision(), '/website/theme.css?v=']) {
      expect((await get(path, restored)).headers.get('cache-control'), path).toBe('no-cache');
    }
    // Another gym never serves this gym's colors or treats its version as immutable.
    const foreign = await get(url, app(gymB));
    expect(foreign.headers.get('cache-control')).toBe('no-cache');
    expect(await foreign.text()).not.toBe(await matching.text());
    expect(await themeUrl(app(gymB))).not.toBe(url);
  });

  describe('the schedule', () => {
    // Wall times in the gym's zone, through the shared time helper, so the tests don't depend on the zone data's rules.
    const zone = 'America/Vancouver';
    const local = (date: string, time: string) => zonedInstant(date, time, zone, { gap: 'shift' })!;
    const at = (date: string, time: string, minutes = 60) => {
      const startsAt = local(date, time);
      return { startsAt, endsAt: new Date(startsAt.getTime() + minutes * 60_000) };
    };
    beforeAll(async () => {
      // The week of the test clock (Tuesday 2026-11-03) runs Monday 2 to Sunday 8 November.
      const template = await factory('classTemplates', gymA, { name: 'Evening kids', weekday: 4, localStartTime: '18:00', durationMinutes: 60 });
      const cancelled = at('2026-11-05', '18:00');
      await factory('classSessions', gymA, { name: 'Evening kids', templateId: template.id, status: 'cancelled', occurrenceStartsAt: cancelled.startsAt, ...cancelled });
      await factory('classSessions', gymA, { name: 'Guest seminar', templateId: null, occurrenceStartsAt: null, coachId: ids.coach, ...at('2026-11-07', '10:00', 120) });
      await factory('classSessions', gymA, { name: 'Moved basics', templateId: template.id, occurrenceStartsAt: local('2026-11-04', '18:00'), ...at('2026-11-04', '19:30') });
      const regular = await factory('classTemplates', gymA, { name: 'Wednesday basics', weekday: 3, localStartTime: '09:30', durationMinutes: 60 });
      const onTime = at('2026-11-04', '09:30');
      await factory('classSessions', gymA, { name: 'Regular session', templateId: regular.id, occurrenceStartsAt: onTime.startsAt, ...onTime });
      // Left by a deleted template: detached, but still at its occurrence.
      const detached = at('2026-11-06', '07:00');
      await factory('classSessions', gymA, { name: 'Detached class', templateId: null, occurrenceStartsAt: detached.startsAt, ...detached });
      // The template moved to 12:00 after this week's session was generated at 11:00, which it keeps.
      const edited = await factory('classTemplates', gymA, { name: 'Lunch class', weekday: 5, localStartTime: '12:00', durationMinutes: 60 });
      const kept = at('2026-11-06', '11:00');
      await factory('classSessions', gymA, { name: 'Kept at old time', templateId: edited.id, occurrenceStartsAt: kept.startsAt, ...kept });
      // This Sunday's occurrence, moved into next week.
      const sunday = await factory('classTemplates', gymA, { name: 'Sunday drills', weekday: 0, localStartTime: '17:00', durationMinutes: 60 });
      await factory('classSessions', gymA, { name: 'Moved to Monday', templateId: sunday.id, occurrenceStartsAt: local('2026-11-08', '17:00'), ...at('2026-11-09', '17:00') });
      const nextWeek = at('2026-11-10', '18:00');
      await factory('classSessions', gymA, { name: 'Next week cancelled', templateId: template.id, status: 'cancelled', occurrenceStartsAt: nextWeek.startsAt, ...nextWeek });
      await factory('classSessions', gymA, { name: 'Last week one-off', templateId: null, occurrenceStartsAt: null, ...at('2026-11-01', '10:00') });
      await factory('classSessions', gymA, { name: 'Hidden coach cancelled', templateId: null, status: 'cancelled', coachId: ids.hidden, ...at('2026-11-08', '09:00') });
      await factory('classSessions', gymB, { name: 'Other gym cancelled', status: 'cancelled', startsAt: new Date('2026-11-06T12:00:00Z'), endsAt: new Date('2026-11-06T13:00:00Z') });
    });

    it("lists this week's cancelled, one-off and moved sessions by local date, and nothing that runs as scheduled", async () => {
      const response = await get('/schedule'), body = await response.text();
      expect(response.status).toBe(200);
      expect(body).toContain('Changes this week');
      const week = body.slice(body.indexOf('Changes this week'));
      expect(week).toContain('Thursday, Nov 5');
      // Only the cancelled name is struck through, not its badge.
      expect(week).toMatch(/<span class="line-through">Evening kids<\/span><span[^>]*>Cancelled<\/span>/);
      expect(week).toContain('Saturday, Nov 7');
      expect(week).toMatch(/Guest seminar<span[^>]*>One-off<\/span>/);
      expect(week).toContain('10:00 AM–12:00 PM'); expect(week).toContain('With Coach Public');
      expect(week).toMatch(/Moved basics<span[^>]*>Moved<\/span>/);
      expect(week).toContain('7:30 PM–8:30 PM');
      expect(week).toContain('Hidden coach cancelled'); expect(week).not.toContain('Coach Hidden');
      expect(week.indexOf('Wednesday, Nov 4')).toBeLessThan(week.indexOf('Thursday, Nov 5'));
      expect(week.indexOf('Thursday, Nov 5')).toBeLessThan(week.indexOf('Saturday, Nov 7'));
      // Measured against the timetable as it is now: a detached session, one kept at a template's old time, and this
      // week's occurrence moved into the next.
      expect(week).toMatch(/Detached class<span[^>]*>One-off<\/span>/);
      expect(week).toMatch(/Kept at old time<span[^>]*>Moved<\/span>/); expect(week).toContain('11:00 AM–12:00 PM');
      expect(week).toMatch(/Moved to Monday<span[^>]*>Moved<\/span>/); expect(week).toContain('Monday, Nov 9');
      for (const hidden of ['Regular session', 'Next week cancelled', 'Last week one-off', 'Other gym cancelled']) expect(body, hidden).not.toContain(hidden);
      // The weekly timetable stays.
      expect(body).toContain('Morning basics'); expect(body).toContain('Sunday open mat');
      // Other pages don't list sessions, and another gym's host shows only its own.
      expect(await (await get('/programs')).text()).not.toContain('Guest seminar');
      const other = await (await get('/schedule', app(gymB))).text();
      expect(other).toContain('Other gym cancelled'); expect(other).not.toContain('Guest seminar'); expect(other).not.toContain('Evening kids');
    });

    it('shows no section when the week runs as scheduled, and follows the week as the clock moves', async () => {
      const onlyRegular = new TestClock('2026-11-17T12:00:00Z');
      const week = createWebsiteService({ scope: db.forGym, clock: onlyRegular, uploadsFor });
      expect((await week.site(gymA, ['sessions'])).sessions).toEqual([]);
      // Sunday night, local time, is still the week of 2 to 8 November; an hour into Monday starts the next one.
      const later = createWebsiteService({ scope: db.forGym, clock: new TestClock(local('2026-11-08', '23:30')), uploadsFor });
      expect((await later.site(gymA, ['sessions'])).sessions.map((session) => session.name)).toContain('Guest seminar');
      const next = createWebsiteService({ scope: db.forGym, clock: new TestClock(local('2026-11-09', '01:00')), uploadsFor });
      expect((await next.site(gymA, ['sessions'])).sessions.map((session) => session.name)).toEqual(['Moved to Monday', 'Next week cancelled']);
    });
  });
});
