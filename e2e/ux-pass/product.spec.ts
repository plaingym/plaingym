// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { test, expect, addDays, Client, demoClient, type Person, type Program, type Rank, type RecordId, type Sandbox } from '../support.js';
import { openContext, settle, themes } from './capture.js';
import { attributeValue, dateFieldTypes, readsUs } from './product-fields.js';
import { adminScreens } from './screens.js';
import type { Browser, Page } from '@playwright/test';

test.skip(process.env.DEMO_CAPTURE !== '1' || !!process.env.CI, 'Manual product screenshot capture only');
// Set by product.mjs: the demo flavour `--flavour` names, else empty.
const flavour = process.env.CAPTURE_FLAVOUR || undefined;
// Set by product.mjs: the languages to picture, every maintained pack or the one `--language` names.
const languages = (process.env.CAPTURE_LANGUAGES ?? '').split(',').filter(Boolean);
// The product page's sets are committed; a named flavour's sets stay in the git-ignored coverage folder.
const root = new URL(flavour ? `../coverage/product/${flavour}/` : '../../apps/server/src/demo/', import.meta.url);
const destination = flavour ? root : new URL('screenshots/', root);
// English is the page's own manifest; every other language's set is listed in the second one, by its tag.
const englishManifest = new URL('screenshots.json', root), localizedManifest = new URL('screenshots.localized.json', root);
const evidenceFile = flavour ? new URL('product-capture.json', root) : new URL('../coverage/product-capture.json', import.meta.url);
// Set by product.mjs, which also freezes the demo container's clock at it.
const fixedTime = new Date(process.env.CAPTURE_CLOCK_INSTANT ?? '');

type Manifest = Record<string, { width: number; height: number; light: string[]; dark: string[] }>;
type Owner = Awaited<ReturnType<typeof demoClient>>;

