// SPDX-License-Identifier: AGPL-3.0-only
// The design kit: a zip with what someone (or an AI assistant) needs to write the website's stylesheet. It holds only
// what the public website shows and the gym's own design files: no member data and no secret.
import { archiveStream, type ArchiveEntry } from '../../areas/imports/export.zip.js';
import type { WebsiteDesignMode } from '@plaingym/shared/contracts';
import { designBaseCss, designGuardCss, sourceGuardCss } from './design.css.js';
import { publicLinks, renderSitePage, sitePages, siteThemeCss, viewPath, type ExtraPage, type SiteLinks, type SitePage,
  type SitePageInput } from './site.page.js';
import type { Site } from './service.js';
import contract from './structure-contract.json' with { type: 'json' };

export interface DesignKitInput {
  /** What each built-in page shows, as the admin's preview renders it: the draft's HTML, else the published design's. */
  readonly page: Omit<SitePageInput, 'page' | 'nonce' | 'stylesheet' | 'languages' | 'links'>;
  /** What each of the design's extra pages shows, each read for its own page (`site.design.page`), in navigation order. */
  readonly extras?: readonly Site[];
  readonly languages: (page: SitePage | ExtraPage) => SitePageInput['languages'];
  readonly design: { readonly mode: WebsiteDesignMode; readonly css: string | null; readonly assets: readonly { name: string; bytes: Uint8Array }[] };
  /** The default theme's shared stylesheet, as the website serves it. */
  readonly stylesheet: string;
}

/** A page's file in the kit's `pages/` folder: a built-in page by its name, an extra page as `p-<slug>`. */
const pageFile = (page: SitePage | ExtraPage) => typeof page === 'string' ? page + '.html' : `p-${page.slug}.html`;
/**
 * The kit's pages link each other's files, the kit's stylesheets and the design's files beside them; the gym's photos
 * keep their full public address.
 */
const kitLinks = (origin: string): SiteLinks => ({
  sourceStylesheet: () => '../reference/source-link.css', page: pageFile, theme: () => '../reference/gym-colors.css', photo: (id) => origin + publicLinks.photo(id),
  coachPhoto: (id) => origin + publicLinks.coachPhoto(id), designStylesheet: () => '../site.css', designAsset: (_version, name) => '../' + name,
});

const siteLink = '<link rel="stylesheet" href="../site.css"';
/**
 * One page as a file that opens from the unpacked kit: its stylesheets are the kit's, links between website pages lead
 * to the other files, and everything else on the gym's site (photos, the join page) keeps its full address. Gym text
 * can't hold these strings: the renderer escapes every quote in it.
 */
function snapshot(input: DesignKitInput, page: SitePage | ExtraPage, site: Site): string {
  const { origin } = input.page;
  let html = renderSitePage({ ...input.page, site, page, nonce: '', languages: input.languages(page), links: kitLinks(origin),
    stylesheet: { href: '../site.css', mode: input.design.mode } });
  if (input.design.mode === 'replace') html = html.replace(siteLink, '<link rel="stylesheet" href="../reference/base.css"/>' + siteLink);
  else html = html.replace('href="/public/pages/styles.css"', 'href="../reference/default-theme.css"');
  // The website adds the skip link's rule to the end of the design's stylesheet; here it is a file of its own, loaded after it.
  html = html.replace('</head>', '<link rel="stylesheet" href="../reference/guard.css"/></head>');
  // A link the gym's own HTML writes as a website page's address leads to that page's file too.
  for (const other of [...sitePages, ...extraPages(input)]) html = html.replaceAll(`href="${viewPath(other)}"`, `href="${pageFile(other)}"`);
  return html.replaceAll(' href="/', ` href="${origin}/`).replaceAll(' src="/', ` src="${origin}/`);
}
const extraPages = (input: DesignKitInput): ExtraPage[] => (input.extras ?? []).flatMap((site) => site.design?.page ? [{ slug: site.design.page.slug }] : []);

const text = (input: DesignKitInput, key: string, values?: Record<string, string>) => input.page.t('website/kit:' + key, values);

/** The kit's instructions, with a prompt ready to paste into an AI assistant. */
function readme(input: DesignKitInput): string {
  const gym = input.page.site.gym.name, say = (key: string) => text(input, key, { gym });
  const list = (keys: readonly string[]) => keys.map((key) => '- ' + say(key));
  return [
    '# ' + say('title'), '', say('intro'), '',
    '## ' + say('insideTitle'), '', ...list(['insideCss', 'insidePages', 'insideContract', 'insideReference', 'insideFiles']), '',
    '## ' + say('promptTitle'), '', say('promptHelp'), '', '```text',
    say('promptIntro'), '',
    ...list(['promptOnly', 'promptHtml', 'promptClasses', input.design.mode === 'replace' ? 'promptReplace' : 'promptExtend',
      'promptLimits', 'promptContrast', 'promptPhone', 'promptSource']), '',
    say('promptWish'), '```', '',
    '## ' + say('publishTitle'), '', ...['publishFiles', 'publishCss', 'publishPreview', 'publishLive'].map((key, i) => `${i + 1}. ${say(key)}`), '',
  ].join('\n');
}

const encoder = new TextEncoder();
function* files(input: DesignKitInput): Generator<readonly [string, string | Uint8Array]> {
  yield ['README.md', readme(input)];
  yield ['site.css', input.design.css ?? `/* ${text(input, 'starter')} */\n`];
  for (const asset of input.design.assets) yield [asset.name, asset.bytes];
  yield ['structure-contract.json', JSON.stringify(contract, null, 2) + '\n'];
  yield ['reference/default-theme.css', input.stylesheet];
  yield ['reference/gym-colors.css', siteThemeCss(input.page.site.gym.primaryColor)];
  yield ['reference/base.css', designBaseCss];
  yield ['reference/guard.css', designGuardCss];
  yield ['reference/source-link.css', sourceGuardCss];
  for (const page of sitePages) yield [`pages/${pageFile(page)}`, snapshot(input, page, input.page.site)];
  for (const site of input.extras ?? []) if (site.design?.page) {
    const page = { slug: site.design.page.slug };
    yield [`pages/${pageFile(page)}`, snapshot(input, page, site)];
  }
}
/**
 * The kit as a zip stream. Every file is written before this returns: the stream is read after the request was
 * answered, outside the request's language, which the translator and the pages' dates and amounts read.
 */
export function designKit(input: DesignKitInput): ReadableStream<Uint8Array> {
  const written = [...files(input)];
  async function* body(content: string | Uint8Array) { yield typeof content === 'string' ? encoder.encode(content) : content; }
  async function* entries(): AsyncGenerator<ArchiveEntry> {
    for (const [name, content] of written) yield { name, body: body(content) };
  }
  return archiveStream(entries());
}
