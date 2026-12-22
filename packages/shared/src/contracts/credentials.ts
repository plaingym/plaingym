// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { dateSchema, idSchema, instantSchema, revisionSchema } from './common.js';
import type { EndpointContract } from './definition.js';

/** Who a credential type is for: members, staff profiles, or both. */
export const credentialHolders = ['members', 'staff', 'both'] as const;
export const credentialHoldersSchema = z.enum(credentialHolders);
export const credentialRecordStatuses = ['pending', 'current', 'rejected', 'revoked'] as const;
export const credentialRecordStatusSchema = z.enum(credentialRecordStatuses);
/**
 * A holder's standing for one type on a day in the gym's zone, never stored: `current` through the expiry date,
 * `expiring` within the type's window before it, `expired` after it, `pending` while only a submission waits for review,
 * and `missing` with no usable record.
 */
export const credentialStates = ['current', 'expiring', 'expired', 'pending', 'missing'] as const;
export const credentialStateSchema = z.enum(credentialStates);
export const credentialProofRetentionSchema = z.enum(['keep', 'delete_on_approval']);
export const credentialCoachRequirementSchema = z.enum(['off', 'all', 'tags']);

const codePoints = (max: number) => (value: string) => [...value].length <= max;
/** Trimmed; blank means none. */
const optionalText = (max: number) => z.string().trim().refine(codePoints(max), 'Too long').transform(value => value || null);
export const credentialTypeNameSchema = z.string().trim().min(1, 'Name is required').refine(codePoints(100), 'Name is too long');
/** A calendar date from 1900 to 9999. */
export const credentialDateSchema = dateSchema.refine(value => value >= '1900-01-01' && value <= '9999-12-31', 'Date is out of range');
const validityMonthsSchema = z.int().min(1).max(600);

/** Every column of a type, the rule columns included; each later setting group writes its own. */
export const credentialTypeSchema = z.strictObject({
  id: idSchema, name: z.string(), holders: credentialHoldersSchema, hasNumber: z.boolean(), expires: z.boolean(),
  validityMonths: validityMonthsSchema.nullable(), restricted: z.boolean(),
  allowsProof: z.boolean(), allowsSelfSubmission: z.boolean(), proofRetention: credentialProofRetentionSchema,
  reminderDays: z.array(z.int().min(1).max(365)), remindOnDay: z.boolean(), warn: z.boolean(),
  requiredToCheckIn: z.boolean(), checkInGraceDays: z.int().min(0).max(365), checkInRequiredSince: instantSchema.nullable(),
  requiredForPromotion: z.boolean(), requiredToCoach: credentialCoachRequirementSchema, classTagIds: z.array(idSchema),
  archivedAt: instantSchema.nullable(), createdAt: instantSchema, revision: revisionSchema,
  /** Whether any record names the type: one in use is archived, never deleted. */
  inUse: z.boolean(),
});
export const credentialTypeListQuerySchema = z.strictObject({
  includeArchived: z.union([z.boolean(), z.enum(['true', 'false']).transform(value => value === 'true')]).default(false),
});
export const credentialTypeListResponseSchema = z.strictObject({ data: z.array(credentialTypeSchema) });
export const credentialTypeResponseSchema = z.strictObject({ data: credentialTypeSchema });
/** The core fields. `restricted` is fixed here: a restricted type holds no number. */
export const createCredentialTypeRequestSchema = z.strictObject({
  name: credentialTypeNameSchema, holders: credentialHoldersSchema, hasNumber: z.boolean(), expires: z.boolean(),
  validityMonths: validityMonthsSchema.nullable(), restricted: z.boolean(),
}).refine(value => !value.restricted || !value.hasNumber, { message: 'A restricted type has no number', path: ['hasNumber'] })
  .refine(value => value.expires || value.validityMonths === null, { message: 'Only an expiring type has a validity', path: ['validityMonths'] });
export const updateCredentialTypeRequestSchema = z.strictObject({
  revision: revisionSchema, name: credentialTypeNameSchema.optional(), holders: credentialHoldersSchema.optional(),
  hasNumber: z.boolean().optional(), expires: z.boolean().optional(), validityMonths: validityMonthsSchema.nullable().optional(),
}).refine(value => Object.keys(value).length > 1, 'No changes supplied');
export const credentialTypeRevisionRequestSchema = z.strictObject({ revision: revisionSchema });
export const deleteCredentialTypeResponseSchema = z.strictObject({ data: z.strictObject({ id: idSchema }) });

