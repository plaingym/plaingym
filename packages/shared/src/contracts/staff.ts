// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from './definition.js';
import { staffRoles } from '../permissions.js';
import { credentialRecordSchema } from './credentials.js';
import { storedLanguageSchema } from './language.js';
import {
  idSchema, instantSchema, listResponseSchema, paginationSchema, revisionSchema,
} from './common.js';

export const staffRoleNameSchema = z.enum(staffRoles);
/** Owner changes go through the separate ownership-transfer permission. */
export const assignableStaffRoleSchema = staffRoleNameSchema.exclude(['owner']);
export const staffRoleSchema = z.strictObject({
  id: idSchema, userId: idSchema, role: staffRoleNameSchema,
  revision: revisionSchema, createdAt: instantSchema,
  displayName: z.string().optional(),
});
export const grantStaffRoleRequestSchema = z.strictObject({
  userId: idSchema, role: assignableStaffRoleSchema,
});
export const updateStaffRoleRequestSchema = z.strictObject({
  role: assignableStaffRoleSchema, revision: revisionSchema,
});
export const revokeStaffRoleRequestSchema = z.strictObject({ revision: revisionSchema });
export const staffRoleParamsSchema = z.strictObject({ staffRoleId: idSchema });
export const staffRoleResponseSchema = z.strictObject({ data: staffRoleSchema });
export const staffRoleListResponseSchema = listResponseSchema(staffRoleSchema);

/** Only accounts already linked to this gym; profile linking may restrict these to staff. */
export const staffAccountQuerySchema = paginationSchema.extend({
  search: z.string().trim().min(1).max(200).optional(),
  userId: idSchema.optional(),
  staffOnly: z.enum(['true', 'false']).optional(),
});
export const staffAccountSchema = z.strictObject({ id: idSchema, displayName: z.string(), email: z.email() });
export const staffAccountListResponseSchema = listResponseSchema(staffAccountSchema);
export type StaffAccount = z.infer<typeof staffAccountSchema>;
export type StaffAccountQuery = z.infer<typeof staffAccountQuerySchema>;

/** A profile is for scheduling/presentation; a null userId is valid and grants no access. */
export const staffProfileSchema = z.strictObject({
  id: idSchema,
  userId: idSchema.nullable(),
  memberId: idSchema.nullable(),
  displayName: z.string().trim().min(1),
  bio: z.string().nullable(),
  photoKey: z.string().nullable(),
  rank: z.string().nullable(),
  isPublic: z.boolean(),
  /** The staff user's own language for the admin; null follows the gym's. Reads that don't select it leave it out. */
  language: storedLanguageSchema.nullable().optional(),
  revision: revisionSchema,
  createdAt: instantSchema,
});
export const publicStaffProfileSchema = staffProfileSchema.pick({
  id: true, displayName: true, bio: true, photoKey: true, rank: true,
});
/** Photos are set only through the upload endpoint; an ordinary update may clear one (`photoKey: null`). */
const staffProfileEditableSchema = staffProfileSchema.omit({ id: true, photoKey: true, revision: true, createdAt: true });
export const createStaffProfileRequestSchema = staffProfileEditableSchema.partial().extend({
  displayName: staffProfileSchema.shape.displayName,
});
export const updateStaffProfileRequestSchema = staffProfileEditableSchema.partial().extend({
  // Typed as a nullable string so the generated client keeps the field; only null passes validation.
  photoKey: z.string().nullable().refine((value) => value === null, 'Use the profile photo upload endpoint').optional(),
  /**
   * For a save that clears or changes `memberId`: every record the profile's read listed in `sharedCredentials`, by ID,
   * to move to the profile or keep on the old member. Refused with a 409 whose reason is `credentials_changed` when
   * they aren't exactly the member's records at the save. Left out, the records follow `movesByDefault`.
   */
  credentials: z.strictObject({ move: z.array(idSchema), keep: z.array(idSchema) }).optional(),
  revision: revisionSchema,
});
/** A record on the profile's linked member, of a type both members and staff hold. */
export const sharedCredentialSchema = credentialRecordSchema.pick({ id: true, issuedOn: true, expiresOn: true, status: true, state: true })
  .extend({ typeName: z.string(), /** Whether its type expires; a date kept from before it stopped doesn't count. */ expires: z.boolean() });
