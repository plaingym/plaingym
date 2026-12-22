// SPDX-License-Identifier: AGPL-3.0-only
import { jsx as h } from 'hono/jsx';
import { shortHash } from '../../public/short-hash.js';
import { addressLines, telephoneHref } from '../../public/pages/page.js';
import type { Translator } from '@plaingym/shared';
import { formatMoney } from '../../core/money.js';
import { buildLabel, buildLabelItem } from '../../areas/health/build-label.js';
import { currentFormattingLocale, currentLanguage } from '../../core/context-locale.js';
import { languageSwitcher, type LanguageChoice } from '../../public/language.page.js';
import type { Site, SiteClass, SitePlan, SiteSession } from './service.js';
import { renderPart, type CompiledPart, type PartValues } from './partials.js';
import { sourceGuardCss } from './design.css.js';

// The shared public stylesheet is built from the classes in every public page file, including this one
// (`public/links/styles.build.mjs`). Write class names out in full: a class assembled at runtime won't compile.
// The `pg-` classes compile to nothing: they are the hooks a stylesheet can target, listed in `structure-contract.json`.
type Node = ReturnType<typeof h>;
export type SitePage = 'home' | 'programs' | 'schedule' | 'plans' | 'coaches' | 'contact';
export const sitePages: readonly SitePage[] = ['home', 'programs', 'schedule', 'plans', 'coaches', 'contact'];
export const pagePath = (page: SitePage) => page === 'home' ? '/' : '/' + page;
/** One of the gym's own pages from its design, at `/p/<slug>`. */
export interface ExtraPage { readonly slug: string }
export const extraPagePath = (slug: string) => '/p/' + slug;
const isExtra = (page: SitePage | ExtraPage): page is ExtraPage => typeof page !== 'string';
/** A website page's public address. */
export const viewPath = (page: SitePage | ExtraPage) => isExtra(page) ? extraPagePath(page.slug) : pagePath(page);

/**
 * The addresses a page links and loads: the website's own pages, the gym's colors and photos, and its design's
 * stylesheet and files. The public website uses `publicLinks`; the admin's preview passes `previewLinks`, which stay
 * staff-only and work while the website is off; the design kit passes its own files. The page's metadata (canonical
 * address, Open Graph, structured data) always names the public addresses.
 */
export interface SiteLinks {
  /** A built-in page or one of the design's extra pages. */
  readonly page: (page: SitePage | ExtraPage) => string;
  /** The gym colors' stylesheet, by its content version. */
  readonly theme: (version: string) => string;
  readonly photo: (photoId: string) => string;
  readonly coachPhoto: (staffProfileId: string) => string;
  /** The guard of the Source code link's strip, linked before the theme and a design (`sourceGuardCss`). */
  readonly sourceStylesheet: () => string;
  /** The design's stylesheet, by the design's version. */
  readonly designStylesheet: (version: string) => string;
  /** One of the design's files: its name and its content-hashed file, below the design's version. */
  readonly designAsset: (version: string, name: string, file: string) => string;
}
/** Names the guard's exact rules, so a release that changes them gives the stylesheet a new address. */
export const sourceGuardVersion = shortHash(sourceGuardCss);
export const publicLinks: SiteLinks = {
  sourceStylesheet: () => '/website/source-link.css?v=' + sourceGuardVersion,
  page: viewPath, theme: (version) => '/website/theme.css?v=' + version, photo: (id) => '/website/photos/' + id,
  coachPhoto: (id) => '/website/coaches/' + id + '/photo', designStylesheet: (version) => '/website/style.css?v=' + version,
  designAsset: (_version, _name, file) => '/website/assets/' + file,
};
const previewPath = '/api/website/design/preview';
/** The admin's preview: every address is a staff-only one, and its menu stays in the preview. */
export const previewLinks: SiteLinks = {
  sourceStylesheet: () => '/api/website/source-link.css',
  page: (page) => isExtra(page) ? previewPath + '?p=' + encodeURIComponent(page.slug) : page === 'home' ? previewPath : previewPath + '?page=' + page,
  theme: (version) => '/api/website/theme.css?v=' + version, photo: (id) => '/api/website/photos/' + id,
  coachPhoto: (id) => '/api/staff/profiles/' + id + '/photo', designStylesheet: (version) => `${previewPath}/${version}/style.css`,
  designAsset: (version, _name, file) => `${previewPath}/${version}/assets/${file}`,
};
const primaryButton = 'pg-button pg-button-primary inline-flex min-h-11 items-center justify-center rounded-lg bg-primary px-5 py-3 text-center font-semibold text-primary-foreground no-underline';
const outlineButton = 'pg-button pg-button-secondary inline-flex min-h-11 items-center justify-center rounded-lg border border-border bg-background px-5 py-3 text-center font-semibold text-foreground no-underline';
const card = 'pg-card min-w-0 rounded-xl border border-border bg-card p-4 text-card-foreground sm:p-6';
const heading = 'pg-section-title text-xl font-bold sm:text-2xl';
const pageTitle = 'pg-title text-3xl font-bold';
const textLink = 'pg-link inline-flex min-h-11 items-center underline';

