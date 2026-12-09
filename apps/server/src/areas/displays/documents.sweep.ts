// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNotNull } from 'drizzle-orm';
import { displayDocuments, forGym } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { clock as defaultClock } from '../../core/clock.js';
import { logError } from '../../core/log.js';
import type { JobRegistration } from '../../core/registry.js';
import { documentFilePrefix, documentFileSweepAge, type DisplayDocumentUploads } from './documents.js';

export const DOCUMENT_FILE_SWEEP_JOB = 'displays.documents.sweep';

export interface DocumentFileSweepOptions {
  /** The gym's file storage; without it there is nothing to sweep. */
  readonly uploadsFor?: DisplayDocumentUploads;
  readonly scope?: typeof forGym;
  readonly clock?: Clock;
}

/**
 * Marks deleted the gym's uploaded document files that no document names and that are older than
 * `documentFileSweepAge`: a dialog closed after its upload, a create refused afterwards, or a document deleted or given
 * another file while the old one was younger than that leaves one behind. Only the gym's own
 * `<gymId>/displays/documents/` prefix is read. A document can't come to name a file this old (see
 * `documentFileNamingAge`), so the names read here stay true until the files are marked. Marking twice changes
 * nothing, so a failed or repeated run is safe; the storage sweep removes marked files later.
 */
export function createDocumentFileSweep(options: DocumentFileSweepOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  return {
    /** Answers how many files it marked deleted. */
    async sweep(gymId: string): Promise<number> {
      if (!options.uploadsFor) return 0;
      const cutoff = clock.now().getTime() - documentFileSweepAge, prefix = documentFilePrefix(gymId);
      const uploads = await options.uploadsFor(gymId);
      const old = (await uploads.list(prefix))
        .filter((info) => info.key.startsWith(prefix) && !info.deletedAt && info.createdAt.getTime() <= cutoff);
      if (!old.length) return 0;
      const named = new Set((await scope(gymId, (tx) => tx.select({ key: displayDocuments.fileKey }).from(displayDocuments)
        .where(and(eq(displayDocuments.gymId, gymId), isNotNull(displayDocuments.fileKey))))).map((row) => row.key));
      let marked = 0, failure: unknown;
      for (const info of old) {
        if (named.has(info.key)) continue;
        // One failed mark doesn't stop the others; the next run tries it again.
        try { await uploads.markDeleted(info.key); marked++; }
        catch (error) { failure ??= error; logError('displays.document.mark_failed', { gymId }, error); }
      }
      if (failure) throw failure;
      return marked;
    },
  };
}
export type DocumentFileSweep = ReturnType<typeof createDocumentFileSweep>;

/** Daily, for each gym, as each run lists its uploads: an unnamed document upload goes within two days of being stored. */
export function createDocumentFileSweepJobs(sweep: () => DocumentFileSweep): JobRegistration[] {
  return [{ id: DOCUMENT_FILE_SWEEP_JOB, cron: '41 3 * * *', handler: async (_payload, context) => { await sweep().sweep(context.gymId); } }];
}
