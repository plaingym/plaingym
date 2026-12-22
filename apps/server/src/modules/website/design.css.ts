// SPDX-License-Identifier: AGPL-3.0-only
import parse from 'css-tree/parser';
import walk from 'css-tree/walker';
import generate from 'css-tree/generator';
import type { CssNode, List, Url } from 'css-tree';
import { AppError } from '@plaingym/shared';
import { maxWebsiteDesignCssBytes, type WebsiteDesignCssRefusal } from '@plaingym/shared/contracts';

/**
 * Why a stylesheet was refused, for the admin to explain: it doesn't parse, is too large, imports another stylesheet,
 * names a file that isn't one of the design's assets, uses a legacy script hook, writes a name with an escape (which
 * could hide one of these), or holds text that would close a style element.
 */
export type DesignCssRefusal = WebsiteDesignCssRefusal;

export function refuseCss(reason: DesignCssRefusal, line?: number, detail?: string): never {
  throw new AppError('invalid_request', 'The stylesheet was refused.', { css: [reason],
    ...(line ? { line: [String(line)] } : {}), ...(detail ? { detail: [detail.slice(0, 100)] } : {}) });
}

/** Functions whose string arguments a browser loads as addresses; only `url()` with an asset name is allowed for those. */
const loadingFunctions = new Set(['image-set', '-webkit-image-set', 'image', 'cross-fade', '-webkit-cross-fade']);
/**
 * Functions a browser fills in while it applies the stylesheet, so a value inside a loading function can't be checked
 * here; so is any custom function (a dashed name).
 */
const substitutionFunctions = new Set(['var', 'env', 'attr', 'if', 'inherit']);
/**
 * Whether a loading function's arguments, at any depth, hold what could become an address unchecked: a string (other
 * than a `type()`'s, which names a file type), a substitution, or text the parser kept unparsed. Such a function is
 * refused even when the value would load nothing.
 */
function unchecked(children: List<CssNode>, parent: string): boolean {
  return children.some((child) => {
    if (child.type === 'String') return parent !== 'type';
    if (child.type === 'Raw') return true;
    if (child.type === 'Function') {
      const name = child.name.toLowerCase();
      // A dashed name is a custom function (`@function --name`), filled in like `var()`.
      return name.startsWith('--') || substitutionFunctions.has(name) || unchecked(child.children, name);
    }
    return 'children' in child && !!child.children && unchecked(child.children as List<CssNode>, parent);
  });
}
/** Functions that load from an address with no `url()` to check, or run script in old browsers. */
const forbiddenFunctions = new Map<string, DesignCssRefusal>([['src', 'url'], ['element', 'url'], ['-moz-element', 'url'], ['expression', 'script']]);
/** Text in a part the parser keeps unparsed that could load a file or hide a forbidden name. */
const rawHazards = ['\\', 'url(', 'src(', 'image(', 'image-set(', 'element(', 'expression', '@import', 'binding', 'behavior'];

const lineOf = (node: CssNode) => node.loc?.start.line;
const bytesOf = (text: string) => new TextEncoder().encode(text).length;
/** Parses a stylesheet in full (values, custom properties and preludes too), answering the line of each error. */
function parsed(source: string, positions: boolean) {
  const failures: number[] = [];
  const ast = parse(source, { positions, parseValue: true, parseCustomProperty: true, parseAtrulePrelude: true, parseRulePrelude: true,
    onParseError: (error) => { failures.push(error.line); } });
  return { ast, failures };
}

/**
 * Refuses what a stylesheet may not hold: `@import`, the legacy script hooks, functions that load from an address, names
 * written with escapes, and hazards in text the parser keeps unparsed. Each `url()` goes to `url` to check, except one in
 * an `@namespace` rule's prelude, which only names a namespace and loads nothing.
 */
function inspect(ast: CssNode, url: (node: Url) => void) {
  walk(ast, function visit(node) {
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
        if (loadingFunctions.has(name) && unchecked(node.children, name)) refuseCss('url', lineOf(node), node.name + '()');
        // Text ending `url(` that isn't a `url()`: no browser loads it, but nothing a design needs is written that way.
        if (name.endsWith('url')) refuseCss('url', lineOf(node), node.name + '()');
        break;
      }
      case 'PseudoClassSelector':
      case 'PseudoElementSelector': {
        if (node.children && node.name.toLowerCase().endsWith('url')) refuseCss('url', lineOf(node), ':' + node.name + '()');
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
        if (!(this.atrulePrelude && this.atrule?.name.toLowerCase() === 'namespace')) url(node);
        break;
      }
    }
  });
}

