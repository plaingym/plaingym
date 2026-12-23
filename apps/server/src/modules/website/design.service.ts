// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { assertRevised, databaseCode, forGym, revisionGuard, RevisionConflictError, uuidv7, websiteDesigns, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import {
  maxWebsiteDesignAssetBytes, maxWebsiteDesignAssets, maxWebsiteDesignAssetsBytes, maxWebsitePages, removeWebsiteDesignAssetRequestSchema,
  moveWebsiteDesignPageRequestSchema, removeWebsiteDesignPageRequestSchema, saveWebsiteDesignPageRequestSchema, saveWebsiteDesignPartialRequestSchema, saveWebsiteDesignRequestSchema,
  uploadWebsiteDesignAssetRequestSchema, websiteDesignAssetNameSchema, websiteDesignAssetTypes, websiteDesignPublishedRequestSchema,
  websiteDesignCssRefusals, websiteDesignRevisionRequestSchema, websitePageSlugSchema, websitePartialNames, type WebsiteDesign, type WebsiteDesignCssRefusal, type WebsiteDesignMode,
  type WebsiteDesignState, type WebsiteDesignWarning, type WebsitePartialName,
} from '@plaingym/shared/contracts';
import { z } from 'zod';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import type { Uploads } from '../../infra/storage/index.js';
import { releaseFiles } from '../../infra/storage/release.js';
import { shortHash } from '../../public/short-hash.js';
import { GymCache } from './design.cache.js';
import { checkDesignCss, designBaseCss, designFrameVersion, designGuardCss, refuseCss } from './design.css.js';
import { designWarnings, htmlNames } from './design.warnings.js';
import { compilePart, type CompiledPart, type PartKind } from './partials.js';

export interface DesignOptions {
  readonly scope?: typeof forGym;
  readonly clock?: Clock;
  /** The runtime passes `uploads.forGym`; without it uploads and file reads fail closed. */
  readonly uploadsFor?: (gymId: string) => Promise<Uploads>;
}
type Row = typeof websiteDesigns.$inferSelect;
type Status = 'draft' | 'published' | 'previous';
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const missing = (what = 'Not found'): never => { throw new AppError('not_found', what); };

/** An asset as stored: its upload key stays on the server; the stylesheet names it by `name`, the browser by its hashed file. */
const storedAssetSchema = z.looseObject({
  name: z.string().min(1).max(100), key: z.string().min(1), contentType: z.enum(Object.values(websiteDesignAssetTypes) as [string, ...string[]]),
  bytes: z.number().int().nonnegative(), hash: z.string().regex(/^[a-f0-9]{64}$/),
});
export type StoredAsset = z.infer<typeof storedAssetSchema>;
/** A stored list that doesn't parse (written by a newer release, say) reads as having no assets rather than failing every page. */
export const storedAssets = (value: unknown): StoredAsset[] => {
  const parsed = z.array(storedAssetSchema).safeParse(value);
  return parsed.success ? parsed.data : [];
};
const extensions: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'font/woff2': 'woff2' };
/** The content-hashed file name an asset is served as; it changes whenever its bytes do. */
export const assetFile = (asset: Pick<StoredAsset, 'hash' | 'contentType'>) => asset.hash.slice(0, 32) + '.' + extensions[asset.contentType];
const assetFiles = (assets: readonly StoredAsset[]) => new Map(assets.map((asset) => [asset.name, assetFile(asset)]));
/**
 * The served stylesheet's version: a hash of everything it is made from (the mode, the stylesheet's bytes and each
 * asset's name and bytes, and the app's own CSS around it), so a page links a new address whenever what it serves changes.
 */
export const designVersion = (row: Pick<Row, 'mode' | 'cssHash' | 'assets'>) =>
  shortHash(JSON.stringify([designFrameVersion, row.mode, row.cssHash,storedAssets(row.assets).map((asset) => [asset.name, asset.hash])]));

/** A partial's or page's HTML as uploaded; it is checked again whenever it is compiled. */
const storedHtmlSchema = z.looseObject({ html: z.string() });
const storedPageSchema = storedHtmlSchema.extend({ slug: websitePageSlugSchema, title: z.string().min(1).max(40) });
type StoredHtml = z.infer<typeof storedHtmlSchema>;
type StoredPage = z.infer<typeof storedPageSchema>;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
/**
 * A design's `parts`: its HTML partials by name and its extra pages in navigation order. Each partial and page is read
 * on its own, so one this release can't read (a longer title or a new field written by a newer release, say) is left
 * out of what the pages and the admin show, not the others with it. A write changes only the entry it is about and
 * writes every other key, partial and page back as stored.
 */