test('capture the seeded product screens in both themes and densities, in each language', async ({ browser, playwright, launchOptions, channel, headless, cspGuard, sandboxes }) => {
  expect(languages, 'the languages to picture').not.toHaveLength(0);
  await mkdir(destination, { recursive: true });
  const sandbox = sandboxes[0]!, owner = await demoClient(sandbox, 'owner'), student = await demoClient(sandbox, 'student');
  let keys = ['members', 'credentials', 'ranks', 'packs', 'schedule', 'privates', 'kiosk', 'displays', 'portal', 'billing', 'waivers', 'join', 'reports', 'languages', 'server'];
  if (flavour) {
    // The packs picture shows a second kind of gym, which a named flavour's demo doesn't run.
    keys = keys.filter(key => key !== 'packs');
    const seeded = (await owner.json<{ data: { flavour: string; ranks: boolean } }>('/api/demo/flavours')).data;
    expect(seeded.flavour).toBe(flavour);
    // A gym without ranks has no promotion screen to picture.
    if (!seeded.ranks) keys = keys.filter(key => key !== 'ranks');
  }
  const judo = keys.includes('packs') ? await demoClient(await judoClub(), 'owner') : undefined;
  const household = (await student.json<{ data: RecordId }>('/api/portal/household')).data;
  const signer = (await owner.json<{ data: RecordId }>('/api/members', 'POST',
    { householdId: household.id, firstName: 'Sam', lastName: 'Unsigned', dateOfBirth: '1990-01-01' })).data;
  const link = (await owner.json<{ data: { token: string } }>('/api/links', 'POST',
    { purpose: 'sign_waiver', householdId: household.id, memberId: signer.id,
      expiresAt: new Date(fixedTime.getTime() + 86_400_000).toISOString() })).data;
  const members = (await owner.json<{ data: Person[] }>('/api/members?limit=100')).data;
  const member = members.find(row => row.firstName === 'Marcus' && row.lastName === 'Rivera');
  expect(member).toBeDefined();
  // As it opens, the promotion list may show nobody ready.
  const promotion = keys.includes('ranks') ? await readyPromotion(owner) : undefined;
  const screens = adminScreens({ populated: true, owner });
  const sets = new Map<string, Manifest>();
  const evidence: { file: string; bytes: number }[] = [];
  // Convert Playwright's PNG bytes in a blank browser page; no image library, host font or external service.
  const encoderContext = await browser.newContext(), encoder = await encoderContext.newPage();
  const webp = async (png: Buffer) => Buffer.from(await encoder.evaluate(async (base64) => {
    const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/webp', quality: 0.82 });
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  }, png.toString('base64')));
  const started: Browser[] = [];
  try {
    for (const language of languages) {
      await useLanguage(owner, language);
      if (judo) await useLanguage(judo, language);
      // A browser words its own month and date fields in the language it was started in, which a page's locale doesn't
      // change, so every language gets a browser of its own.
      const speaker = await playwright.chromium.launch({ ...launchOptions, channel, headless,
        args: [...launchOptions.args ?? [], ...stableArgs, ...language === 'en' ? englishArgs : ['--lang=' + language]] });
      started.push(speaker);
      if (language === 'en') await checkUsDates(speaker);
      const manifest: Manifest = {};
      sets.set(language, manifest);
      // English file names carry no tag; another language's name it after the screen.
      const tag = language === 'en' ? '' : '-' + language.toLowerCase();
      for (const key of keys) {
        // The Health overview excludes variable host disk/version details below its first row.
        const viewport = ['portal', 'waivers', 'privates', 'languages'].includes(key) ? { width: 390, height: 844 } : key === 'kiosk' ? { width: 768, height: 900 }
          : { width: 1280, height: key === 'server' ? 490 : key === 'displays' ? 720 : 900 };
        // The English page's languages picture shows the next maintained language; another language's shows its own.
        const shown = key === 'languages' && language === 'en' ? otherLanguage() : language;
        const shot = manifest[key] = { ...viewport, light: [] as string[], dark: [] as string[] };
        const lightCaptures = new Map<number, { file: string; bytes: Buffer }>();
        for (const theme of themes) for (const density of [1, 2]) {
          const [context, page] = await openContext(speaker, { viewport, deviceScaleFactor: density, colorScheme: theme, timezoneId: 'UTC',
            locale: language === 'en' ? 'en-US' : language, reducedMotion: 'reduce' });
          cspGuard.watch(context);
          try {
            await page.clock.setFixedTime(fixedTime);
            if (key === 'portal') { await student.browser(context); await page.goto(sandbox.origin + '/portal/progress'); }
            else if (key === 'languages') { await student.browser(context); await page.goto(sandbox.origin + '/portal/schedule?lang=' + shown); }
            else if (key === 'privates') { await student.browser(context); await privateLesson(page, sandbox.origin, language); }
            else if (key === 'packs') { await judo!.browser(context); await page.goto(judo!.origin + '/admin/ranks'); }
            else if (key === 'waivers') { await page.goto(sandbox.origin + '/l/' + link.token); await expect(page.locator('canvas').first()).toBeVisible(); }
            else if (key === 'join') await page.goto(sandbox.origin + '/join');
            else if (key === 'kiosk') await kiosk(page, sandbox.origin, sandbox.kioskToken, language);
            // The leaderboard on its podium, with the seeded avatars: no address or code is pictured.
            else if (key === 'displays') await page.goto(sandbox.origin + '/api/demo/screens/leaderboard?style=podium');
            else {
              await owner.browser(context);
              // The plan catalog avoids sequence numbers assigned by concurrent invoice seed work.
              const name = key === 'billing' ? 'plans' : key === 'server' ? 'health' : key;
              // The credentials picture is the Credentials report, the reports screen's own tab.
              await page.goto(sandbox.origin + (key === 'members' ? '/admin/members/' + member!.id
                : key === 'credentials' ? '/admin/reports?report=credentials' : screens.find(screen => screen.name === name)!.path));
            }
            await expect(page.locator('main h1, #main-content h1').first()).toBeVisible();
            await page.waitForLoadState('networkidle');
            await settle(page);
            await expect(page.locator('html')).toHaveAttribute('lang', shown);
            await expect(page.locator('html')).toHaveCSS('color-scheme', theme === 'dark' ? 'dark' : 'light dark');
            if (key === 'displays') {
              // The board as a gym's screen shows it: the demo's own style switcher is left out of the picture.
              await expect(page.locator('[data-board="podium"] [data-avatar] img').first()).toBeVisible();
              await page.locator('[data-style-switcher]').evaluate(element => element.remove());
              // The board lays its rows out again for the room the switcher leaves, as after a resize.
              await page.evaluate(() => { dispatchEvent(new Event('resize')); });
            }
            if (key === 'portal' || key === 'reports') {
              // A heatmap under what fills the page's first screen: the student's year of attendance, below their ranks
              // and promotions, and the gym's busy hours, below the attendance report.
              const heatmap = page.locator('main section').filter({ has: page.getByRole('grid') });
              await expect(heatmap.getByRole('gridcell').first()).toBeVisible();
              await heatmap.evaluate(element => element.scrollIntoView({ block: 'start' }));
              await page.evaluate(() => scrollBy(0, -96));
              await settle(page);
            }
            if (key === 'credentials') {
              // The report's rows, from its first, rather than its filters: the lapsed and expiring come first.
              const table = page.locator('main table').first();
              await expect(table.locator('tbody tr').first()).toBeVisible();
              await table.evaluate(element => element.scrollIntoView({ block: 'start' }));
              await page.evaluate(() => scrollBy(0, -96));
              await settle(page);
            }
            if (key === 'ranks') {
              const text = (name: string) => message(language, 'ranks/ranks', name);
              await page.getByLabel(text('readyOnly'), { exact: true }).uncheck();
              const ready = page.getByRole('checkbox', { name: new RegExp(` — ${literal(text('eligible'))} `) }).first();
              // By role: each label wraps its list, so the label's text holds the options too.
              await page.getByRole('combobox', { name: text('program'), exact: true }).selectOption(promotion!.programId);
              await page.getByRole('combobox', { name: text('targetRank'), exact: true }).selectOption(promotion!.rankId);
              await expect(ready).toBeEnabled();
              await page.waitForLoadState('networkidle');
              await settle(page);
              await page.getByRole('heading', { name: text('ready'), exact: true }).evaluate(element => element.scrollIntoView({ block: 'start' }));
              await page.evaluate(() => scrollBy(0, -120));
              // The first ready member's whole row (name and progress) must sit above the demo bar, wherever it is in the list.
              // `clear` takes the bar to lie along the bottom of the viewport and looks at no other fixed overlay.
              const row = page.locator('li').filter({ has: ready }).first();
              const clear = () => row.evaluate(element => {
                const box = element.getBoundingClientRect(), bar = document.querySelector('[data-demo-control]')?.getBoundingClientRect();
                return box.top >= 0 && box.bottom <= innerHeight && (!bar || box.bottom <= bar.top - 8);
              });
              if (!await clear()) await row.evaluate(element => element.scrollIntoView({ block: 'center' }));
              await expect(row).toBeInViewport({ ratio: 1 });
              await expect.poll(clear, { message: `${language} ranks: the first ready row is wholly in view above the demo bar` }).toBe(true);
            }
            if (language === 'en') await expectUsDates(page, key);
            // Freeze client time before navigation; the container clock fixes the seed and server labels too.
            const bytes = await webp(await page.screenshot({ animations: 'disabled', caret: 'hide' }));
            expect(bytes.length, `${language} ${key} WebP budget`).toBeLessThan(200_000);
            const light = lightCaptures.get(density);
            if (theme === 'dark' && light?.bytes.equals(bytes)) {
              shot.dark.push(light.file);
              continue;
            }
            const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
            const file = `${key}${tag}-${theme}-${density}x-${hash}.webp`;
            await writeFile(new URL(file, destination), bytes);
            shot[theme].push(file);
            evidence.push({ file, bytes: bytes.length });
            if (theme === 'light') lightCaptures.set(density, { file, bytes });
          } finally { await context.close(); }
        }
      }
    }
    await writeManifests(sets);
    await writeFile(evidenceFile, JSON.stringify({ fixedTime, shots: evidence }, null, 2) + '\n');
    console.log(`Captured ${evidence.length} images (${languages.join(', ')}); ${evidence.reduce((sum, row) => sum + row.bytes, 0)} bytes, largest ${Math.max(...evidence.map(row => row.bytes))}`);
  } finally {
    for (const speaker of started) await speaker.close();
    await encoderContext.close();
  }
});

