// SPDX-License-Identifier: AGPL-3.0-only
import { parseDocument } from 'htmlparser2';
import { AppError } from '@plaingym/shared';
import { maxWebsitePageBytes, maxWebsitePartialBytes, websiteDesignAssetNameSchema } from '@plaingym/shared/contracts';

/**
 * A gym's own HTML for its website: a partial (the header's brand, the footer's contact block or the home hero) or an
 * extra page. It is parsed with htmlparser2 (MIT) and rebuilt from the parsed tree through an allow-list, so nothing the
 * gym wrote reaches a page as written: only allowed elements and attributes, with every text and attribute value
 * escaped again. Placeholders fill it from the app's own data when a page renders.
 */
type ParsedDocument = ReturnType<typeof parseDocument>;
type ParsedNode = ParsedDocument['children'][number];
type ParsedElement = Extract<ParsedNode, { attribs: Record<string, string> }>;

/** Why HTML was refused, for the admin to explain. */
export type PartRefusal = 'too_large' | 'document' | 'script' | 'style' | 'handler' | 'form' | 'embed' | 'element' | 'attribute'
  | 'url' | 'image' | 'placeholder' | 'placeholder_place' | 'depth';
export function refusePart(reason: PartRefusal, line?: number, detail?: string): never {
  throw new AppError('invalid_request', 'The HTML was refused.', { html: [reason],
    ...(line ? { line: [String(line)] } : {}), ...(detail ? { detail: [detail.slice(0, 100)] } : {}) });
}

/** A piece of a checked part: markup ready to send, or a placeholder the page fills when it renders. */
export type PartPiece = string | { readonly text: string } | { readonly block: string } | { readonly url: string; readonly attribute: 'href' | 'src' }
  | { readonly asset: string };
export interface CompiledPart {
  readonly pieces: readonly PartPiece[];
  /** The built-in blocks the part shows, so the page reads their data. */
  readonly blocks: readonly string[];
  /** The design's assets the part's images name. */
  readonly assets: readonly string[];
}
export type PartKind = 'partial' | 'page';
export interface PartCheck {
  readonly kind: PartKind;
  /**
   * On upload: an unknown or misplaced placeholder, and an image naming a file the draft doesn't have, are refused. When
   * a page renders a stored part: those render nothing, and a refused part isn't shown at all.
   */
  readonly strict: boolean;
  /** The draft's asset names, checked on upload. */
  readonly assets?: ReadonlySet<string>;
}

/** Text placeholders: the gym's own details, escaped. They may also fill an image's `alt`, a `title` or an `aria-label`. */
export const textPlaceholders: readonly string[] = ['gym.name', 'gym.tagline', 'gym.phone', 'gym.email', 'gym.address'];
/** Address placeholders, each a link's whole `href` (or, for the logo, an image's whole `src`), made by the app. */
export const linkPlaceholders: readonly string[] = ['links.home', 'links.programs', 'links.schedule', 'links.plans', 'links.coaches', 'links.contact',
  'links.join', 'links.trial', 'links.dropIn', 'links.privates', 'links.portal', 'links.phone', 'links.email'];
export const imagePlaceholders: readonly string[] = ['gym.logo'];
/** Blocks keep the app's own markup and hooks. The calls to action fit anywhere; the lists only on an extra page. */
export const anywhereBlocks: readonly string[] = ['actions'];
export const pageBlocks: readonly string[] = ['schedule', 'plans', 'coaches', 'programs'];
const textNames = new Set(textPlaceholders), linkNames = new Set(linkPlaceholders), imageNames = new Set(imagePlaceholders);
const blockNames = new Set([...anywhereBlocks, ...pageBlocks]), pageOnly = new Set(pageBlocks);

const allowedElements = new Set(['a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br', 'caption', 'cite', 'code', 'dd',
  'del', 'details', 'dfn', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hgroup', 'hr', 'i', 'img', 'ins',
  'kbd', 'li', 'mark', 'nav', 'ol', 'p', 'pre', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'section', 'small', 'span', 'strong', 'sub', 'summary', 'sup',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'u', 'ul', 'var', 'wbr']);