export interface SitePageInput {
  /** A built-in page, or one of the design's extra pages (`site.design.page` holds it). */
  readonly page: SitePage | ExtraPage;
  readonly site: Site;
  readonly t: Translator;
  /** The gym's canonical origin, for canonical links, Open Graph and structured data. */
  readonly origin: string;
  /** The response's CSP nonce, for the structured-data block. */
  readonly nonce: string;
  /** The language switcher's choices; absent while the gym has it off. */
  readonly languages?: readonly LanguageChoice[] | undefined;
  /** The language the page's address names (`?lang=`), which its canonical address then keeps. */
  readonly addressLanguage?: string | undefined;
  /** Whether the gym has private lessons on, so the footer and page buttons link `/privates`. */
  readonly privates?: boolean;
  /** A stylesheet to link in place of the design's own, for a copy of the page that sits beside its file (the design kit). */
  readonly stylesheet?: { readonly href: string; readonly mode: 'extend' | 'replace' };
  /** The addresses the page links and loads; the public website's by default. */
  readonly links?: SiteLinks;
}
const linksOf = (input: SitePageInput) => input.links ?? publicLinks;
const textFor = (t: Translator) => (key: string, values?: Record<string, string | number>) => t('website/site:' + key, values);

/** `HH:MM` wall time in the gym's own zone, as written; formatting only, no conversion between zones. */
export function wallTime(localStartTime: string, offsetMinutes: number, locale = currentFormattingLocale()) {
  const [hours, minutes] = localStartTime.split(':').map(Number) as [number, number];
  const at = Date.UTC(2000, 0, 1, hours, minutes + offsetMinutes);
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(at);
}
/** Weekday 0 is Sunday (2023-01-01 was one). */
export const weekdayName = (weekday: number, locale = currentFormattingLocale()) =>
  new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(Date.UTC(2023, 0, 1 + weekday));
/** A photo's public address, for the page's metadata. */
const photoUrl = publicLinks.photo;
/** Versioned by the logo file, so the address survives settings saves (search engines and open pages keep it). */
const logoUrl = (site: Site) => '/public/pages/logo/' + site.gym.logoVersion;

/** Structured data for search engines: the gym as a schema.org `LocalBusiness`. */
export function localBusiness(site: Site, origin: string) {
  const address = site.gym.address, street = [address.line1, address.line2].filter(Boolean).join(', ');
  const postal = Object.fromEntries(Object.entries({ streetAddress: street, addressLocality: address.city, addressRegion: address.region,
    postalCode: address.postalCode, addressCountry: address.country }).filter(([, value]) => value));
  const description = site.content.tagline ?? site.content.about?.slice(0, 300);
  return {
    '@context': 'https://schema.org', '@type': 'LocalBusiness', name: site.gym.name, url: origin + '/',
    ...(description ? { description } : {}),
    ...(site.content.phone ? { telephone: site.content.phone } : {}), ...(site.content.email ? { email: site.content.email } : {}),
    ...(site.gym.logoVersion ? { logo: origin + logoUrl(site) } : {}),
    ...(site.content.photos.length ? { image: site.content.photos.map((photo) => origin + photoUrl(photo.id)) } : {}),
    ...(Object.keys(postal).length ? { address: { '@type': 'PostalAddress', ...postal } } : {}),
  };
}
/** JSON for an inline data block: nothing in it can close the script element or start markup. */
export const scriptJson = (value: unknown) => JSON.stringify(value)
  .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

function describe(input: SitePageInput) {
  const text = textFor(input.t), { content, gym } = input.site;
  if (isExtra(input.page)) return text('description.page', { gym: gym.name, page: input.site.design?.page?.title ?? '' });
  const fallback = text('description.' + input.page, { gym: gym.name });
  if (input.page !== 'home') return fallback;
  const about = content.about?.replace(/\s+/g, ' ').trim();
  return content.tagline ?? (about ? (about.length > 160 ? about.slice(0, 157).trimEnd() + '…' : about) : fallback);
}

/** The built-in pages, then the design's extra pages in its order. */
function navigation(input: SitePageInput, label: string, listClass: string, linkClass: string) {
  const text = textFor(input.t), { page: address } = linksOf(input), current = address(input.page);
  const links = [...sitePages.map((page) => [address(page), text('nav.' + page)] as const),
    ...(input.site.design?.pages ?? []).map((page) => [address({ slug: page.slug }), page.title] as const)];
  return h('nav', { class: 'pg-nav', 'aria-label': label }, h('ul', { class: listClass }, ...links.map(([href, name]) =>
    h('li', null, h('a', href === current ? { href, class: linkClass + ' font-bold underline', 'aria-current': 'page' } : { href, class: linkClass }, name)))));
}