/**
 * Checks a gym's stylesheet with a CSS parser and rewrites it for serving. Refused: anything over the size limit or that
 * doesn't parse, `@import`, a `url()` that isn't one of `assets` (by its name, optionally written `./name`; `@namespace`'s
 * is allowed, since it loads nothing), the legacy script hooks (`expression()`, `behavior`, `-moz-binding`), names
 * written with escapes, and `</style` anywhere. Each allowed `url()` is rewritten to `assets/<file>`, the asset's
 * content-hashed file, relative to the stylesheet's own address. Answers the rewritten stylesheet and the asset names it uses.
 */
export function checkDesignCss(source: string, assets: ReadonlyMap<string, string>): { css: string; uses: ReadonlySet<string> } {
  if (bytesOf(source) > maxWebsiteDesignCssBytes) refuseCss('too_large');
  if (source.toLowerCase().includes('</style')) refuseCss('style_end');
  const { ast, failures } = parsed(source, true);
  if (failures.length) refuseCss('parse', failures[0]);
  const uses = new Set<string>();
  inspect(ast, (node) => {
    const written = node.value.trim(), name = written.startsWith('./') ? written.slice(2) : written, file = assets.get(name);
    if (!file) refuseCss('url', lineOf(node), node.value);
    uses.add(name);
    node.value = 'assets/' + file;
  });
  const css = generate(ast);
  // A second look, at what will be served, parsed again: nothing imports or closes a style element, the same checks
  // pass, and every `url()` names an asset's file. Text in strings isn't an address, so it isn't counted.
  const served = css.toLowerCase();
  if (served.includes('@import')) refuseCss('import', undefined, '@import');
  if (served.includes('</style')) refuseCss('style_end', undefined, '</style');
  const again = parsed(css, false), files = new Set([...assets.values()].map((file) => 'assets/' + file));
  if (again.failures.length) refuseCss('parse', undefined, 'the rewritten stylesheet');
  inspect(again.ast, (node) => { if (!files.has(node.value)) refuseCss('url', undefined, node.value); });
  return { css, uses };
}

/**
 * Loaded before a stylesheet that replaces the default theme: box sizing, no page margin, images that fit their
 * container, and the screen-reader-only text the pages use, which must stay hidden whatever the design. The skip link
 * (`pg-skip-link`) is kept off screen here too, by a rule that outweighs one class; `designGuardCss`'s stronger rule,
 * loaded after every design, covers the website in both modes (the design kit's pages load both).
 */
const offScreen = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0';
export const designBaseCss = '*,::before,::after{box-sizing:border-box}body{margin:0}img{max-width:100%;height:auto}'
  + `.sr-only{${offScreen}}`
  + '.focus\\:not-sr-only:focus{position:static;width:auto;height:auto;margin:0;overflow:visible;clip-path:none;white-space:normal}'
  + `.pg-skip-link:not(:focus){${offScreen}}.pg-skip-link:focus{display:block;padding:.75rem}`
  + 'summary{cursor:pointer}\n';

/**
 * Loaded after every design, in both modes. The footer's Source code link (`/source`) stays shown: each selector carries
 * two `:not(#…)` (two IDs' weight, though no element has those IDs), so a design's rules, `!important` ones included,
 * can't change the display, visibility or opacity of the footer, the link or the elements around it unless they are
 * written to outweigh two IDs on purpose. Other properties (size, position, colour) stay the design's to set. The
 * display values are the default theme's own, so the guard changes nothing on a page whose design leaves the footer alone.
 * The skip link (`pg-skip-link`) stays off screen until it has keyboard focus, by a rule of one ID's weight, so a
 * design's own link styles (`.pg-page a{position:static}`) don't show it on every page.
 */
const kept = ':not(#pg-keep):not(#pg-keep-source)', source = ':has(a[href="/source"])';
export const designGuardCss = `\n.pg-skip-link:not(:focus):not(#pg-keep){${offScreen}}\nbody>footer${kept}{display:block!important}`
  + `body>footer${kept} ${source}${kept}{visibility:visible!important;opacity:1!important}`
  + `body>footer${kept}>div${source}${kept}{display:grid!important}`
  + `body>footer${kept} nav${source}${kept}{display:block!important}`
  + `body>footer${kept} ul${source}${kept}{display:flex!important}`
  + `body>footer${kept} li${source}${kept}{display:list-item!important}`
  + `body>footer${kept} a[href="/source"]${kept}{display:inline-flex!important;visibility:visible!important;opacity:1!important}\n`;
/** Changes with the app's own CSS around a design, so a release that changes it gives designs new addresses. */
export const designFrameVersion = '3';