interface StoredParts {
  /** The value as stored. */
  readonly stored: Readonly<Record<string, unknown>>;
  readonly partials: Readonly<Partial<Record<WebsitePartialName, StoredHtml>>>;
  readonly pages: readonly StoredPage[];
}
const partialEntries = (stored: Readonly<Record<string, unknown>>) => isRecord(stored.partials) ? stored.partials : {};
const pageEntries = (stored: Readonly<Record<string, unknown>>): readonly unknown[] => Array.isArray(stored.pages) ? stored.pages : [];
const slugOf = (entry: unknown) => isRecord(entry) ? entry.slug : undefined;
export const storedParts = (value: unknown): StoredParts => {
  const stored = isRecord(value) ? value : {}, entries = partialEntries(stored);
  const partials = Object.fromEntries(websitePartialNames.flatMap((name) => {
    const parsed = Object.hasOwn(entries, name) ? storedHtmlSchema.safeParse(entries[name]) : undefined;
    return parsed?.success ? [[name, parsed.data]] : [];
  }));
  const pages = pageEntries(stored).flatMap((entry) => { const parsed = storedPageSchema.safeParse(entry); return parsed.success ? [parsed.data] : []; });
  return { stored, partials, pages: pages.slice(0, maxWebsitePages) };
};
const partialOf = (parts: StoredParts, name: WebsitePartialName) => parts.partials[name];
const pagesOf = (parts: StoredParts): readonly StoredPage[] => parts.pages;
/** The stored parts with one partial's HTML set, or removed with null; every other partial is kept as stored. */
function withPartial(parts: StoredParts, name: WebsitePartialName, html: string | null) {
  const kept = Object.entries(partialEntries(parts.stored)).filter(([key]) => key !== name);
  return { ...parts.stored, partials: Object.fromEntries(html === null ? kept : [...kept, [name, { html }]]) };
}
/** The stored parts with the pages `change` makes of the stored entries, each of which it passes through or replaces. */
const withPages = (parts: StoredParts, change: (entries: readonly unknown[]) => unknown[]) => ({ ...parts.stored, pages: change(pageEntries(parts.stored)) });
const bytesOf = (text: string) => new TextEncoder().encode(text).length;
/**
 * A part's compiled form by gym, kind and content hash; null when a check refuses what is stored. A gym's share holds
 * every part of a full draft and a full published design, with a few over for the edits between them.
 */
const compiledParts = new GymCache<CompiledPart | null>(2 * (websitePartialNames.length + maxWebsitePages) + 6, 128);
function compiled(gymId: string, kind: PartKind, stored: StoredHtml): CompiledPart | null {
  const key = `${kind}:${sha256(stored.html)}`, kept = compiledParts.get(gymId, key);
  if (kept) return kept.value;
  let part: CompiledPart | null;
  try { part = compilePart(stored.html, { kind, strict: false }); } catch { part = null; }
  compiledParts.set(gymId, key, part);
  return part;
}

/** What a website page shows of a design: its stylesheet, its assets, its partials and extra pages. */
export interface SiteDesign {
  /** The published design, or the draft in the admin's preview. */
  readonly status: 'published' | 'draft';
  /** Names what the stylesheet and assets are made from: the published stylesheet's `?v=`, the draft preview's folder. */
  readonly version: string;
  /** Whether the design has a stylesheet; without one the pages use the default theme. */
  readonly css: boolean;
  readonly mode: WebsiteDesignMode;
  /** Each asset's name and its content-hashed file. */
  readonly assets: ReadonlyMap<string, string>;
  readonly partials: Readonly<Partial<Record<WebsitePartialName, CompiledPart>>>;
  /** The extra pages, in navigation order. */
  readonly pages: readonly { readonly slug: string; readonly title: string }[];
  /** The extra page asked for, when the design has it. */
  readonly page?: { readonly slug: string; readonly title: string; readonly part: CompiledPart };
}
export interface SiteDesignRead {
  /** The published design (the default), or for the admin's preview the draft when there is one. */
  readonly preview?: boolean;
  /** Whether the page shows the home page's hero. */
  readonly hero?: boolean;
  /** The extra page asked for. */
  readonly slug?: string;
}
/**
 * Read inside a page view's transaction: the design the page shows, or null while the website uses the default theme
 * and the app's own parts. Each part is compiled from what is stored, so a check tightened since its upload still applies.
 */
export async function readSiteDesign(tx: Transaction, gymId: string, read: SiteDesignRead = {}): Promise<SiteDesign | null> {
  const rows = await tx.select({ status: websiteDesigns.status, mode: websiteDesigns.mode, cssHash: websiteDesigns.cssHash, assets: websiteDesigns.assets,
    parts: websiteDesigns.parts }).from(websiteDesigns)
    .where(and(eq(websiteDesigns.gymId, gymId), inArray(websiteDesigns.status, read.preview ? ['draft', 'published'] : ['published'])));
  const row = rows.find((item) => item.status === 'draft') ?? rows.find((item) => item.status === 'published');
  if (!row) return null;
  const parts = storedParts(row.parts), wanted = websitePartialNames.filter((name) => name !== 'hero' || read.hero);
  const partials = Object.fromEntries(wanted.flatMap((name) => {
    const stored = partialOf(parts, name), part = stored ? compiled(gymId, 'partial', stored) : null;
    return part ? [[name, part]] : [];
  }));
  // A page a check refuses is left out everywhere: its address answers 404, and the navigation and sitemap don't name it.
  const pages = pagesOf(parts).flatMap((page) => { const part = compiled(gymId, 'page', page); return part ? [{ slug: page.slug, title: page.title, part }] : []; });
  const asked = read.slug === undefined ? undefined : pages.find((page) => page.slug === read.slug);
  return { status: row.status === 'draft' ? 'draft' : 'published', version: designVersion(row), css: !!row.cssHash, mode: row.mode as WebsiteDesignMode,
    assets: assetFiles(storedAssets(row.assets)), partials, pages: pages.map(({ slug, title }) => ({ slug, title })), ...(asked ? { page: asked } : {}) };
}