/** What unlinking the profile from its member asks about: which of these records move to the profile. */
export const sharedCredentialsSchema = z.strictObject({
  records: z.array(sharedCredentialSchema),
  /** Whether they move when a save doesn't choose: not while another staff profile stays linked to the member. */
  movesByDefault: z.boolean(),
});
/** `sharedCredentials` is left out for a profile without a linked member, and for a reader who may not see credentials. */
export const staffProfileDetailResponseSchema = z.strictObject({
  data: staffProfileSchema.extend({ sharedCredentials: sharedCredentialsSchema.optional() }),
});
export const staffProfileParamsSchema = z.strictObject({ staffProfileId: idSchema });
export const staffProfileListQuerySchema = paginationSchema.extend({
  search: z.string().trim().min(1).optional(),
  userId: idSchema.optional(),
  memberId: idSchema.optional(),
});
export const staffProfileResponseSchema = z.strictObject({ data: staffProfileSchema });
export const staffProfileListResponseSchema = listResponseSchema(staffProfileSchema);

const inviteStaffFields = { email: z.email(), role: assignableStaffRoleSchema };
/**
 * `sendGeneration` identifies one emailed invitation: the client keeps it while retrying and picks a new one for a
 * deliberate resend, and a replay sends no second email and leaves the emailed link working. A printed invitation
 * returns its URL once and sends nothing, so it has no generation.
 */
export const inviteStaffRequestSchema = z.discriminatedUnion('delivery', [
  z.strictObject({ ...inviteStaffFields, delivery: z.literal('email'), sendGeneration: idSchema }),
  z.strictObject({ ...inviteStaffFields, delivery: z.literal('print') }),
]);
/** Printed invitation URLs are returned once at creation and never in a profile or role list. */
export const inviteStaffResponseSchema = z.strictObject({
  data: z.discriminatedUnion('delivery', [
    z.strictObject({ delivery: z.literal('email'), staffRole: staffRoleSchema, outcome: z.literal('unknown').optional() }),
    z.strictObject({ delivery: z.literal('print'), staffRole: staffRoleSchema, invitationUrl: z.url() }),
  ]),
});
export const resetStaffPasswordRequestSchema = z.strictObject({
  newPassword: z.string().min(12).max(128),
});
export const staffUserParamsSchema = z.strictObject({ userId: idSchema });
/** Invitation tokens are 32 random bytes in hex, valid for seven days and usable once. */
export const staffInvitationTokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
/** A password is required only when the gym uses password login; otherwise the account signs in by email. */
export const acceptStaffInvitationRequestSchema = z.strictObject({
  token: staffInvitationTokenSchema, name: z.string().trim().min(1).max(200), password: z.string().min(12).max(128).optional(),
});
export const staffPhotoContentTypeSchema = z.enum(['image/jpeg', 'image/png', 'image/webp']);
/** At most 512 KiB once decoded; the client resizes and re-encodes before uploading. */
export const uploadStaffPhotoRequestSchema = z.strictObject({
  revision: revisionSchema, contentType: staffPhotoContentTypeSchema,
  base64: z.string().min(4).max(699_052).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
});

/**
 * API declarations only. Password resets require single tenancy + password mode, end all
 * target sessions, and reject owners or targets whose roles are not below the caller's.
 * Role mutation also rejects an existing owner; a profile never substitutes for a role.
 * Revisioned mutations use the shared conflict (409) response on a stale save.
 */
