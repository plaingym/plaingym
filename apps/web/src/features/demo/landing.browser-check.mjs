// SPDX-License-Identifier: AGPL-3.0-only
// Optional layout check of a sandbox's start page, the floating demo controls and the demo menu, in English and Brazilian Portuguese: install the pinned e2e tooling first
// (`pnpm --dir e2e install --frozen-lockfile`). No production services are started; discovery is a fixture.
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const e2e = path => new URL('e2e/node_modules/' + path, 'file:///' + root.replaceAll('\\', '/')).href;
const { chromium, expect } = await import(e2e('@playwright/test/index.mjs'));
const { default: AxeBuilder } = await import(e2e('@axe-core/playwright/dist/index.mjs'));
const output = resolve(root, 'coverage/demo/browser'), work = resolve(root, 'apps/web/coverage/demo');
await mkdir(output, { recursive: true }); await mkdir(work, { recursive: true });
const modulePath = path => '/@fs/' + resolve(root, path).replaceAll('\\', '/');
await writeFile(resolve(work, 'fixture.tsx'), `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ShellServicesContext } from '${modulePath('apps/web/src/app/context.tsx')}';
import { createShellServices } from '${modulePath('apps/web/src/app/services.ts')}';
import { loadLanguage } from '${modulePath('apps/web/src/lib/i18n.ts')}';
import '${modulePath('apps/web/src/app/styles.css')}';
await loadLanguage(new URL(location.href).searchParams.get('lang') ?? 'en');
const { DemoShell } = await import('${modulePath('apps/web/src/features/demo/notice.tsx')}');
const { DemoPage } = await import('${modulePath('apps/web/src/features/demo/landing.tsx')}');
const services = createShellServices(async () => ({
  gym: { id: '019a0000-0000-7000-8000-0000000000ac', name: 'Demo gym', timezone: 'UTC', currency: 'USD', enabledModules: [] },
  session: null, login: { password: false, magicLink: true },
}));
createRoot(document.getElementById('root')).render(<QueryClientProvider client={new QueryClient()}>
  <ShellServicesContext.Provider value={services}><DemoShell><DemoPage /></DemoShell></ShellServicesContext.Provider>
</QueryClientProvider>);
`);
// The banner reads only the current path from the router.
const router = { name: 'demo-router-fixture', enforce: 'pre', resolveId: id => id === '@tanstack/react-router' ? '\0demo-router' : undefined,
  load: id => id === '\0demo-router' ? 'export const useRouterState = ({ select }) => select({ location: { pathname: location.pathname.replace(/^\\/fixture/, "") || "/" } });' : undefined };
const server = await createServer({ configFile: false, appType: 'custom', root: resolve(root, 'apps/web'), plugins: [router, react(), tailwindcss()],
  server: { host: '127.0.0.1', port: 0, fs: { allow: [root] } }, resolve: { dedupe: ['react', 'react-dom', '@tanstack/react-query'] } });
// Installed before the modules load, since the app's JSON transport binds fetch at import.
const discovery = "const expiresAt = new Date(Date.now() + 86400000).toISOString(); const members = [{ id: '019a0000-0000-7000-8000-0000000000aa', name: 'Riley Visitor-Longername' }, { id: '019a0000-0000-7000-8000-0000000000ab', name: 'Sam Joiner' }]; "
  // A copy of a gym with ranks offers two other gym types, one still starting; with ?ranks=false the gym has none.
  + "const ranks = new URL(location.href).searchParams.get('ranks') !== 'false'; const flavours = { flavour: 'bjj', ranks, flavours: [{ id: 'bjj', showcase: null }, "
  + "{ id: 'judo', showcase: 'https://showcase-judo.demo.example.test/demo#kioskToken=judo' }, { id: 'muay-thai', showcase: null }] }; "
  + "window.fetch = async (input) => { const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname; "
  + "return path === '/api/demo' ? Response.json({ data: { mode: 'sandbox', expiresAt, join: new URL(location.href).searchParams.get('join') !== 'false' } }) : path === '/api/demo/menu' ? Response.json({ data: { members, website: true, privates: false } }) "
  + ": path === '/api/demo/flavours' ? Response.json({ data: flavours }) : Response.json({}, { status: 404 }); };";