/**
 * Draws the same page the same way every time. Chromium otherwise repaints only what changed as a page loads, which
 * leaves edges smoothed a little differently by the order things arrived in, so pictures changed from run to run.
 */
const stableArgs = ['--disable-partial-raster'];

/**
 * The English pictures' browser. `--lang` alone isn't enough: on Windows, Chromium words the date fields of any English
 * tag by the workstation's regional format. With this Blink feature a field follows its own `lang`, which `usDateFields`
 * sets.
 */
const englishArgs = ['--lang=en-US', '--enable-blink-features=LangAttributeAwareFormControlUI'];

/**
 * Words the page's native date and time fields in the US form, whatever the workstation's regional settings, and returns
 * each field's type, value and the text it shows. The underscore in `en_US` matters: Windows doesn't take it for the
 * workstation's own language, so no regional format of that language replaces the US one.
 */
async function usDateFields(page: Page): Promise<{ type: string; value: string; shown: string }[]> {
  const fields = dateFieldTypes.map(type => `input[type="${type}"]`).join(', ');
  const rebuilt = await page.locator(fields).evaluateAll(inputs => (inputs as HTMLInputElement[]).map(input => {
    input.lang = 'en_US';
    // A field already drawn keeps its wording until it is built again; its value stays.
    const type = input.type;
    input.type = 'text';
    input.type = type;
    return { type, value: input.value };
  }));
  // A native field's text sits in the browser's own shadow tree, which only the debugging protocol reads.
  const session = await page.context().newCDPSession(page);
  try {
    const { root } = await session.send('DOM.getDocument', { depth: -1, pierce: true });
    type Node = typeof root;
    const children = (node: Node) => [...node.shadowRoots ?? [], ...node.children ?? []];
    const text = (node: Node): string => node.nodeName === '#text' ? node.nodeValue : children(node).map(text).join('');
    const found = (node: Node): { type: string; shown: string }[] => {
      if (node.nodeName !== 'INPUT') return children(node).flatMap(found);
      const type = attributeValue(node.attributes, 'type');
      return dateFieldTypes.includes(type) ? [{ type, shown: text(node) }] : [];
    };
    const read = found(root);
    // Both walks are in document order: as many fields read as were rebuilt, so each value meets its own text.
    expect(read.map(field => field.type), 'date and time fields read').toEqual(rebuilt.map(field => field.type));
    return rebuilt.map((field, index) => ({ ...field, shown: read[index]!.shown }));
  } finally { await session.detach(); }
}