const voidElements = new Set(['br', 'hr', 'img', 'wbr']);
/** Elements a block's lists may sit in: a block anywhere inside a paragraph, heading or link is refused. */
const flowContainers = new Set(['div', 'section', 'article', 'aside', 'nav', 'li', 'dd', 'figure', 'blockquote', 'td', 'th', 'details']);
/** The lists and tables around an item or cell: a block may not sit in one directly, but may in its item or cell. */
const listsAndTables = new Set(['ul', 'ol', 'dl', 'table', 'thead', 'tbody', 'tfoot', 'tr']);
const refusedElements = new Map<string, PartRefusal>([
  ...['html', 'head', 'body', 'title', 'meta', 'link', 'base', 'header', 'footer', 'main'].map((name) => [name, 'document'] as const),
  ...['script', 'noscript'].map((name) => [name, 'script'] as const), ['style', 'style'],
  ...['form', 'input', 'button', 'select', 'option', 'optgroup', 'textarea', 'label', 'fieldset', 'legend', 'datalist', 'output']
    .map((name) => [name, 'form'] as const),
  ...['iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'portal', 'param', 'video', 'audio', 'source', 'track']
    .map((name) => [name, 'embed'] as const),
]);
type AttributeRule = RegExp | 'href' | 'src' | 'text' | 'ignored';
const globalAttributes = new Map<string, AttributeRule>([['class', 'text'], ['id', 'text'], ['title', 'text'], ['lang', /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/],
  ['dir', /^(ltr|rtl|auto)$/i], ['role', 'text'], ['aria-label', 'text'], ['aria-hidden', /^(true|false)$/], ['aria-labelledby', 'text'],
  ['aria-describedby', 'text']]);
const count = (digits: number) => new RegExp(`^\\d{1,${digits}}$`);
const cellAttributes: [string, AttributeRule][] = [['colspan', count(3)], ['rowspan', count(3)], ['headers', 'text']];
const elementAttributes = new Map<string, ReadonlyMap<string, AttributeRule>>([
  // `rel` is set by the app (for a link opening a new tab), whatever the HTML says.
  ['a', new Map<string, AttributeRule>([['href', 'href'], ['target', /^_blank$/], ['rel', 'ignored']])],
  ['img', new Map<string, AttributeRule>([['src', 'src'], ['alt', 'text'], ['width', count(4)], ['height', count(4)], ['loading', /^(lazy|eager)$/],
    ['decoding', /^(async|sync|auto)$/]])],
  ['ol', new Map<string, AttributeRule>([['start', /^-?\d{1,6}$/], ['reversed', /^(reversed)?$/i], ['type', /^[1aAiI]$/]])],
  ['li', new Map<string, AttributeRule>([['value', /^-?\d{1,6}$/]])],
  ['td', new Map(cellAttributes)], ['th', new Map<string, AttributeRule>([...cellAttributes, ['scope', /^(row|col|rowgroup|colgroup)$/], ['abbr', 'text']])],
  ['time', new Map<string, AttributeRule>([['datetime', 'text']])], ['details', new Map<string, AttributeRule>([['open', /^(open)?$/i]])],
]);
/** Attributes whose text may hold text placeholders. */
const placeholderAttributes = new Set(['title', 'alt', 'aria-label']);
/** Images may come from the app's image routes: the website's photos, coach photos and design assets, and the logo. */
const imagePaths = ['/website/', '/public/pages/logo/'];
const maxDepth = 100;

/** Escapes text for HTML text and for a double-quoted attribute value alike. */
export const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');
const placeholderPattern = /\{\{([^{}]*)\}\}/g;
const bytesOf = (text: string) => new TextEncoder().encode(text).length;

/** Answers the line (from 1) an offset of `source` is on. The source is read once, so asking for every node stays cheap. */
function lineFinder(source: string) {
  const breaks: number[] = [];
  for (let at = source.indexOf('\n'); at >= 0; at = source.indexOf('\n', at + 1)) breaks.push(at);
  return (offset: number) => {
    // How many line breaks come before the offset.
    let low = 0, high = breaks.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (breaks[middle]! < offset) low = middle + 1; else high = middle;
    }
    return low + 1;
  };
}

/**
 * A link or image address as written, or null when it isn't one the website allows: an `https` address (links only), a
 * path on the app's own origin (for images, only the app's image routes) or an in-page `#fragment` (links only).
 * Answers the address as it is sent, normalized by the URL parser.
 */
