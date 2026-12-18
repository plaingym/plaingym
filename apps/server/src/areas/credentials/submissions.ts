// SPDX-License-Identifier: AGPL-3.0-only
// Holders sending in their own credentials: what a type takes from its holder, the holder's own view of their records,
// a staff user's own credentials and submissions, and whether a type takes submissions at all. Portal submissions go
// through the household boundary (`areas/portal/credentials.ts`) and share the checks and the view here.
import { and, asc, desc, eq } from 'drizzle-orm';
import { credentialRecords, credentialTypes, databaseCode, forGym, members, revisionGuard, assertRevised, staffProfiles, uuidv7,
  writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as systemClock } from '../../core/clock.js';
import { holderRecordFilter, linkedIdentity } from './holders.query.js';
import { checkProof, configuredProofUploads, proofKeyFor, releaseProofs, type ProofUploads } from './proofs.js';
import { bestRecord, credentialDay, isHeld, judging, recordState } from './state.js';
import { typeViews } from './types.js';
import { seesRestricted, visibleType, type CredentialActor, type CredentialTypeRow } from './view.js';

const invalid = (reason: string, message: string) => new AppError('invalid_request', message, { reason: [reason] });

export interface SubmissionFields { readonly number: string | null; readonly issuedOn: string | null; readonly expiresOn: string | null }
type SubmittableType = Pick<CredentialTypeRow, 'restricted' | 'archivedAt' | 'allowsSelfSubmission' | 'allowsProof' | 'hasNumber' | 'expires'>;
/** Whether a type takes submissions at all: on, not restricted and not archived. */
export const takesSubmissions = (type: Pick<CredentialTypeRow, 'restricted' | 'archivedAt' | 'allowsSelfSubmission'>) =>
  type.allowsSelfSubmission && !type.restricted && !type.archivedAt;

/**
 * Refuses, on the server whatever a screen showed, what a type doesn't take from its holder: any submission of a type
 * that takes none or is restricted, one for a holder the type isn't for, a second one while one waits for review, a
 * number the type doesn't have, an expiry date missing or not allowed, and a file missing or not allowed.
 */
export function checkSubmission(type: SubmittableType, fields: SubmissionFields,
  input: { hasFile: boolean; waiting: boolean; holder: boolean; held?: boolean }) {
  if (!takesSubmissions(type)) throw invalid('no_submission', 'This credential type takes no submissions');
  if (!input.holder) throw invalid('holder', 'This credential type is not for this holder');
  if (input.waiting) throw new AppError('conflict', 'A submission of this credential is already waiting for review', { reason: ['pending'] });
  if (input.held) throw new AppError('conflict', 'A linked staff profile already holds this credential', { reason: ['held'] });
  if (fields.number !== null && !type.hasNumber) throw invalid('no_number', 'This credential type takes no number');
  if (type.expires && fields.expiresOn === null) throw invalid('expiry_required', 'This credential type needs an expiry date');
  if (!type.expires && fields.expiresOn !== null) throw invalid('no_expiry', 'This credential type does not expire');
  if (fields.issuedOn && fields.expiresOn && fields.issuedOn > fields.expiresOn) throw invalid('dates', 'Issued after it expires');
  if (type.allowsProof && !input.hasFile) throw invalid('proof_required', 'A photo or PDF of the card or certificate is required');
  if (!type.allowsProof && input.hasFile) throw invalid('no_proof', 'This credential type takes no file');
}

