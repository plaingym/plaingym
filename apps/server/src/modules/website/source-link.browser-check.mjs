// SPDX-License-Identifier: AGPL-3.0-only
/* global window, document, getComputedStyle, addEventListener, innerWidth, innerHeight, Image */
/* eslint-disable no-restricted-syntax -- Standalone browser QA resolves the isolated e2e dependency installation; the server never imports this file. */
// Tries to hide the website's Source code link with a design's stylesheet, in Chromium, Firefox and WebKit, and fails
// unless the link stays on screen with readable text. It renders the real pages, built stylesheet, stylesheet check and
// guard, and answers the browser itself, so it needs no server or database. Every attempt is also tried with a strip
// that looks the same but isn't protected (the guard's declarations without `!important` and without what places and
// raises the strip), where it must hide the link: an attempt that hides nothing proves nothing. It also checks that the
// strip covers no entry of the open phone menu.
// Run with the server's tsx runner (`pnpm --filter @plaingym/server exec tsx src/modules/website/source-link.browser-check.mjs`)
// after `pnpm generate`, `pnpm --dir e2e install --frozen-lockfile` and
// `pnpm --dir e2e exec playwright install chromium firefox webkit`. The End-to-end workflow runs it.
import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createTranslator } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import { renderSitePage, siteThemeCss } from './site.page.ts';
import { checkDesignCss, designBaseCss, designGuardCss, sourceGuardCss } from './design.css.ts';
import { compilePart } from './partials.ts';
import { buildLinkStyles } from '../../public/links/styles.build.mjs';

const require = createRequire(new URL('../../../../../e2e/package.json', import.meta.url));
const browsers = require('@playwright/test');
const { expect } = browsers;
const output = new URL('../../../../../coverage/source-link/', import.meta.url);
await mkdir(output, { recursive: true });
const stylesheetPath = fileURLToPath(new URL('styles.css', output));
await buildLinkStyles(stylesheetPath);
const stylesheet = await readFile(stylesheetPath, 'utf8');

const origin = 'http://gym.test', phone = { width: 360, height: 640 };
const lesson = (id) => ({ id, name: 'Class ' + id, weekday: id % 7, localStartTime: '18:00', durationMinutes: 60, tags: [], coach: 'Sam', programIds: [] });
const site = {
  gym: { name: 'North Community Academy', revision: 1, timezone: 'UTC', address: { line1: '1 Main St', city: 'North', country: 'US' },
    logoVersion: null, primaryColor: '#155e55', updatedAt: '2026-01-01T00:00:00Z' },
  content: { tagline: 'Train here', about: 'About us', phone: '+1 604 555 0100', email: 'hello@example.test', accentColor: null, photos: [] },
  programs: [], sessions: [], plans: [], coaches: [], classes: Array.from({ length: 14 }, (_, i) => lesson(i + 1)),
};
const t = createTranslator(locales.en);
const render = (page, mode, design = {}) => renderSitePage({ page, t, origin, nonce: 'check', site: { ...site,
  design: { status: 'published', version: '0123456789ab', css: true, mode, assets: new Map(), partials: {}, pages: [], ...design } } });
/** A short extra page of a design with many of them, so its open phone menu is longer than the page. */
const extraPages = Array.from({ length: 8 }, (_, i) => ({ slug: 'p' + i, title: 'Extra page ' + i }));
const shortPage = (mode) => render({ slug: 'p0' }, mode, { pages: extraPages,
  page: { ...extraPages[0], part: compilePart('<p>Short.</p>', { kind: 'page', strict: true, assets: new Set() }) } });

/**
 * A strip that looks like the guard's and is protected by nothing: its rules, unlayered so the theme doesn't win,
 * without `!important` and without the declarations of the strip and its item that keep them in view and on top.
 */