function allowedAddress(value: string, attribute: 'href' | 'src'): string | null {
  // Browsers drop surrounding whitespace and every tab and newline inside an address; anything of that kind left is refused.
  for (const char of value) { const code = char.charCodeAt(0); if (code <= 0x20 || code === 0x7f) return null; }
  if (attribute === 'href' && /^#[^#]*$/.test(value)) return value;
  if (attribute === 'href' && /^https:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? url.href : null;
    } catch { return null; }
  }
  if (!/^\/(?![/\\])/.test(value) || value.includes('\\')) return null;
  try {
    const url = new URL(value, 'https://app.invalid');
    // Dot segments can fold `/..//host` into `//host`, which a browser reads as another site's address.
    if (url.origin !== 'https://app.invalid' || url.pathname.startsWith('//')) return null;
    const path = url.pathname + url.search + url.hash;
    return attribute === 'href' || imagePaths.some((prefix) => url.pathname.startsWith(prefix)) ? path : null;
  } catch { return null; }
}

/**
 * Checks a part and compiles it for rendering. Refused: anything over the size limit, a whole document (`html`, `head`,
 * `body`, a doctype) or the page's own landmarks, `script`, `style` (element or attribute), event handlers, forms and
 * their controls, frames, objects, embeds, video and audio, any other element or attribute not on the allow-list,
 * links other than `https`, the app's paths and `#fragments`, images other than the design's own files and the app's
 * image paths, nesting over 100 deep, and (on upload) unknown or misplaced placeholders. Comments are left out.
 */
