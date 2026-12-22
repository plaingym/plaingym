// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from './definition.js';
import { memberStatusSchema } from './states.js';
import { languageSchema, storedLanguageSchema } from './language.js';
import {
  birthDateSchema, dateSchema, idSchema, instantSchema, listResponseSchema, paginationSchema, revisionSchema,
} from './common.js';

const nameSchema = z.string().trim().min(1);
const nullableTextSchema = z.string().nullable();

export const smsConsentSchema = z.strictObject({ at: instantSchema, source: z.enum(['join', 'portal', 'staff']) });
export const householdSmsSchema = z.strictObject({
  phoneValid: z.boolean(), phoneE164: z.string().nullable(), notices: smsConsentSchema.nullable(),
  // When the number last replied STOP; set on single-record reads and the portal payer's member list, never in staff lists.
  optedOutAt: instantSchema.nullable().optional(),
});
export const memberSmsSchema = householdSmsSchema.extend({ announcements: smsConsentSchema.extend({ source: z.enum(['join', 'portal']) }).nullable() });
export const changeSmsConsentRequestSchema = z.strictObject({
  kind: z.enum(['notices', 'announcements']), consent: z.boolean(), revision: revisionSchema,
});
export const changeHouseholdSmsConsentRequestSchema = z.strictObject({ consent: z.boolean(), revision: revisionSchema });
export type ChangeSmsConsentRequest = z.infer<typeof changeSmsConsentRequestSchema>;
export type ChangeHouseholdSmsConsentRequest = z.infer<typeof changeHouseholdSmsConsentRequestSchema>;

export { memberStatusSchema } from './states.js';
export const householdAddressSchema = z.strictObject({
  line1: z.string().optional(),
  line2: z.string().optional(),
  city: z.string().optional(),
  region: z.string().optional(),
  postalCode: z.string().optional(),
  countryCode: z.string().regex(/^[A-Z]{2}$/).optional(),
});
export const emergencyContactSchema = z.strictObject({
  name: nameSchema,
  relationship: nullableTextSchema,
  phone: z.string().trim().min(1),
  email: z.email().nullable(),
});
/** Stored JSON may carry fields added by a newer minor; requests stay strict. */
export const householdAddressReadSchema = householdAddressSchema.strip();
/** A stored address that doesn't parse reads as empty, so one row can't fail a list. */
export const readHouseholdAddress = (value: unknown): HouseholdAddress => {
  const parsed = householdAddressReadSchema.safeParse(value);
  return parsed.success ? parsed.data : {};
};
export const emergencyContactReadSchema = emergencyContactSchema.strip();

/** Safe for household grants; never add medical notes or check-in credentials. */
export const householdMemberSchema = z.strictObject({
  id: idSchema,
  householdId: idSchema,
  firstName: nameSchema,
  lastName: nameSchema,
  email: z.email().nullable(),
  phone: nullableTextSchema,
  sms: memberSmsSchema,
  photoKey: nullableTextSchema,
  dateOfBirth: dateSchema.nullable(),
  status: memberStatusSchema,
  emergencyContacts: z.array(emergencyContactSchema),
  emailOptOut: z.boolean(),
  /** Kept off the gym's check-in leaderboard. Reads that don't select it leave it out. */
  leaderboardHidden: z.boolean().optional(),
  /**
   * Whether the member's photo may show on the leaderboard: the member decides, or the payer for a child. Staff may
   * only turn it off. Reads that don't select it leave it out.
   */
  leaderboardPhoto: z.boolean().optional(),
  /** The member's own language; null follows the gym's. Reads that don't select it leave it out. */
  language: storedLanguageSchema.nullable().optional(),
  anonymizedAt: instantSchema.nullable(),
  revision: revisionSchema,
  createdAt: instantSchema,
});
/** Normal staff rosters exclude medical notes, including for front-desk staff. */
export const memberSchema = householdMemberSchema.extend({
  emailDeliverable: z.boolean(),
  /**
   * The language the member's lead chose on a public form, which their notices use while they have none saved, also
   * filled while one is saved. Read-only; only the single-member read fills it (null: no such form, it chose none, or the
   * member is erased), other reads leave it out.
   */
  leadLanguage: storedLanguageSchema.nullable().optional(),
  /**
   * What holds announcement emails to the member's address back. Read-only; only the single-member read and the request
   * that clears it fill it, and neither value is ever true for an erased member. Other reads leave it out.
   */
  announcementOptOut: z.strictObject({
    /** This member, or one of their household at the same address, opted out; staff can clear it. */
    household: z.boolean(),
    /** A member of another household at the same address opted out, whom nothing here names; clearing leaves theirs. */
    elsewhere: z.boolean(),
  }).optional(),
});
export const memberMedicalNotesSchema = z.strictObject({
  id: idSchema,
  medicalNotes: nullableTextSchema,
  revision: revisionSchema,
});
/** The most characters a member's staff notes hold (the database checks the same bound). */
export const STAFF_NOTES_MAX_LENGTH = 5000;
/** Staff-only notes on a member: never in the portal, the kiosk, a display, a public page or a household's export. */
export const memberStaffNotesSchema = z.strictObject({
  id: idSchema,
  staffNotes: nullableTextSchema,
  revision: revisionSchema,
});

