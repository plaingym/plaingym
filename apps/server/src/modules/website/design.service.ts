// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { assertRevised, databaseCode, forGym, revisionGuard, RevisionConflictError, uuidv7, websiteDesigns, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import {
  maxWebsiteDesignAssetBytes, maxWebsiteDesignAssets, maxWebsiteDesignAssetsBytes, removeWebsiteDesignAssetRequestSchema, saveWebsiteDesignRequestSchema,
  uploadWebsiteDesignAssetRequestSchema, websiteDesignAssetNameSchema, websiteDesignAssetTypes, websiteDesignPublishedRequestSchema,
  websiteDesignRevisionRequestSchema, type WebsiteDesign, type WebsiteDesignMode, type WebsiteDesignState, type WebsiteDesignWarning,
} from '@plaingym/shared/contracts';
import { z } from 'zod';
import { clock as defaultClock } from '../../core/clock.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import type { Uploads } from '../../infra/storage/index.js';
import { releaseFiles } from '../../infra/storage/release.js';
import { shortHash } from '../../public/short-hash.js';
import { checkDesignCss, designBaseCss, designFrameVersion, designGuardCss } from './design.css.js';
import { designWarnings } from './design.warnings.js';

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

/** What a website page needs to link the published design: its stylesheet's version and whether it replaces the default theme. */
export interface SiteDesign { readonly version: string; readonly mode: WebsiteDesignMode }
/** Read inside a page view's transaction: the gym's published design, or null while it uses the default theme. */
export async function readPublishedDesign(tx: Transaction): Promise<SiteDesign | null> {
  const [row] = await tx.select({ mode: websiteDesigns.mode, cssHash: websiteDesigns.cssHash, assets: websiteDesigns.assets }).from(websiteDesigns)
    .where(eq(websiteDesigns.status, 'published'));
  return row?.cssHash ? { version: designVersion(row), mode: row.mode as WebsiteDesignMode } : null;
}