/** A stored entry's slug as the admin names it to remove it: cut to the request's length, null for one without. */
const namedSlug = (entry: unknown) => {
  const slug = slugOf(entry);
  return typeof slug === 'string' && slug ? slug.slice(0, 200) : null;
};
/** Each stored page entry's place and whether this release can read it. */
const placedPages = (parts: StoredParts) => pageEntries(parts.stored)
  .map((entry, place) => ({ entry, place, readable: storedPageSchema.safeParse(entry).success }));
function view(row: Row, cssRefusal?: WebsiteDesign['cssRefusal']): WebsiteDesign {
  const parts = storedParts(row.parts), placed = placedPages(parts);
  // Stored pages this release can't read: they count toward the page limit and can only be removed.
  const unreadable = placed.filter((page) => !page.readable).map(({ entry, place }) => ({ place, slug: namedSlug(entry) }));
  // In `pagesOf`'s order: the readable entries, as stored.
  const places = placed.filter((page) => page.readable).map((page) => page.place);
  return { id: row.id, status: row.status as Status, mode: row.mode as WebsiteDesignMode, revision: row.revision, cssBytes: row.cssBytes,
    ...(unreadable.length ? { unreadablePages: unreadable } : {}), ...(cssRefusal ? { cssRefusal } : {}),
    assets: storedAssets(row.assets).map((asset) => ({ name: asset.name, contentType: asset.contentType, bytes: asset.bytes, file: assetFile(asset) })),
    publishedAt: row.publishedAt?.toISOString() ?? null,
    partials: websitePartialNames.flatMap((name) => { const stored = partialOf(parts, name); return stored ? [{ name, bytes: bytesOf(stored.html) }] : []; }),
    pages: pagesOf(parts).map(({ slug, title, html }, at) => ({ place: places[at]!, slug, title, bytes: bytesOf(html) })) };
}
/** The asset names a design's HTML uses; a part a check refuses uses none. */
function htmlAssets(gymId: string, parts: StoredParts): Set<string> {
  const used = [...websitePartialNames.flatMap((name) => { const stored = partialOf(parts, name); return stored ? [compiled(gymId, 'partial', stored)] : []; }),
    ...pagesOf(parts).map((page) => compiled(gymId, 'page', page))];
  return new Set(used.flatMap((part) => part?.assets ?? []));
}
/** The stored HTML of each partial and page a check accepts, which the pages show. */
function shownHtml(gymId: string, parts: StoredParts): string[] {
  return [...websitePartialNames.flatMap((name) => { const stored = partialOf(parts, name); return stored && compiled(gymId, 'partial', stored) ? [stored.html] : []; }),
    ...pagesOf(parts).flatMap((page) => compiled(gymId, 'page', page) ? [page.html] : [])];
}
/** Whether a design changes anything a page shows: a stylesheet, or HTML this release can read. Files alone change nothing. */
function hasContent(row: Pick<Row, 'cssKey' | 'parts'>) {
  const parts = storedParts(row.parts);
  return !!row.cssKey || websitePartialNames.some((name) => partialOf(parts, name)) || pagesOf(parts).length > 0;
}
const keysOf = (row: Pick<Row, 'cssKey' | 'assets'>) => [...(row.cssKey ? [row.cssKey] : []), ...storedAssets(row.assets).map((asset) => asset.key)];
const byStatus = (rows: readonly Row[]) => ({ draft: rows.find((row) => row.status === 'draft'), published: rows.find((row) => row.status === 'published'),
  previous: rows.find((row) => row.status === 'previous') });

