// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { and, asc, eq, ne } from 'drizzle-orm';
import { assertRevised, displayDocuments, displaySettings, forGym, RevisionConflictError, revisionGuard, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import {
  createDisplayDocumentRequestSchema, deleteDisplayDocumentRequestSchema, displayDocumentLimit, displayDocumentSchema,
  reorderDisplayDocumentsRequestSchema, updateDisplayDocumentRequestSchema,
  type DisplayDocument, type DisplayDocumentFile,
} from '@plaingym/shared/contracts';
import type { MutationContext } from '../../core/interfaces/common.js';
import { clock as defaultClock } from '../../core/clock.js';
import { createContextTranslator } from '../../core/language.js';
import { logError } from '../../core/log.js';
import { documentByteLimit, validateDocumentPdf } from '../../infra/pdf/document.js';
import type { Uploads } from '../../infra/storage/index.js';
import { releaseFiles } from '../../infra/storage/release.js';
import messages from '../../../../../locales/en/displays/documents.json' with { type: 'json' };

export const documentsText = createContextTranslator({ 'displays/documents': messages });
const text = (key: string, values?: Record<string, string>) => documentsText('displays/documents:' + key, values);
const invalid = (key: string, values?: Record<string, string>): never => { throw new AppError('invalid_request', text(key, values), { reason: [key] }); };
const notFound = (): never => { throw new AppError('not_found', text('notFound')); };

export type DisplayDocumentUploads = (gymId: string) => Promise<Uploads>;
type ContentType = DisplayDocumentFile['contentType'];
type Row = typeof displayDocuments.$inferSelect;
const extensions: Record<ContentType, string> = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg' };
/** Every document file lives under the gym's own prefix, named by a fresh ID and its type's extension. */
export const documentFilePrefix = (gymId: string) => `${gymId}/displays/documents/`;
/** A document upload's body: the largest file with its multipart framing. The route and the app's body limit share it. */
export const documentUploadBytes = documentByteLimit + 1024 * 1024;
/** An uploaded file that no document names is marked deleted only once it is this old: by the gym job, a delete or a replacement. */
export const documentFileSweepAge = 24 * 60 * 60 * 1000;
/**
 * A document may name an upload only while it is younger than this, checked inside the naming transaction, so no
 * create or change can commit naming a file the sweep has already judged unnamed: the hour between them is far longer
 * than a transaction can last.
 */
export const documentFileNamingAge = documentFileSweepAge - 60 * 60 * 1000;
const fileName = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|png|jpg)$/;
/** A file a change stopped naming that no other document names, and when that was judged under the gym's lock. */
type Unnamed = { readonly key: string; readonly judgedAt: Date };
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** The file's type from its first bytes, whatever name or type the browser gave it: a PDF, a PNG or a JPEG, else none. */
export function sniffDocumentFile(bytes: Uint8Array): ContentType | null {
  if (bytes.length >= 5 && Buffer.from(bytes.subarray(0, 5)).toString('latin1') === '%PDF-') return 'application/pdf';
  if (bytes.length >= 24 && Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  return null;
}

const present = (row: Row): DisplayDocument => displayDocumentSchema.parse({
  id: row.id, title: row.title, kind: row.kind, body: row.body,
  file: row.fileKey ? { contentType: row.contentType, bytes: row.bytes, pages: row.pages } : null,
  position: row.position, revision: row.revision, createdAt: row.createdAt.toISOString(),
});
/** An audit row keeps what the document is, not its text or its file's place. */
const audited = (row: Row) => ({ title: row.title, kind: row.kind, characters: row.body.length, contentType: row.contentType,
  bytes: row.bytes, pages: row.pages, position: row.position });
const ordered = (tx: Transaction, gymId: string) => tx.select().from(displayDocuments).where(eq(displayDocuments.gymId, gymId))
  .orderBy(asc(displayDocuments.position), asc(displayDocuments.id));
/**
 * Waits for the gym's display settings row and holds it until the transaction ends, so the gym's document changes run
 * one after another, also while it has no documents. Locking changes neither the row nor its revision; a gym without
 * the row gets an empty one, as turning on its display link would create it.
 */
async function lockDocuments(tx: Transaction, gymId: string, now: Date) {
  const lock = () => tx.select({ id: displaySettings.id }).from(displaySettings).where(eq(displaySettings.gymId, gymId)).for('update');
  if ((await lock()).length) return;
  // A concurrent insert makes this one wait for it and then do nothing; the second read then waits for its lock.
  await tx.insert(displaySettings).values({ id: uuidv7(now.getTime()), gymId, createdAt: now }).onConflictDoNothing();
  await lock();
}

export interface DisplayDocumentServiceOptions {
  /** The gym's file storage; without it, text documents still work and file uploads and reads are unavailable. */
  readonly uploadsFor?: DisplayDocumentUploads;
  readonly scope?: typeof forGym;
  readonly clock?: Clock;
}

/**
 * The gym's display documents: text kept in the row, or a PDF or image kept in uploads under
 * `<gymId>/displays/documents/`. A file is uploaded first (checked: a PDF passes the waiver template checks, an image
 * is a PNG or JPEG), then named by its key and digest when a document is created or changed, when it's checked again.
 * Replacing or deleting a document's file marks the old object deleted once the change has committed if it was already
 * old enough for the sweep (`documentFileSweepAge`); a younger one is left to the daily sweep, so a document naming it
 * in the meantime keeps it. Every change is audited; a gym keeps at most `displayDocumentLimit` documents. Creates,
 * changes, deletes and reorders hold the gym's lock (`lockDocuments`), so two of them can't name one file or take one
 * position, and none names a file that is then marked deleted.
 */
export function createDisplayDocumentService(options: DisplayDocumentServiceOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  async function uploadsOf(gymId: string): Promise<Uploads> {
    if (!options.uploadsFor) throw new AppError('unavailable', text('unavailable'));
    return options.uploadsFor(gymId);
  }
  const audit = (tx: Transaction, context: MutationContext, action: string, targetId: string, before: unknown, after: unknown) =>
    writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
      ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
      action, targetType: 'display_document', targetId, before, after, occurredAt: clock.now() });
  const namedBy = (gymId: string, key: string, except?: string) => and(eq(displayDocuments.gymId, gymId),
    eq(displayDocuments.fileKey, key), ...except ? [ne(displayDocuments.id, except)] : []);

  /** Reads an uploaded file named in a request back from storage and checks it again before a row may name it. */
  async function checkedFile(gymId: string, kind: 'pdf' | 'image', file: { key: string; hash: string }) {
    const prefix = documentFilePrefix(gymId);
    if (!file.key.startsWith(prefix) || !fileName.test(file.key.slice(prefix.length))) invalid('fileMissing');
    if ((kind === 'pdf') !== file.key.endsWith('.pdf')) invalid('fileKind');
    const uploads = await uploadsOf(gymId), info = await uploads.head(file.key);
    if (!info || info.deletedAt || info.size < 1 || info.size > documentByteLimit) invalid('fileMissing');
    const stream = await uploads.get(file.key);
    if (!stream) invalid('fileMissing');
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    if (bytes.length !== info!.size || digest(bytes) !== file.hash) invalid('fileMissing');
    const contentType = sniffDocumentFile(bytes);
    if (!contentType || contentType !== info!.contentType || !file.key.endsWith('.' + extensions[contentType])) invalid('fileMissing');
    const pages = contentType === 'application/pdf' ? (await validateDocumentPdf(bytes, gymId)).pages : null;
    return { file: { fileKey: file.key, contentType: contentType!, bytes: bytes.length, pages }, uploadedAt: info!.createdAt };
  }
  /** Under the gym's lock: the named upload is still young enough that the sweep can't have judged it unnamed, and no other document names it. */
  async function claimable(tx: Transaction, gymId: string, checked: { file: { fileKey: string }; uploadedAt: Date }, except?: string) {
    if (clock.now().getTime() - checked.uploadedAt.getTime() >= documentFileNamingAge) invalid('fileMissing');
    const [used] = await tx.select({ id: displayDocuments.id }).from(displayDocuments)
      .where(namedBy(gymId, checked.file.fileKey, except));
    if (used) invalid('fileUsed');
  }
  /** Under the gym's lock, after a document stopped naming a file: the file and the time, unless another document names it. */
  async function unnamedNow(tx: Transaction, gymId: string, key: string): Promise<Unnamed | null> {
    const [used] = await tx.select({ id: displayDocuments.id }).from(displayDocuments).where(namedBy(gymId, key));
    return used ? null : { key, judgedAt: clock.now() };
  }
  /**
   * After the commit: marks the file deleted only if it was already as old as the sweep marks (`documentFileSweepAge`)
   * when it was judged. Creates and changes hold the same lock and refuse a file an hour younger than that, so none has
   * named it since or will, even on another app process whose clock is behind by less than the hour. A younger one
   * stays for the daily sweep, as does one whose upload time or mark storage refuses.
   */
  async function release(gymId: string, unnamed: Unnamed | null) {
    if (!unnamed) return;
    const { key, judgedAt } = unnamed, event = 'display.document.release_failed';
    let uploadedAt: Date | undefined;
    try { uploadedAt = (await (await uploadsOf(gymId)).head(key))?.createdAt; }
    catch (error) { logError(event, { gymId, key }, error); return; }
    if (uploadedAt && judgedAt.getTime() - uploadedAt.getTime() >= documentFileSweepAge)
      await releaseFiles(gymId, [key], uploadsOf, event);
  }

  const service = {
    async list(gymId: string): Promise<DisplayDocument[]> {
      return (await scope(gymId, (tx) => ordered(tx, gymId))).map(present);
    },
    /** One document of the gym, or null: another gym's ID finds nothing. */
    async find(gymId: string, id: string): Promise<DisplayDocument | null> {
      const [row] = await scope(gymId, (tx) => tx.select().from(displayDocuments)
        .where(and(eq(displayDocuments.gymId, gymId), eq(displayDocuments.id, id))));
      return row ? present(row) : null;
    },
    /** Checks and stores one PDF or image, answering its key and digest for creating or changing a document. */
    async uploadFile(context: MutationContext, bytes: Uint8Array): Promise<DisplayDocumentFile> {
      if (bytes.length < 1) invalid('fileRequired');
      if (bytes.length > documentByteLimit) invalid('tooLarge');
      const contentType = sniffDocumentFile(bytes);
      if (!contentType) invalid('fileType');
      const uploads = await uploadsOf(context.gymId);
      const pages = contentType === 'application/pdf' ? (await validateDocumentPdf(bytes, context.gymId)).pages : null;
      const key = documentFilePrefix(context.gymId) + uuidv7(clock.now().getTime()) + '.' + extensions[contentType!];
      await uploads.put(key, bytes, contentType!);
      return { key, hash: digest(bytes), contentType: contentType!, bytes: bytes.length, pages };
    },
    async create(context: MutationContext, input: unknown): Promise<DisplayDocument> {
      const request = createDisplayDocumentRequestSchema.parse(input);
      const checked = request.kind === 'text' ? null : await checkedFile(context.gymId, request.kind, request.file);
      return scope(context.gymId, async (tx) => {
        // Under the gym's lock, concurrent creates count, check the file and take positions one after another.
        await lockDocuments(tx, context.gymId, clock.now());
        const existing = await tx.select({ position: displayDocuments.position }).from(displayDocuments)
          .where(eq(displayDocuments.gymId, context.gymId));
        if (existing.length >= displayDocumentLimit) invalid('limit', { limit: String(displayDocumentLimit) });
        if (checked) await claimable(tx, context.gymId, checked);
        const now = clock.now(), position = existing.reduce((last, row) => Math.max(last, row.position + 1), 0);
        const [row] = await tx.insert(displayDocuments).values({ id: uuidv7(now.getTime()), gymId: context.gymId, createdAt: now,
          title: request.title, kind: request.kind, body: request.kind === 'text' ? request.body : '', position,
          ...checked?.file ?? {} }).returning();
        await audit(tx, context, 'display.document.created', row!.id, null, audited(row!));
        return present(row!);
      });
    },
    async update(context: MutationContext, id: string, input: unknown): Promise<DisplayDocument> {
      const request = updateDisplayDocumentRequestSchema.parse(input);
      const checked = request.kind !== 'text' && request.file ? await checkedFile(context.gymId, request.kind, request.file) : null;
      const file = checked?.file ?? null;
      const { row, unnamed } = await scope(context.gymId, async (tx) => {
        await lockDocuments(tx, context.gymId, clock.now());
        const [before] = await tx.select().from(displayDocuments)
          .where(and(eq(displayDocuments.gymId, context.gymId), eq(displayDocuments.id, id))).for('update');
        if (!before) notFound();
        if (before!.revision !== request.revision) throw new RevisionConflictError();
        if (before!.kind !== request.kind) invalid('kindChange');
        // The document's own file, sent back unchanged, is already named: no age or use check applies.
        if (checked && checked.file.fileKey !== before!.fileKey) await claimable(tx, context.gymId, checked, id);
        const guard = revisionGuard(displayDocuments.revision, request.revision);
        const after = assertRevised(await tx.update(displayDocuments).set({ title: request.title,
          ...request.kind === 'text' ? { body: request.body } : {}, ...file ?? {}, revision: guard.next })
          .where(and(eq(displayDocuments.gymId, context.gymId), eq(displayDocuments.id, id), guard.matches)).returning());
        await audit(tx, context, 'display.document.updated', id, audited(before!), audited(after));
        const replaced = file && before!.fileKey !== file.fileKey ? before!.fileKey : null;
        return { row: after, unnamed: replaced ? await unnamedNow(tx, context.gymId, replaced) : null };
      });
      await release(context.gymId, unnamed);
      return present(row);
    },
    async remove(context: MutationContext, id: string, input: unknown): Promise<{ id: string }> {
      const { revision } = deleteDisplayDocumentRequestSchema.parse(input);
      const unnamed = await scope(context.gymId, async (tx) => {
        await lockDocuments(tx, context.gymId, clock.now());
        const [before] = await tx.select().from(displayDocuments)
          .where(and(eq(displayDocuments.gymId, context.gymId), eq(displayDocuments.id, id))).for('update');
        if (!before) notFound();
        if (before!.revision !== revision) throw new RevisionConflictError();
        await tx.delete(displayDocuments).where(and(eq(displayDocuments.gymId, context.gymId), eq(displayDocuments.id, id)));
        await audit(tx, context, 'display.document.deleted', id, audited(before!), null);
        return before!.fileKey ? unnamedNow(tx, context.gymId, before!.fileKey) : null;
      });
      await release(context.gymId, unnamed);
      return { id };
    },
    /** Sets the order the display shows: every document's ID once; a list that no longer matches the gym's documents is a conflict. */
    async reorder(context: MutationContext, input: unknown): Promise<DisplayDocument[]> {
      const { ids } = reorderDisplayDocumentsRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
        await lockDocuments(tx, context.gymId, clock.now());
        const before = await ordered(tx, context.gymId).for('update');
        if (before.length !== ids.length || !before.every((row) => ids.includes(row.id)))
          throw new AppError('conflict', text('orderStale'), { reason: ['orderStale'] });
        const byId = new Map(before.map((row) => [row.id, row]));
        for (const [position, id] of ids.entries()) {
          if (byId.get(id)!.position === position) continue;
          await tx.update(displayDocuments).set({ position })
            .where(and(eq(displayDocuments.gymId, context.gymId), eq(displayDocuments.id, id)));
        }
        await audit(tx, context, 'display.document.reordered', before[0]?.id ?? context.gymId,
          { order: before.map((row) => row.id) }, { order: ids });
        return (await ordered(tx, context.gymId)).map(present);
      });
    },
    /**
     * A PDF or image document's file for the display link: its stream, type and size, after checking the stored
     * object is still there with the type and size the document recorded. A text document, or a missing file, is not found.
     */
    async file(gymId: string, id: string) {
      const [row] = await scope(gymId, (tx) => tx.select().from(displayDocuments)
        .where(and(eq(displayDocuments.gymId, gymId), eq(displayDocuments.id, id))));
      const key = row?.fileKey, file = row ? present(row).file : null;
      if (!key || !file) return notFound();
      const uploads = await uploadsOf(gymId), info = await uploads.head(key);
      if (!info || info.deletedAt || info.contentType !== file.contentType || info.size !== file.bytes) notFound();
      const body = await uploads.get(key);
      if (!body) return notFound();
      return { body, contentType: file.contentType, bytes: file.bytes };
    },
  };
  return service;
}
export type DisplayDocumentService = ReturnType<typeof createDisplayDocumentService>;

let configured: DisplayDocumentService | undefined, configuredOptions: DisplayDocumentServiceOptions = {};
/** The runtime passes the gym's file storage before serving requests; until then text documents work and files are unavailable. */
export function configureDisplayDocuments(options: DisplayDocumentServiceOptions): DisplayDocumentService {
  configured = createDisplayDocumentService(options); configuredOptions = options;
  return configured;
}
/** What the runtime configured, for the file sweep job: no file storage before then. */
export const displayDocumentOptions = (): DisplayDocumentServiceOptions => configuredOptions;
let fallback: DisplayDocumentService | undefined;
export function displayDocumentService(): DisplayDocumentService {
  return configured ?? (fallback ??= createDisplayDocumentService());
}
