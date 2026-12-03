// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNotNull, like, or } from 'drizzle-orm';
import { forGym, waiverSignatures, waiverTemplates } from '@plaingym/db';
import { logError } from '../../core/log.js';
import type { Uploads } from '../../infra/storage/index.js';

export const TEMPLATE_DOCUMENT_SWEEP_JOB = 'waivers.template-documents.sweep';
/** Every uploaded template document lives under the gym's own prefix, named by a fresh ID. */
export const templateDocumentPrefix = (gymId: string) => `${gymId}/waivers/templates/`;
/** The gym job marks deleted an uploaded template document that nothing names once it is this old. */
export const templateDocumentSweepAge = 24 * 60 * 60 * 1000;
/**
 * A template version may newly name an upload only while it is younger than this, checked inside the saving
 * transaction, so no save can commit naming a file the sweep has already judged unnamed: the hour between them is far
 * longer than a transaction can last.
 */
export const templateDocumentNamingAge = templateDocumentSweepAge - 60 * 60 * 1000;
/** Only the names the template upload writes; anything else under the prefix is kept. */
const uploadName = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/;
/** Signed records are searched for a few candidate names at a time. */
const chunk = 50;

/**
 * Marks deleted the gym's uploaded template documents that no template version names (current, superseded or
 * archived) and no signed record's snapshot names, once they are older than `templateDocumentSweepAge`: a dialog
 * closed after its upload, or a save refused afterwards, leaves one behind. Only the gym's own
 * `<gymId>/waivers/templates/` prefix is read, so signature images and signed documents are never touched. A save
 * can't come to name a file this old (see `templateDocumentNamingAge`), and template versions are never changed or
 * removed, so the names read here stay true until the files are marked. Storage is called only outside the
 * transactions. Marking twice changes nothing, so a failed or repeated run is safe; the storage sweep removes marked
 * files later.
 */
export async function sweepTemplateDocuments(options: {
  gymId: string; uploads: Uploads; now: Date; scope?: typeof forGym;
}): Promise<number> {
  const { gymId, uploads, now } = options, scope = options.scope ?? forGym;
  const prefix = templateDocumentPrefix(gymId), cutoff = now.getTime() - templateDocumentSweepAge;
  const old = (await uploads.list(prefix)).filter((info) => info.key.startsWith(prefix) && uploadName.test(info.key.slice(prefix.length))
    && !info.deletedAt && info.createdAt.getTime() <= cutoff).map((info) => info.key);
  if (!old.length) return 0;
  const named = new Set((await scope(gymId, (tx) => tx.select({ key: waiverTemplates.documentKey }).from(waiverTemplates)
    .where(and(eq(waiverTemplates.gymId, gymId), isNotNull(waiverTemplates.documentKey))))).map((row) => row.key));
  let candidates = old.filter((key) => !named.has(key));
  // A signed record's template version names its file already; its snapshot is read too, so a file it names is kept
  // whatever happens to the template rows. Keys hold only hex digits, dashes, slashes and dots, so none is a pattern.
  for (let start = 0; start < candidates.length; start += chunk) {
    const keys = candidates.slice(start, start + chunk);
    const signed = await scope(gymId, (tx) => tx.select({ snapshot: waiverSignatures.snapshot }).from(waiverSignatures)
      .where(and(eq(waiverSignatures.gymId, gymId), or(...keys.map((key) => like(waiverSignatures.snapshot, `%${key}%`))))));
    for (const { snapshot } of signed) for (const key of keys) if (snapshot.includes(key)) named.add(key);
  }
  candidates = candidates.filter((key) => !named.has(key));
  let marked = 0, failure: unknown;
  for (const key of candidates) {
    // One failed mark doesn't stop the others; the next run tries it again.
    try { await uploads.markDeleted(key); marked++; }
    catch (error) { failure ??= error; logError('waivers.template_document.mark_failed', { gymId }, error); }
  }
  if (failure) throw failure;
  return marked;
}
