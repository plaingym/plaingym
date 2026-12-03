// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { and, asc, eq, ne } from 'drizzle-orm';
import { assertRevised, displayDocuments, forGym, RevisionConflictError, revisionGuard, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, createTranslator, type Clock } from '@plaingym/shared';
import {
  createDisplayDocumentRequestSchema, deleteDisplayDocumentRequestSchema, displayDocumentLimit, displayDocumentSchema,
  reorderDisplayDocumentsRequestSchema, updateDisplayDocumentRequestSchema,
  type DisplayDocument, type DisplayDocumentFile,
} from '@plaingym/shared/contracts';
import type { MutationContext } from '../../core/interfaces/common.js';
import { clock as defaultClock } from '../../core/clock.js';
import { documentByteLimit, validateDocumentPdf } from '../../infra/pdf/document.js';
import type { Uploads } from '../../infra/storage/index.js';
import { releaseFiles } from '../../infra/storage/release.js';
import messages from '../../../../../locales/en/displays/documents.json' with { type: 'json' };

export const documentsText = createTranslator({ 'displays/documents': messages });
const text = (key: string, values?: Record<string, string>) => documentsText('displays/documents:' + key, values);
const invalid = (key: string, values?: Record<string, string>): never => { throw new AppError('invalid_request', text(key, values), { reason: [key] }); };
const notFound = (): never => { throw new AppError('not_found', text('notFound')); };

export type DisplayDocumentUploads = (gymId: string) => Promise<Uploads>;
type ContentType = DisplayDocumentFile['contentType'];
type Row = typeof displayDocuments.$inferSelect;
const extensions: Record<ContentType, string> = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg' };
/** Every document file lives under the gym's own prefix, named by a fresh ID and its type's extension. */
export const documentFilePrefix = (gymId: string) => `${gymId}/displays/documents/`;
const fileName = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|png|jpg)$/;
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
 * Replacing or deleting a document's file marks the old object deleted once the change has committed. Every change is
 * audited; a gym keeps at most `displayDocumentLimit` documents.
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
    return { fileKey: file.key, contentType: contentType!, bytes: bytes.length, pages };
  }
  async function fileInUse(tx: Transaction, gymId: string, key: string, except?: string) {
    const [used] = await tx.select({ id: displayDocuments.id }).from(displayDocuments)
      .where(and(eq(displayDocuments.gymId, gymId), eq(displayDocuments.fileKey, key), ...except ? [ne(displayDocuments.id, except)] : []));
    if (used) invalid('fileUsed');
  }
  const release = (gymId: string, keys: readonly string[]) =>
    releaseFiles(gymId, keys, uploadsOf, 'display.document.release_failed');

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
      const file = request.kind === 'text' ? null : await checkedFile(context.gymId, request.kind, request.file);
      return scope(context.gymId, async (tx) => {
        // Locking every document first makes concurrent creates count one after another.
        const existing = await tx.select({ id: displayDocuments.id, position: displayDocuments.position }).from(displayDocuments)
          .where(eq(displayDocuments.gymId, context.gymId)).for('update');
        const count = (await tx.select({ id: displayDocuments.id }).from(displayDocuments).where(eq(displayDocuments.gymId, context.gymId))).length;
        if (count >= displayDocumentLimit) invalid('limit', { limit: String(displayDocumentLimit) });
        if (file) await fileInUse(tx, context.gymId, file.fileKey);
        const now = clock.now(), position = existing.reduce((last, row) => Math.max(last, row.position + 1), 0);
        const [row] = await tx.insert(displayDocuments).values({ id: uuidv7(now.getTime()), gymId: context.gymId, createdAt: now,
          title: request.title, kind: request.kind, body: request.kind === 'text' ? request.body : '', position,
          ...file ?? {} }).returning();
        await audit(tx, context, 'display.document.created', row!.id, null, audited(row!));
        return present(row!);
      });
    },
    async update(context: MutationContext, id: string, input: unknown): Promise<DisplayDocument> {
      const request = updateDisplayDocumentRequestSchema.parse(input);
      const file = request.kind !== 'text' && request.file ? await checkedFile(context.gymId, request.kind, request.file) : null;
      const { row, released } = await scope(context.gymId, async (tx) => {
        const [before] = await tx.select().from(displayDocuments)
          .where(and(eq(displayDocuments.gymId, context.gymId), eq(displayDocuments.id, id))).for('update');
        if (!before) notFound();
        if (before!.revision !== request.revision) throw new RevisionConflictError();
        if (before!.kind !== request.kind) invalid('kindChange');
        if (file) await fileInUse(tx, context.gymId, file.fileKey, id);
        const guard = revisionGuard(displayDocuments.revision, request.revision);
        const after = assertRevised(await tx.update(displayDocuments).set({ title: request.title,
          ...request.kind === 'text' ? { body: request.body } : {}, ...file ?? {}, revision: guard.next })
          .where(and(eq(displayDocuments.gymId, context.gymId), eq(displayDocuments.id, id), guard.matches)).returning());
        await audit(tx, context, 'display.document.updated', id, audited(before!), audited(after));
        return { row: after, released: file && before!.fileKey && before!.fileKey !== file.fileKey ? [before!.fileKey] : [] };
      });
      await release(context.gymId, released);
      return present(row);
    },
    async remove(context: MutationContext, id: string, input: unknown): Promise<{ id: string }> {
      const { revision } = deleteDisplayDocumentRequestSchema.parse(input);
      const removed = await scope(context.gymId, async (tx) => {
        const [before] = await tx.select().from(displayDocuments)
          .where(and(eq(displayDocuments.gymId, context.gymId), eq(displayDocuments.id, id))).for('update');
        if (!before) notFound();
        if (before!.revision !== revision) throw new RevisionConflictError();
        await tx.delete(displayDocuments).where(and(eq(displayDocuments.gymId, context.gymId), eq(displayDocuments.id, id)));
        await audit(tx, context, 'display.document.deleted', id, audited(before!), null);
        return before!;
      });
      if (removed.fileKey) await release(context.gymId, [removed.fileKey]);
      return { id };
    },
    /** Sets the order the display shows: every document's ID once; a list that no longer matches the gym's documents is a conflict. */
    async reorder(context: MutationContext, input: unknown): Promise<DisplayDocument[]> {
      const { ids } = reorderDisplayDocumentsRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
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

let configured: DisplayDocumentService | undefined;
/** The runtime passes the gym's file storage before serving requests; until then text documents work and files are unavailable. */
export function configureDisplayDocuments(options: DisplayDocumentServiceOptions): DisplayDocumentService {
  configured = createDisplayDocumentService(options);
  return configured;
}
let fallback: DisplayDocumentService | undefined;
export function displayDocumentService(): DisplayDocumentService {
  return configured ?? (fallback ??= createDisplayDocumentService());
}
