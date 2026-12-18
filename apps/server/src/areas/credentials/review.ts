// SPDX-License-Identifier: AGPL-3.0-only
// Staff review the credentials holders send in: the list waiting, and approving (current, checked by them now, the
// type's proof retention applied) or rejecting with a reason. Either way the holder is emailed, by a job queued in the
// reviewing transaction (`review.notices.ts`).
import { and, asc, eq, inArray, isNotNull, lte, ne } from 'drizzle-orm';
import { credentialRecords, credentialTypes, forGym, householdUsers, members, revisionGuard, assertRevised, staffProfiles, writeAudit,
  type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as systemClock } from '../../core/clock.js';
import { withJobTransaction, type Jobs } from '../../infra/jobs/index.js';
import { holderRecordFilter, linkedIdentity, type CredentialRecordRow, type HolderIdentity } from './holders.query.js';
import { applyProofRetention, clearProof, configuredProofUploads, releaseProofs, type ProofUploads } from './proofs.js';
import { credentialDay, judging } from './state.js';
import { recordAudit, recordView, seesRestricted, type CredentialActor, type CredentialTypeRow } from './view.js';

export const reviewNoticeJob = 'credentials.review_notice';
/** The job key, one per record: a record is reviewed once, so its notice goes once. */
export const reviewNoticeKey = (recordId: string) => `credential-review:${recordId}`;
/** The oldest submissions the review list shows. */
export const reviewListLimit = 200;

let configuredJobs: Jobs | undefined;
/** The runtime passes its job queue, which the review notices go through. */
export function configureCredentialReview(options: { jobs: Jobs }) { configuredJobs = options.jobs; }

const recordMissing = () => new AppError('not_found', 'Credential record not found');

/**
 * The rows the record's holder reads as theirs (`holderRecordFilter`): a member with the profiles linked to it, or a
 * profile with the member it is linked to and every profile linked to that member.
 */
async function holderOf(tx: Transaction, record: Pick<CredentialRecordRow, 'memberId' | 'staffProfileId'>): Promise<HolderIdentity> {
  if (record.memberId) return linkedIdentity(tx, { memberId: record.memberId });
  const [profile] = await tx.select({ memberId: staffProfiles.memberId }).from(staffProfiles).where(eq(staffProfiles.id, record.staffProfileId!));
  return linkedIdentity(tx, { memberId: profile?.memberId ?? null, staffProfileId: record.staffProfileId });
}
/**
 * Checking a credential the user holds or sent in takes `credentials.restricted` (owners and admins): otherwise a front
 * desk user who also coaches could meet their own requirement. Theirs are the records on their staff profile, on the
 * member it or their portal login is linked to, and on the other profiles linked to that member.
 */
export async function refuseOwnCredential(tx: Transaction, actor: CredentialActor,
  record: Pick<CredentialRecordRow, 'memberId' | 'staffProfileId' | 'submittedBy'>) {
  if (seesRestricted(actor)) return;
  const refusal = () => new AppError('forbidden', 'An owner or admin checks a credential you hold or sent in', { reason: ['own_credential'] });
  if (record.submittedBy === actor.userId) throw refusal();
  const holder = await holderOf(tx, record);
  const [profile] = holder.staffProfileIds.length ? await tx.select({ id: staffProfiles.id }).from(staffProfiles)
    .where(and(eq(staffProfiles.gymId, actor.gymId), eq(staffProfiles.userId, actor.userId), inArray(staffProfiles.id, [...holder.staffProfileIds]))).limit(1) : [];
  const [login] = !profile && holder.memberId ? await tx.select({ id: householdUsers.id }).from(householdUsers)
    .where(and(eq(householdUsers.gymId, actor.gymId), eq(householdUsers.userId, actor.userId), eq(householdUsers.memberId, holder.memberId))).limit(1) : [];
  if (profile || login) throw refusal();
}
/**
 * The current records an approved one replaces: those expiring on or before it; when it never expires, those issued on
 * or before it (none when either has no issue date), so approving an older certificate never takes a newer one's file.
 */
const replacedBy = (approved: Pick<CredentialRecordRow, 'expiresOn' | 'issuedOn'>) => approved.expiresOn !== null
  ? and(isNotNull(credentialRecords.expiresOn), lte(credentialRecords.expiresOn, approved.expiresOn))
  : approved.issuedOn !== null ? and(isNotNull(credentialRecords.issuedOn), lte(credentialRecords.issuedOn, approved.issuedOn)) : null;

