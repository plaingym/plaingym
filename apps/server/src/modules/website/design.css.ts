// SPDX-License-Identifier: AGPL-3.0-only
import parse from 'css-tree/parser';
import walk from 'css-tree/walker';
import generate from 'css-tree/generator';
import type { CssNode, List, Url } from 'css-tree';
import { AppError } from '@plaingym/shared';
import { maxWebsiteDesignCssBytes, type WebsiteDesignCssRefusal } from '@plaingym/shared/contracts';

/**
 * The cascade layer of `sourceGuardCss`. A design may not name it: its rules would then be in the guard's own layer,
 * where the more specific one wins.
 */
export const sourceGuardLayer = 'pg-source-guard';

/**
 * Why a stylesheet was refused, for the admin to explain: it doesn't parse, is too large, imports another stylesheet,
 * names a file that isn't one of the design's assets, uses a legacy script hook, writes a name with an escape (which
 * could hide one of these), holds text that would close a style element, or names the app's own cascade layer.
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
 * refused even when the value would load nothing. `clean` keeps the arguments already found to hold none of these, so
 * loading functions nested in each other read each one once.
 */
function unchecked(children: List<CssNode>, parent: string, clean: WeakSet<List<CssNode>>): boolean {
  if (clean.has(children)) return false;
  const found = children.some((child) => {
    if (child.type === 'String') return parent !== 'type';
    if (child.type === 'Raw') return true;
    if (child.type === 'Function') {
      const name = child.name.toLowerCase();
      // A dashed name is a custom function (`@function --name`), filled in like `var()`.
      return name.startsWith('--') || substitutionFunctions.has(name) || unchecked(child.children, name, clean);
    }
    return 'children' in child && !!child.children && unchecked(child.children as List<CssNode>, parent, clean);
  });
  if (!found) clean.add(children);
  return found;
}
/** Functions that load from an address with no `url()` to check, or run script in old browsers. */
const forbiddenFunctions = new Map<string, DesignCssRefusal>([['src', 'url'], ['element', 'url'], ['-moz-element', 'url'], ['expression', 'script']]);
/** Text in a part the parser keeps unparsed that could load a file or hide a forbidden name. */
const rawHazards = ['\\', 'url(', 'src(', 'image(', 'image-set(', 'element(', 'expression', '@import', 'binding', 'behavior'];

const lineOf = (node: CssNode) => node.loc?.start.line;
const bytesOf = (text: string) => new TextEncoder().encode(text).length;
/**
 * Parses a stylesheet in full (values, custom properties and preludes too). The parse ends at its first error, whose line
 * goes to `refused`: css-tree would recover and read on, at a cost for each error that grows with the file, on the one
 * thread every request waits for.
 */
function parsed(source: string, positions: boolean, refused: (line?: number) => never): CssNode {
  try {
    return parse(source, { positions, parseValue: true, parseCustomProperty: true, parseAtrulePrelude: true, parseRulePrelude: true,
      onParseError: (error) => { throw error; } });
  } catch (error) {
    return refused((error as { line?: number }).line);
  }
}

/**
 * Refuses what a stylesheet may not hold: `@import`, the legacy script hooks, functions that load from an address, names
 * written with escapes, and hazards in text the parser keeps unparsed. Each `url()` goes to `url` to check, except one in
 * an `@namespace` rule's prelude, which only names a namespace and loads nothing.
 */
function inspect(ast: CssNode, url: (node: Url) => void) {
  const clean = new WeakSet<List<CssNode>>();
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
        if (loadingFunctions.has(name) && unchecked(node.children, name, clean)) refuseCss('url', lineOf(node), node.name + '()');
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
      // A name in `@layer`, dotted for a sublayer (`a.b`).
      case 'Layer': {
        if (node.name.includes('\\')) refuseCss('escape', lineOf(node), node.name);
        if (node.name.split('.').includes(sourceGuardLayer)) refuseCss('layer', lineOf(node), node.name);
        break;
      }
      case 'Raw': {
        const text = node.value.toLowerCase();
        if (text.includes('@layer') && text.includes(sourceGuardLayer)) refuseCss('layer', lineOf(node), sourceGuardLayer);
        const hazard = rawHazards.find((item) => text.includes(item));
        if (hazard) refuseCss(hazard === '\\' ? 'escape' : hazard === '@import' ? 'import' : hazard === 'expression' || hazard === 'binding' || hazard === 'behavior' ? 'script' : 'url', lineOf(node), hazard);
        break;
      }
      case 'Url': {
        // Matched, not lowercased: a name can be as long as the file, and is read for every address in its prelude.
        if (!(this.atrulePrelude && /^namespace$/i.test(this.atrule?.name ?? ''))) url(node);
        break;
      }
    }
  });
}