const memberEditableFieldsSchema = householdMemberSchema.pick({
  firstName: true, lastName: true, email: true, phone: true, photoKey: true,
  dateOfBirth: true, status: true, emergencyContacts: true, emailOptOut: true, leaderboardHidden: true,
}).extend({ dateOfBirth: birthDateSchema.nullable() });
export const createMemberRequestSchema = memberEditableFieldsSchema.partial().extend({
  householdId: idSchema,
  firstName: nameSchema,
  lastName: nameSchema,
});
/**
 * The household is immutable here; moving a member needs an explicit service operation. Staff may turn a member's
 * leaderboard photo off (`leaderboardPhoto: false`); turning it on is refused.
 */
export const updateMemberRequestSchema = memberEditableFieldsSchema.partial().extend({
  leaderboardPhoto: z.boolean().optional(),
  /** The member's own language: a shipped pack, or null to follow the gym's. */
  language: languageSchema.nullable().optional(),
  revision: revisionSchema,
});
export const updateMemberMedicalNotesRequestSchema = z.strictObject({
  medicalNotes: nullableTextSchema,
  revision: revisionSchema,
});
/** Null, empty or blank text clears the notes. */
export const updateMemberStaffNotesRequestSchema = z.strictObject({
  staffNotes: z.string().max(STAFF_NOTES_MAX_LENGTH).nullable(),
  revision: revisionSchema,
});
export const anonymizeMemberRequestSchema = z.strictObject({ revision: revisionSchema });
export const clearAnnouncementOptOutRequestSchema = z.strictObject({ revision: revisionSchema });
export const memberParamsSchema = z.strictObject({ memberId: idSchema });
/**
 * Query flag for check-in pickers: `true` leaves out erased and Cancelled members. Accepts the query strings `true`
 * and `false` or a boolean, so a value already parsed by the route parses again in the service.
 */
export const checkInEligibleQuerySchema = z.union([z.boolean(), z.enum(['true', 'false']).transform(value => value === 'true')]);
export const memberListQuerySchema = paginationSchema.extend({
  search: nameSchema.optional(),
  householdId: idSchema.optional(),
  status: memberStatusSchema.optional(),
  tagId: idSchema.optional(),
  checkInEligible: checkInEligibleQuerySchema.optional(),
});
export const memberResponseSchema = z.strictObject({ data: memberSchema });
export const memberListResponseSchema = listResponseSchema(memberSchema);
export const memberMedicalNotesResponseSchema = z.strictObject({ data: memberMedicalNotesSchema });
export const memberStaffNotesResponseSchema = z.strictObject({ data: memberStaffNotesSchema });