function view(row: Row): WebsiteDesign {
  return { id: row.id, status: row.status as Status, mode: row.mode as WebsiteDesignMode, revision: row.revision, cssBytes: row.cssBytes,
    assets: storedAssets(row.assets).map((asset) => ({ name: asset.name, contentType: asset.contentType, bytes: asset.bytes, file: assetFile(asset) })),
    publishedAt: row.publishedAt?.toISOString() ?? null };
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
/** A second draft created at the same moment, or a published design taken by a parallel publish, is a stale write. */
async function unique<T>(write: () => Promise<T>): Promise<T> {
  try { return await write(); }
  catch (error) { if (databaseCode(error) === '23505') throw new RevisionConflictError(); throw error; }
}

export function createDesignService(options: DesignOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const uploads = async (gymId: string) => options.uploadsFor ? options.uploadsFor(gymId) : missing();
  const release = (gymId: string, keys: readonly string[]) => releaseFiles(gymId, keys, uploads, 'website.design.release_failed');
  const rows = (gymId: string) => scope(gymId, (tx) => tx.select().from(websiteDesigns));
  const audit = (tx: Transaction, context: MutationContext, action: string, row: Row, before: unknown) =>
    writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind, ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
      action: 'website.design.' + action, targetType: 'website_design', targetId: row.id, before,
      after: { status: row.status, mode: row.mode, cssHash: row.cssHash, assets: storedAssets(row.assets).map((asset) => asset.name) }, occurredAt: clock.now() });
  const summary = (row: Row | undefined) => row ? { status: row.status, mode: row.mode, cssHash: row.cssHash, assets: storedAssets(row.assets).map((asset) => asset.name) } : null;
  /** Locks the gym's designs for one change, so changes run one after another. */
  const locked = (tx: Transaction) => tx.select().from(websiteDesigns).for('update');
  /** Keys the deleted or changed rows held that no remaining row names: released once the change commits. */
  async function unused(tx: Transaction, keys: readonly string[]) {
    if (!keys.length) return [];
    const named = new Set((await tx.select({ cssKey: websiteDesigns.cssKey, assets: websiteDesigns.assets }).from(websiteDesigns)).flatMap(keysOf));
    return [...new Set(keys)].filter((key) => !named.has(key));
  }
  /**
   * The draft to change at the revision the caller read, or, with `revision` null, a new one started from the published
   * design (or empty). A new draft while one exists, or a stale revision, is a conflict.
   */
  async function draftFor(tx: Transaction, context: MutationContext, revision: number | null): Promise<Row> {
    const { draft, published } = byStatus(await locked(tx));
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
    const seen = warned.get(gymId + ':' + draft.cssHash);
    if (seen) return seen;
    try {
      const warnings = designWarnings(await readCss(gymId, draft.cssKey));
      remember(warned, gymId + ':' + draft.cssHash, warnings);
      return warnings;
    } catch { return []; }
  }
  async function state(gymId: string): Promise<WebsiteDesignState> {
    const { draft, published, previous } = byStatus(await rows(gymId)), warnings = await warningsFor(gymId, draft);
    return { draft: draft ? view(draft) : null, published: published ? view(published) : null, previous: previous ? view(previous) : null,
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
        return css !== undefined && draft.cssKey && draft.cssKey !== after.cssKey ? unused(tx, [draft.cssKey]) : [];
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
        return unused(tx, before.filter((asset) => asset.name === input.name).map((asset) => asset.key));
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
        const after = await change(tx, current, { assets: before.filter((asset) => asset.name !== input.name) });
        await audit(tx, context, 'asset_removed', after, summary(current));
        return unused(tx, before.filter((asset) => asset.name === input.name).map((asset) => asset.key));
      });
    },
    /** Discards the draft; the published design is untouched. */
    async discard(context: MutationContext, body: unknown) {
      const input = websiteDesignRevisionRequestSchema.parse(body);
      return run(context, async (tx) => {
        const draft = await draftFor(tx, context, input.revision);
        assertRevised(await tx.delete(websiteDesigns).where(and(eq(websiteDesigns.id, draft.id), eq(websiteDesigns.revision, draft.revision))).returning());
        await audit(tx, context, 'discarded', { ...draft, status: 'draft' }, summary(draft));
        return unused(tx, keysOf(draft));
      });
    },
    /** The draft goes live; the design it replaces becomes the one a roll back restores, and the one before that is removed. */
    async publish(context: MutationContext, body: unknown) {
      const input = websiteDesignRevisionRequestSchema.parse(body);
      return run(context, async (tx) => {
        const draft = await draftFor(tx, context, input.revision), { published, previous } = byStatus(await locked(tx));
        if (previous) await tx.delete(websiteDesigns).where(eq(websiteDesigns.id, previous.id));
        if (published) await change(tx, published, { status: 'previous' });
        const after = await unique(() => change(tx, draft, { status: 'published', publishedAt: clock.now() }));
        await audit(tx, context, 'published', after, summary(published));
        return previous ? unused(tx, keysOf(previous)) : [];
      });
    },
    /** The previous design goes live again, and the one it replaces becomes the previous one, so a roll back can be undone. */
    async rollback(context: MutationContext, body: unknown) {
      const input = websiteDesignPublishedRequestSchema.parse(body);
      return run(context, async (tx) => {
        const { published, previous } = byStatus(await locked(tx));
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
        const { published, previous } = byStatus(await locked(tx));
        if (!published || published.id !== input.publishedId) throw new RevisionConflictError();
        if (previous) await tx.delete(websiteDesigns).where(eq(websiteDesigns.id, previous.id));
        const after = await change(tx, published, { status: 'previous' });
        await audit(tx, context, 'reset', after, summary(published));
        return previous ? unused(tx, keysOf(previous)) : [];
      });
    },
    /** The draft's stylesheet version (null while it has none) and mode, for its preview; null without a draft. */
    async draft(gymId: string) {
      const [row] = await scope(gymId, (tx) => tx.select({ mode: websiteDesigns.mode, cssHash: websiteDesigns.cssHash, assets: websiteDesigns.assets })
        .from(websiteDesigns).where(eq(websiteDesigns.status, 'draft')));
      return row ? { version: row.cssHash ? designVersion(row) : null, mode: row.mode as WebsiteDesignMode } : null;
    },
    /** The served stylesheet of the published design or the draft, checked and rewritten again from the stored source. */
    async stylesheet(gymId: string, status: 'published' | 'draft') {
      const [row] = await scope(gymId, (tx) => tx.select().from(websiteDesigns).where(eq(websiteDesigns.status, status)));
      if (!row?.cssKey) missing('Stylesheet not found');
      const version = designVersion(row!), cached = cache.get(gymId + ':' + version);
      if (cached !== undefined) return { css: cached, version };
      const { css } = checkDesignCss(await readCss(gymId, row!.cssKey!), assetFiles(storedAssets(row!.assets)));
      const served = (row!.mode === 'replace' ? designBaseCss : '') + css + designGuardCss;
      remember(cache, gymId + ':' + version, served);
      return { css: served, version };
    },
    /** One of the published design's or the draft's assets, by its content-hashed file name. */
    async asset(gymId: string, status: 'published' | 'draft', file: string) {
      const [row] = await scope(gymId, (tx) => tx.select({ assets: websiteDesigns.assets }).from(websiteDesigns).where(eq(websiteDesigns.status, status)));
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
 * names exactly what the stylesheet is made from, so an entry never goes stale; the oldest goes first past the limit.
 * Warnings are kept the same way, by gym and stylesheet hash.
 */
const cache = new Map<string, string>(), warned = new Map<string, WebsiteDesignWarning[]>();
const cacheLimit = 64;
function remember<T>(map: Map<string, T>, key: string, value: T) {
  if (map.size >= cacheLimit) map.delete(map.keys().next().value!);
  map.set(key, value);
}
