// SPDX-License-Identifier: AGPL-3.0-only
import { AppError, canStaff, type StaffRole } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import type { credentialTypes } from '@plaingym/db';
import type { CredentialRecordRow } from './holders.query.js';
import { recordState, type Judging } from './state.js';

export type CredentialTypeRow = typeof credentialTypes.$inferSelect;
/** A signed-in staff user acting in their gym, with the gym's zone for the calendar day. */
export interface CredentialActor {
  readonly gymId: string;
  readonly userId: string;
  readonly roles: readonly StaffRole[];
  readonly timezone: string;
}

/** Whether the actor may see restricted types and their records at all. */
export const seesRestricted = (actor: Pick<CredentialActor, 'roles'>) => canStaff(actor.roles, 'credentials.restricted');
/** A restricted type is not found for anyone who may not read it, so a refusal never confirms that it exists. */
export function visibleType<T extends { restricted: boolean }>(actor: Pick<CredentialActor, 'roles'>, type: T | undefined): T {
  if (!type || (type.restricted && !seesRestricted(actor))) throw new AppError('not_found', 'Credential type not found');
  return type;
}

export function typeView(row: CredentialTypeRow, classTagIds: readonly string[], inUse: boolean): c.CredentialType {
  return c.credentialTypeSchema.parse({
    id: row.id, name: row.name, holders: row.holders, hasNumber: row.hasNumber, expires: row.expires,
    validityMonths: row.validityMonths, restricted: row.restricted, allowsProof: row.allowsProof,
    allowsSelfSubmission: row.allowsSelfSubmission, proofRetention: row.proofRetention, reminderDays: row.reminderDays,
    remindOnDay: row.remindOnDay, warn: row.warn, requiredToCheckIn: row.requiredToCheckIn, checkInGraceDays: row.checkInGraceDays,
    checkInRequiredSince: row.checkInRequiredSince?.toISOString() ?? null, requiredForPromotion: row.requiredForPromotion,
    requiredToCoach: row.requiredToCoach, classTagIds: [...classTagIds].sort(), archivedAt: row.archivedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(), revision: row.revision, inUse,
  });
}

export function recordView(row: CredentialRecordRow, today: string, judge: Judging, verifiedByName: string | null): c.CredentialRecord {
  return c.credentialRecordSchema.parse({
    id: row.id, typeId: row.typeId, memberId: row.memberId, staffProfileId: row.staffProfileId, number: row.number,
    issuedOn: row.issuedOn, expiresOn: row.expiresOn, provider: row.provider, reference: row.reference, status: row.status,
    state: recordState(row, today, judge), hasProof: row.proofKey !== null, submittedBy: row.submittedBy,
    verifiedBy: row.verifiedBy, verifiedByName, verifiedAt: row.verifiedAt?.toISOString() ?? null,
    rejectionReason: row.rejectionReason, createdAt: row.createdAt.toISOString(), revision: row.revision,
  });
}

/** What an audit keeps of a record: its type, holder, status and dates, never its number, provider or reference. */
export function recordAudit(row: CredentialRecordRow) {
  return { typeId: row.typeId, memberId: row.memberId, staffProfileId: row.staffProfileId, status: row.status,
    issuedOn: row.issuedOn, expiresOn: row.expiresOn, revision: row.revision };
}
export function typeAudit(row: CredentialTypeRow) {
  return { name: row.name, holders: row.holders, hasNumber: row.hasNumber, expires: row.expires, validityMonths: row.validityMonths,
    restricted: row.restricted, archivedAt: row.archivedAt?.toISOString() ?? null, revision: row.revision };
}