/** Fails unless every date and time field of the page shows its value the US way; returns how many there are. */
async function expectUsDates(page: Page, screen: string): Promise<number> {
  const fields = await usDateFields(page);
  expect(fields.filter(({ type, value, shown }) => !readsUs(type, value, shown)), `${screen}: date and time fields not in the US form`).toEqual([]);
  return fields.length;
}

/** Fails the run before any English picture if the browser can't word each kind of date and time field the US way. */
async function checkUsDates(browser: Browser) {
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const page = await context.newPage();
    await page.setContent('<html lang="en"><body><input type="date" value="1988-08-31"><input type="month" value="2025-12">'
      + '<input type="datetime-local" value="1988-08-31T17:05"><input type="time" value="17:05">');
    expect(await expectUsDates(page, 'sample page')).toBe(4);
  } finally { await context.close(); }
}

/** Sets the capture gym's own language, which every screen follows, the kiosk and the gym's displays included. */
async function useLanguage(owner: Owner, language: string) {
  const settings = (await owner.json<{ data: { revision: number; language: string; region: string | null; currency: string; languageSwitcher: boolean } }>('/api/settings')).data;
  if (settings.language === language) return;
  const { revision, region, currency, languageSwitcher } = settings;
  await owner.json('/api/settings/language', 'PATCH', { revision, language, region, currency, languageSwitcher });
}

