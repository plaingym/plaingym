// SPDX-License-Identifier: AGPL-3.0-only
import parse from 'css-tree/parser';
import walk from 'css-tree/walker';
import generate from 'css-tree/generator';
import type { CssNode } from 'css-tree';
import { AppError } from '@plaingym/shared';
import { maxWebsiteDesignCssBytes } from '@plaingym/shared/contracts';

/**
 * Why a stylesheet was refused, for the admin to explain: it doesn't parse, is too large, imports another stylesheet,
 * names a file that isn't one of the design's assets, uses a legacy script hook, writes a name with an escape (which
 * could hide one of these), or holds text that would close a style element.
 */
export type DesignCssRefusal = 'parse' | 'too_large' | 'import' | 'url' | 'script' | 'escape' | 'style_end';

export function refuseCss(reason: DesignCssRefusal, line?: number, detail?: string): never {
  throw new AppError('invalid_request', 'The stylesheet was refused.', { css: [reason],
    ...(line ? { line: [String(line)] } : {}), ...(detail ? { detail: [detail.slice(0, 100)] } : {}) });
}

/** Functions whose string arguments a browser loads as addresses; only `url()` with an asset name is allowed for those. */
const loadingFunctions = new Set(['image-set', '-webkit-image-set', 'image', 'cross-fade', '-webkit-cross-fade']);
/** Functions that load from an address with no `url()` to check, or run script in old browsers. */
const forbiddenFunctions = new Map<string, DesignCssRefusal>([['src', 'url'], ['element', 'url'], ['-moz-element', 'url'], ['expression', 'script']]);
/** Text in a part the parser keeps unparsed that could load a file or hide a forbidden name. */
const rawHazards = ['\\', 'url(', 'src(', 'image(', 'image-set(', 'element(', 'expression', '@import', 'binding', 'behavior'];

const lineOf = (node: CssNode) => node.loc?.start.line;
const bytesOf = (text: string) => new TextEncoder().encode(text).length;

/**
 * Checks a gym's stylesheet with a CSS parser and rewrites it for serving. Refused: anything over the size limit or that
 * doesn't parse, `@import`, a `url()` that isn't one of `assets` (by its name, optionally written `./name`), the legacy
 * script hooks (`expression()`, `behavior`, `-moz-binding`), names written with escapes, and `</style` anywhere. Each
 * allowed `url()` is rewritten to `assets/<file>`, the asset's content-hashed file, relative to the stylesheet's own
 * address. Answers the rewritten stylesheet and the asset names it uses.
 */
export function checkDesignCss(source: string, assets: ReadonlyMap<string, string>): { css: string; uses: ReadonlySet<string> } {
  if (bytesOf(source) > maxWebsiteDesignCssBytes) refuseCss('too_large');
  if (source.toLowerCase().includes('</style')) refuseCss('style_end');
  const failures: number[] = [];
  const ast = parse(source, { positions: true, parseValue: true, parseCustomProperty: true, parseAtrulePrelude: true, parseRulePrelude: true,
    onParseError: (error) => { failures.push(error.line); } });
  if (failures.length) refuseCss('parse', failures[0]);
  const uses = new Set<string>();
  walk(ast, (node) => {
    switch (node.type) {
      case 'Atrule': {
        if (node.name.includes('\\')) refuseCss('escape', lineOf(node), '@' + node.name);
        if (node.name.toLowerCase() === 'import') refuseCss('import', lineOf(node));
        break;
      }
      case 'Declaration': {
        const property = node.property.toLowerCase();
        if (property.includes('\\')) refuseCss('escape', lineOf(node), node.property);
        // `*behavior` and `_behavior` are old browsers' hacks for the same property.
        if (property.endsWith('behavior') || property.endsWith('binding')) refuseCss('script', lineOf(node), node.property);
        break;
      }
      case 'Function': {
        const name = node.name.toLowerCase();
        if (name.includes('\\')) refuseCss('escape', lineOf(node), node.name);
        const forbidden = forbiddenFunctions.get(name);
        if (forbidden) refuseCss(forbidden, lineOf(node), node.name + '()');
        if (loadingFunctions.has(name) && node.children.some((child) => child.type === 'String')) refuseCss('url', lineOf(node), node.name + '()');
        break;
      }
      case 'Identifier': {
        if (node.name.includes('\\')) refuseCss('escape', lineOf(node), node.name);
        break;
      }
      case 'Raw': {
        const text = node.value.toLowerCase();
        const hazard = rawHazards.find((item) => text.includes(item));
        if (hazard) refuseCss(hazard === '\\' ? 'escape' : hazard === '@import' ? 'import' : hazard === 'expression' || hazard === 'binding' || hazard === 'behavior' ? 'script' : 'url', lineOf(node), hazard);
        break;
      }
      case 'Url': {
        const written = node.value.trim(), name = written.startsWith('./') ? written.slice(2) : written, file = assets.get(name);
        if (!file) refuseCss('url', lineOf(node), node.value);
        uses.add(name);
        node.value = 'assets/' + file;
        break;
      }
    }
  });
  const css = generate(ast);
  // A second look at what will be served: every address is an asset's, and nothing imports or closes a style element.
  const served = css.toLowerCase();
  if (served.includes('@import')) refuseCss('import');
  if (served.includes('</style')) refuseCss('style_end');
  if (served.split('url(').length !== served.split('url(assets/').length) refuseCss('url');
  return { css, uses };
}

/**
 * Loaded before a stylesheet that replaces the default theme: box sizing, no page margin, images that fit their
 * container, and the screen-reader-only text and skip link the pages use, which must stay hidden whatever the design.
 */
export const designBaseCss = '*,::before,::after{box-sizing:border-box}body{margin:0}img{max-width:100%;height:auto}'
  + '.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}'
  + '.focus\\:not-sr-only:focus{position:static;width:auto;height:auto;margin:0;overflow:visible;clip-path:none;white-space:normal}'
  + 'summary{cursor:pointer}\n';

/**
 * Loaded after every design: the footer's Source code link (`/source`) stays shown. Each selector carries two `:not(#…)`
 * (two IDs' weight, though no element has those IDs), so a design's rules, `!important` ones included, can't change the
 * display, visibility or opacity of the footer, the link or the elements around it unless they are written to outweigh
 * two IDs on purpose. Other properties (size, position, colour) stay the design's to set. The display values
 * are the default theme's own, so the guard changes nothing on a page whose design leaves the footer alone.
 */
const kept = ':not(#pg-keep):not(#pg-keep-source)', source = ':has(a[href="/source"])';
export const designGuardCss = `\nbody>footer${kept}{display:block!important}`
  + `body>footer${kept} ${source}${kept}{visibility:visible!important;opacity:1!important}`
  + `body>footer${kept}>div${source}${kept}{display:grid!important}`
  + `body>footer${kept} nav${source}${kept}{display:block!important}`
  + `body>footer${kept} ul${source}${kept}{display:flex!important}`
  + `body>footer${kept} li${source}${kept}{display:list-item!important}`
  + `body>footer${kept} a[href="/source"]${kept}{display:inline-flex!important;visibility:visible!important;opacity:1!important}\n`;
/** Changes with the app's own CSS around a design, so a release that changes it gives designs new addresses. */
export const designFrameVersion = '1';
