// SPDX-License-Identifier: AGPL-3.0-only
// Proof files on credential records: a photo or PDF of the card or certificate, kept in storage under the gym's prefix and
// read only through the staff route. A file goes when a renewal supersedes its record, when its type deletes on approval,
// when a submission is rejected, and with the record's erasure; the record's key is cleared in the same transaction and
// the object is marked deleted after commit. The hourly sweep retries a delete that failed and removes orphaned uploads.
import { and, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { credentialRecords, credentialTypes, forGym, revisionGuard, assertRevised, RevisionConflictError, staffProfiles, uuidv7,
  writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as systemClock } from '../../core/clock.js';
import { releaseFiles } from '../../infra/storage/release.js';
import type { Uploads } from '../../infra/storage/index.js';
import { validateDocumentPdf } from '../../infra/pdf/document.js';
import type { CredentialRecordRow } from './holders.query.js';
import { refuseOwnCredential } from './own.js';
import { credentialDay, judging } from './state.js';
import { typeViews } from './types.js';
import { recordView, seesRestricted, visibleType, type CredentialActor, type CredentialTypeRow } from './view.js';

export type ProofUploads = (gymId: string) => Promise<Uploads>;
export type ProofInstallRetention = c.CredentialProofInstallRetention;
/** What a record's file follows: kept until a renewal supersedes it, or deleted once the record is approved. */
export type ProofRetention = c.CredentialType['proofRetention'];

/** `CREDENTIAL_PROOF_RETENTION`, read once at start: unset or empty is `keep`; anything else not listed stops the start. */
export function proofRetentionFromEnv(env: Readonly<Record<string, string | undefined>>): ProofInstallRetention {
  const value = env.CREDENTIAL_PROOF_RETENTION?.trim().toLowerCase();
  if (!value) return 'keep';
  const parsed = c.credentialProofInstallRetentionSchema.safeParse(value);
  if (!parsed.success) throw new Error('CREDENTIAL_PROOF_RETENTION must be keep, delete-on-approval or always-delete-on-approval');
  return parsed.data;
}

interface Composition { uploadsFor?: ProofUploads; retention: ProofInstallRetention }
let configured: Composition = { retention: 'keep' };
/** The runtime passes file storage and the install setting before serving requests; without storage, files are unavailable. */
export function configureCredentialProofs(options: { uploadsFor: ProofUploads; retention: ProofInstallRetention }) {
  configured = { uploadsFor: options.uploadsFor, retention: options.retention };
}
/** The install setting in effect, and the file storage the runtime passed (none before it does). */
export const installProofRetention = () => configured.retention;
export const configuredProofUploads = () => configured.uploadsFor;

/** The install's forced mode wins over the type's own choice. */
export function effectiveRetention(type: Pick<CredentialTypeRow, 'proofRetention'>, install: ProofInstallRetention = configured.retention): ProofRetention {
  return install === 'always-delete-on-approval' ? 'delete_on_approval' : type.proofRetention as ProofRetention;
}
const missingProof = () => new AppError('not_found', 'Proof not found');
const invalid = (reason: string, message: string) => new AppError('invalid_request', message, { reason: [reason] });
/** A proof file over its size, refused the same by the app's body limit, the upload route's and the content check. */
export const proofTooLarge = () => invalid('too_large', 'A proof file is at most 10 MiB');

/** The file's type from its first bytes, as the member photo check reads them, plus PDF. */
export function proofContentType(bytes: Uint8Array): c.CredentialProofContentType | null {
  const head = (start: number, end: number) => Buffer.from(bytes.subarray(start, end));
  if (bytes.length >= 24 && head(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 12 && head(0, 4).toString('latin1') === 'RIFF' && head(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (bytes.length >= 5 && head(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  return null;
}
/** Size and content, never the name or the declared type; a PDF also passes the display document check (no scripts or forms). */
export async function checkProof(gymId: string, bytes: Uint8Array): Promise<c.CredentialProofContentType> {
  if (!bytes.length || bytes.length > c.credentialProofMaxBytes) throw proofTooLarge();
  const type = proofContentType(bytes);
  if (!type) throw invalid('file_type', 'A proof file is a PNG, JPEG, WebP or PDF');
  if (type === 'application/pdf') await validateDocumentPdf(bytes, gymId);
  return type;
}
/** A proof's file with its multipart framing: the upload route's body limit, and the app's for the proof routes. */
export const proofUploadBytes = c.credentialProofMaxBytes + 64 * 1024;
export const proofPrefix =(gymId: string) => `${gymId}/credentials/`;
export const proofKeyFor = (gymId: string, recordId: string, now: Date) => `${proofPrefix(gymId)}${recordId}/${uuidv7(now.getTime())}`;

export type ProofDeletion = 'superseded' | 'approved' | 'rejected' | 'revoked' | 'removed' | 'retention';
/**
 * In the caller's transaction: clears the record's proof key, bumps its revision and audits why. Returns the key to
 * release with `releaseProofs` after commit (none when the record holds no file). The audit row never carries the key.
 */
export async function clearProof(tx: Transaction, input: { gymId: string; recordId: string; reason: ProofDeletion; actorUserId: string | null; now: Date }) {
  const [row] = await tx.select({ id: credentialRecords.id, proofKey: credentialRecords.proofKey, revision: credentialRecords.revision })
    .from(credentialRecords).where(eq(credentialRecords.id, input.recordId)).for('update');
  if (!row?.proofKey) return [];
  await tx.update(credentialRecords).set({ proofKey: null, revision: row.revision + 1 }).where(eq(credentialRecords.id, row.id));
  await writeAudit(tx, { gymId: input.gymId, actorKind: input.actorUserId ? 'user' : 'system',
    ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}), action: 'credential.proof.deleted', targetType: 'credential_record',
    targetId: row.id, before: null, after: { reason: input.reason }, occurredAt: input.now, createdAt: input.now });
  return [row.proofKey];
}
/**
 * At approval, in the approving transaction: a record whose type deletes on approval (or every record, under the install's
 * forced mode) loses its file; the number and dates stay. Release the returned keys after commit.
 */
export async function applyProofRetention(tx: Transaction, input: { gymId: string; recordId: string; type: Pick<CredentialTypeRow, 'proofRetention'>;
  actorUserId: string | null; now: Date }) {
  if (effectiveRetention(input.type) !== 'delete_on_approval') return [];
  return clearProof(tx, { ...input, reason: 'approved' });
}
/** After commit: marks the files deleted. A failure is logged and left to the hourly sweep, which finds them unreferenced. */
export async function releaseProofs(gymId: string, keys: readonly string[], uploadsFor = configured.uploadsFor) {
  if (!keys.length || !uploadsFor) return;
  await releaseFiles(gymId, keys, uploadsFor, 'credentials.proof.release_failed');
}

/**
 * A submission revoked while it waited for review: sent by a holder and never checked. Its file goes like a rejected
 * one's. A record staff recorded or approved has a checker, and an imported one has no sender.
 */
const withdrawn = and(eq(credentialRecords.status, 'revoked'), isNotNull(credentialRecords.submittedBy), isNull(credentialRecords.verifiedAt));
/** Approved records (current or revoked since) that still hold a file their retention deletes, and rejected or withdrawn submissions. */
function retiredFilter(install: ProofInstallRetention, typeIds?: readonly string[]) {
  const approved = and(inArray(credentialRecords.status, ['current', 'revoked']),
    install === 'always-delete-on-approval' ? undefined : eq(credentialTypes.proofRetention, 'delete_on_approval'));
  return and(isNotNull(credentialRecords.proofKey), typeIds ? inArray(credentialRecords.typeId, [...typeIds]) : undefined,
    typeIds ? approved : or(eq(credentialRecords.status, 'rejected'), withdrawn, approved));
}
/** Why the sweep or a type switch deletes this record's file. */
const retiredReason = (row: { status: string; submittedBy: string | null; verifiedAt: Date | null }): ProofDeletion =>
  row.status === 'rejected' ? 'rejected' : row.status === 'revoked' && row.submittedBy !== null && row.verifiedAt === null ? 'revoked' : 'retention';
/** Records cleared per transaction, so a type switch or the sweep never holds many record locks at once; the sweep takes the rest. */
const retireBatch = 100;
async function clearRetired(tx: Transaction, gymId: string, install: ProofInstallRetention, now: Date, actorUserId: string | null, typeIds?: readonly string[]) {
  const rows = await tx.select({ id: credentialRecords.id, status: credentialRecords.status, submittedBy: credentialRecords.submittedBy,
    verifiedAt: credentialRecords.verifiedAt }).from(credentialRecords)
    .innerJoin(credentialTypes, eq(credentialTypes.id, credentialRecords.typeId)).where(retiredFilter(install, typeIds)).limit(retireBatch);
  const keys: string[] = [];
  for (const row of rows) keys.push(...await clearProof(tx, { gymId, recordId: row.id, actorUserId, now, reason: retiredReason(row) }));
  return keys;
}

export function createCredentialProofsService(options: { scope?: typeof forGym; clock?: Clock; uploadsFor?: ProofUploads; retention?: ProofInstallRetention } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  const install = () => options.retention ?? configured.retention;
  const uploadsFor = () => options.uploadsFor ?? configured.uploadsFor;
  const storage = () => uploadsFor() ?? (() => { throw new AppError('unavailable', 'File storage is not configured'); })();
  /** The record and its type, or 404: another gym's record, or a restricted one the actor may not see, is not found. */
  async function found(tx: Transaction, actor: CredentialActor, recordId: string, lock: boolean) {
    const select = tx.select().from(credentialRecords).where(eq(credentialRecords.id, recordId));
    const [row] = lock ? await select.for('update') : await select;
    if (!row) throw new AppError('not_found', 'Credential record not found');
    const [type] = await tx.select().from(credentialTypes).where(eq(credentialTypes.id, row.typeId));
    if (!type || (type.restricted && !seesRestricted(actor))) throw new AppError('not_found', 'Credential record not found');
    return { row, type };
  }
  async function view(tx: Transaction, actor: CredentialActor, row: CredentialRecordRow, type: CredentialTypeRow) {
    const name = row.verifiedBy ? (await tx.select({ name: staffProfiles.displayName }).from(staffProfiles)
      .where(and(eq(staffProfiles.gymId, actor.gymId), eq(staffProfiles.userId, row.verifiedBy))))[0]?.name ?? null : null;
    return { data: recordView(row, credentialDay(clock.now(), actor.timezone), judging(type), name) };
  }
  return {
    options() {
      return { data: c.credentialProofOptionsSchema.parse({ install: install(), maxBytes: c.credentialProofMaxBytes,
        contentTypes: [...c.credentialProofContentTypes] }) };
    },
    /** Answers 404 before anything else looks at the request, so another gym's record is refused the same whatever is sent. */
    async exists(actor: CredentialActor, recordId: string) {
      await scope(actor.gymId, tx => found(tx, actor, recordId, false));
    },
    /**
     * Whether a type takes files and what happens to them. Switching to delete on approval deletes approved records' files;
     * turning files off deletes none by itself: the files records already hold stay until another path clears them.
     */
    async updateType(actor: CredentialActor, typeId: string, input: c.UpdateCredentialTypeProofsRequest) {
      const body = c.updateCredentialTypeProofsRequestSchema.parse(input), mode = install();
      const { result, keys } = await scope(actor.gymId, async tx => {
        const [before] = await tx.select().from(credentialTypes).where(eq(credentialTypes.id, typeId)).for('update');
        const type = visibleType(actor, before);
        if (type.restricted && body.allowsProof) throw invalid('restricted', 'A restricted type holds no file');
        if (mode === 'always-delete-on-approval' && body.proofRetention === 'keep')
          throw invalid('forced', 'This install deletes every proof file once its record is approved');
        const guard = revisionGuard(credentialTypes.revision, body.revision), now = clock.now();
        const row = assertRevised(await tx.update(credentialTypes).set({ allowsProof: body.allowsProof, proofRetention: body.proofRetention,
          revision: guard.next }).where(and(eq(credentialTypes.id, typeId), guard.matches)).returning());
        await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'credential.type.proofs_updated',
          targetType: 'credential_type', targetId: typeId, before: { allowsProof: type.allowsProof, proofRetention: type.proofRetention },
          after: { allowsProof: row.allowsProof, proofRetention: row.proofRetention, revision: row.revision }, occurredAt: now, createdAt: now });
        const keys = effectiveRetention(row, mode) === 'delete_on_approval' ? await clearRetired(tx, actor.gymId, mode, now, actor.userId, [typeId]) : [];
        return { result: { data: (await typeViews(tx, [row]))[0]! }, keys };
      });
      await releaseProofs(actor.gymId, keys, uploadsFor());
      return result;
    },
    /**
     * Staff attach a file to a current or pending record of a type that takes one, replacing any earlier file. A
     * staff-recorded record of a type that deletes on approval takes none: it was approved when recorded. A current record
     * the actor may not check (`refuseOwnCredential`) takes no change of file either.
     */
    async attach(actor: CredentialActor, recordId: string, revision: number, bytes: Uint8Array) {
      const uploads = await storage()(actor.gymId);
      const contentType = await checkProof(actor.gymId, bytes), now = clock.now(), key = proofKeyFor(actor.gymId, recordId, now);
      await uploads.put(key, bytes, contentType);
      let result, replaced: string | null;
      try {
        ({ result, replaced } = await scope(actor.gymId, async tx => {
          const { row: before, type } = await found(tx, actor, recordId, true);
          if (before.status !== 'current' && before.status !== 'pending') throw new AppError('conflict', 'A revoked or rejected record takes no file', { reason: ['closed'] });
          if (before.status === 'current') await refuseOwnCredential(tx, actor, before);
          if (!type.allowsProof || type.restricted) throw invalid('no_proof', 'This credential type takes no file');
          if (before.status === 'current' && effectiveRetention(type, install()) === 'delete_on_approval')
            throw invalid('retention', 'This credential type deletes its file once the record is approved');
          const guard = revisionGuard(credentialRecords.revision, revision);
          const row = assertRevised(await tx.update(credentialRecords).set({ proofKey: key, revision: guard.next })
            .where(and(eq(credentialRecords.id, recordId), guard.matches)).returning());
          await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'credential.proof.attached',
            targetType: 'credential_record', targetId: recordId, before: { hadProof: before.proofKey !== null },
            after: { contentType, bytes: bytes.length, revision: row.revision }, occurredAt: now, createdAt: now });
          return { result: await view(tx, actor, row, type), replaced: before.proofKey };
        }));
      } catch (error) {
        await releaseProofs(actor.gymId, [key], async () => uploads);
        throw error;
      }
      if (replaced) await releaseProofs(actor.gymId, [replaced], async () => uploads);
      return result;
    },
    /** Staff remove a record's file; the record keeps its number and dates. A current record the actor may not check keeps it. */
    async remove(actor: CredentialActor, recordId: string, input: { revision: number }) {
      const { revision } = c.removeCredentialProofRequestSchema.parse(input);
      const { result, keys } = await scope(actor.gymId, async tx => {
        const { row: before, type } = await found(tx, actor, recordId, true);
        if (before.revision !== revision) throw new RevisionConflictError();
        if (!before.proofKey) throw missingProof();
        if (before.status === 'current') await refuseOwnCredential(tx, actor, before);
        const keys = await clearProof(tx, { gymId: actor.gymId, recordId, reason: 'removed', actorUserId: actor.userId, now: clock.now() });
        const [row] = await tx.select().from(credentialRecords).where(eq(credentialRecords.id, recordId));
        return { result: await view(tx, actor, row!, type), keys };
      });
      await releaseProofs(actor.gymId, keys, uploadsFor());
      return result;
    },
    /** The file for the gym's staff: 404 for another gym's record, a restricted one, a record without a file or a file gone. */
    async read(actor: CredentialActor, recordId: string) {
      const key = await scope(actor.gymId, async tx => (await found(tx, actor, recordId, false)).row.proofKey);
      if (!key) throw missingProof();
      const uploads = await storage()(actor.gymId), info = await uploads.head(key);
      const contentType = c.credentialProofContentTypeSchema.safeParse(info?.contentType);
      if (!info || info.deletedAt || !contentType.success) throw missingProof();
      const stream = await uploads.get(key);
      if (!stream) throw missingProof();
      return { stream, contentType: contentType.data, size: info.size };
    },
    /**
     * The hourly sweep for one gym: files that retention deletes but a record still names (a type switched to delete on
     * approval, the forced mode set later, a rejected submission or one revoked while it waited), then objects under the gym's prefix no record names and
     * older than an hour (a delete that failed after commit, or an upload whose save failed).
     */
    async sweep(gymId: string) {
      const uploads = await storage()(gymId), now = clock.now(), mode = install();
      for (;;) {
        const keys = await scope(gymId, tx => clearRetired(tx, gymId, mode, now, null));
        if (keys.length) await releaseProofs(gymId, keys, async () => uploads);
        if (keys.length < retireBatch) break;
      }
      const before = now.getTime() - 3_600_000;
      const named = new Set((await scope(gymId, tx => tx.select({ key: credentialRecords.proofKey }).from(credentialRecords)
        .where(isNotNull(credentialRecords.proofKey)))).map(row => row.key!));
      // Files still named are left out of the listing, so storage reads nothing for them however many the gym keeps.
      // A key is new for each upload and named only by the save that follows it, so an hour-old unnamed key stays unnamed.
      const orphans = (await uploads.list(proofPrefix(gymId), { except: named }))
        .filter(info => !info.deletedAt && info.createdAt.getTime() < before && !named.has(info.key)).map(info => info.key);
      for (const key of orphans) await uploads.markDeleted(key);
      return orphans.length;
    },
  };
}
export type CredentialProofsService = ReturnType<typeof createCredentialProofsService>;