/**
 * Checks a gym's stylesheet with a CSS parser and rewrites it for serving. Refused: anything over the size limit, that
 * doesn't parse or that is nested too deep to read, `@import`, a `url()` that isn't one of `assets` (by its name, optionally written `./name`; `@namespace`'s
 * is allowed, since it loads nothing), the legacy script hooks (`expression()`, `behavior`, `-moz-binding`), names
 * written with escapes, the app's own layer in any `@layer`, and `</style` anywhere. Each allowed `url()` is rewritten to `assets/<file>`, the asset's
 * content-hashed file, relative to the stylesheet's own address. Answers the rewritten stylesheet and the asset names it uses.
 */
export function checkDesignCss(source: string, assets: ReadonlyMap<string, string>): { css: string; uses: ReadonlySet<string> } {
  try {
    return checked(source, assets);
  } catch (error) {
    // The parser, the walk and the generator recurse, so a stylesheet nested very deep runs any of them out of stack.
    if (error instanceof RangeError) refuseCss('parse');
    throw error;
  }
}
function checked(source: string, assets: ReadonlyMap<string, string>): { css: string; uses: ReadonlySet<string> } {
  if (bytesOf(source) > maxWebsiteDesignCssBytes) refuseCss('too_large');
  if (source.toLowerCase().includes('</style')) refuseCss('style_end');
  const ast = parsed(source, true, (line) => refuseCss('parse', line));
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
  const again = parsed(css, false, () => refuseCss('parse', undefined, 'the rewritten stylesheet'));
  const files = new Set([...assets.values()].map((file) => 'assets/' + file));
  inspect(again, (node) => { if (!files.has(node.value)) refuseCss('url', undefined, node.value); });
  return { css, uses };
}

/**
 * Loaded before a stylesheet that replaces the default theme: box sizing, no page margin, images that fit their
 * container, and the screen-reader-only text the pages use, which must stay hidden whatever the design. The skip link
 * (`pg-skip-link`) is kept off screen here too, by a rule that outweighs one class; `designGuardCss`'s stronger rule,
 * loaded after every design, covers the website in both modes (the design kit's pages load it too).
 */
const offScreen = 'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0';
export const designBaseCss = '*,::before,::after{box-sizing:border-box}body{margin:0}img{max-width:100%;height:auto}'
  + `.sr-only{${offScreen}}`
  + '.focus\\:not-sr-only:focus{position:static;width:auto;height:auto;margin:0;overflow:visible;clip-path:none;white-space:normal}'
  + `.pg-skip-link:not(:focus){${offScreen}}.pg-skip-link:focus{display:block;padding:.75rem}`
  + 'summary{cursor:pointer}\n';

/** The height of the Source code link's strip: its link and its top border. */
const stripHeight = 45;
/**
 * The room for the open phone menu between the header (`100%`) and the strip, and never less than half the screen. A
 * menu a design places on the screen or the page instead has that one's height as `100%`, so the last part is then
 * larger than any screen and nothing is limited.
 */
const menuRoom = (unit: 'vh' | 'dvh') =>
  `max-height:max(50${unit},calc(100${unit} - 100% - ${stripHeight}px),calc((100% - 75${unit})*200))`;

/**
 * Loaded after every design, in both modes: the skip link (`pg-skip-link`) stays off screen until it has keyboard
 * focus, by a rule of one ID's weight (though no element has that ID), so a design's own link styles
 * (`.pg-page a{position:static}`) don't show it on every page.
 */
export const designGuardCss = `\n.pg-skip-link:not(:focus):not(#pg-keep){${offScreen}}\n`;

// The strip and its link: the `pg-source` list the pages end with. No other element is `body`'s own child with that class.
const strip = 'body>.pg-source', item = strip + '>li', link = item + '>a';
/** A rule whose declarations all carry `!important`, which in the first layer of a page outranks every later rule. */
const rule = (selectors: readonly string[], declarations: string) =>
  `${selectors.join(',')}{${declarations.split(';').map((declaration) => declaration + '!important').join(';')}}`;
/** The text's look, which `all:initial` above it would leave to the browser. */
const text = 'font:400 14px/20px sans-serif;direction:ltr;unicode-bidi:isolate';
/**
 * The guard of the Source code link on a page with a design, in a stylesheet linked before the default theme and the
 * design. Its one cascade layer is then the page's first, and `!important` in the first layer outranks `!important` in
 * every later layer and outside layers, whatever the selector: a design can't undo such a rule. A design may not name
 * the layer (`checkDesignCss`).
 *
 * The strip is reset to nothing (`all:initial`, which doesn't cover `direction` and `unicode-bidi`), styled again, and
 * kept the last thing drawn. It is sticky, so a design that would put it above the screen or beside it (negative
 * margins, a reversed or sideways `body`) leaves it at that edge. `html` and `body` don't keep what would cut it off or
 * disable it: a design's vertical overflow, containment, offsets, clipping, masks, inertness, zoom, `z-index`, 3D
 * drawing or vertical writing; and both stay at least a screen tall, so a `body` that scrolls by itself can still be
 * scrolled to its end.
 * Their pseudo-elements are drawn behind the page, and a page transition, which is drawn over it, lasts half a second.
 * Their `display`, `opacity`, margins, padding, transforms and horizontal overflow stay the design's: CSS that makes the
 * whole page invisible or untouchable, leaves it no room, or moves `body` or the room inside it off screen, hides the
 * strip with it.
 */