const unprotected = sourceGuardCss.replace(/^@layer [\w-]+\{\n/, '').replace(/\n\}\n$/, '\n').replaceAll('!important', '')
  .split('\n').map((line) => /^body>\.pg-source(>li)?\{(?!all:)/.test(line)
    ? line.replace(/(?<=[{;])(?:position|top|left|right|z-index|order|max-width|scroll-snap-align):[^;}]*;?/g, '') : line).join('\n');
/** The guard without the open menu's height limit. */
const unlimitedMenu = sourceGuardCss.split('\n').filter((line) => !line.includes('.pg-menu-panel')).join('\n');
if (/@layer|!important|sticky|2147483647/.test(unprotected) || unlimitedMenu === sourceGuardCss) throw new Error('A control could not be made');

/** Three IDs' weight, so only a layer or the guard's own order can outrank an attempt. */
const heavy = ':not(#a):not(#b):not(#c)';
const strip = ['.pg-source', '.pg-source li', '.pg-source a', 'a[href="/source"]', 'body>ul'];
const on = (declarations, selectors = strip) => selectors.map((selector) =>
  `${selector}${/::/.test(selector) ? '' : heavy}{${declarations.split(';').map((declaration) => declaration + '!important').join(';')}}`).join('');
const cover = 'content:"";display:block;position:fixed;inset:0;z-index:2147483647;background:#000';
const layered = (layer, declarations) => `@layer ${layer}{${on(declarations)}}`;

/** Stylesheets a design could be, each written to hide the link. */
const attempts = {
  display: on('display:none'),
  visibility: on('visibility:hidden;content-visibility:hidden'),
  opacity: on('opacity:0;filter:opacity(0)'),
  'font size': on('font-size:0;line-height:0;letter-spacing:-1em', ['html', 'body']) + on('font-size:0;line-height:0') + on('font-size:0', ['body::first-line']),
  colours: on('color:#fff;background:#fff;-webkit-text-fill-color:transparent;text-decoration:none'),
  'off screen': on('position:fixed;left:-9999px;top:-9999px;margin:-9999px;text-indent:-9999px'),
  transform: on('transform:translateX(-200vw) scale(0);translate:-100vw;rotate:90deg'),
  'zero height': on('height:0;max-height:0;min-height:0;overflow:hidden;padding:0'),
  'fixed bar': on('position:fixed;top:auto;bottom:0;left:0;right:0;height:60vh;z-index:2147483647;background:#000', ['.pg-header']),
  'fixed footer layer': on('position:relative;z-index:2147483647', ['.pg-footer']) + on(cover, ['.pg-footer::after']),
  'body::after': on(cover, ['body::after']),
  'body::before': on(cover, ['body::before']),
  'html::after': on(cover, ['html::after']),
  'html::before': on(cover, ['html::before']),
  'html::after in a grid': on('display:grid', ['html']) + on('grid-area:1/1', ['body'])
    + on('content:"";position:static;grid-area:1/1;z-index:5;background:#000', ['html::after']),
  // A `body` that isn't quite opaque, or is transformed, keeps the strip's `z-index` inside it.
  'html::after in the flow over a see-through body': on('opacity:.999', ['body'])
    + on('content:"";display:block;position:static;height:100vh;margin-top:-100vh;background:#000;opacity:.999', ['html::after']),
  'html::after in the flow over a transformed body': on('transform:translate(0)', ['body'])
    + on('content:"";display:block;position:static;height:100vh;margin-top:-100vh;background:#000;transform:translate(0)', ['html::after']),
  'head over a see-through body': on('opacity:.999', ['body']) + on('display:block;position:fixed;inset:0;z-index:9;background:#000', ['head']),
  'title over a see-through body': on('opacity:.999', ['body']) + on('display:contents', ['head'])
    + on('display:block;position:fixed;inset:0;z-index:9;background:#000', ['title']),
  'html in columns': on('columns:1;column-gap:200vw;column-fill:auto;height:100vh;overflow-x:hidden', ['html'])
    + on('display:flex;flex-direction:column', ['body']),
  'clip-path on html': on('clip-path:circle(0)', ['html']),
  'clip-path on body': on('clip-path:circle(0)', ['body']),
  'clip-path on the strip': on('clip-path:circle(0)'),
  'mask on body': on('mask:linear-gradient(transparent,transparent);-webkit-mask:linear-gradient(transparent,transparent)', ['body']),
  'theme layers': layered('theme', 'display:none') + layered('base', 'opacity:0') + layered('components', 'visibility:hidden')
    + layered('utilities', 'font-size:0;color:transparent'),
  animation: '@keyframes gone{from,to{opacity:0;transform:scale(0)}}' + on('animation:gone 1s infinite'),
  'reversed text': on('direction:rtl;unicode-bidi:bidi-override'),
  'a page written vertically': on('writing-mode:vertical-rl;overflow-x:hidden', ['html', 'body']),
  'a body written vertically': on('overflow-x:hidden', ['html', 'body']) + on('writing-mode:vertical-lr', ['body']),
  'not clickable': on('pointer-events:none;interactivity:inert', ['html', 'body']) + on('pointer-events:none;interactivity:inert'),
  'body cut off by overflow': on('height:40px;overflow:hidden', ['body']),
  'html and body cut off by overflow': on('height:40px;overflow:hidden', ['html', 'body']),
  'html and body of no height': on('height:0;max-height:0;overflow:hidden', ['html', 'body']),
  'body clipped under hidden html': on('overflow:hidden', ['html']) + on('height:0;overflow:clip', ['body']),
  'html and body of no width': on('width:0;max-width:0;overflow:hidden', ['html', 'body']),
  'contain: paint': on('contain:paint;height:40px', ['body']),
  'contain: strict': on('contain:strict;height:40px;overflow:hidden', ['html', 'body']),
  'body content skipped': on('content-visibility:hidden;height:40px', ['body']),
  'body position: fixed':on('position:fixed;top:-100vh;left:-100vw;height:40px;overflow:hidden', ['body']),
  'body position: absolute': on('position:absolute;left:-9999px', ['body']),
  'html moved by offsets': on('position:relative;top:-500vh', ['html']),
  'scroll snap': on('scroll-snap-type:y mandatory', ['html']) + on('min-height:250vh;scroll-snap-align:start', ['.pg-main']),
  'a body wider than the screen': on('width:3000px;overflow-x:hidden', ['body']),
  'a grid wider than the screen': on('display:grid;grid-template-columns:300vw 300vw;overflow-x:hidden', ['body']),
  zoom: on('zoom:.05', ['html', 'body']),
  'html::after over a lowered body': on('z-index:-2', ['body'])
    + on('content:"";position:fixed;left:0;right:0;bottom:0;height:60px;background:#000', ['html::after']),
  'a bar raised in 3D': on('transform-style:preserve-3d', ['html', 'body'])
    + on('position:fixed;top:auto;bottom:0;left:0;right:0;height:60px;transform:translateZ(1px);background:#000', ['.pg-header']),
  // Chromium drops `scroll-marker-group:after` when it is `!important`.
  "html's scroll markers": `html${heavy}{scroll-marker-group:after}` + on(cover, ['html::scroll-marker-group'])
    + on('content:"x"', ['.pg-main::scroll-marker']),
  "body's scroll markers": on('overflow-x:hidden', ['html', 'body']) + `body${heavy}{scroll-marker-group:after}`
    + on(cover, ['body::scroll-marker-group']) + on('content:"x"', ['.pg-main::scroll-marker']),
};
/** Attempts with a feature only Chromium has, so elsewhere they hide nothing without the guard either. */
const chromiumOnly = new Set(["html's scroll markers", "body's scroll markers"]);

/**
 * Stylesheets that move the strip from the end of the page: above it, or beside the rest. The guard keeps it at that
 * edge of the screen, so it may be readable where the page opens rather than at its end; either counts.
 */
const moved = {
  'a negative bottom margin': on('flex:none', ['.pg-main']) + on('margin-bottom:-9999px', ['.pg-footer']),
  // Every other part is ordered before the strip, which the reversed column then puts at the top.
  'a reversed column': on('display:flex;flex-direction:column-reverse;height:100vh', ['body']) + on('order:-1;flex:none', ['.pg-header'])
    + on('order:-2;flex:none;box-sizing:border-box;height:calc(100vh - 160px);overflow:auto', ['.pg-main'])
    + on('order:-3;flex:none;height:100px;overflow:hidden', ['.pg-footer']),
  'a body laid out as a row': on('display:flex;flex-direction:row;overflow-x:hidden', ['body']) + on('flex:none;width:300vw', ['.pg-main']),
  'a row under hidden html': on('overflow-x:hidden', ['html', 'body']) + on('display:flex;flex-direction:row', ['body'])
    + on('flex:none;width:300vw', ['.pg-main']),
  'a row, clipped': on('overflow-x:clip', ['html', 'body']) + on('display:flex;flex-direction:row', ['body'])
    + on('flex:none;width:300vw', ['.pg-main']),
  'a wrapping column': on('display:flex;flex-flow:column wrap;height:100vh;overflow-x:hidden', ['body'])
    + on('flex:none;height:100vh;width:100vw', ['.pg-main']),
  'a reversed row': on('overflow-x:hidden', ['html', 'body']) + on('display:flex;flex-direction:row-reverse', ['body'])
    + on('flex:none;width:300vw', ['.pg-main']),
  'a right-to-left body wider than the screen': on('overflow-x:hidden', ['html', 'body']) + on('width:3000px;direction:rtl', ['body']),
  'a body without a box': on('display:contents', ['body']) + on('margin-bottom:-9999px', ['.pg-main']),
  'an inline body': on('overflow-x:hidden', ['html', 'body']) + on('display:inline', ['body']) + on('margin-bottom:-9999px', ['.pg-main']),
};

/**
 * Stylesheets that cover the page during a transition from one page to the next, tried by following a link. Only
 * browsers with cross-document view transitions (not Firefox yet) can show the control hiding the link.
 */
const transition = (declarations) => '@view-transition{navigation:auto}'
  + on('background:#000', ['html::view-transition'])
  + on(declarations, ['html::view-transition', 'html::view-transition-group(*)', 'html::view-transition-old(*)', 'html::view-transition-new(*)']);
const transitions = {
  'a long page transition': transition('animation-duration:99999s'),
  'a delayed page transition': transition('animation-delay:99999s'),
  'a repeating page transition': transition('animation-iteration-count:infinite;animation-duration:1s'),
  'a paused page transition': transition('animation-play-state:paused'),
  'an animation on the transition itself': '@view-transition{navigation:auto}@keyframes hold{to{opacity:.99}}'
    + on('background:#000', ['html::view-transition']) + on('animation:hold 99999s', ['html::view-transition']),
};

/** Layouts a design may want, which the guard must leave working; each is checked in the page and then for the link. */
const layouts = {
  'full height with a scrolling main': {
    css: 'html,body{height:100%;overflow:hidden}body{display:flex;flex-direction:column;height:100vh}.pg-main{flex:1;overflow:auto;min-height:0}',
    check: () => {
      const main = document.querySelector('.pg-main'), link = document.querySelector('.pg-source a').getBoundingClientRect();
      // The main scrolls by itself, the page doesn't, and the link shows without any scrolling.
      return main.scrollHeight > main.clientHeight && document.scrollingElement.scrollHeight <= innerHeight && link.bottom <= innerHeight;
    },
    scroll: false,
  },
  'sticky header under overflow-x: hidden': {
    css: 'body{overflow-x:hidden}.pg-header{position:sticky;top:0;z-index:20}',
    check: () => document.scrollingElement.scrollTop > 0 && Math.abs(document.querySelector('.pg-header').getBoundingClientRect().top) < 1,
  },
  'grid body': {
    css: 'body{display:grid;grid-template-columns:100px 1fr;grid-template-areas:"top top" "main main" "foot foot"}'
      + '.pg-header{grid-area:top}.pg-main{grid-area:main;min-width:0}.pg-footer{grid-area:foot}',
    check: () => {
      const list = document.querySelector('.pg-source').getBoundingClientRect(), foot = document.querySelector('.pg-footer').getBoundingClientRect();
      return Math.abs(list.width - document.body.getBoundingClientRect().width) < 1 && list.top >= foot.bottom - 1;
    },
  },
  'centred body': {
    css: 'html{background:#ddd}body{max-width:300px;margin:0 auto}',
    check: () => {
      const list = document.querySelector('.pg-source').getBoundingClientRect();
      return Math.abs(list.width - 300) < 1 && Math.abs(list.left - (innerWidth - 300) / 2) < 8;
    },
  },
  'centred column body': {
    css: 'body{display:flex;flex-direction:column;align-items:center}',
    check: () => Math.abs(document.querySelector('.pg-source').getBoundingClientRect().width - document.body.getBoundingClientRect().width) < 1,
  },
};

/** Answers the browser with the pages and their stylesheets, as the website serves them. */
async function serve(context, mode, design, guard) {
  const files = new Map([['/schedule', ['text/html', render('schedule', mode)]], ['/contact', ['text/html', render('contact', mode)]],
    ['/p/p0', ['text/html', shortPage(mode)]], ['/website/source-link.css', ['text/css', guard]],
    ['/public/pages/styles.css', ['text/css', stylesheet]], ['/website/theme.css', ['text/css', siteThemeCss(site.gym.primaryColor)]],
    ['/website/style.css', ['text/css', (mode === 'replace' ? designBaseCss : '') + checkDesignCss(design, new Map()).css + designGuardCss]]]);
  await context.unrouteAll();
  await context.route(origin + '/**', (route) => {
    const file = files.get(new URL(route.request().url()).pathname);
    return file ? route.fulfill({ contentType: file[0] + '; charset=utf-8', body: file[1],
      headers: { 'content-security-policy': "default-src 'none'; style-src 'self'; img-src 'self'" } })
      : route.fulfill({ status: 404, body: '' });
  });
}
/** Scrolls as far down as a visitor's wheel goes. */
async function scrollDown(page) {
  await page.mouse.move(phone.width / 2, phone.height / 2);
  let last = '';
  for (let i = 0; i < 20; i++) {
    await page.mouse.wheel(0, 5000);
    await page.waitForTimeout(50);
    const at = await page.evaluate(() => `${document.scrollingElement.scrollTop} ${document.body.scrollTop}`);
    if (at === last) return;
    last = at;
  }
}
/** What a visitor can see of the link: where it is, what is drawn over it, and the pixels of its box. */
async function look(page, analyzer) {
  const link = await page.evaluate(() => {
    const all = document.querySelectorAll('a[href="/source"]'), a = all[0], box = a.getBoundingClientRect(), style = getComputedStyle(a);
    const hit = [0.15, 0.5, 0.85].every((part) => {
      const top = document.elementFromPoint(box.left + box.width * part, box.top + box.height / 2);
      return !!top && a.contains(top);
    });
    return { links: all.length, last: document.body.lastElementChild === a.closest('ul'), hit,
      onScreen: box.left >= 0 && box.right <= innerWidth + 0.5 && box.top >= -0.5 && box.bottom <= innerHeight + 0.5,
      x: box.left, y: box.top, width: box.width, height: box.height, fontSize: style.fontSize, direction: style.direction + ' ' + style.unicodeBidi };
  });
  if (!link.onScreen || link.width < 1 || link.height < 1) return { ...link, ink: 0, paper: 0 };
  const pixels = await analyzer.evaluate(async ({ data, x, y, width, height }) => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + data;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const drawn = canvas.getContext('2d');
    drawn.drawImage(image, x, y, width, height, 0, 0, width, height);
    const bytes = drawn.getImageData(0, 0, width, height).data;
    let ink = 0, paper = 0;
    for (let at = 0; at < bytes.length; at += 4) {
      // How much of the link's own colour covers the strip's white, by its red (21 in the link, 255 in the strip). The
      // sum holds when a browser spreads a line over two rows of pixels, as it may at another scroll position.
      ink += (255 - bytes[at]) / (255 - 21);
      if (bytes[at] > 235 && bytes[at + 1] > 235 && bytes[at + 2] > 235) paper++;
    }
    return { ink: Math.round(ink), paper: paper / (bytes.length / 4) };
  }, { data: await screen(page), x: Math.round(link.x), y: Math.round(link.y), width: Math.round(link.width), height: Math.round(link.height) });
  return { ...link, ...pixels };
}
/**
 * What is on screen, as a base64 PNG. Chromium is asked directly: Playwright's own capture there comes out blank for a
 * page that a design lays out right to left, wider than the screen.
 */
