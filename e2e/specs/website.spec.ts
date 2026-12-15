// SPDX-License-Identifier: AGPL-3.0-only
import type { Page } from '@playwright/test';
import { test, expect, demoClient, type Client, type Sandbox } from '../support.js';
import { accessibleThemes as accessibleLayout, horizontalOverflow } from '../responsive.js';

// The public website in a seeded sandbox: every page under the enforced policy (the automatic CSP guard fails the test
// on any violation), at phone and desktop widths, and the switch that takes it away again.
const pages = ['/', '/programs', '/schedule', '/plans', '/coaches', '/contact'];
const phone = { width: 360, height: 740 }, desktop = { width: 1280, height: 800 };
interface Website { revision: number; tagline: string | null; about: string | null; phone: string | null; email: string | null;
  accentColor: string | null; primaryColor: string | null; logo: boolean; photos: { id: string; alt: string }[] }

async function setWebsite(owner: Client, on: boolean) {
  const settings = (await owner.json<{ data: { revision: number; websiteEnabled: boolean } }>('/api/settings')).data;
  if (settings.websiteEnabled !== on) await owner.json('/api/settings', 'PATCH', { revision: settings.revision, websiteEnabled: on });
}
async function customize(owner: Client) {
  // The seed uses trusted uploads; visitors can edit the text and photo order but cannot upload files.
  const current = (await owner.json<{ data: Website }>('/api/website')).data;
  await owner.json('/api/website', 'PUT', { revision: current.revision, photos: current.photos, primaryColor: current.primaryColor, tagline: 'Classes for every level, seven days a week',
    about: 'A friendly academy for beginners and competitors alike.\nYour first class is on us.', phone: '+1 555 0100',
    email: 'hello@example.test', accentColor: '#1f2937' });
}
async function open(page: Page, sandbox: Sandbox, path: string) {
  const response = await page.goto(sandbox.origin + path);
  expect(response?.status(), path).toBe(200);
  expect(response?.headers()['content-security-policy'], path).toMatch(/script-src 'nonce-[^']+'/);
  await expect(page.locator('h1').first(), path).toBeVisible();
}