export function compilePart(source: string, check: PartCheck): CompiledPart {
  if (bytesOf(source) > (check.kind === 'page' ? maxWebsitePageBytes : maxWebsitePartialBytes)) refusePart('too_large');
  const document = parseDocument(source, { lowerCaseTags: true, lowerCaseAttributeNames: true, decodeEntities: true, withStartIndices: true });
  const lineAt = lineFinder(source);
  const lineOf = (node: { startIndex: number | null }) => node.startIndex === null ? undefined : lineAt(node.startIndex);
  const pieces: PartPiece[] = [], blocks = new Set<string>(), assets = new Set<string>();
  const emit = (piece: PartPiece) => {
    const last = pieces.length - 1;
    if (typeof piece === 'string' && typeof pieces[last] === 'string') pieces[last] += piece; else pieces.push(piece);
  };
  const misplaced = (name: string, line?: number) => { if (check.strict) refusePart('placeholder_place', line, name); };
  const unknown = (name: string, line?: number) => { if (check.strict) refusePart('placeholder', line, name); };

  /** Text with its placeholders: gym text escaped at render, blocks where a block may stand, anything else nothing. */
  function text(value: string, blockable: boolean, line?: number) {
    let at = 0;
    for (const match of value.matchAll(placeholderPattern)) {
      emit(escapeHtml(value.slice(at, match.index)));
      at = match.index + match[0].length;
      const name = match[1]!.trim();
      if (textNames.has(name)) emit({ text: name });
      else if (blockNames.has(name)) {
        if ((pageOnly.has(name) && check.kind !== 'page') || !blockable) misplaced(name, line);
        else { blocks.add(name); emit({ block: name }); }
      } else if (linkNames.has(name) || imageNames.has(name)) misplaced(name, line);
      else unknown(name, line);
    }
    emit(escapeHtml(value.slice(at)));
  }
  /** An attribute's text, which may hold text placeholders only where it is read as text. */
  function attributeText(name: string, value: string, line?: number) {
    let at = 0;
    for (const match of value.matchAll(placeholderPattern)) {
      emit(escapeHtml(value.slice(at, match.index)));
      at = match.index + match[0].length;
      const placeholder = match[1]!.trim();
      if (textNames.has(placeholder) && placeholderAttributes.has(name)) emit({ text: placeholder });
      else if (textNames.has(placeholder) || blockNames.has(placeholder) || linkNames.has(placeholder) || imageNames.has(placeholder)) misplaced(placeholder, line);
      else unknown(placeholder, line);
    }
    emit(escapeHtml(value.slice(at)));
  }
  /** A link's or image's address: one placeholder, a design asset by name (images), or an allowed address. */
  function address(attribute: 'href' | 'src', raw: string, line?: number) {
    const value = raw.trim(), placeholder = /^\{\{([^{}]*)\}\}$/.exec(value)?.[1]?.trim();
    if (placeholder !== undefined) {
      const names = attribute === 'href' ? linkNames : imageNames;
      if (names.has(placeholder)) return emit({ url: placeholder, attribute });
      if (textNames.has(placeholder) || blockNames.has(placeholder) || linkNames.has(placeholder) || imageNames.has(placeholder)) return misplaced(placeholder, line);
      return unknown(placeholder, line);
    }
    if (attribute === 'src' && websiteDesignAssetNameSchema.safeParse(value).success && !value.startsWith('/')) {
      if (check.strict && !check.assets?.has(value)) refusePart('image', line, value);
      assets.add(value);
      return emit({ asset: value });
    }
    const allowed = allowedAddress(value, attribute);
    if (allowed === null) refusePart(attribute === 'src' ? 'image' : 'url', line, value);
    emit(` ${attribute}="${escapeHtml(allowed)}"`);
  }
  /** `open`: nothing around this element keeps a block out of it (a paragraph, heading, link or inline element would). */
  function element(node: ParsedElement, depth: number, open: boolean) {
    const name = node.name, line = lineOf(node);
    if (depth > maxDepth) refusePart('depth', line);
    const refused = refusedElements.get(name);
    if (refused) refusePart(refused, line, name);
    if (!allowedElements.has(name)) refusePart('element', line, name);
    emit('<' + name);
    let blank = false;
    for (const [attribute, value] of Object.entries(node.attribs)) {
      if (attribute.startsWith('on')) refusePart('handler', line, attribute);
      if (attribute === 'style') refusePart('style', line, attribute);
      const rule = elementAttributes.get(name)?.get(attribute) ?? globalAttributes.get(attribute);
      if (!rule) refusePart('attribute', line, attribute);
      if (rule === 'ignored') continue;
      if (rule === 'href' || rule === 'src') { address(rule, value, line); continue; }
      if (rule !== 'text' && !rule.test(value)) refusePart('attribute', line, attribute);
      if (attribute === 'target') blank = true;
      emit(` ${attribute}="`); attributeText(attribute, value, line); emit('"');
      // A list's `type` again, for a stylesheet: CSS matches `type` without regard to case, so `a` and `A` look alike.
      if (name === 'ol' && attribute === 'type') emit(` data-list="${escapeHtml(value)}"`);
    }
    if (blank) emit(' rel="noopener noreferrer"');
    emit('>');
    if (voidElements.has(name)) return;
    children(node.children, name, open && (flowContainers.has(name) || listsAndTables.has(name)), depth + 1);
    emit(`</${name}>`);
  }
  /** A block may stand in the text here when `open` and the parent, if any, is a flow container. */
  function children(nodes: readonly ParsedNode[], parent: string | null, open: boolean, depth: number) {
    const blockable = open && (parent === null || flowContainers.has(parent));
    for (const node of nodes) {
      if (node.type === 'text') text(node.data, blockable, lineOf(node));
      else if (node.type === 'comment') continue;
      else if ('attribs' in node) element(node, depth, open);
      // A doctype, a processing instruction or CDATA: what a whole document or another markup language holds.
      else refusePart('document', lineOf(node), 'name' in node ? '<' + node.name : '<![CDATA[');
    }
  }
  children(document.children, null, true, 0);
  return { pieces, blocks: [...blocks], assets: [...assets] };
}

/** What a page fills a part's placeholders with. A value it doesn't have renders nothing; a link without one drops its address. */
export interface PartValues {
  readonly text: (name: string) => string | null | undefined;
  readonly url: (name: string) => string | null | undefined;
  /** A block's markup, rendered by the app. */
  readonly block: (name: string) => string;
  /** An asset's address by its name. */
  readonly asset: (name: string) => string | null | undefined;
}
/** The part's markup with its placeholders filled: gym text escaped, addresses the app made, blocks as the app renders them. */
export function renderPart(part: CompiledPart, values: PartValues): string {
  let html = '';
  for (const piece of part.pieces) {
    if (typeof piece === 'string') html += piece;
    else if ('text' in piece) html += escapeHtml(values.text(piece.text) ?? '');
    else if ('block' in piece) html += values.block(piece.block);
    else if ('url' in piece) {
      const url = values.url(piece.url);
      if (url) html += ` ${piece.attribute}="${escapeHtml(url)}"`;
    } else {
      const url = values.asset(piece.asset);
      if (url) html += ` src="${escapeHtml(url)}"`;
    }
  }
  return html;
}
