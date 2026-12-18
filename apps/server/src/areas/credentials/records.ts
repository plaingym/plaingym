// SPDX-License-Identifier: AGPL-3.0-only
// Credential records on a member or a staff profile: staff add, renew (a new record, the old one kept), edit and revoke.
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import { credentialRecords, credentialTypes, databaseCode, forGym, members, revisionGuard, assertRevised, staffProfiles, uuidv7,
  writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as systemClock } from '../../core/clock.js';
import { holderRecordFilter, linkedIdentity, type CredentialRecordRow, type HolderIdentity } from './holders.query.js';
import { clearProof, releaseProofs, type ProofUploads } from './proofs.js';
import { refuseOwnCredential } from './own.js';
import { bestRecord, credentialDay, judging } from './state.js';
import { typeViews } from './types.js';
import { recordAudit, recordView, seesRestricted, visibleType, type CredentialActor, type CredentialTypeRow } from './view.js';

const holderMissing = () => new AppError('not_found', 'Holder not found');
const recordMissing = () => new AppError('not_found', 'Credential record not found');
const invalid = (reason: string, message: string) => new AppError('invalid_request', message, { reason: [reason] });

/** The member or unlinked staff profile a new record lands on: a profile linked to a member records on the member. */
interface Landing { memberId: string | null; staffProfileId: string | null; staffLinked: boolean }

/** The member, locked against erasure (which locks it first), or 404; an erased one takes no records. */
async function lockedMember(tx: Transaction, memberId: string) {
  const [member] = await tx.select({ id: members.id, anonymizedAt: members.anonymizedAt }).from(members)
    .where(eq(members.id, memberId)).for('share');
  if (!member) throw holderMissing();
  if (member.anonymizedAt) throw new AppError('conflict', 'An erased member holds no credentials', { reason: ['anonymized'] });
  return member;
}
async function landing(tx: Transaction, input: { memberId?: string | undefined; staffProfileId?: string | undefined }): Promise<Landing> {
  if (input.memberId) {
    await lockedMember(tx, input.memberId);
    const [profile] = await tx.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.memberId, input.memberId)).limit(1);
    return { memberId: input.memberId, staffProfileId: null, staffLinked: !!profile };
  }
  // Member erasure and deletion lock the member before its profiles, so a linked profile's member is locked first too.
  const profileRow = () => tx.select({ id: staffProfiles.id, memberId: staffProfiles.memberId }).from(staffProfiles)
    .where(eq(staffProfiles.id, input.staffProfileId!));
  const [seen] = await profileRow();
  if (!seen) throw holderMissing();
  if (seen.memberId) await lockedMember(tx, seen.memberId);
  const [profile] = await profileRow().for('share');
  if (!profile) throw holderMissing();
  if (profile.memberId !== seen.memberId) throw new AppError('conflict', 'The staff profile changed; reload and try again', { reason: ['changed'] });
  if (profile.memberId) return { memberId: profile.memberId, staffProfileId: null, staffLinked: true };
  return { memberId: null, staffProfileId: profile.id, staffLinked: true };
}
/** Whether an earlier record is on the same holder: the member itself, or a staff profile linked to it. */
async function sameHolder(tx: Transaction, earlier: CredentialRecordRow, holder: Landing) {
  if (!holder.memberId) return earlier.staffProfileId === holder.staffProfileId;
  if (earlier.memberId === holder.memberId) return true;
  if (!earlier.staffProfileId) return false;
  const [linked] = await tx.select({ id: staffProfiles.id }).from(staffProfiles)
    .where(and(eq(staffProfiles.id, earlier.staffProfileId), eq(staffProfiles.memberId, holder.memberId)));
  return !!linked;
}
/** Members take member types, staff take staff types; a member linked to a staff profile takes both. */
function allowedFor(type: CredentialTypeRow, holder: Landing) {
  if (type.holders === 'both') return true;
  if (type.holders === 'members') return holder.memberId !== null;
  return holder.staffLinked;
}
/** A number only on a type that has one (never on a restricted type), and an expiry date exactly when the type expires. */
function checkFields(type: CredentialTypeRow, fields: { number: string | null; expiresOn: string | null; issuedOn: string | null }, expiry = true) {
  if (fields.number !== null && !type.hasNumber)
    throw invalid(type.restricted ? 'restricted' : 'no_number', 'This credential type takes no number');
  if (expiry && type.expires && fields.expiresOn === null) throw invalid('expiry_required', 'This credential type needs an expiry date');
  if (expiry && !type.expires && fields.expiresOn !== null) throw invalid('no_expiry', 'This credential type does not expire');
  // A date kept from before the type stopped expiring isn't judged, here either.
  if (type.expires && fields.issuedOn && fields.expiresOn && fields.issuedOn > fields.expiresOn) throw invalid('dates', 'Issued after it expires');
}