test('the website pages load under their own policy and fit a 360 px phone and a desktop', async ({ page, sandboxes }, info) => {
  test.setTimeout(180_000);
  const sandbox = sandboxes[1]!, owner = await demoClient(sandbox, 'owner');
  // Shards can run this after other specs add unbroken program names. Cover that data on a single stack too.
  await owner.json('/api/programs', 'POST', { name: 'Websiteprogram'.padEnd(56, 'x'), rankSystemId: null, active: true });
  await setWebsite(owner, false);
  try {
    const seeded = (await owner.json<{ data: Website }>('/api/website')).data;
    expect(seeded.logo).toBe(true); expect(seeded.photos.length).toBeGreaterThan(0);
    await customize(owner);
    await owner.browser(page.context());
    for (const size of [phone, desktop]) {
      await page.setViewportSize(size);
      await page.goto(sandbox.origin + '/admin/settings');
      const section = page.locator('section[id="settingsSections.website"]');
      await expect(section.getByText(/Your website is off/)).toBeVisible();
      await expect(section.getByRole('link', { name: 'View the website' })).toHaveCount(0);
      const preview = section.locator('img[src^="/api/website/photos/"]').first();
      await expect(preview).toBeVisible();
      await expect.poll(() => preview.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
      await expect(page.getByLabel('Logo storage key')).toHaveCount(0);
      await section.getByLabel('Tagline', { exact: true }).fill('Classes for every level, seven days a week');
      await section.getByRole('button', { name: 'Save website', exact: true }).click();
      await expect(section.getByText('Website saved.', { exact: true })).toBeVisible();
      expect(await horizontalOverflow(page)).toBeUndefined();
      const path = info.outputPath('website-preparation-' + size.width + '.png');
      await page.screenshot({ path, fullPage: true });
      await info.attach('website-preparation-' + size.width, { path, contentType: 'image/png' });
    }
    const privateRoot = await owner.request('/');
    expect(privateRoot.status).toBe(302); expect(privateRoot.location).toBe('/portal');
    expect((await owner.request('/website/photos/' + seeded.photos[0]!.id)).status).toBe(404);
    await setWebsite(owner, true);
    for (const size of [phone, desktop]) {
      await page.setViewportSize(size);
      for (const path of pages) {
        await open(page, sandbox, path);
        await accessibleLayout(page, info, `website${path === '/' ? '-home' : path.replace('/', '-')}-${size.width}`);
        if (path === '/') await page.screenshot({ path: info.outputPath('website-home-' + size.width + '.png'), fullPage: true });
        if (path === '/') {
          for (const image of await page.locator('img').all()) {
            await expect(image).toBeVisible();
            expect(await image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
          }
        }
        const footerBottom = await page.locator('footer').evaluate(element => element.getBoundingClientRect().bottom + window.scrollY);
        expect(footerBottom).toBeGreaterThanOrEqual(size.height);
        if (path === '/contact') await info.attach('website-footer-' + size.width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
      }
    }
    // Structured data for search engines, in a block that runs nothing.
    await open(page, sandbox, '/');
    const data = JSON.parse(await page.locator('script[type="application/ld+json"]').textContent() ?? '{}') as Record<string, unknown>;
    expect(data).toMatchObject({ '@context': 'https://schema.org', '@type': 'LocalBusiness', url: sandbox.origin + '/' });
    await expect(page.getByText('Classes for every level, seven days a week')).toBeVisible();
    // On a phone the navigation is a menu that needs no script.
    await page.setViewportSize(phone);
    await page.getByText('Menu', { exact: true }).click();
    await page.getByRole('navigation', { name: 'Website' }).getByRole('link', { name: 'Schedule' }).last().click();
    await page.waitForURL(sandbox.origin + '/schedule');
    await expect(page.getByRole('heading', { level: 1, name: 'Schedule' })).toBeVisible();
    // The calls to action reach the core public pages, which keep their own policy.
    await page.getByRole('link', { name: 'Try a class' }).first().click();
    await page.waitForURL(sandbox.origin + '/trial');
    for (const path of ['/sitemap.xml', '/robots.txt']) expect((await owner.request(path)).status, path).toBe(200);
  } finally { await setWebsite(owner, false); }
});

interface DesignState { draft: { revision: number; pages: { slug: string }[] } | null; published: { id: string } | null }

test('the design\'s own page fits a 360 px phone and a desktop, in the draft preview and once published', async ({ page, sandboxes }, info) => {
  test.setTimeout(180_000);
  const sandbox = sandboxes[1]!, owner = await demoClient(sandbox, 'owner'), slug = 'first-class';
  const design = async () => (await owner.json<{ data: DesignState }>('/api/website/design')).data;
  let state = await design();
  // The demo seeds the page in its sample draft; a stack this already ran on gets a plain one, saved like any page.
  if (!state.draft?.pages.some((extra) => extra.slug === slug))
    state = (await owner.json<{ data: DesignState }>('/api/website/design/pages', 'PUT', { revision: state.draft?.revision ?? null, slug,
      title: 'Your first class', html: '<h2>New to {{gym.name}}?</h2><p>Come as you are.</p>{{schedule}}{{plans}}' })).data;
  await owner.browser(page.context());
  // The preview's addresses are staff-only and work either way; the published page below needs the website on.
  await setWebsite(owner, true);
  try {
    for (const size of [phone, desktop]) {
      await page.setViewportSize(size);
      const preview = await page.goto(sandbox.origin + '/api/website/design/preview?p=' + slug);
      expect(preview?.status()).toBe(200);
      await expect(page.getByRole('heading', { level: 1, name: 'Your first class' })).toBeVisible();
      await accessibleLayout(page, info, `website-page-preview-${size.width}`);
    }
    // A draft's page isn't public until the design is published.
    expect((await owner.request('/p/' + slug)).status).toBe(404);
    state = (await owner.json<{ data: DesignState }>('/api/website/design/publish', 'POST', { revision: state.draft!.revision })).data;
    for (const size of [phone, desktop]) {
      await page.setViewportSize(size);
      await open(page, sandbox, '/p/' + slug);
      await expect(page.getByRole('heading', { level: 1, name: 'Your first class' })).toBeVisible();
      await expect(page.locator('.pg-block-schedule')).toBeVisible();
      for (const image of await page.locator('main img').all())
        expect(await image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
      await accessibleLayout(page, info, `website-page-${size.width}`);
    }
    // On a desktop the header's navigation lists the page after the built-in ones (the phone menu's copy is hidden).
    await open(page, sandbox, '/');
    await page.getByRole('navigation', { name: 'Website' }).first().getByRole('link', { name: 'Your first class' }).click();
    await page.waitForURL(sandbox.origin + '/p/' + slug);
    await owner.json('/api/website/design/reset', 'POST', { publishedId: state.published!.id });
    expect((await owner.request('/p/' + slug)).status).toBe(404);
  } finally { await setWebsite(owner, false); }
});

test('with the website off, / goes to the portal, its pages are gone and the core pages stay', async ({ page, sandboxes }) => {
  const sandbox = sandboxes[1]!, owner = await demoClient(sandbox, 'owner');
  await setWebsite(owner, false);
  const root = await owner.request('/');
  expect(root.status).toBe(302); expect(root.location).toBe('/portal');
  await page.goto(sandbox.origin + '/');
  // The portal sends a visitor without a session on to sign in.
  await page.waitForURL((url) => /^\/(?:portal|login)(?:\/|$)/.test(url.pathname));
  for (const path of pages.slice(1)) expect((await owner.request(path)).status, path).toBe(404);
  expect((await owner.request('/api/website')).status).toBe(200);
  const trial = await page.goto(sandbox.origin + '/trial');
  expect(trial?.status()).toBe(200);
});