/** A type as its holder reads it: what it is, never the gym's rules for it. */
export interface OwnTypeRow {
  readonly id: string; readonly name: string; readonly holders: string; readonly restricted?: boolean; readonly hasNumber: boolean;
  readonly expires: boolean; readonly validityMonths: number | null; readonly allowsProof: boolean; readonly allowsSelfSubmission: boolean;
  readonly reminderDays: readonly number[]; readonly archivedAt: Date | null;
}
export interface OwnRecordRow {
  readonly id: string; readonly typeId: string; readonly number: string | null; readonly issuedOn: string | null;
  readonly expiresOn: string | null; readonly status: string; readonly hasProof: boolean; readonly rejectionReason: string | null;
  readonly verifiedAt: Date | null; readonly createdAt: Date;
}
/** A record as its holder reads it. A restricted record shows its status and dates only. */
export function ownRecordView(row: OwnRecordRow, type: OwnTypeRow, today: string): c.OwnCredentialRecord {
  const restricted = type.restricted ?? false;
  return c.ownCredentialRecordSchema.parse({ id: row.id, typeId: row.typeId, number: restricted ? null : row.number,
    issuedOn: row.issuedOn, expiresOn: row.expiresOn, status: row.status, state: recordState(row, today, judging(type)),
    hasProof: !restricted && row.hasProof, rejectionReason: restricted ? null : row.rejectionReason,
    verifiedAt: row.verifiedAt?.toISOString() ?? null, createdAt: row.createdAt.toISOString() });
}
/**
 * The holder's credentials: each type they have a record of, and each open type meant for them, with its standing on
 * `today`, the record deciding it, every record newest first, and whether a submission waits (on these records or on a
 * linked staff profile named in `options.waiting`). `canSubmit` needs the type to take submissions, the reader to
 * decide for the holder (`manageable`) and no submission of it already waiting.
 */
export function ownCredentialsView(types: readonly OwnTypeRow[], records: readonly OwnRecordRow[], today: string,
  options: { forHolder(type: OwnTypeRow): boolean; manageable: boolean; waiting?: ReadonlySet<string>; held?: ReadonlyMap<string, 'current' | 'expiring'> }): c.OwnCredential[] {
  const shown = types.filter(type => records.some(record => record.typeId === type.id) || (!type.archivedAt && options.forHolder(type)));
  return shown.map(type => {
    const history = records.filter(record => record.typeId === type.id), best = bestRecord(history, today, judging(type));
    const waiting = history.some(record => record.status === 'pending') || Boolean(options.waiting?.has(type.id));
    // A type a linked staff profile holds (a yes only, and whether it is expiring; the staff record stays staff-side)
    // outranks a member record that isn't held (missing, expired or pending), and an expiring one while the hold isn't;
    // no member record decides then, though the history and `waiting` still show.
    const profile = options.held?.get(type.id), heldOnProfile = profile !== undefined;
    const profileWins = profile !== undefined && best.state !== 'current' && (profile === 'current' || !isHeld(best.state));
    // A pending submission outranks expired and missing (never a held record); when it sits on a linked staff profile
    // outside these records, no member record decides the pending standing.
    const linkedPending = waiting && (best.state === 'missing' || best.state === 'expired') && !profileWins;
    const state = profileWins ? profile : linkedPending ? 'pending' : best.state, deciding = profileWins || linkedPending ? null : best.record;
    // A profile record outside the expiring window blocks a send; an expiring one doesn't, so a renewal can go in.
    const canSubmit = options.manageable && takesSubmissions({ ...type, restricted: type.restricted ?? false }) && options.forHolder(type)
      && !waiting && profile !== 'current';
    return { type: c.ownCredentialTypeSchema.parse({ id: type.id, name: type.name, restricted: type.restricted ?? false, hasNumber: type.hasNumber,
      expires: type.expires, validityMonths: type.validityMonths, allowsProof: type.allowsProof && !type.restricted,
      allowsSelfSubmission: type.allowsSelfSubmission && !type.restricted, archived: type.archivedAt !== null }),
      state, record: deciding ? ownRecordView(deciding, type, today) : null,
      history: history.map(record => ownRecordView(record, type, today)), waiting, heldOnProfile, canSubmit };
  });
}
/** Who a type is for, for a member's portal: member types and both; a member linked to a staff profile takes staff types too. */
export const forMember = (staffLinked: boolean) => (type: Pick<OwnTypeRow, 'holders'>) => type.holders !== 'staff' || staffLinked;

/** The record's fields from a form, as checked: blank is none. */
export function submissionFields(body: { number?: string | null | undefined; issuedOn?: string | null | undefined; expiresOn?: string | null | undefined }): SubmissionFields {
  return { number: body.number ?? null, issuedOn: body.issuedOn ?? null, expiresOn: body.expiresOn ?? null };
}