/** A record as staff read it. The proof file's key never leaves the server: `hasProof` says whether one is kept. */
export const credentialRecordSchema = z.strictObject({
  id: idSchema, typeId: idSchema, memberId: idSchema.nullable(), staffProfileId: idSchema.nullable(),
  number: z.string().nullable(), issuedOn: dateSchema.nullable(), expiresOn: dateSchema.nullable(),
  provider: z.string().nullable(), reference: z.string().nullable(), status: credentialRecordStatusSchema,
  /** The record's own standing on the response's day: null for a rejected or revoked one. */
  state: credentialStateSchema.exclude(['missing']).nullable(),
  hasProof: z.boolean(), submittedBy: idSchema.nullable(), verifiedBy: idSchema.nullable(), verifiedByName: z.string().nullable(),
  verifiedAt: instantSchema.nullable(), rejectionReason: z.string().nullable(), createdAt: instantSchema, revision: revisionSchema,
});
/** One type on a holder: its standing, the record that decides it, and every record, newest first. */
export const holderCredentialSchema = z.strictObject({
  type: credentialTypeSchema, state: credentialStateSchema, record: credentialRecordSchema.nullable(),
  history: z.array(credentialRecordSchema),
});
export const credentialHolderSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('member'), id: idSchema, name: z.string(), staffProfileId: idSchema.nullable() }),
  z.strictObject({ kind: z.literal('staff'), id: idSchema, name: z.string(), memberId: idSchema.nullable() }),
]);
export const credentialHolderResponseSchema = z.strictObject({ data: z.strictObject({
  holder: credentialHolderSchema, today: dateSchema, credentials: z.array(holderCredentialSchema),
}) });
const recordFields = {
  number: optionalText(100).nullable().optional(), issuedOn: credentialDateSchema.nullable().optional(),
  expiresOn: credentialDateSchema.nullable().optional(), provider: optionalText(200).nullable().optional(),
  reference: optionalText(200).nullable().optional(),
};
const datesInOrder = (value: { issuedOn?: string | null | undefined; expiresOn?: string | null | undefined }) =>
  !value.issuedOn || !value.expiresOn || value.issuedOn <= value.expiresOn;
/**
 * Staff record a credential they checked, so it is `current` and verified by them now. A staff profile linked to a member
 * records on the member. `renews` names the record this one replaces, which stays as history.
 */
export const createCredentialRecordRequestSchema = z.union([
  z.strictObject({ typeId: idSchema, memberId: idSchema, renews: idSchema.optional(), ...recordFields }),
  z.strictObject({ typeId: idSchema, staffProfileId: idSchema, renews: idSchema.optional(), ...recordFields }),
]).refine(datesInOrder, { message: 'Issued after it expires', path: ['expiresOn'] });
export const updateCredentialRecordRequestSchema = z.strictObject({ revision: revisionSchema, ...recordFields })
  .refine(value => Object.keys(value).length > 1, 'No changes supplied')
  .refine(datesInOrder, { message: 'Issued after it expires', path: ['expiresOn'] });
export const credentialRecordRevisionRequestSchema = z.strictObject({ revision: revisionSchema });
export const credentialRecordResponseSchema = z.strictObject({ data: credentialRecordSchema });
/** The gym's own credential options; revision 0 before any is saved. */
export const credentialSettingsSchema = z.strictObject({
  dashboardTile: z.boolean(), staffDigest: z.boolean(), revision: z.int32().nonnegative(),
});
export const credentialSettingsResponseSchema = z.strictObject({ data: credentialSettingsSchema });

const read = { kind: 'staff', capability: 'credentials.read' } as const;
const manage = { kind: 'staff', capability: 'credentials.manage' } as const;
const setup = { kind: 'staff', capability: 'settings.manage' } as const;
const typeParams = z.strictObject({ typeId: idSchema });
const recordParams = z.strictObject({ recordId: idSchema });
const restrictedNote = 'A restricted type and its records need `credentials.restricted` too; without it they read as not found.';
/** Whose credentials a staff user can't check without `credentials.restricted`, for the descriptions of the routes that refuse it. */
export const ownCredentialNote = 'the user holds or sent in, or that belongs to anyone in their household (one they have a portal login for, or '
  + 'that of the member their staff profile is linked to), needs `credentials.restricted` too (`forbidden`, reason `own_credential`).';