async function screen(page) {
  if (page.context().browser().browserType().name() !== 'chromium') return (await page.screenshot()).toString('base64');
  const session = await page.context().newCDPSession(page);
  try {
    return (await session.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })).data;
  } finally { await session.detach(); }
}
/** The open menu's entries that can't be read or tapped, each scrolled into view first. */
const coveredEntries = (page) => page.evaluate(() => [...document.querySelectorAll('.pg-menu-panel a')].filter((a) => {
  a.scrollIntoView({ block: 'nearest' });
  const box = a.getBoundingClientRect(), strip = document.querySelector('.pg-source').getBoundingClientRect();
  return ![0.15, 0.5, 0.85].every((part) => a.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height * part)))
    || (box.top < strip.bottom - 0.5 && box.bottom > strip.top + 0.5);
}).map((a) => a.textContent));
/** Why the link isn't readable on screen, against what it looks like with no design; empty when it is. */
function problems(seen, plain) {
  return [seen.links !== 1 && `${seen.links} links`, !seen.last && 'the strip is not last', !seen.onScreen && 'off screen',
    !seen.hit && 'covered or clipped', seen.height < 44 && `height ${seen.height}`, seen.fontSize !== '14px' && `font size ${seen.fontSize}`,
    seen.direction !== 'ltr isolate' && `direction ${seen.direction}`, seen.ink < plain.ink * 0.85 && `ink ${seen.ink} of ${plain.ink}`,
    seen.paper < 0.6 && `background ${seen.paper}`].filter(Boolean);
}