/** The address of the design's stylesheet the page links, or null for the default theme alone. */
function designStylesheet(input: SitePageInput) {
  const design = input.site.design;
  if (!design?.css) return null;
  return { href: linksOf(input).designStylesheet(design.version), mode: design.mode };
}
/** What the gym's HTML placeholders show: its details, the app's own addresses, its design's assets and the built-in blocks. */
function partValues(input: SitePageInput): PartValues {
  const { site } = input, { content, gym } = site, design = site.design, links = linksOf(input);
  const texts = new Map<string, string | null>([['gym.name', gym.name], ['gym.tagline', content.tagline], ['gym.phone', content.phone],
    ['gym.email', content.email], ['gym.address', addressLines(gym.address).join(', ') || null]]);
  const urls = new Map<string, string | null>([...sitePages.map((page) => ['links.' + page, links.page(page)] as const),
    ['links.join', '/join'], ['links.trial', '/trial'], ['links.dropIn', '/drop-in'], ['links.privates', input.privates ? '/privates' : null],
    ['links.portal', '/portal'], ['links.phone', content.phone ? telephoneHref(content.phone) : null], ['links.email', content.email ? 'mailto:' + content.email : null],
    ['gym.logo', gym.logoVersion ? logoUrl(site) : null]]);
  // The preview names a design's assets below its own staff-only folder, since a draft's are private.
  return { text: (name) => texts.get(name), url: (name) => urls.get(name), block: (name) => block(input, name),
    asset: (name) => { const file = design?.assets.get(name); return design && file ? links.designAsset(design.version, name, file) : null; } };
}
/** A gym's HTML part, its placeholders filled, in its container. */
const partial = (input: SitePageInput, part: CompiledPart, tag: string, className: string) =>
  h(tag, { class: className, dangerouslySetInnerHTML: { __html: renderPart(part, partValues(input)) } });