server.middlewares.use('/fixture', async (req, res) => {
  const html = '<!doctype html><html lang="en" class="theme-system"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Demo start page</title><script>' + discovery + '</script></head><body class="bg-background font-sans text-foreground"><div id="root"></div><script type="module" src="' + modulePath('apps/web/coverage/demo/fixture.tsx') + '"></script></body></html>';
  res.setHeader('Content-Type', 'text/html'); res.end(await server.transformIndexHtml(req.url ?? '/', html));
});
let browser;
const timer = setTimeout(() => { console.error('Demo browser check timed out'); process.exit(1); }, 240_000);
try {
  await server.listen();
  const address = server.httpServer.address();
  browser = await chromium.launch({ channel: process.env.E2E_BROWSER_CHANNEL ?? 'msedge', headless: true });
  const errors = [], results = [];
  // English in both themes; Brazilian Portuguese in the light theme. The gym without online joining also has no ranks.
  const runs = [];
  for (const lang of ['en', 'pt-BR']) for (const join of [true, false]) for (const width of [360, 1280]) for (const path of ['/demo', '/admin'])
    for (const theme of lang === 'en' ? ['light', 'dark'] : ['light']) runs.push({ lang, join, width, path, theme });
  for (const { lang, join, width, path, theme } of runs) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme, reducedMotion: 'reduce' });
    const page = await context.newPage(); page.setDefaultTimeout(12_000);
    page.on('pageerror', error => errors.push(error.message)); page.on('console', message => { if (process.env.DEBUG_CHECK) console.log('console:', message.text()); });
    await page.goto('http://127.0.0.1:' + address.port + '/fixture' + path + '?join=' + join + '&ranks=' + join + '&lang=' + lang);
    const name = lang + path.replace('/', '-') + '-' + width + '-' + theme + '-join-' + join;
    const text = lang === 'en'
      ? { switcher: 'Switch gym type', judo: /Judo club/, starting: 'Muay Thai gym: still starting, try again in a minute', ranks: 'Ranks and promotions',
        packs: 'Class packs and attendance', controls: 'Demo controls', menu: 'Demo menu', website: 'Gym website' }
      : { switcher: 'Trocar o tipo de academia', judo: /Clube de judô/, starting: 'Academia de muay thai: ainda iniciando, tente de novo em um minuto',
        ranks: 'Graduações e promoções', packs: 'Pacotes de aulas e frequência', controls: 'Controles da demonstração', menu: 'Menu da demonstração', website: 'Site da academia' };
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    // Another gym type: a ready one links to its own shared demo, a starting one says so; the step after the roles follows the ranks.
    const switcher = page.getByRole('region', { name: text.switcher });
    await expect(switcher.getByRole('link', { name: text.judo })).toHaveAttribute('href',
      'https://showcase-judo.demo.example.test/demo' + (lang === 'en' ? '' : '?lang=' + lang) + '#kioskToken=judo');
    await expect(switcher.getByText(text.starting)).toBeVisible();
    await expect(page.getByRole('heading', { name: text.ranks })).toHaveCount(join ? 1 : 0);
    await expect(page.getByRole('heading', { name: text.packs })).toHaveCount(join ? 0 : 1);
    await expect(page.locator('body')).toHaveCSS('background-color', theme === 'dark' ? 'rgb(12, 21, 20)' : 'rgb(255, 255, 255)');
    expect(await page.locator('main [data-demo-deletion]').evaluate(element => element === element.parentElement.lastElementChild)).toBe(true);
    await expect(page.getByText('4242 4242 4242 4242')).toHaveCount(join ? 1 : 0);
    if (lang === 'en') {
      await expect(page.getByRole('heading', { level: 1, name: 'Your demo gym' })).toBeVisible();
      await expect(page.locator('main [data-demo-deletion]')).toContainText('Using it moves that time later');
      await expect(page.getByRole('link', { name: 'Open the join page' })).toHaveCount(join ? 1 : 0);
      await expect(page.getByText(/QR code and paid invoices/)).toHaveCount(1);
      if (!join) await expect(page.getByText("Joining online isn't available in this demo gym right now.")).toBeVisible();
      await expect(page.getByRole('button', { name: 'Sign in as Riley Visitor-Longername' })).toBeVisible();
    }
    // The demo controls float in the bottom-right corner: one slim pill, about 44 px, with no hints.
    const bar = page.getByRole('complementary', { name: text.controls });
    const pill = await bar.boundingBox(), screen = page.viewportSize();
    expect(pill.height).toBeLessThanOrEqual(56);
    expect([Math.round(screen.width - pill.x - pill.width), Math.round(screen.height - pill.y - pill.height)]).toEqual([16, 16]);
    await expect(bar.getByText(/Marcus Rivera/)).toHaveCount(0);
    expect(await page.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth)).toBe(true);
    const small = await page.locator('a, button').evaluateAll(elements => elements.filter(element => {
      const bounds = element.getBoundingClientRect(); return bounds.width > 0 && (bounds.height < 44 || bounds.width < 44);
    }).map(element => element.outerHTML));
    expect(small).toEqual([]);
    const accessibility = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect(accessibility.violations).toEqual([]);
    await page.screenshot({ path: resolve(output, 'start-' + name + '.png'), fullPage: true });
    // The menu: a bottom sheet on a phone, a side panel on wider screens, with the other gym types too.
    await bar.getByRole('button', { name: text.menu }).click();
    const menu = page.getByRole('dialog', { name: text.menu });
    await expect(menu.getByRole('link', { name: text.website })).toBeVisible();
    await expect(menu.getByRole('region', { name: text.switcher }).getByRole('link', { name: text.judo })).toBeVisible();
    const sheet = await menu.boundingBox(), viewport = page.viewportSize();
    if (width < 640) expect([Math.round(sheet.y + sheet.height), Math.round(sheet.width)]).toEqual([viewport.height, viewport.width]);
    else expect([Math.round(sheet.x + sheet.width), Math.round(sheet.height)]).toEqual([viewport.width, viewport.height]);
    const menuSmall = await menu.locator('a, button').evaluateAll(elements => elements.filter(element => {
      const bounds = element.getBoundingClientRect(); return bounds.width > 0 && (bounds.height < 44 || bounds.width < 44);
    }).map(element => element.outerHTML));
    expect(menuSmall).toEqual([]);
    expect((await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations).toEqual([]);
    await page.screenshot({ path: resolve(output, 'menu-' + name + '.png') });
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    results.push({ lang, join, ranks: join, width, path, theme, overflow: false, minimumTarget: 44, axeViolations: 0, bar: 'floating', menu: width < 640 ? 'bottom sheet' : 'side panel' });
    await context.close();
  }
  expect(errors).toEqual([]); await writeFile(resolve(output, 'results.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results));
} finally { clearTimeout(timer); await browser?.close(); await server.close(); }
