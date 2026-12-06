// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from 'drizzle-orm';
import { forGym, members, readGymMarker, setGymMarkerLatest, setGymMarkerOnce, waiverSignatures, writeAudit, type Transaction } from '@plaingym/db';
import { notFound } from '../../core/interfaces/common.js';
import { logError } from '../../core/log.js';
import type { Uploads } from '../../infra/storage/index.js';
import { parseSignatureImageKey } from './signature-image-key.js';

export const SIGNATURE_IMAGE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const claimed = 'waiver.signature_image.claimed' as const, deleted = 'waiver.signature_image.deleted' as const;
const targetType = 'waiver_signature_image';

function imageId(gymId: string, memberId: string, key: string) {
  const match = parseSignatureImageKey(key);
  if (!match || match.gymId !== gymId || match.memberId !== memberId) notFound();
  return match.imageId;
}
/** The image's marker time: a deletion once decided, or its latest claim. */
const marker = (tx: Transaction, id: string, action: typeof claimed | typeof deleted) => readGymMarker(tx, action, id);
/** Sets the image's marker, with its audit row as history. A deletion keeps its first time; a claim moves to the latest. */
async function record(tx: Transaction, gymId: string, id: string, action: typeof claimed | typeof deleted, now: Date) {
  const set = { gymId, key: action, subjectId: id, at: now };
  if (action === claimed) await setGymMarkerLatest(tx, set);
  else await setGymMarkerOnce(tx, set);
  await writeAudit(tx, { gymId, actorKind: 'system', action, targetType, targetId: id, before: null, after: null, occurredAt: now });
}
/** Caller holds the member row lock. Deletion decisions survive storage failures and process restarts. */
export async function checkSignatureImage(tx: Transaction, gymId: string, memberId: string, key: string, claimAt?: Date) {
  const id = imageId(gymId, memberId, key);
  if (await marker(tx, id, deleted)) notFound();
  if (claimAt) await record(tx, gymId, id, claimed, claimAt);
}

/** Mark only unsigned images; physical removal remains the backup-aware storage sweep's responsibility. */
export async function sweepSignatureImages(options: {
  gymId: string; uploads: Uploads; now: Date; scope?: typeof forGym;
}): Promise<number> {
  const { gymId, uploads, now } = options, scope = options.scope ?? forGym;
  const before = new Date(now.getTime() - SIGNATURE_IMAGE_GRACE_MS);
  const candidates = (await uploads.list(`${gymId}/waivers/`)).flatMap(info => {
    const match = parseSignatureImageKey(info.key);
    return !match || match.gymId !== gymId || info.deletedAt || info.createdAt >= before ? [] : [{ key: info.key, memberId: match.memberId, id: match.imageId }];
  });
  if (!candidates.length) return 0;
  // Signatures are never re-pointed, so a key referenced now stays safe to skip. Unreferenced keys are checked again under the lock.
  const signed = new Set((await scope(gymId, tx => tx.select({ key: waiverSignatures.signatureImageKey }).from(waiverSignatures))).map(row => row.key));
  let marked = 0, failure: unknown;
  for (const { key, memberId, id } of candidates) {
    if (signed.has(key)) continue;
    const remove = await scope(gymId, async tx => {
      // Signing, cleanup and erasure share this lock. Never hold it across storage I/O.
      const [person] = await tx.select({ id: members.id }).from(members).where(eq(members.id, memberId)).for('update');
      // A removed member has no signatures (foreign key) and can never sign again, so its images are unreferenced.
      if (person) {
        const [reference] = await tx.select({ id: waiverSignatures.id }).from(waiverSignatures)
          .where(and(eq(waiverSignatures.memberId, memberId), eq(waiverSignatures.signatureImageKey, key))).limit(1);
        if (reference) return false;
      }
      if (await marker(tx, id, deleted)) return true;
      const claim = await marker(tx, id, claimed);
      if (claim && claim >= before) return false;
      await record(tx, gymId, id, deleted, now);
      return true;
    });
    if (!remove) continue;
    // The recorded decision makes a failed marker retry on the next run; keep going for the other images.
    try { await uploads.markDeleted(key); marked++; }
    catch (error) { failure ??= error; logError('waivers.signature_image.mark_failed', { gymId }, error); }
  }
  if (failure) throw failure;
  return marked;
}