function layout(input: SitePageInput, content: Node) {
  const text = textFor(input.t), { site, origin } = input, extra = isExtra(input.page) ? site.design?.page : undefined;
  const title = input.page === 'home' ? site.gym.name : (extra ? extra.title : text('nav.' + (input.page as SitePage))) + ' · ' + site.gym.name;
  const description = describe(input), base = origin + viewPath(input.page), image = site.content.photos[0];
  const inLanguage = (tag: string) => base + '?lang=' + encodeURIComponent(tag);
  // Each language's own address is its own canonical page; the address without one follows the visitor.
  const url = input.languages && input.addressLanguage ? inLanguage(input.addressLanguage) : base;
  const alternates = input.languages ? [...input.languages.map((choice) => h('link', { rel: 'alternate', hreflang: choice.tag, href: inLanguage(choice.tag) })),
    h('link', { rel: 'alternate', hreflang: 'x-default', href: base })] : [];
  const structured = input.page === 'home' || input.page === 'contact';
  const links = linksOf(input), design = input.stylesheet ?? designStylesheet(input), { header, footer } = site.design?.partials ?? {};
  // Tailwind's base styles drop link underlines; the current page's link gets one back.
  const navLink = 'pg-nav-link flex min-h-11 items-center whitespace-nowrap rounded-md px-3 hover:bg-muted lg:px-2';
  const lines = addressLines(site.gym.address);
  // With a design's stylesheet the Source code link leaves the footer for a strip of its own at the end of the page,
  // which the app styles and the design can't (`sourceGuardCss`).
  const footerLinks = [['/trial', 'trial', 'pg-core-link'], ['/drop-in', 'dropIn', 'pg-core-link'], ...(input.privates ? [['/privates', 'privates', 'pg-core-link']] : []),
    ['/join', 'join', 'pg-core-link'], ['/portal', 'signIn', 'pg-sign-in'], ...(design ? [] : [['/source', 'source', '']])];
  return '<!doctype html>' + h('html', { lang: currentLanguage() },
    h('head', null, h('meta', { charset: 'utf-8' }), h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
      h('title', null, title), h('meta', { name: 'description', content: description }),
      h('link', { rel: 'canonical', href: url }), ...alternates,
      h('meta', { property: 'og:type', content: 'website' }), h('meta', { property: 'og:site_name', content: site.gym.name }),
      h('meta', { property: 'og:title', content: title }), h('meta', { property: 'og:description', content: description }),
      h('meta', { property: 'og:url', content: url }),
      image ? h('meta', { property: 'og:image', content: origin + photoUrl(image.id) }) : null,
      // The guard of the Source code link's strip comes before every other stylesheet, so its layer is the page's first.
      design ? h('link', { rel: 'stylesheet', href: links.sourceStylesheet() }) : null,
      // A design that replaces the default theme brings its own base reset in its stylesheet; one that extends it loads last.
      ...(design?.mode === 'replace' ? [] : [h('link', { rel: 'stylesheet', href: '/public/pages/styles.css' }),
        h('link', { rel: 'stylesheet', href: links.theme(siteThemeVersion(site.gym.primaryColor)) })]),
      design ? h('link', { rel: 'stylesheet', href: design.href }) : null,
      structured ? h('script', { type: 'application/ld+json', nonce: input.nonce, dangerouslySetInnerHTML: { __html: scriptJson(localBusiness(site, origin)) } }) : null),
    h('body', { class: (isExtra(input.page) ? 'pg-page pg-page-extra' : 'pg-page pg-page-' + input.page) + ' m-0 flex min-h-dvh flex-col bg-background text-foreground' },
      h('a', { href: '#main', class: 'pg-skip-link sr-only focus:not-sr-only focus:block focus:p-3' }, text('skip')),
      h('header', { class: 'pg-header relative border-b border-border bg-background' },
        h('div', { class: 'pg-header-inner mx-auto flex w-full max-w-5xl items-center justify-between gap-3 px-4 py-2 sm:px-6' },
          // A design's header partial takes the brand's place; the navigation and sign-in stay the app's.
          header ? partial(input, header, 'div', 'pg-partial pg-partial-header min-w-0 break-words')
            : h('a', { href: links.page('home'), class: 'pg-brand flex min-h-11 min-w-0 items-center gap-3 font-bold no-underline' },
              site.gym.logoVersion ? h('img', { src: logoUrl(site), alt: '', width: 40, height: 40, class: 'pg-logo h-10 w-10 shrink-0 object-contain' }) : null,
              h('span', { class: 'pg-brand-name min-w-0 break-words' }, site.gym.name)),
          // Signing in is navigation, so it is an outline button: the page's own primary is its main call to action.
          // The desktop navigation keeps its width, so its links stay on one row; a long gym name wraps instead. With a
          // design's extra pages it may wrap onto more rows instead of widening the page.
          h('div', { class: site.design?.pages.length ? 'pg-header-actions hidden min-w-0 items-center gap-2 lg:flex' : 'pg-header-actions hidden shrink-0 items-center gap-2 lg:flex' },
            navigation(input, text('nav.label'), 'flex flex-wrap items-center justify-end gap-1', navLink),
            h('a', { href: '/portal', class: 'pg-sign-in ' + outlineButton + ' shrink-0 whitespace-nowrap' }, text('signIn'))),
          // Without script: the menu is a disclosure that opens below the header on phones and tablets.
          h('details', { class: 'pg-menu shrink-0 lg:hidden' },
            h('summary', { class: 'pg-menu-button flex min-h-11 min-w-11 cursor-pointer list-none items-center justify-center rounded-md border border-border px-4 font-medium' }, text('menu')),
            h('div', { class: 'pg-menu-panel absolute inset-x-0 top-full z-10 space-y-2 border-b border-border bg-background px-4 py-3 shadow-md' },
              navigation(input, text('nav.label'), 'grid gap-1', navLink),
              h('a', { href: '/portal', class: 'pg-sign-in ' + outlineButton + ' w-full' }, text('signIn')))))),
      h('main', { id: 'main', class: 'pg-main mx-auto w-full max-w-5xl flex-1 space-y-10 px-4 py-8 sm:px-6 sm:py-12' }, content),
      h('footer', { class: 'pg-footer bg-secondary text-secondary-foreground' },
        h('div', { class: 'pg-footer-inner mx-auto grid w-full max-w-5xl gap-6 px-4 py-8 sm:grid-cols-2 sm:px-6' },
          // A design's footer partial takes the contact block's place; the links, the version and Source code stay the app's.
          footer ? partial(input, footer, 'div', 'pg-partial pg-partial-footer min-w-0 space-y-1 break-words')
            : h('div', { class: 'pg-footer-contact min-w-0 space-y-1' }, h('p', { class: 'pg-footer-name break-words font-semibold' }, site.gym.name),
              ...lines.map((line) => h('p', { class: 'pg-footer-address break-words' }, line)),
              site.content.phone ? h('p', null, h('a', { href: telephoneHref(site.content.phone), class: 'pg-phone ' + textLink }, site.content.phone)) : null,
              site.content.email ? h('p', { class: 'break-all' }, h('a', { href: 'mailto:' + site.content.email, class: 'pg-email ' + textLink }, site.content.email)) : null),
          h('nav', { class: 'pg-footer-links', 'aria-label': text('footer.label') }, h('ul', { class: 'flex flex-wrap gap-x-4' },
            ...footerLinks.map(([href, key, hook]) => h('li', null, h('a', { href, class: hook ? hook + ' ' + textLink : textLink }, text(key!)))),
            h('li', { class: 'pg-version' }, buildLabelItem(undefined, buildLabel(undefined, undefined, input.t), { visibleName: true })))),
          input.languages ? h('div', { class: 'pg-language min-w-0 sm:col-span-2' }, languageSwitcher(input.languages, text('language'))) : null)),
      // The `body`'s last element. A list, so its styles fit more than one link.
      design ? h('ul', { class: 'pg-source' }, h('li', null, h('a', { href: '/source' }, text('source')))) : null)).toString();
}

/** The page's calls to action: trying a class is the primary, except on the memberships page, where joining is. */
function calls(input: SitePageInput, extra = false, joinFirst = false) {
  const text = textFor(input.t);
  const trial = h('a', { href: '/trial', class: 'pg-core-link ' + (joinFirst ? outlineButton : primaryButton) }, text('trial'));
  const join = h('a', { href: '/join', class: 'pg-core-link ' + (joinFirst ? primaryButton : outlineButton) }, text('join'));
  return h('div', { class: 'pg-actions flex flex-col gap-3 sm:flex-row sm:flex-wrap' },
    ...(joinFirst ? [join, trial] : [trial, join]),
    extra ? h('a', { href: '/drop-in', class: 'pg-core-link ' + outlineButton }, text('dropIn')) : null,
    extra && input.privates ? h('a', { href: '/privates', class: 'pg-core-link ' + outlineButton }, text('privates')) : null);
}
const section = (hook: string, title: string, ...children: (Node | null)[]) =>
  h('section', { class: 'pg-section ' + hook + ' space-y-4' }, h('h2', { class: heading }, title), ...children);