/** Contact details only. Billing settings and the household PIN have separate grants. */
export const householdSchema = z.strictObject({
  id: idSchema,
  name: nameSchema,
  email: z.email().nullable(),
  phone: nullableTextSchema,
  sms: householdSmsSchema,
  address: householdAddressSchema,
  /** Whether a kiosk PIN is set; the PIN and its hash never leave the server. */
  pinSet: z.boolean(),
  revision: revisionSchema,
  createdAt: instantSchema,
});
export const householdBillingSettingsSchema = z.strictObject({
  id: idSchema,
  billingDay: z.int32().min(1).max(31),
  familyDiscountBasisPoints: z.int32().min(0).max(10_000),
  collection: z.enum(['automatic', 'manual']).describe('How the household pays. `automatic`: the billing run charges its saved '
    + 'payment method. `manual`: it pays at the gym, staff record each payment on its invoice, and only a staff charge '
    + 'uses a saved payment method.'),
  revision: revisionSchema,
});
const householdEditableFieldsSchema = householdSchema.pick({
  name: true, email: true, phone: true, address: true,
});
export const createHouseholdRequestSchema = householdEditableFieldsSchema.partial().extend({
  name: nameSchema,
  billingDay: householdBillingSettingsSchema.shape.billingDay.optional(),
  familyDiscountBasisPoints: householdBillingSettingsSchema.shape.familyDiscountBasisPoints.optional(),
  collection: householdBillingSettingsSchema.shape.collection.optional(),
});
export const updateHouseholdRequestSchema = householdEditableFieldsSchema.partial().extend({
  revision: revisionSchema,
});
/** A request without `collection` keeps the household's stored value. */
export const updateHouseholdBillingSettingsRequestSchema = householdBillingSettingsSchema.omit({ id: true }).extend({
  collection: householdBillingSettingsSchema.shape.collection.optional(),
});
/** A PIN is write-only; neither it nor its hash occurs in any response. */
export const setHouseholdPinRequestSchema = z.strictObject({
  pin: z.string().regex(/^[0-9]{4,8}$/).nullable(),
  revision: revisionSchema,
});
export const householdParamsSchema = z.strictObject({ householdId: idSchema });
export const householdListQuerySchema = paginationSchema.extend({ search: nameSchema.optional() });
export const householdResponseSchema = z.strictObject({ data: householdSchema });
/** `sharedPin` says another household in the gym has the same PIN, without naming it; the PIN is saved either way. */
export const setHouseholdPinResponseSchema = z.strictObject({ data: householdSchema, sharedPin: z.boolean() });
/** The end of the kiosk's wrong-PIN lock while it is in force, else null; the wrong-PIN count is never sent. */
export const householdPinLockResponseSchema = z.strictObject({ data: z.strictObject({ lockedUntil: instantSchema.nullable() }) });
export const clearHouseholdPinLockRequestSchema = z.strictObject({ revision: revisionSchema });
export const householdListResponseSchema = listResponseSchema(householdSchema);
export const householdBillingSettingsResponseSchema = z.strictObject({ data: householdBillingSettingsSchema });