export const credentialsContracts = {
  listTypes: { method: 'get', path: '/api/credentials/types', permission: read, description: restrictedNote,
    query: credentialTypeListQuerySchema, response: credentialTypeListResponseSchema },
  createType: { method: 'post', path: '/api/credentials/types', permission: setup, body: createCredentialTypeRequestSchema,
    response: credentialTypeResponseSchema },
  updateType: { method: 'patch', path: '/api/credentials/types/{typeId}', permission: setup, params: typeParams,
    body: updateCredentialTypeRequestSchema, response: credentialTypeResponseSchema },
  archiveType: { method: 'post', path: '/api/credentials/types/{typeId}/archive', permission: setup, params: typeParams,
    body: credentialTypeRevisionRequestSchema, response: credentialTypeResponseSchema },
  restoreType: { method: 'post', path: '/api/credentials/types/{typeId}/restore', permission: setup, params: typeParams,
    body: credentialTypeRevisionRequestSchema, response: credentialTypeResponseSchema },
  deleteType: { method: 'delete', path: '/api/credentials/types/{typeId}', permission: setup, params: typeParams,
    description: 'Refused (`conflict`, reason `in_use`) while any record names the type: archive it instead.',
    body: credentialTypeRevisionRequestSchema, response: deleteCredentialTypeResponseSchema },
  settings: { method: 'get', path: '/api/credentials/settings', permission: setup, response: credentialSettingsResponseSchema },
  memberCredentials: { method: 'get', path: '/api/credentials/members/{memberId}', permission: read, description: restrictedNote,
    params: z.strictObject({ memberId: idSchema }), response: credentialHolderResponseSchema },
  staffCredentials: { method: 'get', path: '/api/credentials/staff/{staffProfileId}', permission: read,
    description: `A profile linked to a member reads the member's records too. ${restrictedNote}`,
    params: z.strictObject({ staffProfileId: idSchema }), response: credentialHolderResponseSchema },
  createRecord: { method: 'post', path: '/api/credentials/records', permission: manage,
    description: `${restrictedNote} Recording a credential ${ownCredentialNote} One they sent in counts while it waits for review. `
      + 'A renewal that names a submission still waiting for review is refused (`conflict`, reason `renews_pending`).',
    body: createCredentialRecordRequestSchema, response: credentialRecordResponseSchema },
  updateRecord: { method: 'patch', path: '/api/credentials/records/{recordId}', permission: manage,
    description: `${restrictedNote} Editing a current record ${ownCredentialNote}`,
    params: recordParams, body: updateCredentialRecordRequestSchema, response: credentialRecordResponseSchema },
  revokeRecord: { method: 'post', path: '/api/credentials/records/{recordId}/revoke', permission: manage, description: restrictedNote,
    params: recordParams, body: credentialRecordRevisionRequestSchema, response: credentialRecordResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type CredentialHolders = z.infer<typeof credentialHoldersSchema>;
export type CredentialRecordStatus = z.infer<typeof credentialRecordStatusSchema>;
export type CredentialState = z.infer<typeof credentialStateSchema>;
export type CredentialType = z.infer<typeof credentialTypeSchema>;
export type CredentialTypeListQuery = z.input<typeof credentialTypeListQuerySchema>;
export type CreateCredentialTypeRequest = z.input<typeof createCredentialTypeRequestSchema>;
export type UpdateCredentialTypeRequest = z.input<typeof updateCredentialTypeRequestSchema>;
export type CredentialRecord = z.infer<typeof credentialRecordSchema>;
export type HolderCredential = z.infer<typeof holderCredentialSchema>;
export type CredentialHolder = z.infer<typeof credentialHolderSchema>;
export type CredentialHolderResponse = z.infer<typeof credentialHolderResponseSchema>;
export type CreateCredentialRecordRequest = z.input<typeof createCredentialRecordRequestSchema>;
export type UpdateCredentialRecordRequest = z.input<typeof updateCredentialRecordRequestSchema>;
export type CredentialSettings = z.infer<typeof credentialSettingsSchema>;