export function createCredentialRecordsService(options: { scope?: typeof forGym; clock?: Clock; uploadsFor?: ProofUploads } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  async function audit(tx: Transaction, actor: CredentialActor, action: string, row: CredentialRecordRow, before: unknown, now: Date) {
    await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action, targetType: 'credential_record',
      targetId: row.id, before: before ?? null, after: recordAudit(row), occurredAt: now, createdAt: now });
  }
  /** Locks the type with the record, so archiving or deleting it waits; a restricted type is 404 without the permission. */
  async function lockedType(tx: Transaction, actor: CredentialActor, typeId: string, mode: 'share' | 'update' = 'share') {
    const [row] = await tx.select().from(credentialTypes).where(eq(credentialTypes.id, typeId)).for(mode);
    return visibleType(actor, row);
  }
  async function view(tx: Transaction, actor: CredentialActor, row: CredentialRecordRow, type: CredentialTypeRow) {
    const name = row.verifiedBy ? (await tx.select({ name: staffProfiles.displayName }).from(staffProfiles)
      .where(and(eq(staffProfiles.gymId, actor.gymId), eq(staffProfiles.userId, row.verifiedBy))))[0]?.name ?? null : null;
    return { data: recordView(row, credentialDay(clock.now(), actor.timezone), judging(type), name) };
  }
  /** The record locked for a change, with its type; a restricted one is 404 without the permission. */
  async function lockedRecord(tx: Transaction, actor: CredentialActor, id: string) {
    const [row] = await tx.select().from(credentialRecords).where(eq(credentialRecords.id, id)).for('update');
    if (!row) throw recordMissing();
    const [type] = await tx.select().from(credentialTypes).where(eq(credentialTypes.id, row.typeId));
    if (!type || (type.restricted && !seesRestricted(actor))) throw recordMissing();
    return { row, type };
  }
  return {
    /**
     * Records a credential staff checked: `current`, verified by them now. `renews` names the holder's earlier record of the
     * same type, already reviewed, which stays unchanged as history. One of the user's own or of their household needs an owner
     * or admin (`refuseOwnCredential`).
     */
    async create(actor: CredentialActor, input: c.CreateCredentialRecordRequest) {
      const body = c.createCredentialRecordRequestSchema.parse(input);
      let created;
      try {
        created = await scope(actor.gymId, async tx => {
          const type = await lockedType(tx, actor, body.typeId);
          if (type.archivedAt) throw new AppError('conflict', 'An archived type takes no new records', { reason: ['archived'] });
          const holder = await landing(tx, body);
          if (!allowedFor(type, holder)) throw invalid('holder', 'This credential type is not for this holder');
          // Recording one the user sent in, while it waits for review, would approve it by another way.
          const [sent] = await tx.select({ submittedBy: credentialRecords.submittedBy }).from(credentialRecords).where(and(
            eq(credentialRecords.typeId, type.id), eq(credentialRecords.status, 'pending'), eq(credentialRecords.submittedBy, actor.userId),
            holderRecordFilter(await linkedIdentity(tx, holder)))).limit(1);
          await refuseOwnCredential(tx, actor, { ...holder, submittedBy: sent?.submittedBy ?? null });
          const fields = { number: body.number ?? null, issuedOn: body.issuedOn ?? null, expiresOn: body.expiresOn ?? null,
            provider: body.provider ?? null, reference: body.reference ?? null };
          checkFields(type, fields);
          if (body.renews) {
            const [earlier] = await tx.select().from(credentialRecords).where(eq(credentialRecords.id, body.renews));
            if (!earlier || earlier.typeId !== type.id || !await sameHolder(tx, earlier, holder))
              throw invalid('renews', 'A renewal names an earlier record of the same type and holder');
            // Renewing clears the earlier record's file, which a submission's reviewer still needs. A decided record never waits again.
            if (earlier.status === 'pending')
              throw new AppError('conflict', 'This submission is waiting for review; approve or reject it instead of renewing it', { reason: ['renews_pending'] });
          }
          const now = clock.now();
          const [row] = await tx.insert(credentialRecords).values({ id: uuidv7(now.getTime()), gymId: actor.gymId, createdAt: now,
            typeId: type.id, memberId: holder.memberId, staffProfileId: holder.staffProfileId, ...fields, status: 'current',
            verifiedBy: actor.userId, verifiedAt: now }).returning();
          await audit(tx, actor, body.renews ? 'credential.record.renewed' : 'credential.record.added', row!,
            body.renews ? { renews: body.renews } : null, now);
          // The renewal is current at once, so the record it supersedes gives up its proof file.
          const released = body.renews ? await clearProof(tx, { gymId: actor.gymId, recordId: body.renews, reason: 'superseded',
            actorUserId: actor.userId, now }) : [];
          return { result: await view(tx, actor, row!, type), released };
        });
      } catch (error) {
        // A member deleted while this waited for its lock.
        if (databaseCode(error) === '23503') throw holderMissing();
        throw error;
      }
      await releaseProofs(actor.gymId, created.released, options.uploadsFor);
      return created.result;
    },
    /**
     * A current or pending record's number, dates, provider and reference. A current one counts as edited with no review,
     * so one the user may not check needs an owner or admin, as recording it does.
     */
    async update(actor: CredentialActor, id: string, input: c.UpdateCredentialRecordRequest) {
      const { revision, ...changes } = c.updateCredentialRecordRequestSchema.parse(input);
      return scope(actor.gymId, async tx => {
        const { row: before, type } = await lockedRecord(tx, actor, id);
        if (before.status !== 'current' && before.status !== 'pending')
          throw new AppError('conflict', 'A revoked or rejected record does not change', { reason: ['closed'] });
        if (before.status === 'current') await refuseOwnCredential(tx, actor, before);
        const merged = { number: changes.number !== undefined ? changes.number : before.number,
          issuedOn: changes.issuedOn !== undefined ? changes.issuedOn : before.issuedOn,
          expiresOn: changes.expiresOn !== undefined ? changes.expiresOn : before.expiresOn };
        // A number or an expiry date kept from before the type changed can stay; only what this edit sets is checked.
        checkFields(type, { ...merged, number: changes.number !== undefined ? merged.number : null }, changes.expiresOn !== undefined);
        const guard = revisionGuard(credentialRecords.revision, revision);
        const row = assertRevised(await tx.update(credentialRecords).set({ ...changes, revision: guard.next })
          .where(and(eq(credentialRecords.id, id), guard.matches)).returning());
        await audit(tx, actor, 'credential.record.updated', row, recordAudit(before), clock.now());
        return view(tx, actor, row, type);
      });
    },
    /**
     * A revoked record stays in the history and no longer counts. One revoked while it waited for review was never
     * checked, so its file is deleted like a rejected submission's.
     */
    async revoke(actor: CredentialActor, id: string, input: { revision: number }) {
      const { revision } = c.credentialRecordRevisionRequestSchema.parse(input);
      const { result, released } = await scope(actor.gymId, async tx => {
        const { row: before, type } = await lockedRecord(tx, actor, id);
        if (before.status !== 'current' && before.status !== 'pending')
          throw new AppError('conflict', 'The record is already revoked or rejected', { reason: ['closed'] });
        const guard = revisionGuard(credentialRecords.revision, revision), now = clock.now();
        const revoked = assertRevised(await tx.update(credentialRecords).set({ status: 'revoked', revision: guard.next })
          .where(and(eq(credentialRecords.id, id), guard.matches)).returning());
        await audit(tx, actor, 'credential.record.revoked', revoked, recordAudit(before), now);
        if (before.status !== 'pending') return { result: await view(tx, actor, revoked, type), released: [] };
        const released = await clearProof(tx, { gymId: actor.gymId, recordId: id, reason: 'revoked', actorUserId: actor.userId, now });
        const [row] = await tx.select().from(credentialRecords).where(eq(credentialRecords.id, id));
        return { result: await view(tx, actor, row!, type), released };
      });
      await releaseProofs(actor.gymId, released, options.uploadsFor);
      return result;
    },
    /**
     * A member's or a staff profile's credentials: every type that applies to the holder or that it has a record of, each
     * with its standing today and its records newest first. A member and the profiles linked to it share their records.
     */
    async holder(actor: CredentialActor, input: { memberId: string } | { staffProfileId: string }) {
      return scope(actor.gymId, async tx => {
        let holder: c.CredentialHolder, identity: HolderIdentity, landingFor: Landing;
        if ('memberId' in input) {
          const [member] = await tx.select({ id: members.id, firstName: members.firstName, lastName: members.lastName }).from(members)
            .where(eq(members.id, input.memberId));
          if (!member) throw holderMissing();
          const profiles = await tx.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.memberId, member.id))
            .orderBy(asc(staffProfiles.id));
          holder = { kind: 'member', id: member.id, name: `${member.firstName} ${member.lastName}`, staffProfileId: profiles[0]?.id ?? null };
          identity = { memberId: member.id, staffProfileIds: profiles.map(profile => profile.id) };
          landingFor = { memberId: member.id, staffProfileId: null, staffLinked: profiles.length > 0 };
        } else {
          const [profile] = await tx.select({ id: staffProfiles.id, name: staffProfiles.displayName, memberId: staffProfiles.memberId })
            .from(staffProfiles).where(eq(staffProfiles.id, input.staffProfileId));
          if (!profile) throw holderMissing();
          holder = { kind: 'staff', id: profile.id, name: profile.name, memberId: profile.memberId };
          // A linked profile reads what its member reads, a record kept on another profile linked to it included.
          identity = await linkedIdentity(tx, { memberId: profile.memberId, staffProfileId: profile.id });
          landingFor = { memberId: profile.memberId, staffProfileId: profile.memberId ? null : profile.id, staffLinked: true };
        }
        const restricted = seesRestricted(actor);
        const types = await tx.select().from(credentialTypes).where(restricted ? undefined : eq(credentialTypes.restricted, false))
          .orderBy(asc(credentialTypes.name), asc(credentialTypes.id));
        const records = types.length ? await tx.select().from(credentialRecords)
          .where(and(holderRecordFilter(identity), inArray(credentialRecords.typeId, types.map(type => type.id))))
          .orderBy(desc(credentialRecords.createdAt), desc(credentialRecords.id)) : [];
        const verifiers = [...new Set(records.map(record => record.verifiedBy).filter((id): id is string => !!id))];
        const names = new Map(verifiers.length ? (await tx.select({ userId: staffProfiles.userId, name: staffProfiles.displayName })
          .from(staffProfiles).where(and(eq(staffProfiles.gymId, actor.gymId), inArray(staffProfiles.userId, verifiers)))).map(row => [row.userId!, row.name]) : []);
        const shown = types.filter(type => records.some(record => record.typeId === type.id) || (!type.archivedAt && allowedFor(type, landingFor)));
        const views = await typeViews(tx, shown), today = credentialDay(clock.now(), actor.timezone);
        return { data: { holder, today, credentials: shown.map((type, index) => {
          const judge = judging(type), history = records.filter(record => record.typeId === type.id);
          const best = bestRecord(history, today, judge);
          const toView = (record: CredentialRecordRow) => recordView(record, today, judge, record.verifiedBy ? names.get(record.verifiedBy) ?? null : null);
          return { type: views[index]!, state: best.state, record: best.record ? toView(best.record) : null, history: history.map(toView) };
        }) } };
      });
    },
  };
}
export type CredentialRecordsService = ReturnType<typeof createCredentialRecordsService>;
