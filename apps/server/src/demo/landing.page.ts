// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import { raw } from 'hono/html';
import { createTranslator, languagePacks, type LocaleCatalog } from '@plaingym/shared';
import { locales } from '@plaingym/shared/locales';
import type { DemoIconName } from '../../../web/src/components/demo-icon.js';
import { demoIconMarkup } from '../../../web/src/components/demo-icon-markup.js';
import { buildLabel, buildLabelItem } from '../areas/health/build-label.js';
import { createContextTranslator, currentLanguage } from '../core/language.js';
import { repositoryRoot } from '../core/source-repository.js';
import { button, buttonControl, secondaryButton } from '../public/pages/page.js';
import messages from '../../../../locales/en/demo/product.json' with { type: 'json' };
import screenshots from './screenshots.json' with { type: 'json' };
import localizedScreenshots from './screenshots.localized.json' with { type: 'json' };
import { demoFlavours } from './seed/flavours/index.js';

type ProductScreens = typeof screenshots;
// The other languages' sets of the same screens, by tag, as the capture lists them.
const localized: Readonly<Record<string, Partial<ProductScreens>>> = localizedScreenshots;
/** The product page's screenshots in `language`: that language's committed set, else the English ones. */
export function productScreens(language: string): ProductScreens {
  return Object.hasOwn(localized, language) ? { ...screenshots, ...localized[language] } : screenshots;
}
/** Every committed product screenshot, in any language: the images the entry host serves. */
export const productScreenFiles: ReadonlySet<string> = new Set([screenshots, ...Object.values(localized)]
  .flatMap(set => Object.values(set).flatMap(shot => [...shot.light, ...shot.dark])));
