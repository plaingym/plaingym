// SPDX-License-Identifier: AGPL-3.0-only
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { accessibleLayout } from '../responsive.js';
import { expect, test as base } from '../support.js';
import { multiGyms, type Context } from './support.js';

/** A long name with one word wider than a phone's screen, so it has to wrap inside the word. */
const longName = 'Associação Desportiva e Cultural ' + 'Extraordinariamente'.repeat(4) + ' de Artes Marciais e Condicionamento Físico';

interface Settings { name: string; language: string; region: string | null; currency: string; languageSwitcher: boolean; revision: number }
const settingsOf = async (gym: Context) => (await gym.owner.json<{ data: Settings }>('/api/settings')).data;
async function rename(gym: Context, name: string) {
  await gym.owner.json('/api/settings', 'PATCH', { name, revision: (await settingsOf(gym)).revision });
}
async function speak(gym: Context, { language, region, currency, languageSwitcher }: Omit<Settings, 'name' | 'revision'>) {
  await gym.owner.json('/api/settings/language', 'PATCH', { language, region, currency, languageSwitcher, revision: (await settingsOf(gym)).revision });
}
/** The supported CLI suspends and resumes a gym of the multi-gym install. */
async function gymsCommand(action: 'suspend' | 'resume', gym: Context) {
  await promisify(execFile)('docker', ['compose', '--project-name', process.env.E2E_COMPOSE_PROJECT!, '--file', 'compose.yaml',
    'exec', '-T', 'multi', 'gym-app', 'gyms', action, gym.gymId], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), windowsHide: true, timeout: 60_000 });
}

/** Alpha, resumed and given back its language and name in the teardown's own time, even after the test timed out. */
const test = base.extend<{ alpha: Context }>({
  alpha: async ({ browserName: _browserName }, use) => {
    const [alpha] = await multiGyms(), before = await settingsOf(alpha);
    try {
      await use(alpha);
    } finally {
      // Resuming an active gym changes nothing, and a suspended gym's API answers nothing until it is resumed.
      await gymsCommand('resume', alpha);
      try { await speak(alpha, before); } finally { await rename(alpha, before.name); }
    }
  },
});
test.describe.configure({ timeout: 180_000 });

test("alpha: a suspended gym's notice is in its language and fits a phone and a desktop with a long name", async ({ alpha, page }, info) => {
  await rename(alpha, longName);
  await speak(alpha, { ...await settingsOf(alpha), language: 'pt-BR' });
  await gymsCommand('suspend', alpha);
  for (const size of [{ width: 360, height: 740 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(size);
    const backgrounds = new Set<string>();
    for (const colorScheme of ['light', 'dark'] as const) {
      const at = `suspended notice at ${size.width} px, ${colorScheme}`;
      await page.emulateMedia({ colorScheme });
      const response = await page.goto(alpha.origin + '/admin');
      expect(response?.status(), at).toBe(503);
      await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
      await expect(page.getByRole('heading', { level: 1, name: longName + ' está indisponível no momento', exact: true })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Código-fonte', exact: true })).toBeVisible();
      // The page's one style is allowed by its hash: without it the notice would have no measure at all.
      await expect(page.locator('main')).toHaveCSS('max-width', '640px');
      backgrounds.add(await page.locator('html').evaluate((root) => getComputedStyle(root).backgroundColor));
      // No sideways scroll, targets of at least 44 px, and the accessibility audit (contrast included).
      await accessibleLayout(page, info, at);
      // Playwright hides the caret with a style element of its own, which this page's policy refuses.
      await info.attach(at, { body: await page.screenshot({ fullPage: true, caret: 'initial' }), contentType: 'image/png' });
    }
    expect(backgrounds.size, `the page's background follows the color scheme at ${size.width} px`).toBe(2);
  }
});