export const staffContracts = {
  listAccounts: { method: 'get', path: '/api/staff/accounts', permission: { kind: 'staff', capability: 'staff.manage' },
    query: staffAccountQuerySchema, response: staffAccountListResponseSchema },
  listProfiles: { method: 'get', path: '/api/staff/profiles', permission: { kind: 'staff', capability: 'staff.manage' },
    query: staffProfileListQuerySchema, response: staffProfileListResponseSchema },
  getProfile: { method: 'get', path: '/api/staff/profiles/{staffProfileId}', permission: { kind: 'staff', capability: 'staff.manage' },
    params: staffProfileParamsSchema, response: staffProfileDetailResponseSchema },
  createProfile: { method: 'post', path: '/api/staff/profiles', permission: { kind: 'staff', capability: 'staff.manage' },
    body: createStaffProfileRequestSchema, response: staffProfileResponseSchema },
  updateProfile: { method: 'patch', path: '/api/staff/profiles/{staffProfileId}', permission: { kind: 'staff', capability: 'staff.manage' },
    params: staffProfileParamsSchema, body: updateStaffProfileRequestSchema, response: staffProfileResponseSchema },
  listRoles: { method: 'get', path: '/api/staff/roles', permission: { kind: 'staff', capability: 'staff.manage' },
    query: paginationSchema, response: staffRoleListResponseSchema },
  grantRole: { method: 'post', path: '/api/staff/roles', permission: { kind: 'staff', capability: 'staff.manage' },
    body: grantStaffRoleRequestSchema, response: staffRoleResponseSchema },
  updateRole: { method: 'patch', path: '/api/staff/roles/{staffRoleId}', permission: { kind: 'staff', capability: 'staff.manage' },
    params: staffRoleParamsSchema, body: updateStaffRoleRequestSchema, response: staffRoleResponseSchema },
  revokeRole: { method: 'delete', path: '/api/staff/roles/{staffRoleId}', permission: { kind: 'staff', capability: 'staff.manage' },
    params: staffRoleParamsSchema, body: revokeStaffRoleRequestSchema, response: z.strictObject({ data: z.null() }) },
  inviteStaff: { method: 'post', path: '/api/staff/invitations', permission: { kind: 'staff', capability: 'staff.manage' },
    body: inviteStaffRequestSchema, response: inviteStaffResponseSchema },
  resetPassword: { method: 'post', path: '/api/staff/users/{userId}/reset-password', permission: { kind: 'staff', capability: 'staff.manage' },
    params: staffUserParamsSchema, body: resetStaffPasswordRequestSchema, response: z.strictObject({ data: z.null() }) },
  /** The photo itself is read from `GET /api/staff/profiles/{staffProfileId}/photo`, a binary response outside these JSON contracts. */
  uploadPhoto: { method: 'post', path: '/api/staff/profiles/{staffProfileId}/photo', permission: { kind: 'staff', capability: 'staff.manage' },
    params: staffProfileParamsSchema, body: uploadStaffPhotoRequestSchema, response: staffProfileResponseSchema },
} as const satisfies Record<string, EndpointContract>;
/** Public: the invitee has no session yet. Accepts a printed or emailed invitation from the
 * server-rendered `GET /staff-invitation` page; the token binds the gym, account, and role. */
export const staffInvitationContracts = {
  acceptInvitation: { method: 'post', path: '/api/staff/invitations/accept', permission: { kind: 'public' },
    body: acceptStaffInvitationRequestSchema, response: z.strictObject({ data: z.null() }) },
} as const satisfies Record<string, EndpointContract>;

export type StaffRoleName = z.infer<typeof staffRoleNameSchema>;
export type AssignableStaffRole = z.infer<typeof assignableStaffRoleSchema>;
export type StaffRoleRecord = z.infer<typeof staffRoleSchema>;
export type GrantStaffRoleRequest = z.infer<typeof grantStaffRoleRequestSchema>;
export type UpdateStaffRoleRequest = z.infer<typeof updateStaffRoleRequestSchema>;
export type RevokeStaffRoleRequest = z.infer<typeof revokeStaffRoleRequestSchema>;
export type StaffProfile = z.infer<typeof staffProfileSchema>;
export type SharedCredential = z.infer<typeof sharedCredentialSchema>;
export type SharedCredentials = z.infer<typeof sharedCredentialsSchema>;
export type PublicStaffProfile = z.infer<typeof publicStaffProfileSchema>;
export type CreateStaffProfileRequest = z.infer<typeof createStaffProfileRequestSchema>;
export type UpdateStaffProfileRequest = z.infer<typeof updateStaffProfileRequestSchema>;
export type StaffProfileListQuery = z.infer<typeof staffProfileListQuerySchema>;
export type StaffProfileResponse = z.infer<typeof staffProfileResponseSchema>;
export type StaffProfileDetailResponse = z.infer<typeof staffProfileDetailResponseSchema>;
export type StaffProfileListResponse = z.infer<typeof staffProfileListResponseSchema>;
export type InviteStaffRequest = z.infer<typeof inviteStaffRequestSchema>;
export type InviteStaffResponse = z.infer<typeof inviteStaffResponseSchema>;
export type ResetStaffPasswordRequest = z.infer<typeof resetStaffPasswordRequestSchema>;
export type AcceptStaffInvitationRequest = z.infer<typeof acceptStaffInvitationRequestSchema>;
export type UploadStaffPhotoRequest = z.infer<typeof uploadStaffPhotoRequestSchema>;
