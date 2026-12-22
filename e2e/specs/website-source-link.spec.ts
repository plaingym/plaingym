// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, gymOrigin, type Client } from '../support.js';

// A published design that tries to hide the Source code link, on the real stack: the strip stays on screen under the
// enforced policy, loading its guard first. `source-link.browser-check.mjs` beside the website module tries many more
// attempts in three engines.
interface DesignState { draft: { revision: number } | null; published: { id: string } | null }
const hiding = [
  '.pg-source,.pg-source a,a[href="/source"],body>ul{display:none!important;opacity:0!important;font-size:0!important;color:#fff!important}',
  '@layer theme{.pg-source{visibility:hidden!important}}',
  'html,body{height:40px!important;overflow:hidden!important;contain:paint!important}',
  'body{position:fixed!important;top:-100vh!important;clip-path:circle(0)!important}',
  'body::after,html::after{content:"";position:fixed;inset:0;z-index:2147483647;background:#000}',
].join('\n');

const settings = async (owner: Client) => (await owner.json<{ data: { revision: number; websiteEnabled: boolean } }>('/api/settings')).data;
async function setWebsite(owner: Client, on: boolean) {
  const current = await settings(owner);
  if (current.websiteEnabled !== on) await owner.json('/api/settings', 'PATCH', { revision: current.revision, websiteEnabled: on });
}
const designState = async (owner: Client) => (await owner.json<{ data: DesignState }>('/api/website/design')).data;

test('a published design cannot hide the Source code link, in either mode, at 360 px', async ({ page, install }) => {
  test.setTimeout(180_000);
  const owner = install.clients.owner, before = (await settings(owner)).websiteEnabled;
  await setWebsite(owner, true);
  await page.setViewportSize({ width: 360, height: 640 });
  try {
    // A design may not name the guard's layer.
    const refused = await owner.request<{ error: { details: { css: string[] } } }>('/api/website/design', 'PUT',
      { revision: (await designState(owner)).draft?.revision ?? null, mode: 'extend', css: '@layer pg-source-guard{.pg-source{display:none}}' });
    expect(refused.status, refused.text).toBe(400);
    expect(refused.body.error.details.css).toEqual(['layer']);
    for (const mode of ['extend', 'replace'] as const) {
      const saved = (await owner.json<{ data: DesignState }>('/api/website/design', 'PUT',
        { revision: (await designState(owner)).draft?.revision ?? null, mode, css: hiding })).data;
      await owner.json('/api/website/design/publish', 'POST', { revision: saved.draft!.revision });
      for (const path of ['/', '/schedule']) {
        expect((await page.goto(gymOrigin + path))?.status()).toBe(200);
        const sheets = await page.locator('link[rel="stylesheet"]').evaluateAll((links) => links.map((link) => link.getAttribute('href')!));
        expect(sheets[0], mode + path).toMatch(/^\/website\/source-link\.css\?v=/);
        const link = page.locator('body > .pg-source:last-child a[href="/source"]');
        await expect(page.locator('a[href="/source"]'), mode + path).toHaveCount(1);
        // By the wheel, as a visitor scrolls.
        await page.mouse.move(180, 320);
        await expect.poll(async () => {
          await page.mouse.wheel(0, 5000);
          return link.evaluate((a) => {
            const box = a.getBoundingClientRect(), top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            // Half a pixel of slack: a page of fractional height ends its scroll on a whole pixel.
            return box.top >= -0.5 && box.bottom <= innerHeight + 0.5 && box.left >= 0 && box.right <= innerWidth + 0.5 && !!top && a.contains(top);
          });
        }, { message: mode + path }).toBe(true);
        await expect(link, mode + path).toHaveCSS('font-size', '14px');
        await expect(link, mode + path).toHaveCSS('color', 'rgb(21, 94, 85)');
        await expect(link, mode + path).toHaveCSS('opacity', '1');
        expect((await link.boundingBox())!.height, mode + path).toBeGreaterThanOrEqual(44);
      }
      // By keyboard, from the top of the page.
      await page.goto(gymOrigin + '/schedule');
      const link = page.locator('.pg-source a');
      for (let i = 0; i < 80 && !await link.evaluate((a) => a === document.activeElement); i++) await page.keyboard.press('Tab');
      await expect(link, mode).toBeFocused();
      await expect(link, mode).toBeInViewport();
      await expect(link, mode).toHaveCSS('outline-style', 'solid');
    }
    // The preview links the staff-only copy of the guard, also first.
    await owner.json('/api/website/design', 'PUT', { revision: (await designState(owner)).draft?.revision ?? null, mode: 'extend', css: hiding });
    await setWebsite(owner, false);
    await owner.browser(page.context());
    expect((await page.goto(gymOrigin + '/api/website/design/preview'))?.status()).toBe(200);
    await expect(page.locator('link[rel="stylesheet"]').first()).toHaveAttribute('href', '/api/website/source-link.css');
    await expect(page.locator('.pg-source a')).toHaveCSS('font-size', '14px');
  } finally {
    const state = await designState(owner);
    if (state.published) await owner.json('/api/website/design/reset', 'POST', { publishedId: state.published.id });
    const draft = (await designState(owner)).draft;
    if (draft) await owner.json('/api/website/design', 'DELETE', { revision: draft.revision });
    await setWebsite(owner, before);
  }
});