export const memberTagSchema = z.strictObject({
  id: idSchema,
  name: nameSchema,
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable(),
  revision: revisionSchema,
  createdAt: instantSchema,
});
export const createMemberTagRequestSchema = memberTagSchema.pick({ name: true, color: true }).partial().extend({
  name: nameSchema,
});
export const updateMemberTagRequestSchema = memberTagSchema.pick({ name: true, color: true }).partial().extend({
  revision: revisionSchema,
});
export const memberTagParamsSchema = z.strictObject({ tagId: idSchema });
export const memberTagLinkSchema = z.strictObject({
  id: idSchema, memberId: idSchema, tagId: idSchema, createdAt: instantSchema,
});
/** Tag links are append-only associations, so they have no editable revision. */
export const addMemberTagRequestSchema = z.strictObject({ tagId: idSchema });
export const memberTagLinkParamsSchema = z.strictObject({ memberId: idSchema, tagId: idSchema });
export const memberTagResponseSchema = z.strictObject({ data: memberTagSchema });
export const memberTagListResponseSchema = listResponseSchema(memberTagSchema);
/** Every tag assigned to one member; members carry a handful, so the list is not paginated. */
export const memberAssignedTagsResponseSchema = z.strictObject({ data: z.array(memberTagSchema) });
/** Revision-guarded deletion of a member, household or member tag. */
export const deleteMemberRecordRequestSchema = z.strictObject({ revision: revisionSchema });
/** The reason (`details.reason`) a member delete is refused with: they have billing records, so Cancel or Erase applies. */
export const memberDeleteBlockedReason = 'billing_records';
export const memberPhotoContentTypeSchema = z.enum(['image/jpeg', 'image/png', 'image/webp']);
/** At most 512 KiB once decoded; the client resizes and re-encodes before uploading. */
export const uploadMemberPhotoRequestSchema = z.strictObject({
  revision: revisionSchema, contentType: memberPhotoContentTypeSchema,
  base64: z.string().min(1).max(699_052).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export const memberTagLinkResponseSchema = z.strictObject({ data: memberTagLinkSchema });

const householdUserFields = {
  id: idSchema, householdId: idSchema, userId: idSchema, createdAt: instantSchema,
};
/** Uniqueness of memberId and household membership are checked by the database/service. */
export const householdUserSchema = z.discriminatedUnion('scope', [
  z.strictObject({ ...householdUserFields, scope: z.literal('payer'), memberId: idSchema.nullable() }),
  z.strictObject({ ...householdUserFields, scope: z.literal('member'), memberId: idSchema }),
]);
export const createHouseholdUserRequestSchema = z.discriminatedUnion('scope', [
  z.strictObject({ userId: idSchema, scope: z.literal('payer'), memberId: idSchema.nullable().optional() }),
  z.strictObject({ userId: idSchema, scope: z.literal('member'), memberId: idSchema }),
]);
export const householdUserParamsSchema = z.strictObject({ householdId: idSchema, householdUserId: idSchema });
/** Whose login a payer login is: an adult member of its household, or null for nobody named. */
export const setHouseholdUserMemberRequestSchema = z.strictObject({ memberId: idSchema.nullable() });
export const householdUserResponseSchema = z.strictObject({ data: householdUserSchema });
export const householdUserListResponseSchema = listResponseSchema(householdUserSchema);

/**
 * API declarations only; paths include /api. Handlers scope IDs to the resolved gym.
 * RevisionConflictError uses the shared conflict (409) convention for every revisioned save.
 * Medical writes require BOTH permissions, checked before reading or changing the record.
 */
export const membersContracts = {
  changeMemberSmsConsent: { method: 'put', path: '/api/members/{memberId}/sms-consent', permission: { kind: 'staff', capability: 'members.manage' },
    params: memberParamsSchema, body: changeSmsConsentRequestSchema, response: memberResponseSchema },
  changeHouseholdSmsConsent: { method: 'put', path: '/api/households/{householdId}/sms-consent', permission: { kind: 'staff', capability: 'households.manage' },
    params: householdParamsSchema, body: changeHouseholdSmsConsentRequestSchema, response: householdResponseSchema },
  listMembers: { method: 'get', path: '/api/members', permission: { kind: 'staff', capability: 'members.read' },
    query: memberListQuerySchema, response: memberListResponseSchema },
  getMember: { method: 'get', path: '/api/members/{memberId}', permission: { kind: 'staff', capability: 'members.read' },
    params: memberParamsSchema, response: memberResponseSchema },
  createMember: { method: 'post', path: '/api/members', permission: { kind: 'staff', capability: 'members.manage' },
    body: createMemberRequestSchema, response: memberResponseSchema },
  updateMember: { method: 'patch', path: '/api/members/{memberId}', permission: { kind: 'staff', capability: 'members.manage' },
    params: memberParamsSchema, body: updateMemberRequestSchema, response: memberResponseSchema },
  /**
   * Clears the announcement opt-out of the member and of everyone in their household at the same address, once the person
   * asked for it; staff can't set one. Another household's stays, as do the email opt-out and an undeliverable mark.
   * Refused with a conflict (reason `member_busy`), with nothing changed, when other work holds one of the members
   * through every try.
   */
  clearAnnouncementOptOut: { method: 'post', path: '/api/members/{memberId}/announcement-opt-out/clear', permission: { kind: 'staff', capability: 'members.manage' },
    params: memberParamsSchema, body: clearAnnouncementOptOutRequestSchema, response: memberResponseSchema },
  anonymizeMember: { method: 'post', path: '/api/members/{memberId}/anonymize', permission: { kind: 'staff', capability: 'members.anonymize' },
    params: memberParamsSchema, body: anonymizeMemberRequestSchema, response: memberResponseSchema },
  /**
   * Deletes a member added by mistake, and their household with its last member. Refused with a conflict (reason
   * `billing_records`) once the member has billing records; Cancel or Erase applies then. Also refused with a conflict
   * (reason `member_busy`), with nothing deleted, when other work holds the member or one of their links through every
   * try; the same request can be sent again.
   */
  deleteMember: { method: 'delete', path: '/api/members/{memberId}', permission: { kind: 'staff', capability: 'members.delete' },
    params: memberParamsSchema, body: deleteMemberRecordRequestSchema, response: z.strictObject({ data: z.null() }) },
  getMedicalNotes: { method: 'get', path: '/api/members/{memberId}/medical-notes', permission: { kind: 'staff', capability: 'medical.read' },
    params: memberParamsSchema, response: memberMedicalNotesResponseSchema },
  updateMedicalNotes: { method: 'patch', path: '/api/members/{memberId}/medical-notes', permission: { kind: 'staff', capability: 'members.manage' },
    additionalPermissions: [{ kind: 'staff', capability: 'medical.read' }],
    params: memberParamsSchema, body: updateMemberMedicalNotesRequestSchema, response: memberMedicalNotesResponseSchema },
  /** Staff-only notes: read with member read access, written with member edit access. */
  getStaffNotes: { method: 'get', path: '/api/members/{memberId}/staff-notes', permission: { kind: 'staff', capability: 'members.read' },
    params: memberParamsSchema, response: memberStaffNotesResponseSchema },
  updateStaffNotes: { method: 'patch', path: '/api/members/{memberId}/staff-notes', permission: { kind: 'staff', capability: 'members.manage' },
    params: memberParamsSchema, body: updateMemberStaffNotesRequestSchema, response: memberStaffNotesResponseSchema },
  listHouseholds: { method: 'get', path: '/api/households', permission: { kind: 'staff', capability: 'households.manage' },
    query: householdListQuerySchema, response: householdListResponseSchema },
  getHousehold: { method: 'get', path: '/api/households/{householdId}', permission: { kind: 'staff', capability: 'households.manage' },
    params: householdParamsSchema, response: householdResponseSchema },
  createHousehold: { method: 'post', path: '/api/households', permission: { kind: 'staff', capability: 'households.manage' },
    body: createHouseholdRequestSchema, response: householdResponseSchema },
  updateHousehold: { method: 'patch', path: '/api/households/{householdId}', permission: { kind: 'staff', capability: 'households.manage' },
    params: householdParamsSchema, body: updateHouseholdRequestSchema, response: householdResponseSchema },
  getHouseholdBilling: { method: 'get', path: '/api/households/{householdId}/billing-settings', permission: { kind: 'staff', capability: 'billing.read' },
    params: householdParamsSchema, response: householdBillingSettingsResponseSchema },
  updateHouseholdBilling: { method: 'patch', path: '/api/households/{householdId}/billing-settings', permission: { kind: 'staff', capability: 'households.manage' },
    params: householdParamsSchema, body: updateHouseholdBillingSettingsRequestSchema, response: householdBillingSettingsResponseSchema },
  setHouseholdPin: { method: 'put', path: '/api/households/{householdId}/pin', permission: { kind: 'staff', capability: 'households.manage' },
    params: householdParamsSchema, body: setHouseholdPinRequestSchema, response: setHouseholdPinResponseSchema },
  getHouseholdPinLock: { method: 'get', path: '/api/households/{householdId}/pin-lock', permission: { kind: 'staff', capability: 'households.manage' },
    params: householdParamsSchema, response: householdPinLockResponseSchema },
  clearHouseholdPinLock: { method: 'post', path: '/api/households/{householdId}/pin-lock/clear', permission: { kind: 'staff', capability: 'households.manage' },
    params: householdParamsSchema, body: clearHouseholdPinLockRequestSchema, response: householdResponseSchema },
  listTags: { method: 'get', path: '/api/member-tags', permission: { kind: 'staff', capability: 'members.read' },
    query: paginationSchema, response: memberTagListResponseSchema },
  createTag: { method: 'post', path: '/api/member-tags', permission: { kind: 'staff', capability: 'tags.manage' },
    body: createMemberTagRequestSchema, response: memberTagResponseSchema },
  updateTag: { method: 'patch', path: '/api/member-tags/{tagId}', permission: { kind: 'staff', capability: 'tags.manage' },
    params: memberTagParamsSchema, body: updateMemberTagRequestSchema, response: memberTagResponseSchema },
  addTag: { method: 'post', path: '/api/members/{memberId}/tags', permission: { kind: 'staff', capability: 'tags.manage' },
    params: memberParamsSchema, body: addMemberTagRequestSchema, response: memberTagLinkResponseSchema },
  removeTag: { method: 'delete', path: '/api/members/{memberId}/tags/{tagId}', permission: { kind: 'staff', capability: 'tags.manage' },
    params: memberTagLinkParamsSchema, response: z.strictObject({ data: z.null() }) },
  /** Only unused households can be deleted; a household with members, invoices, logins or links returns a conflict. */
  deleteHousehold: { method: 'delete', path: '/api/households/{householdId}', permission: { kind: 'staff', capability: 'households.manage' },
    params: householdParamsSchema, body: deleteMemberRecordRequestSchema, response: z.strictObject({ data: z.null() }) },
  /** Deleting a tag removes its assignments. */
  deleteTag: { method: 'delete', path: '/api/member-tags/{tagId}', permission: { kind: 'staff', capability: 'tags.manage' },
    params: memberTagParamsSchema, body: deleteMemberRecordRequestSchema, response: z.strictObject({ data: z.null() }) },
  listMemberTags: { method: 'get', path: '/api/members/{memberId}/tags', permission: { kind: 'staff', capability: 'members.read' },
    params: memberParamsSchema, response: memberAssignedTagsResponseSchema },
  /** The photo itself is read from `GET /api/members/{memberId}/photo`, a binary response outside these JSON contracts. */
  uploadPhoto: { method: 'post', path: '/api/members/{memberId}/photo', permission: { kind: 'staff', capability: 'members.manage' },
    params: memberParamsSchema, body: uploadMemberPhotoRequestSchema, response: memberResponseSchema },
  listHouseholdUsers: { method: 'get', path: '/api/households/{householdId}/users', permission: { kind: 'staff', capability: 'portal_access.manage' },
    params: householdParamsSchema, query: paginationSchema, response: householdUserListResponseSchema },
  createHouseholdUser: { method: 'post', path: '/api/households/{householdId}/users', permission: { kind: 'staff', capability: 'portal_access.manage' },
    params: householdParamsSchema, body: createHouseholdUserRequestSchema, response: householdUserResponseSchema },
  /** Owners and admins only: the member it names is who the login is taken for, by the staff notes and the leaderboard. */
  setHouseholdUserMember: { method: 'put', path: '/api/households/{householdId}/users/{householdUserId}/member', permission: { kind: 'staff', capability: 'portal_access.manage' },
    additionalPermissions: [{ kind: 'staff', capability: 'staff.manage' }],
    params: householdUserParamsSchema, body: setHouseholdUserMemberRequestSchema, response: householdUserResponseSchema },
  revokeHouseholdUser: { method: 'delete', path: '/api/households/{householdId}/users/{householdUserId}', permission: { kind: 'staff', capability: 'portal_access.manage' },
    params: householdUserParamsSchema, response: z.strictObject({ data: z.null() }) },
} as const satisfies Record<string, EndpointContract>;

export type MemberStatus = z.infer<typeof memberStatusSchema>;
export type HouseholdAddress = z.infer<typeof householdAddressSchema>;
export type EmergencyContact = z.infer<typeof emergencyContactSchema>;
export type HouseholdMember = z.infer<typeof householdMemberSchema>;
export type Member = z.infer<typeof memberSchema>;
export type MemberMedicalNotes = z.infer<typeof memberMedicalNotesSchema>;
export type CreateMemberRequest = z.infer<typeof createMemberRequestSchema>;
export type UpdateMemberRequest = z.infer<typeof updateMemberRequestSchema>;
export type UpdateMemberMedicalNotesRequest = z.infer<typeof updateMemberMedicalNotesRequestSchema>;
export type MemberStaffNotes = z.infer<typeof memberStaffNotesSchema>;
export type UpdateMemberStaffNotesRequest = z.infer<typeof updateMemberStaffNotesRequestSchema>;
export type ClearAnnouncementOptOutRequest = z.infer<typeof clearAnnouncementOptOutRequestSchema>;
export type AnonymizeMemberRequest = z.infer<typeof anonymizeMemberRequestSchema>;
export type MemberListQuery = z.infer<typeof memberListQuerySchema>;
export type MemberResponse = z.infer<typeof memberResponseSchema>;
export type MemberListResponse = z.infer<typeof memberListResponseSchema>;
export type Household = z.infer<typeof householdSchema>;
export type HouseholdBillingSettings = z.infer<typeof householdBillingSettingsSchema>;
export type CreateHouseholdRequest = z.infer<typeof createHouseholdRequestSchema>;
export type UpdateHouseholdRequest = z.infer<typeof updateHouseholdRequestSchema>;
export type UpdateHouseholdBillingSettingsRequest = z.infer<typeof updateHouseholdBillingSettingsRequestSchema>;
export type SetHouseholdPinRequest = z.infer<typeof setHouseholdPinRequestSchema>;
export type HouseholdListQuery = z.infer<typeof householdListQuerySchema>;
export type HouseholdResponse = z.infer<typeof householdResponseSchema>;
export type SetHouseholdPinResponse = z.infer<typeof setHouseholdPinResponseSchema>;
export type HouseholdPinLockResponse = z.infer<typeof householdPinLockResponseSchema>;
export type ClearHouseholdPinLockRequest = z.infer<typeof clearHouseholdPinLockRequestSchema>;
export type HouseholdListResponse = z.infer<typeof householdListResponseSchema>;
export type MemberTag = z.infer<typeof memberTagSchema>;
export type CreateMemberTagRequest = z.infer<typeof createMemberTagRequestSchema>;
export type UpdateMemberTagRequest = z.infer<typeof updateMemberTagRequestSchema>;
export type MemberTagLink = z.infer<typeof memberTagLinkSchema>;
export type AddMemberTagRequest = z.infer<typeof addMemberTagRequestSchema>;
export type DeleteMemberRecordRequest = z.infer<typeof deleteMemberRecordRequestSchema>;
export type UploadMemberPhotoRequest = z.infer<typeof uploadMemberPhotoRequestSchema>;
export type HouseholdUser = z.infer<typeof householdUserSchema>;
export type CreateHouseholdUserRequest = z.infer<typeof createHouseholdUserRequestSchema>;