export function createCredentialReviewService(options: { scope?: typeof forGym; clock?: Clock; jobs?: Jobs; uploadsFor?: ProofUploads } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  const jobs = () => options.jobs ?? configuredJobs ?? (() => { throw new AppError('unavailable', 'Credential notices are not configured'); })();
  async function audit(tx: Transaction, actor: CredentialActor, action: string, row: CredentialRecordRow, before: CredentialRecordRow, now: Date) {
    await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action, targetType: 'credential_record',
      targetId: row.id, before: recordAudit(before), after: recordAudit(row), occurredAt: now, createdAt: now });
  }
  async function view(tx: Transaction, actor: CredentialActor, row: CredentialRecordRow, type: CredentialTypeRow) {
    const name = row.verifiedBy ? (await tx.select({ name: staffProfiles.displayName }).from(staffProfiles)
      .where(and(eq(staffProfiles.gymId, actor.gymId), eq(staffProfiles.userId, row.verifiedBy))))[0]?.name ?? null : null;
    return { data: recordView(row, credentialDay(clock.now(), actor.timezone), judging(type), name) };
  }
  /**
   * The submission locked for review, with its type; a restricted or another gym's record is not found, one already
   * reviewed is a conflict. Locks the type `FOR SHARE`, so a concurrent expiry change waits, and only then the record:
   * a type switched to delete on approval locks its type, then its records, so the other order would deadlock with it.
   */
  async function waiting(tx: Transaction, actor: CredentialActor, id: string, revision: number) {
    // Read without a lock only to find the type: a record never changes type.
    const [found] = await tx.select({ typeId: credentialRecords.typeId }).from(credentialRecords).where(eq(credentialRecords.id, id));
    if (!found) throw recordMissing();
    const [type] = await tx.select().from(credentialTypes).where(eq(credentialTypes.id, found.typeId)).for('share');
    if (!type || (type.restricted && !seesRestricted(actor))) throw recordMissing();
    const [row] = await tx.select().from(credentialRecords).where(eq(credentialRecords.id, id)).for('update');
    if (!row) throw recordMissing();
    if (row.status !== 'pending') throw new AppError('conflict', 'This record is not waiting for review', { reason: ['not_pending'] });
    return { row, type, guard: revisionGuard(credentialRecords.revision, revision) };
  }
  /** Queues the holder's notice in the reviewing transaction, so a rollback drops it. */
  async function notify(transaction: Parameters<Parameters<typeof withJobTransaction>[2]>[0], actor: CredentialActor, recordId: string) {
    await jobs().enqueue(reviewNoticeJob, { recordId }, { gymId: actor.gymId, timezone: actor.timezone,
      idempotencyKey: reviewNoticeKey(recordId), maxAttempts: 18 }, transaction);
  }
  return {
    /** Submissions waiting for review, oldest first, with each one's type name and holder. */
    async list(actor: CredentialActor) {
      return scope(actor.gymId, async tx => {
        const rows = await tx.select({ record: credentialRecords, type: credentialTypes }).from(credentialRecords)
          .innerJoin(credentialTypes, eq(credentialTypes.id, credentialRecords.typeId))
          .where(and(eq(credentialRecords.status, 'pending'), seesRestricted(actor) ? undefined : eq(credentialTypes.restricted, false)))
          .orderBy(asc(credentialRecords.createdAt), asc(credentialRecords.id)).limit(reviewListLimit + 1);
        const shown = rows.slice(0, reviewListLimit), today = credentialDay(clock.now(), actor.timezone);
        const memberIds = [...new Set(shown.flatMap(row => row.record.memberId ? [row.record.memberId] : []))];
        const profileIds = [...new Set(shown.flatMap(row => row.record.staffProfileId ? [row.record.staffProfileId] : []))];
        const people = new Map(memberIds.length ? (await tx.select({ id: members.id, firstName: members.firstName, lastName: members.lastName })
          .from(members).where(inArray(members.id, memberIds))).map(row => [row.id, `${row.firstName} ${row.lastName}`]) : []);
        const linked = new Map(memberIds.length ? (await tx.select({ id: staffProfiles.id, memberId: staffProfiles.memberId }).from(staffProfiles)
          .where(inArray(staffProfiles.memberId, memberIds)).orderBy(asc(staffProfiles.id))).reverse().map(row => [row.memberId!, row.id]) : []);
        const profiles = new Map(profileIds.length ? (await tx.select({ id: staffProfiles.id, name: staffProfiles.displayName, memberId: staffProfiles.memberId })
          .from(staffProfiles).where(inArray(staffProfiles.id, profileIds))).map(row => [row.id, row]) : []);
        const data: c.CredentialSubmission[] = shown.map(({ record, type }) => ({
          record: recordView(type.hasNumber ? record : { ...record, number: null }, today, judging(type), null), typeName: type.name,
          holder: record.memberId
            ? { kind: 'member', id: record.memberId, name: people.get(record.memberId) ?? '', staffProfileId: linked.get(record.memberId) ?? null }
            : { kind: 'staff', id: record.staffProfileId!, name: profiles.get(record.staffProfileId!)?.name ?? '',
              memberId: profiles.get(record.staffProfileId!)?.memberId ?? null },
        }));
        return { data, more: rows.length > reviewListLimit };
      });
    },
    /**
     * The submission becomes current, checked by the reviewer now. The type's retention may delete its file, and each
     * current record of the same type on the holder that it replaces gives up its file: one expiring on or before it, or,
     * when it has no expiry, one issued on or before it. A record expiring after it, or never when it does, keeps its
     * file. A submission whose expiry date no longer fits its type (sent before the type started or stopped expiring)
     * is refused until staff correct the date. One the reviewer holds or sent in needs an owner or admin.
     */
    async approve(actor: CredentialActor, id: string, input: { revision: number }) {
      const { revision } = c.approveCredentialSubmissionRequestSchema.parse(input);
      const { result, keys } = await withJobTransaction(scope, actor.gymId, async transaction => {
        const { tx } = transaction, now = clock.now();
        const { row: before, type, guard } = await waiting(tx, actor, id, revision);
        await refuseOwnCredential(tx, actor, before);
        if (type.expires !== (before.expiresOn !== null)) throw new AppError('conflict', type.expires
          ? 'This credential type now needs an expiry date; add one before approving' : 'This credential type no longer expires; clear the expiry date before approving',
        { reason: [type.expires ? 'expiry_required' : 'no_expiry'] });
        const updated = assertRevised(await tx.update(credentialRecords).set({ status: 'current', verifiedBy: actor.userId, verifiedAt: now,
          revision: guard.next }).where(and(eq(credentialRecords.id, id), guard.matches)).returning());
        await audit(tx, actor, 'credential.record.approved', updated, before, now);
        const replaced = replacedBy(updated);
        const superseded = replaced ? await tx.select({ id: credentialRecords.id }).from(credentialRecords).where(and(eq(credentialRecords.typeId, type.id),
          holderRecordFilter(await holderOf(tx, updated)), eq(credentialRecords.status, 'current'), ne(credentialRecords.id, id),
          isNotNull(credentialRecords.proofKey), replaced)) : [];
        const keys: string[] = [];
        for (const earlier of superseded) keys.push(...await clearProof(tx, { gymId: actor.gymId, recordId: earlier.id, reason: 'superseded', actorUserId: actor.userId, now }));
        keys.push(...await applyProofRetention(tx, { gymId: actor.gymId, recordId: id, type, actorUserId: actor.userId, now }));
        await notify(transaction, actor, id);
        const [row] = await tx.select().from(credentialRecords).where(eq(credentialRecords.id, id));
        return { result: await view(tx, actor, row!, type), keys };
      });
      await releaseProofs(actor.gymId, keys, options.uploadsFor ?? configuredProofUploads());
      return result;
    },
    /** The submission is rejected with the reason, which the holder is told; its file is deleted. */
    async reject(actor: CredentialActor, id: string, input: c.RejectCredentialSubmissionRequest) {
      const { revision, reason } = c.rejectCredentialSubmissionRequestSchema.parse(input);
      const { result, keys } = await withJobTransaction(scope, actor.gymId, async transaction => {
        const { tx } = transaction, now = clock.now();
        const { row: before, type, guard } = await waiting(tx, actor, id, revision);
        const updated = assertRevised(await tx.update(credentialRecords).set({ status: 'rejected', rejectionReason: reason, revision: guard.next })
          .where(and(eq(credentialRecords.id, id), guard.matches)).returning());
        await audit(tx, actor, 'credential.record.rejected', updated, before, now);
        const keys = await clearProof(tx, { gymId: actor.gymId, recordId: id, reason: 'rejected', actorUserId: actor.userId, now });
        await notify(transaction, actor, id);
        const [row] = await tx.select().from(credentialRecords).where(eq(credentialRecords.id, id));
        return { result: await view(tx, actor, row!, type), keys };
      });
      await releaseProofs(actor.gymId, keys, options.uploadsFor ?? configuredProofUploads());
      return result;
    },
  };
}
export type CredentialReviewService = ReturnType<typeof createCredentialReviewService>;