export const sourceGuardCss = `@layer ${sourceGuardLayer}{\n`
  + [
    rule(['html', 'body'], 'overflow-y:visible;contain:none;content-visibility:visible;inset:auto;clip-path:none;mask:none;-webkit-mask:none;-webkit-mask-box-image:none;mask-border:none;'
      // A lowered `body` would go under the pseudo-elements of `html`, in 3D a raised element is drawn over the strip,
      // and a page written vertically runs sideways.
      + 'interactivity:auto;zoom:1;z-index:auto;transform-style:flat;writing-mode:horizontal-tb;scroll-marker-group:none'),
    // At least a screen tall, `html` too for a `body` without a box of its own: the strip can only stick inside its
    // parent. Both heights: a browser without `dvh` keeps the first.
    // No columns on `html`: the strip can only span those of its own parent, and would end up in one beside the screen.
    rule(['html'], 'position:static;columns:auto;min-height:100vh;min-height:100dvh'),
    rule(['body'], 'position:relative;min-width:200px;min-height:100vh;min-height:100dvh'),
    rule(['html::before', 'html::after', 'body::before', 'body::after'], 'z-index:-1'),
    // A see-through or transformed `body` keeps the strip's `z-index` to itself, so nothing beside `body` may be drawn
    // over it: a `z-index` needs a position to apply to these two, and `head` can be shown like any element.
    rule(['html::before', 'html::after'], 'position:fixed'),
    rule(['head'], 'display:none'),
    // A rule of its own: a browser without scroll buttons drops the whole rule.
    rule(['html::scroll-button(*)', 'body::scroll-button(*)'], 'display:none'),
    // So are scroll markers, whose group comes after the strip and would be drawn over it.
    rule(['html::scroll-marker-group', 'body::scroll-marker-group'], 'display:none'),
    // A page transition covers the page while any of its animations is unfinished, so each ends half a second in.
    rule(['', '-group(*)', '-image-pair(*)', '-old(*)', '-new(*)'].map((part) => 'html::view-transition' + part),
      'animation-duration:.5s;animation-delay:0s;animation-iteration-count:1;animation-play-state:running;'
      + 'animation-timeline:auto;animation-trigger:none;transition:none'),
    // A rule of its own, for the browsers that nest transition groups.
    rule(['html::view-transition-group-children(*)'], 'animation-duration:.5s;animation-delay:0s;animation-iteration-count:1;'
      + 'animation-play-state:running;animation-timeline:auto;animation-trigger:none;transition:none'),
    rule([strip, item, link], 'all:initial'),
    rule([strip], 'display:flex;flex-wrap:wrap;justify-content:center;align-items:flex-start;column-gap:16px;box-sizing:border-box;'
      + 'position:sticky;top:0;left:0;right:0;z-index:2147483647;order:2147483647;clear:both;flex:none;align-self:stretch;'
      // No wider than the screen, so a `body` made wider than it keeps the link in view.
      + `justify-self:stretch;grid-column:1/-1;column-span:all;min-width:200px;max-width:100vw;min-height:${stripHeight}px;padding:0 16px;`
      + 'border-top:1px solid #7d918d;background:#ffffff;color:#172524;scroll-snap-align:end;' + text),
    // Sticky too: in a `body` laid out sideways the strip is as tall as the page, and the link follows the scrolling.
    rule([item], 'display:block;position:sticky;top:0'),
    rule([link], 'display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;min-width:44px;'
      + 'min-height:44px;padding:0 8px;color:#155e55;text-decoration:underline;cursor:pointer;' + text),
    rule([link + ':focus-visible'], 'outline:2px solid #155e55;outline-offset:-2px'),
    rule([strip, item, link].flatMap((element) => [element + '::before', element + '::after']), 'content:none;display:none'),
    rule([strip, item, link].flatMap((element) => [element + '::first-line', element + '::first-letter']), 'all:unset'),
    rule([strip + ' ::selection'], 'color:#ffffff;background:#155e55'),
    // The one rule here a design may undo. The open phone menu scrolls inside itself above the strip, which would
    // otherwise be drawn over its last entries on a short page. Without `!important` in the page's first layer it gives
    // way to every design rule, in a layer or not. A menu in the page's flow has no limit, since a percentage of a
    // height set by the content doesn't apply. Both heights: a browser without `dvh` keeps the first.
    `:where(.pg-menu-panel){${menuRoom('vh')};${menuRoom('dvh')};overflow-y:auto}`,
  ].join('\n') + '\n}\n';
/** Changes with the app's own CSS around a design, so a release that changes it gives designs new addresses. */
export const designFrameVersion = '4';
