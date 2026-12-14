// SPDX-License-Identifier: AGPL-3.0-only
// The design kit: a zip with what someone (or an AI assistant) needs to write the website's stylesheet. It holds only
// what the public website shows and the gym's own design files: no member data and no secret.
import { archiveStream, type ArchiveEntry } from '../../areas/imports/export.zip.js';
import type { WebsiteDesignMode } from '@plaingym/shared/contracts';
import { designBaseCss } from './design.css.js';
import { pagePath, renderSitePage, sitePages, siteThemeCss, siteThemeVersion, type SitePage, type SitePageInput } from './site.page.js';
import contract from './structure-contract.json' with { type: 'json' };

export interface DesignKitInput {
  /** What each page shows, as the website renders it. */
  readonly page: Omit<SitePageInput, 'page' | 'nonce' | 'stylesheet' | 'languages'>;
  readonly languages: (page: SitePage) => SitePageInput['languages'];
  readonly design: { readonly mode: WebsiteDesignMode; readonly css: string | null; readonly assets: readonly { name: string; bytes: Uint8Array }[] };
  /** The default theme's shared stylesheet, as the website serves it. */
  readonly stylesheet: string;
}

const siteLink = '<link rel="stylesheet" href="../site.css"';
/**
 * One page as a file that opens from the unpacked kit: its stylesheets are the kit's, links between website pages lead
 * to the other files, and everything else on the gym's site (photos, the join page) keeps its full address. Gym text
 * can't hold these strings: the renderer escapes every quote in it.
 */
function snapshot(input: DesignKitInput, page: SitePage): string {
  const { origin, site } = input.page;
  let html = renderSitePage({ ...input.page, page, nonce: '', languages: input.languages(page), stylesheet: { href: '../site.css', mode: input.design.mode } });
  if (input.design.mode === 'replace') html = html.replace(siteLink, '<link rel="stylesheet" href="../reference/base.css"/>' + siteLink);
  else html = html.replace('href="/public/pages/styles.css"', 'href="../reference/default-theme.css"')
    .replace(`href="/website/theme.css?v=${siteThemeVersion(site.gym.primaryColor)}"`, 'href="../reference/gym-colors.css"');
  for (const other of sitePages) html = html.replaceAll(`href="${pagePath(other)}"`, `href="${other}.html"`);
  return html.replaceAll(' href="/', ` href="${origin}/`).replaceAll(' src="/', ` src="${origin}/`);
}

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
  for (const page of sitePages) yield [`pages/${page}.html`, snapshot(input, page)];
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