export function createCredentialSubmissionsService(options: { scope?: typeof forGym; clock?: Clock; uploadsFor?: ProofUploads } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  const uploadsFor = () => options.uploadsFor ?? configuredProofUploads()
    ?? (() => { throw new AppError('unavailable', 'File storage is not configured'); })();
  /** The user's staff profile in the gym, and whom its records sit on: the member it is linked to, else itself. */
  async function profileOf(tx: Transaction, actor: CredentialActor) {
    const [profile] = await tx.select({ id: staffProfiles.id, name: staffProfiles.displayName, memberId: staffProfiles.memberId })
      .from(staffProfiles).where(and(eq(staffProfiles.gymId, actor.gymId), eq(staffProfiles.userId, actor.userId))).orderBy(asc(staffProfiles.id)).limit(1);
    return profile;
  }
  /** Staff types and both are for a staff profile; member types too when it is linked to a member. */
  const forStaff = (memberId: string | null) => (type: Pick<OwnTypeRow, 'holders'>) => type.holders !== 'members' || memberId !== null;
  /** Whose records are the user's: the profile's, or, linked, the member's and every profile's linked to it. */
  const ownIdentity = (tx: Transaction, profile: { id: string; memberId: string | null }) =>
    linkedIdentity(tx, { memberId: profile.memberId, staffProfileId: profile.id });
  async function ownRows(tx: Transaction, profile: { id: string; memberId: string | null }) {
    const types = await tx.select().from(credentialTypes).orderBy(asc(credentialTypes.name), asc(credentialTypes.id));
    const records = (await tx.select().from(credentialRecords).where(holderRecordFilter(await ownIdentity(tx, profile)))
      .orderBy(desc(credentialRecords.createdAt), desc(credentialRecords.id))).map(row => ({ ...row, hasProof: row.proofKey !== null }));
    return { types, records };
  }
  return {
    /** The signed-in staff user's own credentials, restricted ones included as their status and dates only. */
    async own(actor: CredentialActor): Promise<{ data: c.OwnCredentials }> {
      return scope(actor.gymId, async tx => {
        const today = credentialDay(clock.now(), actor.timezone), profile = await profileOf(tx, actor);
        if (!profile) return { data: { today, holder: null, credentials: [] } };
        const { types: all, records } = await ownRows(tx, profile);
        // A restricted type shows only once the holder has a record of it, unless the user may see restricted types:
        // otherwise its name would tell a coach or front desk user that it exists.
        const types = all.filter(type => !type.restricted || seesRestricted(actor) || records.some(record => record.typeId === type.id));
        return { data: { today, holder: { staffProfileId: profile.id, memberId: profile.memberId, name: profile.name },
          credentials: ownCredentialsView(types, records, today, { forHolder: forStaff(profile.memberId), manageable: true }) } };
      });
    },
    /**
     * The user sends one of their own credentials: checked against the type, the file stored, then the record inserted
     * `pending` with the user as its sender. A profile linked to a member submits on the member, as staff record it.
     */
    async submitOwn(actor: CredentialActor, input: unknown, bytes: Uint8Array | null) {
      const body = c.ownCredentialSubmissionFieldsSchema.parse(input), fields = submissionFields(body);
      // Read on every row `own()` reads, so a record left on the profile from before it was linked still counts.
      const waitingFor = async (tx: Transaction, profile: { id: string; memberId: string | null }) => tx.select({ id: credentialRecords.id })
        .from(credentialRecords).where(and(eq(credentialRecords.typeId, body.typeId), eq(credentialRecords.status, 'pending'),
          holderRecordFilter(await ownIdentity(tx, profile)))).limit(1);
      const holderOf = (profile: { id: string; memberId: string | null }) => ({ memberId: profile.memberId, staffProfileId: profile.memberId ? null : profile.id });
      /** The type, the profile and whether one waits: read before the file is stored, and again under locks after. */
      const check = async (tx: Transaction, lock: boolean) => {
        const select = tx.select().from(credentialTypes).where(eq(credentialTypes.id, body.typeId));
        const type = visibleType(actor, (lock ? await select.for('share') : await select)[0]);
        const profile = await profileOf(tx, actor);
        if (!profile) throw new AppError('not_found', 'You have no staff profile in this gym');
        const holder = holderOf(profile);
        if (lock) {
          // As erasure locks them: the member first, then its profiles.
          if (holder.memberId) {
            const [member] = await tx.select({ anonymizedAt: members.anonymizedAt }).from(members).where(eq(members.id, holder.memberId)).for('update');
            if (!member || member.anonymizedAt) throw new AppError('conflict', 'An erased member holds no credentials', { reason: ['anonymized'] });
          }
          const [locked] = await tx.select({ memberId: staffProfiles.memberId }).from(staffProfiles).where(eq(staffProfiles.id, profile.id)).for('update');
          if (!locked || locked.memberId !== profile.memberId) throw new AppError('conflict', 'Your staff profile changed; try again', { reason: ['changed'] });
        }
        checkSubmission(type, fields, { hasFile: bytes !== null, waiting: (await waitingFor(tx, profile)).length > 0, holder: forStaff(profile.memberId)(type) });
        return { type, holder };
      };
      await scope(actor.gymId, tx => check(tx, false));
      const now = clock.now(), id = uuidv7(now.getTime());
      const uploads = bytes ? await uploadsFor()(actor.gymId) : null;
      let key: string | null = null;
      if (bytes && uploads) {
        const contentType = await checkProof(actor.gymId, bytes);
        key = proofKeyFor(actor.gymId, id, now);
        await uploads.put(key, bytes, contentType);
      }
      try {
        return await scope(actor.gymId, async tx => {
          const { type, holder } = await check(tx, true);
          const [row] = await tx.insert(credentialRecords).values({ id, gymId: actor.gymId, createdAt: now, typeId: type.id, ...holder,
            ...fields, status: 'pending', proofKey: key, submittedBy: actor.userId }).returning();
          await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'credential.record.submitted',
            targetType: 'credential_record', targetId: id, before: null, occurredAt: now, createdAt: now,
            after: { typeId: row!.typeId, memberId: row!.memberId, staffProfileId: row!.staffProfileId, status: row!.status,
              issuedOn: row!.issuedOn, expiresOn: row!.expiresOn, hasProof: key !== null, revision: row!.revision, via: 'account' } });
          return { data: ownRecordView({ ...row!, hasProof: key !== null }, type, credentialDay(now, actor.timezone)) };
        });
      } catch (error) {
        if (key && uploads) await releaseProofs(actor.gymId, [key], async () => uploads);
        if (databaseCode(error) === '23503') throw new AppError('not_found', 'Holder not found');
        throw error;
      }
    },
    /** Whether a type takes submissions from its holders; a restricted type never does. */
    async updateType(actor: CredentialActor, typeId: string, input: c.UpdateCredentialTypeSubmissionsRequest) {
      const body = c.updateCredentialTypeSubmissionsRequestSchema.parse(input);
      return scope(actor.gymId, async tx => {
        const [before] = await tx.select().from(credentialTypes).where(eq(credentialTypes.id, typeId)).for('update');
        const type = visibleType(actor, before);
        if (type.restricted && body.allowsSelfSubmission) throw invalid('restricted', 'A restricted type takes no submissions');
        const guard = revisionGuard(credentialTypes.revision, body.revision), now = clock.now();
        const row = assertRevised(await tx.update(credentialTypes).set({ allowsSelfSubmission: body.allowsSelfSubmission, revision: guard.next })
          .where(and(eq(credentialTypes.id, typeId), guard.matches)).returning());
        await writeAudit(tx, { gymId: actor.gymId, actorKind: 'user', actorUserId: actor.userId, action: 'credential.type.submissions_updated',
          targetType: 'credential_type', targetId: typeId, before: { allowsSelfSubmission: type.allowsSelfSubmission },
          after: { allowsSelfSubmission: row.allowsSelfSubmission, revision: row.revision }, occurredAt: now, createdAt: now });
        return { data: (await typeViews(tx, [row]))[0]! };
      });
    },
  };
}
export type CredentialSubmissionsService = ReturnType<typeof createCredentialSubmissionsService>;