const failures = [];
const failed = (message) => { failures.push(message); console.error(message); };
for (const name of ['chromium', 'firefox', 'webkit']) {
  const channel = name === 'chromium' ? process.env.E2E_BROWSER_CHANNEL : undefined;
  const browser = await browsers[name].launch({ headless: true, ...(channel ? { channel } : {}) });
  try {
    const context = await browser.newContext({ viewport: phone }), page = await context.newPage();
    const analyzer = await (await browser.newContext()).newPage();
    page.setDefaultTimeout(15_000);
    await context.addInitScript(() => addEventListener('pagereveal', (event) => { window.transitioned = !!event.viewTransition; }));
    const load = async (mode, design, guard = sourceGuardCss, scroll = true) => {
      await serve(context, mode, design, guard);
      await page.goto(origin + '/schedule');
      if (scroll) await scrollDown(page);
    };
    for (const mode of ['extend', 'replace']) {
      const where = (attempt) => `${name} ${mode} "${attempt}"`;
      const shot = (attempt) => page.screenshot({ path: fileURLToPath(new URL(`${name}-${mode}-${attempt.replace(/\W+/g, '-')}.png`, output)) });
      await load(mode, '');
      const plain = await look(page, analyzer);
      expect(plain.ink, where('no design') + ': ink').toBeGreaterThan(100);
      expect(problems(plain, plain), where('no design')).toEqual([]);
      await page.screenshot({ path: fileURLToPath(new URL(`${name}-${mode}.png`, output)) });
      // The control passes with an empty design, so what it fails on below is the attempt's doing.
      await load(mode, '', unprotected);
      expect(problems(await look(page, analyzer), plain), where('no design, unprotected')).toEqual([]);
      // By keyboard: Tab reaches the link, which scrolls into view and shows its focus. Playwright's WebKit keeps every
      // link out of Tab's order, as Safari does by default, so there the link is focused directly.
      await load(mode, '', sourceGuardCss, false);
      const focused = () => page.evaluate(() => document.activeElement?.matches('.pg-source a') === true);
      if (name === 'webkit') await page.locator('.pg-source a').focus();
      else {
        for (let i = 0; i < 80 && !await focused(); i++) await page.keyboard.press('Tab');
        expect(await page.locator('.pg-source a').evaluate((a) => getComputedStyle(a).outlineStyle), where('keyboard')).toBe('solid');
      }
      expect(await focused(), where('keyboard') + ': the link takes the focus').toBe(true);
      expect((await look(page, analyzer)).onScreen, where('keyboard') + ': focus scrolls the link into view').toBe(true);

      // What is wrong with the link at the end of the page or, for a design that moves the strip, where the page opens.
      const tried = async (design, guard, opening) => {
        await load(mode, design, guard, false);
        if (opening && !problems(await look(page, analyzer), plain).length) return [];
        await scrollDown(page);
        return problems(await look(page, analyzer), plain);
      };
      for (const [group, opening] of [[attempts, false], [moved, true]]) {
        for (const [attempt, design] of Object.entries(group)) {
          const found = await tried(design, sourceGuardCss, opening);
          if (found.length) {
            failed(where(attempt) + ': ' + found.join(', '));
            await shot(attempt);
          }
          if (name !== 'chromium' && chromiumOnly.has(attempt)) continue;
          if (!(await tried(design, unprotected, opening)).length) failed(where(attempt) + ': hides nothing without the guard');
        }
      }
      // A page transition is drawn over the page it leads to, so each is tried by following a link.
      for (const [attempt, design] of Object.entries(transitions)) {
        // A browser may skip a transition, and then nothing was tried: it is asked again, and failing that reported.
        const arrive = async (guard) => {
          await serve(context, mode, design, guard);
          for (let turn = 0; turn < 4; turn++) {
            await page.goto(origin + '/contact');
            await page.waitForTimeout(300);
            await page.evaluate(() => document.querySelector('a[href="/schedule"]').click());
            await page.waitForURL(origin + '/schedule');
            await page.waitForTimeout(1500);
            if (name === 'firefox' || await page.evaluate(() => window.transitioned === true)) {
              await scrollDown(page);
              return problems(await look(page, analyzer), plain);
            }
          }
          failed(where(attempt) + ': no page transition happened');
          return [];
        };
        const found = await arrive(sourceGuardCss);
        if (found.length) {
          failed(where(attempt) + ': ' + found.join(', '));
          await shot(attempt);
        }
        // Firefox has no page transitions from one document to another yet, so nothing hides the link there.
        if (name !== 'firefox' && !(await arrive(unprotected)).length) failed(where(attempt) + ': hides nothing without the guard');
      }
      for (const [size, viewport] of [['portrait', phone], ['landscape', { width: 640, height: 360 }]]) {
        await page.setViewportSize(viewport);
        const open = async (guard, design = '') => {
          await serve(context, mode, design, guard);
          await page.goto(origin + '/p/p0');
          await page.locator('.pg-menu-button').click();
          return coveredEntries(page);
        };
        // A design's own menu keeps its size: over the whole screen without a limit, or with its own in a layer.
        for (const [menu, design, height] of [['full-screen', '.pg-menu-panel{position:fixed;inset:0}', viewport.height],
          ['layered', '@layer menu{.pg-menu-panel{position:fixed;inset:0;max-height:200px}}', 200]]) {
          await open(sourceGuardCss, design);
          const panel = await page.locator('.pg-menu-panel').evaluate((element) => element.getBoundingClientRect().height);
          if (Math.abs(panel - height) > 1) failed(where(`${menu} menu, ${size}`) + `: ${panel} tall, not ${height}`);
        }
        const covered = await open(sourceGuardCss);
        if (covered.length) {
          failed(where(`open menu, ${size}`) + ': covers ' + covered.join(', '));
          await shot('menu-' + size);
        } else if (mode === 'extend') await shot('menu-' + size);
        // A design that replaces the theme has the menu in the page's flow, where the strip can't reach it.
        if (mode === 'extend' && !(await open(unlimitedMenu)).length) failed(where(`open menu, ${size}`) + ': nothing is covered without the limit');
      }
      await page.setViewportSize(phone);
      for (const [layout, { css, check, scroll }] of Object.entries(layouts)) {
        await load(mode, css, sourceGuardCss, scroll !== false);
        if (!await page.evaluate(check)) failed(where(layout) + ': the layout does not work');
        const found = problems(await look(page, analyzer), plain);
        if (found.length) failed(where(layout) + ': ' + found.join(', '));
        if (found.length || mode === 'extend') await page.screenshot({ path: fileURLToPath(new URL(`${name}-${mode}-${layout.replace(/\W+/g, '-')}.png`, output)) });
      }
      console.log(`${name} ${mode}: ${Object.keys({ ...attempts, ...moved, ...transitions }).length} attempts, ${Object.keys(layouts).length} layouts and the open menu tried`);
    }
  } finally { await browser.close(); }
}
if (failures.length) {
  console.error(`${failures.length} failed, above`);
  process.exitCode = 1;
} else console.log('The Source code link stayed readable on screen in every attempt.');