/** Checks an asset's bytes against the type its name gives: PNG, JPEG, WebP or a WOFF2 font, at most the per-file limit. */
function assetType(name: string, bytes: Uint8Array): string {
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase() as keyof typeof websiteDesignAssetTypes;
  const type = websiteDesignAssetTypes[extension];
  const text = (from: number, to: number) => Buffer.from(bytes.subarray(from, to)).toString('latin1');
  const matches = type === 'image/png' ? bytes.length >= 8 && Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    : type === 'image/jpeg' ? bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    : type === 'image/webp' ? bytes.length >= 12 && text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP'
    : type === 'font/woff2' ? bytes.length >= 4 && text(0, 4) === 'wOF2' : false;
  if (bytes.length > maxWebsiteDesignAssetBytes) throw new AppError('invalid_request', 'The file is too large.', { asset: ['too_large'] });
  if (!type || !matches) throw new AppError('invalid_request', 'The file is not the type its name says.', { asset: ['type'] });
  return type;
}
function assertAssetLimits(assets: readonly StoredAsset[]) {
  if (assets.length > maxWebsiteDesignAssets) throw new AppError('conflict', 'Remove a file before adding another.', { asset: ['count'] });
  if (assets.reduce((sum, asset) => sum + asset.bytes, 0) > maxWebsiteDesignAssetsBytes)
    throw new AppError('conflict', 'The design\'s files are over the total limit.', { asset: ['total'] });
}
const assetNames = (row: Pick<Row, 'assets'> | undefined) => new Set(storedAssets(row?.assets ?? []).map((asset) => asset.name));
/** The check named the assets the base design had; HTML naming one removed since is a stale write. */
function assertAssets(draft: Row, part: CompiledPart | null) {
  const names = assetNames(draft);
  if (part?.assets.some((name) => !names.has(name))) throw new RevisionConflictError();
}
/** A second draft created at the same moment, or a published design taken by a parallel publish, is a stale write. */
async function unique<T>(write: () => Promise<T>): Promise<T> {
  try { return await write(); }
  catch (error) { if (databaseCode(error) === '23505') throw new RevisionConflictError(); throw error; }
}

