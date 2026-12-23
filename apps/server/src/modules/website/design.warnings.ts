// SPDX-License-Identifier: AGPL-3.0-only
// Warnings about a stylesheet that was accepted: nothing here refuses one (`design.css.ts` does that).
import parse from 'css-tree/parser';
import walk from 'css-tree/walker';
import generate from 'css-tree/generator';
import type { CssNode, Declaration, Rule } from 'css-tree';
import { parseDocument } from 'htmlparser2';
import { contrast, textContrast, toHex } from '@plaingym/shared/brand';
import { maxWebsiteDesignWarnings, type WebsiteDesignWarning } from '@plaingym/shared/contracts';
import contract from './structure-contract.json' with { type: 'json' };

type ParsedNode = ReturnType<typeof parseDocument>['children'][number];
/** The hooks a stylesheet can style. The app's guard styles the Source code strip (`pg-source`) over any rule of a design's. */
const hooks = new Set(contract.hooks.map((entry) => entry.hook).filter((hook) => hook !== 'pg-source'));
/** The only ID the website's pages carry: the `main` landmark the skip link leads to. */
const pageIds = new Set(['main']);
/** WCAG AA asks less of large text: from 24 CSS pixels, or from about 18.66 when bold. */
const largeTextContrast = 3;
/** What a CSS percentage counts out of. */
const fullPercent = 100;
/**
 * The longest `:root` variable that is followed, far longer than a color or a size. Every rule naming one reads its
 * value again, so a long one would be read thousands of times.
 */
const longestVariable = 200;
/** CSS pixels in one of each font size unit that doesn't depend on what is around the element. */
const unitPixels: Readonly<Record<string, number>> = { px: 1, rem: 16, pt: 4 / 3 };
/** The font size keywords that always make large text, in CSS pixels. */
const keywordPixels: Readonly<Record<string, number>> = { 'x-large': 24, 'xx-large': 32, 'xxx-large': 48 };

type Rgb = readonly [number, number, number];
const named: Readonly<Record<string, string>> = {
  black: '000000', white: 'ffffff', gray: '808080', grey: '808080', silver: 'c0c0c0', red: 'ff0000', maroon: '800000',
  yellow: 'ffff00', olive: '808000', lime: '00ff00', green: '008000', aqua: '00ffff', cyan: '00ffff', teal: '008080',
  blue: '0000ff', navy: '000080', fuchsia: 'ff00ff', magenta: 'ff00ff', purple: '800080', orange: 'ffa500', pink: 'ffc0cb',
  brown: 'a52a2a', gold: 'ffd700', beige: 'f5f5dc', ivory: 'fffff0', whitesmoke: 'f5f5f5', lightgray: 'd3d3d3',
  lightgrey: 'd3d3d3', darkgray: 'a9a9a9', darkgrey: 'a9a9a9', dimgray: '696969', dimgrey: '696969', crimson: 'dc143c',
  darkred: '8b0000', darkblue: '00008b', darkgreen: '006400', lightblue: 'add8e6', lightyellow: 'ffffe0',
};
const fromHex = (hex: string): Rgb => [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16)) as unknown as Rgb;