const english = { 'demo/product': messages };
const tEnglish = createTranslator(english);
const tCurrent = createContextTranslator(english);
/** A flavour's name as a kind of gym (`flavour.<id>` in the namespace), or its sample gym's name when no message names it. */
export function flavourLabel(t: (key: string) => string, namespace: string, id: string): string {
  const key = `${namespace}:flavour.${id}`, label = t(key);
  return label !== key ? label : demoFlavours.get(id)?.gymName ?? id;
}
/** Host-qualified CSP script source for a DNS host; IPv4 and IPv6 literals, which CSP host sources don't match, fall back to `'self'`. */
export function menuScriptSource(host: string, file: string): string {
  return /^(?=[^:]*[A-Za-z])[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host) ? `${host}/demo-assets/${file}` : "'self'";
}
export function demoLandingDirectives(menuScriptSource?: string): readonly string[] {
  return ["default-src 'none'", `script-src ${menuScriptSource ?? "'none'"}`, "style-src 'self'", "img-src 'self'",
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"];
}
export const featureKeys = ['members', 'credentials', 'ranks', 'packs', 'schedule', 'privates', 'kiosk', 'displays', 'portal', 'billing', 'waivers', 'join', 'reports', 'languages', 'server'] as const;
type FeatureKey = typeof featureKeys[number];
/** The features What's new leads with, each linking to its section. */
export const newKeys = ['credentials', 'privates', 'packs'] as const satisfies readonly FeatureKey[];
export const costKeys = ['cardFees', 'sms'] as const;
type CostKey = typeof costKeys[number];
export const securityKeys = ['Cards', 'Encrypted', 'Backups', 'Households', 'Roles', 'Audit', 'Erasure', 'Server'] as const;
// The markup never changes, so render each icon once rather than on every request.
const iconMarkup = new Map<DemoIconName, string>();
const icon = (name: DemoIconName) => {
  if (!iconMarkup.has(name)) iconMarkup.set(name, demoIconMarkup(name));
  return raw(iconMarkup.get(name));
};

/** A GitHub source URL may name a tag; on GitHub the project CTA opens its repository root. */
function githubRepository(source: string): string | undefined {
  const root = repositoryRoot(source);
  return root && new URL(root).hostname === 'github.com' ? root : undefined;
}

// One spacing scale (Tailwind's 4/6/8/12/16/24 steps) and one type scale (sm, base, lg, xl, 3xl/4xl, 4xl-6xl) throughout.
// demo-gutter (landing.css) keeps the page clear of a notch in landscape, since the viewport covers the safe areas.
const container = 'mx-auto w-full max-w-6xl demo-gutter';
// Every control: a 44 px target, a visible keyboard ring in both themes and colour changes that stop under reduced motion.
const ring = 'outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring dark:focus-visible:outline-teal-300';
const motion = 'transition-colors motion-reduce:transition-none';
const control = `inline-flex min-h-11 min-w-11 items-center justify-center gap-2 whitespace-nowrap rounded-lg font-semibold ${motion}`;
const actionLayout = 'gap-2 whitespace-nowrap shadow-sm';
const primary = `${button} ${actionLayout} dark:bg-teal-700 dark:text-white dark:hover:not-disabled:bg-teal-800 dark:active:not-disabled:bg-teal-900`;
const secondary = `${secondaryButton} ${actionLayout} dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100 dark:hover:not-disabled:bg-gray-800 dark:active:not-disabled:bg-gray-700`;
// On the brand band the actions invert, and the keyboard ring is white in both themes.
const bandRing = 'outline-offset-2 focus-visible:outline-2 focus-visible:outline-white';
const bandPrimary = `${buttonControl} ${actionLayout} ${bandRing} bg-white text-teal-900 hover:not-disabled:bg-teal-50 active:not-disabled:bg-teal-100 disabled:opacity-50`;
const bandSecondary = `${buttonControl} gap-2 whitespace-nowrap ${bandRing} border border-white/70 text-white hover:bg-white/15 active:bg-white/25 disabled:opacity-50`;
const navLink = `${control} ${ring} px-2 text-center text-sm text-muted-foreground hover:bg-muted hover:text-foreground active:bg-secondary max-lg:leading-tight max-lg:whitespace-normal lg:px-3 dark:text-gray-300 dark:hover:bg-gray-800 dark:hover:text-white dark:active:bg-gray-700`;
const compactAction = 'max-lg:gap-1 max-lg:px-2 max-lg:leading-tight max-lg:whitespace-normal';
// Inside a menu panel the ring sits inside the item, so the panel's edge never clips it.
const menuLink = `flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-1 text-left font-semibold ${motion} -outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring disabled:bg-muted disabled:text-muted-foreground hover:not-disabled:bg-muted active:not-disabled:bg-secondary dark:hover:not-disabled:bg-gray-800 dark:focus-visible:outline-teal-300 dark:active:not-disabled:bg-gray-700`;
const footerLink = `inline-flex min-h-11 items-center rounded-sm ${ring} ${motion} text-muted-foreground underline-offset-4 hover:text-foreground hover:underline dark:text-gray-400 dark:hover:text-white`;
const iconTile = 'inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-secondary text-primary dark:bg-teal-950 dark:text-teal-300';
const sectionTitle = 'text-3xl font-bold tracking-tight sm:text-4xl';
const muted = 'text-muted-foreground dark:text-gray-400';

/** The entry-host product page uses one script to close the phone menu after an unmodified primary click follows a link, and to move focus to a section link's heading.
 * It reads in the current language, or from a supplied catalogue. */
export function demoLandingPage(showcaseHref: string | undefined, source: string,
    { stylesheetFile, menuScriptFile, catalog: supplied, flavours }: {
      stylesheetFile?: string | undefined; menuScriptFile?: string | undefined; catalog?: LocaleCatalog;
      /** The install's other flavours, each with its showcase's address (none while it is starting). */
      flavours?: readonly { id: string; href: string | undefined }[];
    } = {}) {
  const language = currentLanguage();
  const catalog = supplied ?? locales[language] ?? english;
  const t = supplied ? createTranslator(supplied) : tCurrent;
  const text = (key: string) => t('demo/product:' + key);
  function bullets(key: FeatureKey | CostKey, catalog: LocaleCatalog): string[] {
    const numbered = new RegExp(`^${key}Bullet\\d+$`);
    const index = key.length + 'Bullet'.length;
    const keys = Object.keys(catalog['demo/product'] ?? {}).filter(name => numbered.test(name));
    const names = keys.length ? keys : Object.keys(messages).filter(name => numbered.test(name));
    const translate = keys.length ? t : tEnglish;
    return names.sort((a, b) => Number(a.slice(index)) - Number(b.slice(index))).map(name => translate('demo/product:' + name));
  }
  const github = githubRepository(source);
  const withIcon = (name: DemoIconName, label: string) => [h('span', { class: 'shrink-0 demo-icon' }, icon(name)), label];
  const tryDemo = (className: string, note = 'demo-starting') => {
    const content = withIcon('play', text('try'));
    return showcaseHref ? h('a', { href: showcaseHref, class: className }, ...content)
      : h('button', { type: 'button', disabled: true, 'aria-describedby': note, class: className }, ...content);
  };
  const repository = (className: string) => h('a', { href: github ?? source, class: className },
    ...withIcon(github ? 'github' : 'open', text(github ? 'github' : 'repository')));
  const actions = (band = false) => {
    const note = band ? 'band-demo-starting' : 'demo-starting';
    return h('div', null,
      h('div', { class: 'flex flex-col gap-3 sm:flex-row' },
        tryDemo((band ? bandPrimary : primary) + ' px-6 py-3', note),
        repository((band ? bandSecondary : secondary) + ' px-6 py-3')),
      showcaseHref ? null : h('p', { id: note, class: 'mt-2 text-sm' }, text('starting')),
      band ? null : flavourLinks('flavours', 'tryAs'));
  };
  // The other kinds of gym the demo runs as, each opening its own showcase; one still starting is a disabled button, as Try the demo is.
  // The hero and the packs section each list them, so each list's ids start with its own name.
  const flavourLinks = (name: string, labelKey: string) => {
    if (!flavours?.length) return null;
    const chip = `${secondary} min-w-0 px-4 py-2 text-sm whitespace-normal`;
    return h('div', { class: 'mt-6 space-y-3' },
      h('p', { id: name + '-label', class: 'text-sm font-semibold ' + muted }, text(labelKey)),
      h('ul', { 'aria-labelledby': name + '-label', class: 'flex flex-wrap gap-2' }, ...flavours.map(({ id, href }) => {
        const label = flavourLabel(t, 'demo/product', id);
        return h('li', { class: 'min-w-0' }, href ? h('a', { href, class: chip }, label)
          : h('button', { type: 'button', disabled: true, 'aria-describedby': name + '-starting', class: chip }, label));
      })),
      flavours.some(({ href }) => !href) ? h('p', { id: name + '-starting', class: 'text-sm' }, text('flavoursStarting')) : null);
  };
  const sectionLinks = [['#strengths', 'navWhy'], ['#features', 'navFeatures'], ['#explore', 'explore']] as const;
  // One list of links feeds the desktop row and both phone menus (popover, and a details fallback).
  const menuItems = () => [...sectionLinks.map(([href, key]) => h('li', null, h('a', { href, class: menuLink }, text(key)))),
    h('li', null, tryDemo(menuLink)), h('li', null, repository(menuLink))];
  const panel = 'w-64 max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain rounded-xl border border-border bg-white p-2 text-foreground shadow-xl dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100';
  // Sticky on every width: a row of links from md up, below that the call to action and a menu button. The popover
  // panel is fixed just below the header (landing.css); the details panel hangs from it.
  const siteHeader = () => h('header', { class: 'sticky top-0 z-40 border-b border-border bg-white/90 pt-[env(safe-area-inset-top)] backdrop-blur dark:border-gray-800 dark:bg-gray-950/90' },
    h('div', { class: container + ' relative flex h-16 items-center gap-2' },
      h('a', { href: '/', class: `mr-auto inline-flex min-h-11 items-center rounded-sm text-xl font-bold tracking-tight ${ring}` }, text('name')),
      h('nav', { 'aria-label': text('navLabel'), class: 'hidden min-w-0 items-center gap-1 md:flex' },
        ...sectionLinks.map(([href, key]) => h('a', { href, class: navLink }, text(key))),
        tryDemo(`${primary} ${compactAction} text-sm lg:ml-3`), repository(`${secondary} ${compactAction} text-sm`)),
      tryDemo(`${primary} ${compactAction} text-sm max-sm:py-1 md:hidden`),
      h('button', { type: 'button', popovertarget: 'site-menu', class: secondary + ' shrink-0 px-0! py-0! demo-menu-button md:hidden', 'aria-label': text('menu') }, icon('menu')),
      h('div', { id: 'site-menu', popover: 'auto', class: 'demo-menu ' + panel }, h('ul', null, ...menuItems())),
      h('details', { class: 'demo-menu-fallback' },
        h('summary', { class: secondary + ' px-0! py-0! cursor-pointer', 'aria-label': text('menu') }, icon('menu')),
        h('ul', { class: panel + ' demo-menu-fallback-panel absolute top-full right-4 z-50 mt-1' }, ...menuItems()))));
  const screens = productScreens(language);
  const picture = (key: FeatureKey, mode: 'inline' | 'hero' | 'expanded') => {
    const shot = screens[key], href = (file: string) => '/demo-assets/' + file;
    // Expanded on a phone held upright, a screenshot keeps its own width and scrolls inside the lightbox (landing.css).
    const sizes = mode === 'expanded' ? `(max-width: 767px) and (orientation: portrait) ${shot.width}px, 90vw`
      : mode === 'hero' ? '(min-width: 1152px) 640px, (min-width: 1024px) 55vw, 92vw'
        : shot.width < 500 ? '(min-width: 640px) 384px, 92vw' : '(min-width: 1152px) 540px, (min-width: 768px) 45vw, 92vw';
    const srcset = (files: string[]) => `${href(files[0]!)} ${shot.width}w, ${href(files[1]!)} ${shot.width * 2}w`;
    const dark = shot.dark.some((file, index) => file !== shot.light[index]);
    return h('picture', null,
      dark ? h('source', { media: '(prefers-color-scheme: dark)', srcset: srcset(shot.dark), sizes }) : null,
      h('img', { src: href(shot.light[0]!), srcset: srcset(shot.light), sizes,
        alt: text(key + 'Alt'), width: shot.width, height: shot.height, loading: mode === 'hero' ? 'eager' : 'lazy', decoding: 'async',
        ...(mode === 'hero' ? { fetchpriority: 'high' } : {}), class: mode === 'expanded' ? 'demo-expanded' : 'block h-auto w-full rounded-lg' }));
  };
  const frame = 'rounded-xl border border-border bg-white p-1.5 shadow-xl shadow-gray-900/10 dark:bg-card dark:shadow-black/40';
  const feature = (key: FeatureKey, index: number) => {
    const narrow = screens[key].width < 500;
    return h('section', { id: 'feature-' + key, class: 'grid items-center gap-8 py-12 sm:py-16 md:grid-cols-2 lg:gap-16', 'aria-labelledby': key + '-heading' },
      // Screenshots alternate sides from md up; the text stays first in the source for reading order.
      h('div', { class: 'min-w-0 space-y-4' + (index % 2 === 0 ? ' md:order-last' : '') },
        h('span', { class: iconTile }, icon(key)),
        h('h2', { id: key + '-heading', class: 'text-2xl font-bold tracking-tight sm:text-3xl' }, text(key + 'Title')),
        h('p', { class: 'text-lg ' + muted }, text(key + 'Lead')),
        h('ul', { class: 'list-disc space-y-2 pl-5 marker:text-primary dark:marker:text-teal-400' }, ...bullets(key, catalog).map(text => h('li', null, text))),
        key === 'packs' ? flavourLinks('packs-flavours', 'packsTry') : null,
        key === 'billing' ? h('div', { class: 'space-y-3 text-sm' }, h('p', { class: muted }, text('billingHelp')),
          h('p', { class: 'rounded-lg border-l-4 border-primary bg-muted p-4 text-foreground dark:border-teal-400 dark:bg-gray-900 dark:text-gray-100' }, text('billingTest'))) : null),
      h('figure', { class: narrow ? 'mx-auto w-full max-w-sm' : 'min-w-0' },
        h('button', { type: 'button', tabindex: 0, popovertarget: 'shot-' + key, class: `demo-zoom block w-full cursor-zoom-in ${frame} ${ring} transition-shadow hover:shadow-2xl motion-reduce:transition-none`, 'aria-label': text('enlarge') + ': ' + text(key + 'Title') }, picture(key, 'inline')),
        h('a', { class: 'demo-original mt-2 inline-flex min-h-11 min-w-11 items-center rounded-sm text-sm underline underline-offset-4 ' + ring + ' ' + muted + ' hover:text-foreground dark:hover:text-white', href: '/demo-assets/' + screens[key].light[1] },
          h('span', { class: 'demo-fallback-image' }, picture(key, 'inline')), text('original'))),
      h('div', { id: 'shot-' + key, popover: 'auto', class: 'demo-lightbox', role: 'dialog', 'aria-label': text(key + 'Title') },
        h('button', { type: 'button', tabindex: 0, popovertarget: 'shot-' + key, popovertargetaction: 'hide', class: 'demo-close', autofocus: true }, text('close')),
        picture(key, 'expanded')));
  };
  const card = 'min-w-0 rounded-2xl border border-border bg-white p-6 shadow-sm dark:border-gray-800 dark:bg-gray-900';
  // A cost card leads with the service's own price, then what it covers.
  const cost = (key: CostKey) => h('div', { class: card + ' sm:p-8' },
    h('span', { class: iconTile }, icon(key)),
    h('h3', { class: 'mt-4 text-xl font-semibold' }, text(key + 'Title')),
    h('p', { class: 'mt-4' },
      h('span', { class: 'block text-4xl font-bold tracking-tight text-primary dark:text-teal-300' }, text(key + 'Price')),
      h('span', { class: 'mt-1 block ' + muted }, text(key + 'Unit'))),
    h('p', { class: 'mt-4 ' + muted }, text(key + 'Body')),
    h('ul', { class: 'mt-4 list-disc space-y-2 pl-5 marker:text-primary dark:marker:text-teal-400' }, ...bullets(key, catalog).map(item => h('li', null, item))));
  const label = buildLabel(undefined, github ?? source);
  // The entry host has no gym or account, so these links are how a visitor chooses; each pack names itself.
  const languages = () => h('nav', { 'aria-label': text('languageLabel'), class: 'flex flex-wrap items-center gap-x-6' },
    ...languagePacks.map(pack => h('a', { href: '/?lang=' + pack.tag, lang: pack.tag, hreflang: pack.tag, class: footerLink + ' min-w-11 justify-center',
      ...pack.tag === language ? { 'aria-current': 'true' } : {} }, pack.name)));
  return '<!doctype html>' + h('html', { lang: language, class: 'theme-system' },
    h('head', null, h('meta', { charset: 'utf-8' }), h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover' }),
      h('meta', { name: 'color-scheme', content: 'light dark' }), h('meta', { name: 'description', content: text('pitch') }),
      h('title', null, text('title')), h('link', { rel: 'stylesheet', href: '/public/pages/styles.css' }),
      stylesheetFile ? h('link', { rel: 'stylesheet', href: '/demo-assets/' + stylesheetFile }) : null,
      menuScriptFile ? h('script', { src: '/demo-assets/' + menuScriptFile, defer: true }) : null),
    h('body', { class: 'm-0 bg-white font-sans text-base leading-relaxed text-foreground antialiased dark:bg-gray-950 dark:text-gray-100' },
      siteHeader(),
      h('main', null,
        h('header', { class: 'border-b border-border bg-linear-to-b from-secondary to-white dark:border-gray-800 dark:from-gray-900 dark:to-gray-950' },
          h('div', { class: container + ' grid items-center gap-12 py-16 sm:py-24 lg:grid-cols-12 lg:gap-12' },
            h('div', { class: 'min-w-0 space-y-6 lg:col-span-5' },
              h('p', { class: 'inline-flex rounded-full border border-primary/25 bg-white px-3 py-1 text-sm font-semibold text-primary dark:border-teal-800 dark:bg-gray-900 dark:text-teal-300' }, text('eyebrow')),
              h('h1', { class: 'text-5xl font-bold tracking-tight sm:text-6xl' }, text('name')),
              h('p', { class: 'max-w-xl text-xl text-muted-foreground sm:text-2xl dark:text-gray-300' }, text('pitch')), actions()),
            h('div', { class: 'min-w-0 lg:col-span-7' }, h('div', { class: frame }, picture('schedule', 'hero'))))),
        h('section', { class: container + ' pt-16 sm:pt-24', 'aria-labelledby': 'new' },
          h('h2', { id: 'new', class: sectionTitle }, text('new')),
          h('ul', { class: 'mt-8 grid gap-4 sm:gap-6 md:grid-cols-3' }, ...newKeys.map(key => h('li', { class: 'min-w-0' },
            h('a', { href: '#feature-' + key, class: `block h-full ${card} ${ring} ${motion} hover:border-primary hover:bg-secondary active:bg-teal-100 dark:hover:border-teal-400 dark:hover:bg-gray-800 dark:active:bg-gray-700` },
              h('span', { class: iconTile }, icon(key)), h('h3', { class: 'mt-4 text-lg font-semibold' }, text(key + 'Title')),
              h('p', { class: 'mt-2 ' + muted }, text(key + 'Lead'))))))),
        h('section', { class: container + ' py-16 sm:py-24', 'aria-labelledby': 'strengths' },
          h('h2', { id: 'strengths', class: sectionTitle }, text('strengths')),
          h('div', { class: 'mt-8 grid gap-4 sm:grid-cols-2 sm:gap-6 lg:grid-cols-4' }, ...(['data', 'standards', 'open', 'selfHost'] as const).map(key =>
            h('div', { class: card },
              h('span', { class: iconTile }, icon(key)), h('h3', { class: 'mt-4 text-lg font-semibold' }, text(key + 'Title')),
              h('p', { class: 'mt-2 ' + muted }, text(key + 'Body')))))),
        h('div', { class: 'border-y border-border bg-muted dark:border-gray-800 dark:bg-gray-900/50' },
          h('section', { class: container + ' py-16 sm:py-24', 'aria-labelledby': 'features' },
            h('h2', { id: 'features', class: sectionTitle }, text('features')),
            h('nav', { 'aria-labelledby': 'features', class: 'mt-8 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4' }, ...featureKeys.map(key =>
              h('a', { href: '#feature-' + key, class: `flex min-h-11 min-w-0 items-center gap-3 rounded-xl border border-border bg-white px-3 py-3 text-sm font-semibold ${ring} ${motion} hover:border-primary hover:bg-secondary active:bg-teal-100 sm:px-4 dark:border-gray-700 dark:bg-gray-900 dark:hover:border-teal-400 dark:hover:bg-gray-800 dark:active:bg-gray-700` },
                h('span', { class: 'shrink-0 text-primary dark:text-teal-300' }, icon(key)), h('span', { class: 'min-w-0' }, text(key + 'Title'))))))),
        h('div', { class: container + ' py-4 sm:py-8' }, ...featureKeys.map(feature)),
        h('section', { class: container + ' pt-8 pb-16 sm:pt-12 sm:pb-24', 'aria-labelledby': 'costs' },
          h('h2', { id: 'costs', class: sectionTitle }, text('costs')),
          h('p', { class: 'mt-4 max-w-3xl text-lg ' + muted }, text('costsLead')),
          h('div', { class: 'mt-8 grid gap-4 sm:gap-6 md:grid-cols-2' }, ...costKeys.map(cost))),
        h('div', { class: 'border-y border-border bg-muted dark:border-gray-800 dark:bg-gray-900/50' },
          h('section', { class: container + ' py-16 sm:py-24', 'aria-labelledby': 'security' },
            h('div', { class: 'flex items-center gap-4' }, h('span', { class: iconTile }, icon('security')),
              h('h2', { id: 'security', class: sectionTitle }, text('security'))),
            h('p', { class: 'mt-4 max-w-3xl text-lg ' + muted }, text('securityLead')),
            h('ul', { class: 'mt-8 grid gap-4 sm:grid-cols-2 sm:gap-6 lg:grid-cols-4' }, ...securityKeys.map(key => h('li', { class: card },
              h('h3', { class: 'text-lg font-semibold' }, text('security' + key + 'Title')),
              h('p', { class: 'mt-2 ' + muted }, text('security' + key + 'Body'))))))),
        h('div', { class: container + ' py-16 sm:py-24' },
          h('section', { class: 'rounded-3xl bg-primary px-6 py-12 text-white sm:px-12 sm:py-16 dark:bg-teal-950', 'aria-labelledby': 'explore' },
            h('h2', { id: 'explore', class: sectionTitle }, text('explore')),
            h('ol', { class: 'mt-8 grid gap-8 md:grid-cols-2 lg:grid-cols-4' }, ...[1, 2, 3, 4].map(step => h('li', { class: 'space-y-3' },
              h('span', { class: 'inline-flex h-11 w-11 items-center justify-center rounded-full bg-white text-lg font-bold text-teal-900', 'aria-hidden': 'true' }, step),
              h('h3', { class: 'text-lg font-semibold' }, text('step' + step + 'Title')), h('p', { class: 'text-teal-50' }, text('step' + step + 'Body'))))),
            h('div', { class: 'mt-10' }, actions(true))))),
      h('footer', { class: 'border-t border-border dark:border-gray-800' },
        h('div', { class: container + ' flex flex-wrap items-center gap-x-6 gap-y-1 py-6 text-sm' },
          ...[['/source', 'source'], [github ? github + '/blob/main/LICENSE' : '/source', 'license'],
            [github ? github + '/blob/main/docs/self-hosting.md' : '/source', 'selfHosting']].map(([href, key]) =>
            h('a', { href, class: footerLink }, text(key!))),
          buildLabelItem(`${footerLink} break-all`, !github && label.href ? { ...label, href: '/source' } : label),
          languages())))).toString();
}