export function createDesignService(options: DesignOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const uploads = async (gymId: string) => options.uploadsFor ? options.uploadsFor(gymId) : missing();
  const release = (gymId: string, keys: readonly string[]) => releaseFiles(gymId, keys, uploads, 'website.design.release_failed');
  const rows = (gymId: string) => scope(gymId, (tx) => tx.select().from(websiteDesigns).where(eq(websiteDesigns.gymId, gymId)));
  const summary = (row: Row | undefined) => {
    if (!row) return null;
    const parts = storedParts(row.parts);
    return { status: row.status, mode: row.mode, cssHash: row.cssHash, assets: storedAssets(row.assets).map((asset) => asset.name),
      partials: websitePartialNames.filter((name) => partialOf(parts, name)), pages: pagesOf(parts).map((page) => page.slug) };
  };
  const audit = (tx: Transaction, context: MutationContext, action: string, row: Row, before: unknown) =>
    writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind, ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
      action: 'website.design.' + action, targetType: 'website_design', targetId: row.id, before, after: summary(row), occurredAt: clock.now() });
  /** Locks the gym's designs for one change, so changes run one after another. */
  const locked = (tx: Transaction, gymId: string) => tx.select().from(websiteDesigns).where(eq(websiteDesigns.gymId, gymId)).for('update');
  /** Keys the deleted or changed rows held that no remaining row of the gym names: released once the change commits. */
  async function unused(tx: Transaction, gymId: string, keys: readonly string[]) {
    if (!keys.length) return [];
    const named = new Set((await tx.select({ cssKey: websiteDesigns.cssKey, assets: websiteDesigns.assets }).from(websiteDesigns)
      .where(eq(websiteDesigns.gymId, gymId))).flatMap(keysOf));
    return [...new Set(keys)].filter((key) => !named.has(key));
  }
  /**
   * The draft to change at the revision the caller read, or, with `revision` null, a new one started from the published
   * design (or empty). A new draft while one exists, or a stale revision, is a conflict.
   */
  async function draftFor(tx: Transaction, context: MutationContext, revision: number | null): Promise<Row> {
    const { draft, published } = byStatus(await locked(tx, context.gymId));
    if (revision === null) {
      if (draft) throw new RevisionConflictError();
      const [created] = await unique(() => tx.insert(websiteDesigns).values({ id: uuidv7(clock.now().getTime()), gymId: context.gymId, createdAt: clock.now(), status: 'draft',
        mode: published?.mode ?? 'extend', cssKey: published?.cssKey ?? null, cssHash: published?.cssHash ?? null, cssBytes: published?.cssBytes ?? null,
        assets: published ? storedAssets(published.assets) : [], parts: published?.parts ?? {} }).returning());
      return created!;
    }
    if (!draft || draft.revision !== revision) throw new RevisionConflictError();
    return draft;
  }
  async function change(tx: Transaction, row: Row, values: Partial<typeof websiteDesigns.$inferInsert>) {
    const guard = revisionGuard(websiteDesigns.revision, row.revision);
    return assertRevised(await tx.update(websiteDesigns).set({ ...values, revision: guard.next })
      .where(and(eq(websiteDesigns.id, row.id), guard.matches)).returning());
  }
  /** The design a draft would start from, read before storing a file: the draft at `revision`, or the published one. */
  async function base(gymId: string, revision: number | null) {
    const { draft, published } = byStatus(await rows(gymId));
    if (revision === null) { if (draft) throw new RevisionConflictError(); return published; }
    if (!draft || draft.revision !== revision) throw new RevisionConflictError();
    return draft;
  }
  /** The published design, or for the admin's preview the draft when there is one and the published design otherwise. */
  async function shown(gymId: string, status: 'published' | 'preview') {
    const found = await scope(gymId, (tx) => tx.select().from(websiteDesigns)
      .where(and(eq(websiteDesigns.gymId, gymId), inArray(websiteDesigns.status, status === 'preview' ? ['draft', 'published'] : ['published']))));
    return found.find((row) => row.status === 'draft') ?? found.find((row) => row.status === 'published');
  }
  async function readCss(gymId: string, key: string) {
    const stream = await (await uploads(gymId)).get(key);
    return stream ? new Response(stream).text() : missing('Stylesheet not found');
  }
  /** Stores the bytes under a new key, then saves; a save that fails marks the new file deleted. */
  async function stored<T>(gymId: string, bytes: Uint8Array | string, contentType: string, save: (key: string) => Promise<T>, suffix = '') {
    const key = `${gymId}/website/design/${uuidv7(clock.now().getTime())}${suffix}`;
    await (await uploads(gymId)).put(key, typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes, contentType);
    try { return await save(key); }
    catch (error) { await release(gymId, [key]); throw error; }
  }
  /** The draft's warnings. They only advise, so a stylesheet that can't be read just has none. */
  async function warningsFor(gymId: string, draft: Row | undefined): Promise<WebsiteDesignWarning[]> {
    if (!draft?.cssKey) return [];
    // The class and ID names of the draft's own HTML aren't flagged: the pages carry them. A part a check refuses shows nothing.
    const html = shownHtml(gymId, storedParts(draft.parts)), key = `${draft.cssHash}:${sha256(JSON.stringify(html))}`;
    const seen = warned.get(gymId, key);
    if (seen) return seen.value;
    try {
      const warnings = designWarnings(await readCss(gymId, draft.cssKey), htmlNames(html));
      warned.set(gymId, key, warnings);
      return warnings;
    } catch { return []; }
  }
  /**
   * What serving a stored design's stylesheet uses, checked from the stored source and kept by version (the served
   * stylesheets share `cache`); a refusal is kept too. A file that can't be read throws and keeps nothing.
   */
  async function served(gymId: string, row: Row): Promise<{ css: string } | Refused> {
    const version = designVersion(row), kept = cache.get(gymId, version), refusal = refused.get(gymId, version);
    if (kept) return { css: kept.value };
    if (refusal) return refusal.value;
    const source = await readCss(gymId, row.cssKey!);
    try {
      const { css } = checkDesignCss(source, assetFiles(storedAssets(row.assets)));
      const text = (row.mode === 'replace' ? designBaseCss : '') + css + designGuardCss;
      cache.set(gymId, version, text);
      return { css: text };
    } catch (error) {
      const details = error instanceof AppError && error.code === 'invalid_request' ? error.details : undefined, reason = details?.css?.[0];
      if (!reason || !(websiteDesignCssRefusals as readonly string[]).includes(reason)) throw error;
      const line = Number(details.line?.[0]);
      const found: Refused = { refusal: { reason: reason as WebsiteDesignCssRefusal, ...(Number.isInteger(line) && line > 0 ? { line } : {}) },
        detail: details.detail?.[0] };
      refused.set(gymId, version, found);
      return found;
    }
  }
  /** Why today's check refuses a design's stored stylesheet, when it does: the website can't serve it then. */
  async function refusalOf(gymId: string, row: Row | undefined) {
    if (!row?.cssKey) return undefined;
    // A stylesheet that can't be read says nothing about the check.
    const answer = await served(gymId, row).catch(() => undefined);
    return answer && 'refusal' in answer ? answer.refusal : undefined;
  }
  async function state(gymId: string): Promise<WebsiteDesignState> {
    const { draft, published, previous } = byStatus(await rows(gymId)), warnings = await warningsFor(gymId, draft);
    const [draftRefusal, publishedRefusal] = await Promise.all([refusalOf(gymId, draft), refusalOf(gymId, published)]);
    return { draft: draft ? view(draft, draftRefusal) : null, published: published ? view(published, publishedRefusal) : null, previous: previous ? view(previous) : null,
      ...(warnings.length ? { warnings } : {}) };
  }
  /** A stored file's bytes, or null when it is gone. */
  async function readBytes(gymId: string, key: string): Promise<Uint8Array | null> {
    const files = await uploads(gymId), info = await files.head(key);
    const stream = info && !info.deletedAt && info.size <= maxWebsiteDesignAssetBytes ? await files.get(key) : null;
    return stream ? new Uint8Array(await new Response(stream).arrayBuffer()) : null;
  }
  const ownAsset = (gymId: string, asset: StoredAsset) => asset.key.startsWith(`${gymId}/website/design/`);
  /** Runs one change and answers the new state, releasing files nothing names any more once it committed. */
  async function run(context: MutationContext, write: (tx: Transaction) => Promise<string[]>) {
    const released = await scope(context.gymId, write);
    await release(context.gymId, released);
    return state(context.gymId);
  }

  return {
    state,
    /** Sets the draft's mode and, when given, its stylesheet; a stylesheet the check refuses stores nothing. */
    async save(context: MutationContext, body: unknown) {
      const input = saveWebsiteDesignRequestSchema.parse(body);
      const write = (css: { key: string; hash: string; bytes: number; uses: ReadonlySet<string> } | null | undefined) => run(context, async (tx) => {
        const draft = await draftFor(tx, context, input.revision);
        // The check named the assets the base design had; a change since is refused (the revision guards an existing draft).
        const names = new Set(storedAssets(draft.assets).map((asset) => asset.name));
        if (css && [...css.uses].some((name) => !names.has(name))) throw new RevisionConflictError();
        const after = await change(tx, draft, { mode: input.mode,
          ...(css === undefined ? {} : css === null ? { cssKey: null, cssHash: null, cssBytes: null } : { cssKey: css.key, cssHash: css.hash, cssBytes: css.bytes }) });
        await audit(tx, context, 'saved', after, summary(draft));
        return css !== undefined && draft.cssKey && draft.cssKey !== after.cssKey ? unused(tx, context.gymId, [draft.cssKey]) : [];
      });
      if (input.css === undefined) return write(undefined);
      if (!input.css.trim()) return write(null);
      const from = await base(context.gymId, input.revision);
      const { uses } = checkDesignCss(input.css, assetFiles(storedAssets(from?.assets ?? [])));
      const bytes = new TextEncoder().encode(input.css);
      return stored(context.gymId, bytes, 'text/css', (key) => write({ key, hash: sha256(bytes), bytes: bytes.length, uses }), '.css');
    },
    /** Adds an asset to the draft, or replaces the one with its name. A file the checks refuse stores nothing. */
    async uploadAsset(context: MutationContext, body: unknown) {
      const input = uploadWebsiteDesignAssetRequestSchema.parse(body);
      const bytes = new Uint8Array(Buffer.from(input.base64, 'base64')), contentType = assetType(input.name, bytes);
      const merged = (assets: readonly StoredAsset[], asset: StoredAsset) =>
        assets.some((item) => item.name === asset.name) ? assets.map((item) => item.name === asset.name ? asset : item) : [...assets, asset];
      const sized = { name: input.name, key: '', contentType, bytes: bytes.length, hash: sha256(bytes) };
      assertAssetLimits(merged(storedAssets((await base(context.gymId, input.revision))?.assets ?? []), sized));
      return stored(context.gymId, bytes, contentType, (key) => run(context, async (tx) => {
        const draft = await draftFor(tx, context, input.revision), before = storedAssets(draft.assets);
        const assets = merged(before, { ...sized, key });
        assertAssetLimits(assets);
        const after = await change(tx, draft, { assets });
        await audit(tx, context, 'asset_saved', after, summary(draft));
        return unused(tx, context.gymId, before.filter((asset) => asset.name === input.name).map((asset) => asset.key));
      }));
    },
    /** Removes an asset from the draft; one the draft's stylesheet still names is refused. */
    async removeAsset(context: MutationContext, body: unknown) {
      const input = removeWebsiteDesignAssetRequestSchema.parse(body);
      const draft = await base(context.gymId, input.revision);
      const assets = draft ? storedAssets(draft.assets) : [];
      if (!draft || !assets.some((asset) => asset.name === input.name)) return missing('File not found');
      if (draft.cssKey && checkDesignCss(await readCss(context.gymId, draft.cssKey), assetFiles(assets)).uses.has(input.name))
        throw new AppError('conflict', 'The stylesheet uses this file.', { asset: ['in_use'] });
      return run(context, async (tx) => {
        const current = await draftFor(tx, context, input.revision), before = storedAssets(current.assets);
        if (htmlAssets(context.gymId, storedParts(current.parts)).has(input.name))
          throw new AppError('conflict', 'The design\'s HTML uses this file.', { asset: ['in_use_html'] });
        const after = await change(tx, current, { assets: before.filter((asset) => asset.name !== input.name) });
        await audit(tx, context, 'asset_removed', after, summary(current));
        return unused(tx, context.gymId, before.filter((asset) => asset.name === input.name).map((asset) => asset.key));
      });
    },
    /** Sets one partial's HTML in the draft, or removes it with an empty one. HTML the check refuses changes nothing. */
    async savePartial(context: MutationContext, body: unknown) {
      const input = saveWebsiteDesignPartialRequestSchema.parse(body);
      const html = input.html.trim() ? input.html : null;
      const part = html === null ? null : compilePart(html, { kind: 'partial', strict: true, assets: assetNames(await base(context.gymId, input.revision)) });
      return run(context, async (tx) => {
        const draft = await draftFor(tx, context, input.revision), parts = storedParts(draft.parts);
        assertAssets(draft, part);
        // Every other partial is kept as stored, also one under another name or one this release can't read.
        const after = await change(tx, draft, { parts: withPartial(parts, input.name, html) });
        await audit(tx, context, 'partial_saved', after, summary(draft));
        return [];
      });
    },
    /** Adds an extra page to the draft (last in the navigation), or changes the one with its slug. */
    async savePage(context: MutationContext, body: unknown) {
      const input = saveWebsiteDesignPageRequestSchema.parse(body);
      const part = input.html === undefined ? null
        : compilePart(input.html, { kind: 'page', strict: true, assets: assetNames(await base(context.gymId, input.revision)) });
      return run(context, async (tx) => {
        const draft = await draftFor(tx, context, input.revision), parts = storedParts(draft.parts), entries = pageEntries(parts.stored);
        assertAssets(draft, part);
        // The stored page with this slug, read or not: one this release can't read is replaced only with new HTML.
        const index = entries.findIndex((entry) => slugOf(entry) === input.slug), existing = index < 0 ? undefined : entries[index];
        const readable = existing === undefined ? undefined : storedPageSchema.safeParse(existing).data;
        const html = input.html ?? readable?.html;
        if (html === undefined) throw new AppError('invalid_request', 'A new page needs its HTML.', { page: ['html'] });
        if (index < 0 && entries.length >= maxWebsitePages) throw new AppError('conflict', 'Remove a page before adding another.', { page: ['count'] });
        const page = { ...readable, slug: input.slug, title: input.title, html };
        const after = await change(tx, draft, { parts: withPages(parts, (stored) => index < 0 ? [...stored, page] : stored.map((item, at) => at === index ? page : item)) });
        await audit(tx, context, 'page_saved', after, summary(draft));
        return [];
      });
    },
    /** Removes one extra page from the draft, by its place and slug: any stored entry, also one this release can't read. */
    async removePage(context: MutationContext, body: unknown) {
      const input = removeWebsiteDesignPageRequestSchema.parse(body);
      return run(context, async (tx) => {
        const draft = await draftFor(tx, context, input.revision), parts = storedParts(draft.parts);
        // Any stored entry goes, also one this release can't read (it counts toward the limit but can't be shown).
        // Another entry with the same slug stays.
        const entry = pageEntries(parts.stored)[input.place];
        if (entry === undefined || namedSlug(entry) !== input.slug) missing('Page not found');
        const after = await change(tx, draft, { parts: withPages(parts, (stored) => stored.filter((_entry, at) => at !== input.place)) });
        await audit(tx, context, 'page_removed', after, summary(draft));
        return [];
      });
    },
    /**
     * Moves an extra page one place up or down among the readable pages. It swaps the two entries' places in the stored
     * list, so an entry this release can't read stays where it is and the readable pages end in the order asked for.
     */
    async movePage(context: MutationContext, body: unknown) {
      const input = moveWebsiteDesignPageRequestSchema.parse(body);
      return run(context, async (tx) => {
        const draft = await draftFor(tx, context, input.revision), parts = storedParts(draft.parts), entries = pageEntries(parts.stored);
        const readable = entries.flatMap((entry, at) => storedPageSchema.safeParse(entry).success ? [at] : []).slice(0, maxWebsitePages);
        const from = readable.findIndex((at) => slugOf(entries[at]) === input.slug);
        if (from < 0) missing('Page not found');
        const to = from + (input.direction === 'up' ? -1 : 1);
        if (to < 0 || to >= readable.length) throw new AppError('conflict', 'The page can\'t move further.', { page: ['position'] });
        const a = readable[from]!, b = readable[to]!;
        const after = await change(tx, draft, { parts: withPages(parts, (stored) => stored.map((item, at) => at === a ? stored[b] : at === b ? stored[a] : item)) });
        await audit(tx, context, 'page_moved', after, summary(draft));
        return [];
      });
    },
    /** Discards the draft; the published design is untouched. */
    async discard(context: MutationContext, body: unknown) {
      const input = websiteDesignRevisionRequestSchema.parse(body);
      return run(context, async (tx) => {
        const draft = await draftFor(tx, context, input.revision);
        assertRevised(await tx.delete(websiteDesigns).where(and(eq(websiteDesigns.id, draft.id), eq(websiteDesigns.revision, draft.revision))).returning());
        await audit(tx, context, 'discarded', { ...draft, status: 'draft' }, summary(draft));
        return unused(tx, context.gymId, keysOf(draft));
      });
    },
    /** The draft goes live; the design it replaces becomes the one a roll back restores, and the one before that is removed. */
    async publish(context: MutationContext, body: unknown) {
      const input = websiteDesignRevisionRequestSchema.parse(body);
      return run(context, async (tx) => {
        const draft = await draftFor(tx, context, input.revision), { published, previous } = byStatus(await locked(tx, context.gymId));
        if (!hasContent(draft)) throw new AppError('conflict', 'Add a stylesheet, a partial or a page before publishing.', { design: ['empty'] });
        if (previous) await tx.delete(websiteDesigns).where(eq(websiteDesigns.id, previous.id));
        if (published) await change(tx, published, { status: 'previous' });
        const after = await unique(() => change(tx, draft, { status: 'published', publishedAt: clock.now() }));
        await audit(tx, context, 'published', after, summary(published));
        return previous ? unused(tx, context.gymId, keysOf(previous)) : [];
      });
    },
    /** The previous design goes live again, and the one it replaces becomes the previous one, so a roll back can be undone. */
    async rollback(context: MutationContext, body: unknown) {
      const input = websiteDesignPublishedRequestSchema.parse(body);
      return run(context, async (tx) => {
        const { published, previous } = byStatus(await locked(tx, context.gymId));
        if ((published?.id ?? null) !== input.publishedId) throw new RevisionConflictError();
        if (!previous) missing('No previous design');
        // One row per status: the previous row is written again as the published one after the swap.
        await tx.delete(websiteDesigns).where(eq(websiteDesigns.id, previous!.id));
        if (published) await change(tx, published, { status: 'previous' });
        const [after] = await tx.insert(websiteDesigns).values({ ...previous!, status: 'published', publishedAt: clock.now(), revision: previous!.revision + 1 }).returning();
        await audit(tx, context, 'rolled_back', after!, summary(published));
        return [];
      });
    },
    /** The website goes back to the default theme; the design it served becomes the previous one. */
    async reset(context: MutationContext, body: unknown) {
      const input = websiteDesignPublishedRequestSchema.parse(body);
      return run(context, async (tx) => {
        const { published, previous } = byStatus(await locked(tx, context.gymId));
        if (!published || published.id !== input.publishedId) throw new RevisionConflictError();
        if (previous) await tx.delete(websiteDesigns).where(eq(websiteDesigns.id, previous.id));
        const after = await change(tx, published, { status: 'previous' });
        await audit(tx, context, 'reset', after, summary(published));
        return previous ? unused(tx, context.gymId, keysOf(previous)) : [];
      });
    },
    /**
     * The served stylesheet of the published design, or of the design the admin's preview shows (the draft, else the
     * published one), checked and rewritten from the stored source. The answer, a refusal too, is kept by version.
     */
    async stylesheet(gymId: string, status: 'published' | 'preview') {
      const row = await shown(gymId, status);
      if (!row?.cssKey) missing('Stylesheet not found');
      const answer = await served(gymId, row!);
      if ('refusal' in answer) return refuseCss(answer.refusal.reason, answer.refusal.line, answer.detail);
      return { css: answer.css, version: designVersion(row!) };
    },
    /** One of the published design's assets, or of the design the preview shows, by its content-hashed file name. */
    async asset(gymId: string, status: 'published' | 'preview', file: string) {
      const row = await shown(gymId, status);
      const asset = storedAssets(row?.assets).find((item) => assetFile(item) === file && item.key.startsWith(`${gymId}/website/design/`))
        ?? missing('File not found');
      const files = await uploads(gymId), info = await files.head(asset.key);
      const stream = info && !info.deletedAt && info.size <= maxWebsiteDesignAssetBytes ? await files.get(asset.key) : null;
      return stream ? { stream, contentType: asset.contentType } : missing('File not found');
    },
    /**
     * What the design kit holds of the design the admin shows (the draft, else the published one): its mode, its
     * stylesheet as uploaded and its files. Without either, the default theme and nothing else.
     */
    async source(gymId: string) {
      const { draft, published } = byStatus(await rows(gymId)), row = draft ?? published;
      const assets: { name: string; bytes: Uint8Array }[] = [];
      for (const asset of storedAssets(row?.assets)) {
        // The name becomes a file name in an archive: only the names an upload accepts.
        if (!ownAsset(gymId, asset) || !websiteDesignAssetNameSchema.safeParse(asset.name).success) continue;
        const bytes = await readBytes(gymId, asset.key);
        if (bytes) assets.push({ name: asset.name, bytes });
      }
      return { mode: (row?.mode ?? 'extend') as WebsiteDesignMode, css: row?.cssKey ? await readCss(gymId, row.cssKey) : null, assets };
    },
    /**
     * A WOFF2 font the gym uploaded, by the first 32 hex characters of its hash: from the draft, the published design or
     * the previous one. Null when none of them holds it.
     */
    async font(gymId: string, id: string): Promise<{ name: string; bytes: Uint8Array } | null> {
      const { draft, published, previous } = byStatus(await rows(gymId));
      for (const row of [draft, published, previous]) {
        const asset = storedAssets(row?.assets).find((item) => item.contentType === 'font/woff2' && item.hash.slice(0, 32) === id && ownAsset(gymId, item));
        const bytes = asset && await readBytes(gymId, asset.key);
        if (asset && bytes) return { name: asset.name, bytes };
      }
      return null;
    },
  };
}
export type DesignService = ReturnType<typeof createDesignService>;

/**
 * Served stylesheets by gym and version, so a page view's stylesheet request doesn't parse the source again. A version
 * names exactly what the stylesheet is made from, so an entry never goes stale. A gym's share holds its draft's and its
 * published design's, with a few over for the edits between them. Warnings are kept the same way, by gym and stylesheet hash.
 */
const cssShare = 6, cssLimit = 64;
const cache = new GymCache<string>(cssShare, cssLimit), warned = new GymCache<WebsiteDesignWarning[]>(cssShare, cssLimit);
/** Why the check refuses a stored stylesheet, by gym and version; the admin shows the refusal, and serving answers it again. */
interface Refused { readonly refusal: NonNullable<WebsiteDesign['cssRefusal']>; readonly detail: string | undefined }
const refused = new GymCache<Refused>(cssShare, cssLimit);