function hslToRgb(hue: number, saturation: number, lightness: number): Rgb {
  const channel = (n: number) => {
    const k = (n + (((hue % 360) + 360) % 360) / 30) % 12;
    return Math.round(255 * (lightness - saturation * Math.min(lightness, 1 - lightness) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [channel(0), channel(8), channel(4)];
}
/** An opaque color's channels, or undefined for anything this can't tell (a translucent one included). */
function colorOf(node: CssNode): Rgb | undefined {
  if (node.type === 'Identifier') {
    const hex = named[node.name.toLowerCase()];
    return hex ? fromHex(hex) : undefined;
  }
  if (node.type === 'Hash') {
    const value = node.value.toLowerCase();
    if (!/^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(value)) return undefined;
    const long = value.length <= 4 ? [...value].map((digit) => digit + digit).join('') : value;
    return long.length === 8 && long.slice(6) !== 'ff' ? undefined : fromHex(long);
  }
  if (node.type !== 'Function') return undefined;
  const name = node.name.toLowerCase(), values: { value: number; percent: boolean }[] = [];
  for (const part of node.children.toArray()) {
    if (part.type === 'Operator') continue;
    if (part.type === 'Number') values.push({ value: Number(part.value), percent: false });
    else if (part.type === 'Percentage') values.push({ value: Number(part.value), percent: true });
    else if (part.type === 'Dimension' && part.unit.toLowerCase() === 'deg') values.push({ value: Number(part.value), percent: false });
    else return undefined;
  }
  if (values.length < 3 || values.length > 4) return undefined;
  const alpha = values[3];
  if (alpha && alpha.value < (alpha.percent ? fullPercent : 1)) return undefined;
  const [first, second, third] = values as [typeof values[number], typeof values[number], typeof values[number]];
  if (name === 'rgb' || name === 'rgba') {
    const channel = (entry: typeof first) => Math.max(0, Math.min(255, Math.round(entry.percent ? entry.value * 2.55 : entry.value)));
    return [channel(first), channel(second), channel(third)];
  }
  if (name === 'hsl' || name === 'hsla') {
    const share = (entry: typeof first) => Math.max(0, Math.min(1, entry.value / fullPercent));
    return hslToRgb(first.value, share(second), share(third));
  }
  return undefined;
}

const parts = (value: Declaration['value']) => value.type === 'Value' ? value.children.toArray() : [];
type Variables = ReadonlyMap<string, readonly CssNode[]>;
/** The single part a value comes to, following `var()` names the stylesheet itself sets on `:root`. */
function single(nodes: readonly CssNode[], variables: Variables, depth = 0): CssNode | undefined {
  const [node] = nodes;
  if (nodes.length !== 1 || !node) return undefined;
  if (node.type !== 'Function' || node.name.toLowerCase() !== 'var') return node;
  const [name] = node.children.toArray();
  const set = name?.type === 'Identifier' ? variables.get(name.name) : undefined;
  return set && depth < 5 ? single(set, variables, depth + 1) : undefined;
}

/** The rule's winning declaration of one of `properties`: the last, unless an earlier one is `!important`. */
function winner(declarations: readonly Declaration[], properties: readonly string[]) {
  let found: Declaration | undefined;
  for (const item of declarations)
    if (properties.includes(item.property.toLowerCase()) && (!found?.important || item.important)) found = item;
  return found;
}
/** The text contrast the rule's own font size and weight call for. */
function neededContrast(declarations: readonly Declaration[], variables: Variables) {
  const of = (property: string) => {
    const found = winner(declarations, [property]);
    return found ? single(parts(found.value), variables) : undefined;
  };
  const size = of('font-size'), weight = of('font-weight');
  const pixels = size?.type === 'Dimension' ? Number(size.value) * (unitPixels[size.unit.toLowerCase()] ?? 0)
    : size?.type === 'Identifier' ? keywordPixels[size.name.toLowerCase()] ?? 0 : 0;
  const bold = weight?.type === 'Number' ? Number(weight.value) >= 700 : weight?.type === 'Identifier' && weight.name.toLowerCase() === 'bold';
  return pixels >= 24 || (bold && pixels >= 18.66) ? largeTextContrast : textContrast;
}

/** Whether the rule puts a picture or gradient behind its text, which shows whatever color it also states. */
const pictured = (declarations: readonly Declaration[]) => declarations.some((item) => {
  const property = item.property.toLowerCase();
  if (property !== 'background' && property !== 'background-image') return false;
  return parts(item.value).some((node) => node.type === 'Url'
    || (node.type === 'Function' && /gradient|image|^url$/i.test(node.name))
    || (property === 'background-image' && !(node.type === 'Identifier' && node.name.toLowerCase() === 'none')));
});

const declarationsOf = (rule: Rule) => rule.block.children.toArray().filter((node): node is Declaration => node.type === 'Declaration');
const selectorText = (rule: Rule) => generate(rule.prelude);

/** The class and ID names a design's own HTML gives its elements, which the pages then carry. */
export interface HtmlNames { readonly classes: ReadonlySet<string>; readonly ids: ReadonlySet<string> }
/** The class and ID names written in the design's HTML parts (each part's source as stored). */
export function htmlNames(sources: readonly string[]): HtmlNames {
  const classes = new Set<string>(), ids = new Set<string>();
  const visit = (nodes: readonly ParsedNode[]) => {
    for (const node of nodes) {
      if (!('attribs' in node)) continue;
      for (const name of (node.attribs.class ?? '').split(/[\t\n\f\r ]+/)) if (name) classes.add(name);
      const id = node.attribs.id;
      if (id) ids.add(id);
      visit(node.children);
    }
  };
  for (const source of sources) visit(parseDocument(source, { lowerCaseTags: true, lowerCaseAttributeNames: true, decodeEntities: true }).children);
  return { classes, ids };
}

/**
 * What to check in a stylesheet `checkDesignCss` accepted: each class or ID a selector names that no page promises and
 * the design's own HTML (`own`) doesn't use, once, and each rule that states both a text color and a background color
 * under WCAG AA. Colors it can't work out (a translucent one, an image or gradient behind the text, a variable set
 * elsewhere) say nothing.
 */
export function designWarnings(source: string, own: HtmlNames = { classes: new Set(), ids: new Set() }): WebsiteDesignWarning[] {
  const ast = parse(source, { positions: true, parseCustomProperty: true });
  const rules: Rule[] = [], variables = new Map<string, readonly CssNode[]>();
  walk(ast, function (node) {
    if (node.type !== 'Rule') return;
    rules.push(node);
    // Only unconditional `:root` variables: one inside `@media` or a theme's class holds some of the time.
    if (!this.atrule && /^(:root|html)(,(:root|html))*$/.test(selectorText(node)))
      // A long value still replaces an earlier one, which no longer holds: it just says nothing.
      for (const item of declarationsOf(node))
        if (item.property.startsWith('--'))
          variables.set(item.property, generate(item.value).length > longestVariable ? [] : parts(item.value));
  });
  const warnings: WebsiteDesignWarning[] = [], named = new Set<string>();
  for (const rule of rules) {
    const line = rule.loc?.start.line ?? 1;
    walk(rule.prelude, (node) => {
      if (node.type !== 'ClassSelector' && node.type !== 'IdSelector') return;
      const [known, mine] = node.type === 'ClassSelector' ? [hooks, own.classes] : [pageIds, own.ids];
      const name = (node.type === 'ClassSelector' ? '.' : '#') + node.name;
      if (known.has(node.name) || mine.has(node.name) || named.has(name)) return;
      named.add(name);
      warnings.push({ kind: 'selector', name: name.slice(0, 100), line: node.loc?.start.line ?? line });
    });
    const declarations = declarationsOf(rule);
    const text = winner(declarations, ['color']), behind = winner(declarations, ['background-color', 'background']);
    if (!text || !behind || pictured(declarations)) continue;
    const foreground = single(parts(text.value), variables), background = single(parts(behind.value), variables);
    const front = foreground && colorOf(foreground), back = background && colorOf(background);
    if (!front || !back) continue;
    const ratio = contrast(toHex(front), toHex(back)), minimum = neededContrast(declarations, variables);
    // Rounded down, so a ratio just under the minimum is never shown as reaching it.
    if (ratio < minimum) warnings.push({ kind: 'contrast', selector: selectorText(rule).slice(0, 100), ratio: Math.floor(ratio * 10) / 10, minimum, line });
  }
  return warnings.sort((a, b) => a.line - b.line).slice(0, maxWebsiteDesignWarnings);
}