/** A message of a language's catalog: the capture's own steps find controls by name in the language being pictured. */
function message(language: string, namespace: string, key: string): string {
  const catalog = JSON.parse(readFileSync(new URL(`../../locales/${language}/${namespace}.json`, import.meta.url), 'utf8')) as Record<string, string>;
  expect(catalog[key], `${language} ${namespace}:${key}`).toBeDefined();
  return catalog[key]!;
}
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function readManifest<T>(file: URL): Promise<T | undefined> {
  try { return JSON.parse(await readFile(file, 'utf8')) as T; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

/**
 * Lists the captured sets, once every picture of the run is written, and removes only the product captures neither
 * manifest names any more. A run of one language keeps the other languages' sets, apart from those of packs that
 * aren't maintained now.
 */
async function writeManifests(captured: ReadonlyMap<string, Manifest>) {
  const english = captured.get('en') ?? await readManifest<Manifest>(englishManifest);
  const before = await readManifest<Record<string, Manifest>>(localizedManifest) ?? {};
  const packs = (JSON.parse(readFileSync(new URL('../../locales/languages.json', import.meta.url), 'utf8')) as
    { languages: { tag: string; maintained: boolean }[] }).languages;
  const localized: Record<string, Manifest> = Object.fromEntries(packs.flatMap(({ tag, maintained }) => {
    const set = captured.get(tag) ?? before[tag];
    return tag !== 'en' && maintained && set ? [[tag, set] as const] : [];
  }));
  if (captured.has('en')) await writeFile(englishManifest, JSON.stringify(english, null, 2) + '\n');
  await writeFile(localizedManifest, JSON.stringify(localized, null, 2) + '\n');
  const keep = new Set([english ?? {}, ...Object.values(localized)]
    .flatMap(set => Object.values(set).flatMap(shot => [...shot.light, ...shot.dark])));
  for (const file of await readdir(destination)) if (/^[a-z0-9-]+-(light|dark)-[12]x-[a-f0-9]{16}\.webp$/.test(file) && !keep.has(file)) await unlink(new URL(file, destination));
}

interface PromotionChoice { programId: string; rankId: string }
interface Eligibility { eligible: boolean }

/**
 * The program and target rank whose list of all members shows a ready one soonest, then has the most of them: the
 * lowest target rank, which the page opens on, may have nobody ready. Only the rank system the page opens on is looked at.
 */
async function readyPromotion(owner: Owner): Promise<PromotionChoice> {
  const list = async <T>(path: string) => (await owner.json<{ data: T[] }>(path)).data;
  const [system] = await list<RecordId>('/api/rank-systems?limit=100');
  expect(system).toBeDefined();
  const programs = (await list<Program & { active: boolean }>('/api/programs?limit=100'))
    .filter(program => program.active && program.rankSystemId === system!.id);
  const ranks = await list<Rank>('/api/ranks?limit=100&rankSystemId=' + system!.id);
  const choices: (PromotionChoice & { first: number; ready: number })[] = [];
  for (const program of programs) for (const rank of ranks) {
    const rows = await list<Eligibility>(`/api/promotions/eligibility?limit=100&programId=${program.id}&rankId=${rank.id}`);
    const first = rows.findIndex(row => row.eligible);
    if (first >= 0) choices.push({ programId: program.id, rankId: rank.id, first, ready: rows.filter(row => row.eligible).length });
  }
  // The sort is stable: between equals the first program and the lowest rank win.
  const [best] = choices.sort((a, b) => a.first - b.first || b.ready - a.ready);
  expect(best, 'a member ready for promotion').toBeDefined();
  return best!;
}

/** A private copy of the judo club the capture's demo also runs: the packs picture's second kind of gym. */
async function judoClub(): Promise<Sandbox> {
  const entry = new Client('https://demo.localhost');
  let { data } = await entry.json<{ data: Sandbox | { pending: true; ticket: string } }>('/api/demo/sandboxes', 'POST', { flavour: 'judo' });
  const deadline = Date.now() + 120_000;
  while ('pending' in data) {
    if (Date.now() >= deadline) throw new Error('The judo club was not ready in time');
    await new Promise(resolve => setTimeout(resolve, 1000));
    ({ data } = await entry.json<{ data: Sandbox | { pending: true; ticket: string } }>('/api/demo/creations/' + data.ticket));
  }
  return data;
}

/** The first maintained language after English. */
function otherLanguage(): string {
  const { languages: packs } = JSON.parse(readFileSync(new URL('../../locales/languages.json', import.meta.url), 'utf8')) as
    { languages: { tag: string; maintained: boolean }[] };
  const other = packs.find(pack => pack.maintained && pack.tag !== 'en');
  expect(other, 'a maintained language besides English').toBeDefined();
  return other!.tag;
}

/** The portal's booking form on its first lesson type and tomorrow, a weekday under the Monday clock, with open times listed. */
async function privateLesson(page: Page, origin: string, language: string) {
  const text = (name: string) => message(language, 'privates/portal', name);
  await page.goto(origin + '/portal/privates/book');
  await page.getByLabel(text('lessonType'), { exact: true }).selectOption({ index: 1 });
  await page.getByLabel(text('date'), { exact: true }).fill(addDays(fixedTime.toISOString().slice(0, 10), 1));
  await page.getByRole('group', { name: text('times'), exact: true }).getByRole('radio').first().check();
  // Choosing a time may scroll to it: the picture starts at the top, with the lesson and the day.
  await page.evaluate(() => scrollTo(0, 0));
}

async function kiosk(page: Page, origin: string, token: string, language: string) {
  const text = (name: string) => message(language, 'kiosk/kiosk', name);
  await page.goto(origin + '/kiosk');
  await page.getByLabel(text('token'), { exact: true }).fill(token);
  await page.getByRole('button', { name: text('saveToken'), exact: true }).click();
  await expect(page.getByRole('button', { name: text('namePin'), exact: true })).toBeVisible();
}