/** An empty list's state: what is missing, as a title. */
const empty = (message: string) => h('p', { class: 'pg-empty ' + card + ' font-semibold' }, message);

type Line = Pick<SiteClass, 'name' | 'localStartTime' | 'durationMinutes' | 'tags' | 'coach' | 'programIds'>;
/** A date as a heading, such as "Wednesday, Nov 4"; `date` is a calendar date, so the zone is fixed. */
const dateHeading = (date: string) =>
  new Intl.DateTimeFormat(currentFormattingLocale(),{ weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC' }).format(Date.parse(date + 'T00:00:00Z'));
const changeHooks: Record<SiteSession['change'], string> = { cancelled: 'pg-class-cancelled', one_off: 'pg-class-one-off', moved: 'pg-class-moved' };
/** One class or session. `program` is the program whose card holds the line, so its name isn't repeated under it; a tag
 * or program that only repeats the class's own name is left out too. Only the name of a cancelled session is struck through, not
 * its badge. */
function classLine(item: Line, input: SitePageInput, programNames: ReadonlyMap<string, string>, day: number | null, change?: SiteSession['change'], program?: string) {
  const text = textFor(input.t);
  const time = text('timeRange', { start: wallTime(item.localStartTime, 0), end: wallTime(item.localStartTime, item.durationMinutes) });
  const same = (tag: string) => tag.trim().toLocaleLowerCase() === item.name.trim().toLocaleLowerCase();
  const names = item.programIds.filter((id) => id !== program).map((id) => programNames.get(id)).filter((name): name is string => !!name && !same(name));
  return h('li', { class: 'pg-class ' + (change ? changeHooks[change] + ' ' : '') + 'min-w-0 space-y-1 border-t border-border py-3 first:border-t-0' },
    h('p', { class: 'pg-class-time font-semibold' }, day !== null ? text('dayTime', { day: weekdayName(day), time }) : time),
    h('p', { class: 'pg-class-name break-words' }, change === 'cancelled' ? h('span', { class: 'line-through' }, item.name) : item.name,
      change ? h('span', { class: 'pg-class-badge ml-2 inline-block rounded bg-muted px-2 py-0.5 text-sm font-semibold' }, text('change.' + change)) : null,
      ...item.tags.filter((tag) => !same(tag)).map((tag) => h('span', { class: 'pg-class-tag ml-2 inline-block rounded bg-muted px-2 py-0.5 text-sm' }, tag))),
    item.coach ? h('p', { class: 'pg-class-coach break-words text-muted-foreground' }, text('coach', { name: item.coach })) : null,
    names.length ? h('p', { class: 'pg-class-programs break-words text-sm text-muted-foreground' }, names.join(' · ')) : null);
}

function home(input: SitePageInput) {
  const text = textFor(input.t), { site } = input, [hero, ...gallery] = site.content.photos, custom = site.design?.partials.hero, links = linksOf(input);
  const lines = addressLines(site.gym.address);
  return [
    // A design's hero partial takes the hero's place, its heading included; the photos after the first stay in the gallery.
    custom ? partial(input, custom, 'section', 'pg-hero pg-partial pg-partial-hero min-w-0 space-y-4 break-words')
      : h('section', { class: 'pg-hero grid items-center gap-6 md:grid-cols-2' },
        h('div', { class: 'pg-hero-text min-w-0 space-y-4' },
          h('h1', { class: 'pg-title break-words text-3xl font-bold sm:text-4xl' }, site.gym.name),
          site.content.tagline ? h('p', { class: 'pg-tagline break-words text-lg text-muted-foreground' }, site.content.tagline) : null,
          calls(input), h('p', null, h('a', { href: '/portal', class: 'pg-sign-in ' + textLink }, text('memberSignIn')))),
        hero ? h('img', { src: links.photo(hero.id), alt: hero.alt, width: 800, height: 600, class: 'pg-hero-photo aspect-[4/3] h-auto w-full rounded-xl object-cover' }) : null),
    site.content.about ? section('pg-about', text('about'), h('p', { class: 'whitespace-pre-line break-words' }, site.content.about)) : null,
    site.programs.length ? section('pg-programs', text('nav.programs'),
      h('ul', { class: 'pg-program-chips flex flex-wrap gap-2' }, ...site.programs.map((program) =>
        h('li', { class: 'pg-program-chip wrap-anywhere rounded-full bg-secondary px-4 py-2 text-secondary-foreground' }, program.name))),
      h('p', null, h('a', { href: links.page('schedule'), class: textLink }, text('seeSchedule')))) : null,
    gallery.length ? section('pg-gallery', text('photos'), h('ul', { class: 'pg-gallery-list grid grid-cols-2 gap-3 sm:grid-cols-3' }, ...gallery.map((photo) =>
      h('li', { class: 'pg-gallery-item min-w-0' }, h('img',{ src: links.photo(photo.id), alt: photo.alt, width: 400, height: 300, loading: 'lazy', class: 'aspect-[4/3] h-auto w-full rounded-lg object-cover' }))))) : null,
    lines.length ? section('pg-visit', text('visit'), h('address', { class: 'pg-address not-italic' }, ...lines.map((line) => h('p', { class: 'break-words' }, line))),
      h('p', null, h('a', { href: links.page('contact'), class: textLink }, text('directions')))) : null,
  ];
}
/** The programs with their weekly classes: the programs page's list and the `{{programs}}` block. */
function programList(input: SitePageInput) {
  const text = textFor(input.t), { site } = input, names = new Map(site.programs.map((program) => [program.id, program.name]));
  return site.programs.length ? h('ul', { class: 'pg-program-list grid items-start gap-4 md:grid-cols-2' }, ...site.programs.map((program) => {
    const classes = site.classes.filter((item) => item.programIds.includes(program.id));
    return h('li', { class: 'pg-program-card ' + card + ' space-y-2' }, h('h2', { class: 'pg-card-title break-words text-xl font-semibold' }, program.name),
      classes.length ? h('ul', { class: 'pg-class-list' }, ...classes.map((item) => classLine(item, input, names, item.weekday, undefined, program.id))) : h('p', { class: 'pg-empty text-muted-foreground' }, text('noProgramClasses')));
  })) : empty(text('noPrograms'));
}
function programsPage(input: SitePageInput) {
  const text = textFor(input.t), { site } = input;
  return [h('h1', { class: pageTitle }, text('nav.programs')), site.programs.length ? h('p', { class: 'pg-intro' }, text('programsIntro')) : null,
    programList(input), calls(input)];
}
/** This week's cancelled, one-off and moved sessions by date, or nothing when the week runs as the timetable says. */
function weekChanges(input: SitePageInput, names: ReadonlyMap<string, string>) {
  const text = textFor(input.t), { sessions } = input.site;
  if (!sessions.length) return null;
  const dates = [...new Set(sessions.map((session) => session.date))];
  return section('pg-week', text('thisWeek'), h('p', { class: 'pg-intro' }, text('thisWeekIntro')),
    h('div', { class: 'pg-date-list grid items-start gap-4 md:grid-cols-2 lg:grid-cols-3' }, ...dates.map((date) =>
      h('section', { class: 'pg-date-card ' + card }, h('h3', { class: 'pg-card-title text-lg font-semibold' }, dateHeading(date)),
        h('ul', { class: 'pg-class-list' }, ...sessions.filter((session) => session.date === date).map((session) => classLine(session, input, names, null, session.change)))))));
}
/** The time zone line, the weekly timetable and this week's changes: the schedule page's body and the `{{schedule}}` block. */
function timetable(input: SitePageInput) {
  const text = textFor(input.t), { site } = input, names = new Map(site.programs.map((program) => [program.id, program.name]));
  const days = [...new Set(site.classes.map((item) => item.weekday))];
  return [
    // This week's one-off sessions show times too, so the time zone line stays with them.
    days.length || site.sessions.length ? h('p', { class: 'pg-intro' }, text('scheduleIntro', { timezone: site.gym.timezone })) : null,
    days.length ? h('div', { class: 'pg-day-list grid items-start gap-4 md:grid-cols-2 lg:grid-cols-3' }, ...days.map((day) =>
      h('section', { class: 'pg-day-card ' + card }, h('h2', { class: 'pg-card-title text-lg font-semibold' }, weekdayName(day)),
        h('ul', { class: 'pg-class-list' }, ...site.classes.filter((item) => item.weekday === day).map((item) => classLine(item, input, names, null))))))
      : empty(text('noClasses')),
    weekChanges(input, names)];
}
function schedulePage(input: SitePageInput) {
  const text = textFor(input.t);
  return [h('h1', { class: pageTitle }, text('nav.schedule')), ...timetable(input),
    h('p', null, text('bookInPortal'), ' ', h('a', { href: '/portal', class: 'pg-sign-in ' + textLink }, text('memberSignIn'))), calls(input)];
}
function planLine(plan: SitePlan, input: SitePageInput) {
  const text = textFor(input.t), money = (cents: number) => formatMoney(cents, plan.currency, currentFormattingLocale());
  const price = text(plan.interval === 'annual' ? 'perYear' : 'perMonth', { amount: money(plan.amountCents) });
  return h('li', { class: 'pg-plan-card ' + card + ' space-y-2' }, h('h2', { class: 'pg-card-title break-words text-xl font-semibold' }, plan.name),
    h('p', { class: 'pg-plan-price text-2xl font-bold' }, plan.plusTax ? text('plusTax', { price }) : price),
    plan.trialDays ? h('p', { class: 'pg-plan-term' }, text('trialDays', { days: plan.trialDays })) : null,
    plan.signupFeeCents ? h('p', { class: 'pg-plan-term' }, text('signupFee', { amount: money(plan.signupFeeCents) })) : null,
    plan.commitmentMonths ? h('p', { class: 'pg-plan-term' }, text('commitment', { months: plan.commitmentMonths })) : null);
}
/** The memberships with their prices and terms: the plans page's list and the `{{plans}}` block. */
function planList(input: SitePageInput) {
  const text = textFor(input.t), { site } = input;
  return site.plans.length ? h('ul', { class: 'pg-plan-list grid gap-4 sm:grid-cols-2 lg:grid-cols-3' },...site.plans.map((plan) => planLine(plan, input))) : empty(text('noPlans'));
}
function plansPage(input: SitePageInput) {
  const text = textFor(input.t), { site } = input;
  return [h('h1', { class: pageTitle }, text('nav.plans')), site.plans.length ? h('p', { class: 'pg-intro' }, text('plansIntro')) : null,
    planList(input), calls(input, true, site.plans.length > 0)];
}
/** The public coach profiles: the coaches page's list and the `{{coaches}}` block. */
function coachList(input: SitePageInput) {
  const text = textFor(input.t), { site } = input;
  return site.coaches.length ? h('ul', { class: 'pg-coach-list grid gap-4 md:grid-cols-2' }, ...site.coaches.map((coach) =>
    h('li', { class: 'pg-coach-card ' + card + ' flex min-w-0 flex-col gap-4 sm:flex-row' },
      coach.photo ? h('img', { src: linksOf(input).coachPhoto(coach.id), alt: '', width: 96, height: 96, loading: 'lazy', class: 'pg-coach-photo h-24 w-24 shrink-0 rounded-full object-cover' }) : null,
      h('div', { class: 'min-w-0 space-y-2' }, h('h2', { class: 'pg-card-title break-words text-xl font-semibold' }, coach.displayName),
        coach.rank ? h('p', { class: 'pg-coach-rank break-words text-muted-foreground' }, coach.rank) : null,
        coach.bio ? h('p', { class: 'pg-coach-bio whitespace-pre-line break-words' }, coach.bio) : null)))) : empty(text('noCoaches'));
}
function coachesPage(input: SitePageInput) {
  const text = textFor(input.t);
  return [h('h1', { class: pageTitle }, text('nav.coaches')), coachList(input), calls(input)];
}
function contactPage(input: SitePageInput) {
  const text = textFor(input.t), { site } = input, lines = addressLines(site.gym.address), { phone, email } = site.content;
  // The map search takes the stored country code: the name shown on the page changes with the visitor's language.
  const { country, ...street } = site.gym.address;
  const query = [...addressLines(street), country].filter(Boolean).join(', ');
  const map = lines.length ? 'https://www.openstreetmap.org/search?query=' + encodeURIComponent(query) : null;
  return [h('h1', { class: pageTitle }, text('nav.contact')),
    h('div', { class: 'pg-contact-list grid gap-4 md:grid-cols-2' },
      h('section', { class: 'pg-contact-block pg-location ' + card + ' space-y-2' }, h('h2', { class: 'pg-card-title text-xl font-semibold' }, text('location')),
        lines.length ? h('address', { class: 'pg-address not-italic' }, ...lines.map((line) => h('p', { class: 'break-words' }, line))) : h('p', { class: 'pg-empty font-semibold' }, text('noAddress')),
        map ? h('p', null, h('a', { href: map, rel: 'noreferrer', class: textLink }, text('openMap'))) : null),
      h('section', { class: 'pg-contact-block pg-contact-details ' + card + ' space-y-2' }, h('h2', { class: 'pg-card-title text-xl font-semibold' }, text('contact')),
        phone ? h('p', { class: 'break-all' }, h('a', { href: telephoneHref(phone), class: 'pg-phone ' + textLink }, text('phone', { phone }))) : null,
        email ? h('p', { class: 'break-all' }, h('a', { href: 'mailto:' + email, class: 'pg-email ' + textLink }, text('email', { email }))) : null,
        !phone && !email ? h('p', { class: 'pg-empty font-semibold' }, text('noContact')) : null)),
    calls(input, true)];
}
/**
 * A plain look for an extra page's own headings, lists, links and wrappers at any depth; a built-in block keeps its own.
 * A block's container is a `div`, so the `div` rule skips it as well as what is inside. A list's `type` is read from
 * `data-list` (`partials.ts`): CSS matches the `type` attribute without regard to case. A `details` is spaced only
 * while open: its hidden content still follows the `summary`, so closed it would keep a gap under it.
 */
const pageText = [
  '[&_div]:not-[.pg-block]:not-in-[.pg-block]:space-y-4 [&_section]:not-in-[.pg-block]:space-y-4',
  '[&_article]:not-in-[.pg-block]:space-y-4 [&_aside]:not-in-[.pg-block]:space-y-4 [&_nav]:not-in-[.pg-block]:space-y-4',
  '[&_blockquote]:not-in-[.pg-block]:space-y-4 [&_figure]:not-in-[.pg-block]:space-y-4 [&_details[open]]:not-in-[.pg-block]:space-y-4',
  '[&_li]:not-in-[.pg-block]:space-y-4 [&_dd]:not-in-[.pg-block]:space-y-4',
  '[&_td]:not-in-[.pg-block]:space-y-4 [&_th]:not-in-[.pg-block]:space-y-4',
  '[&_a]:not-in-[.pg-block]:underline',
  '[&_h1]:not-in-[.pg-block]:text-3xl [&_h1]:not-in-[.pg-block]:font-bold',
  '[&_h2]:not-in-[.pg-block]:text-2xl [&_h2]:not-in-[.pg-block]:font-bold',
  '[&_h3]:not-in-[.pg-block]:text-xl [&_h3]:not-in-[.pg-block]:font-semibold',
  '[&_h4]:not-in-[.pg-block]:text-lg [&_h4]:not-in-[.pg-block]:font-semibold',
  '[&_h5]:not-in-[.pg-block]:text-lg [&_h5]:not-in-[.pg-block]:font-semibold',
  '[&_h6]:not-in-[.pg-block]:text-lg [&_h6]:not-in-[.pg-block]:font-semibold',
  '[&_ol]:not-in-[.pg-block]:list-decimal [&_ol]:not-in-[.pg-block]:pl-6',
  '[&_ul]:not-in-[.pg-block]:list-disc [&_ul]:not-in-[.pg-block]:pl-6',
  '[&_ol[data-list=a]]:not-in-[.pg-block]:list-[lower-alpha] [&_ol[data-list=A]]:not-in-[.pg-block]:list-[upper-alpha]',
  '[&_ol[data-list=i]]:not-in-[.pg-block]:list-[lower-roman] [&_ol[data-list=I]]:not-in-[.pg-block]:list-[upper-roman]',
].join(' ');
/**
 * One of the design's extra pages: its title as the heading, the gym's HTML, and the calls to action. Under the default
 * theme the HTML's own headings, lists, links and tables get a plain look; a wide table scrolls inside itself.
 */
function extraPage(input: SitePageInput) {
  const page = input.site.design?.page;
  if (!page) return [];
  return [h('h1', { class: pageTitle + ' break-words' }, page.title),
    partial(input, page.part, 'div', 'pg-partial pg-partial-page min-w-0 space-y-4 break-words ' + pageText + ' [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto'),
    calls(input)];
}
/** Each built-in block's container, written in full. */
const blockClasses: ReadonlyMap<string, string> = new Map([['actions', 'pg-block pg-block-actions'], ['schedule', 'pg-block pg-block-schedule space-y-8'],
  ['plans', 'pg-block pg-block-plans'], ['coaches', 'pg-block pg-block-coaches'], ['programs', 'pg-block pg-block-programs']]);
/** A built-in block in a gym's HTML, with the app's own markup, hooks and data; an unknown one is nothing. */
function block(input: SitePageInput, name: string): string {
  const content = name === 'actions' ? [calls(input)] : name === 'schedule' ? timetable(input) : name === 'plans' ? [planList(input)]
    : name === 'coaches' ? [coachList(input)] : name === 'programs' ? [programList(input)] : null;
  const className = blockClasses.get(name);
  return content && className ? String(h('div', { class: className }, ...content)) : '';
}
const pages: Record<SitePage, (input: SitePageInput) => (Node | null)[]> = {
  home, programs: programsPage, schedule: schedulePage, plans: plansPage, coaches: coachesPage, contact: contactPage,
};
/**
 * One website page as a complete HTML document. Every gym-supplied string is escaped by the JSX renderer; a design's
 * HTML parts were rebuilt through the allow-list in `partials.ts` and only their placeholders are filled here.
 */
export function renderSitePage(input: SitePageInput): string {
  const content = isExtra(input.page) ? extraPage(input) : pages[input.page](input);
  return layout(input, h('div', { class: 'pg-content space-y-8' }, ...content));
}

/** Hash the rendered colors so restoring an older settings revision cannot reuse a different theme's URL. */
export const siteThemeVersion = (primary: string | null) =>
  shortHash(siteThemeCss(primary));

/** Validated colors only: nothing a gym types can reach the stylesheet except a `#rrggbb` value. */
export function siteThemeCss(primary: string | null) {
  const valid = (color: string | null): color is string => !!color && /^#[0-9a-f]{6}$/i.test(color);
  const foreground = (color: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16) / 255).map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4) as [number, number, number];
    return r * 0.2126 + g * 0.7152 + b * 0.0722 > 0.179 ? '#000000' : '#ffffff';
  };
  const tint = valid(primary) ? '#' + [1, 3, 5].map((i) => Math.round(parseInt(primary.slice(i, i + 2), 16) * 0.1 + 255 * 0.9).toString(16).padStart(2, '0')).join('') : null;
  const rules = valid(primary) && tint ? [`--color-primary:${primary}`, `--color-primary-foreground:${foreground(primary)}`,
    `--color-secondary:${tint}`, `--color-secondary-foreground:${foreground(tint)}`] : [];
  return rules.length ? `:root{${rules.join(';')}}` : '';
}
