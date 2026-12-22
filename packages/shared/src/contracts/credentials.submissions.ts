// SPDX-License-Identifier: AGPL-3.0-only
// Holders send in their own credentials (members and payers from the portal, staff from their account page) and staff
// approve or reject each one.
import { z } from 'zod';
import { dateSchema, idSchema, instantSchema, revisionSchema } from './common.js';
import { credentialDateSchema, credentialHolderSchema, credentialRecordResponseSchema, credentialRecordSchema,
  credentialRecordStatusSchema, credentialStateSchema, credentialTypeResponseSchema, ownCredentialNote } from './credentials.js';
import { credentialProofMaxBytes } from './credentials.proofs.js';
import type { EndpointContract } from './definition.js';
import { portalAnswerSchema } from './portal.js';

const codePoints = (max: number) => (value: string) => [...value].length <= max;
/** A form field, trimmed; blank means none. */
const formText = (max: number) => z.string().trim().refine(codePoints(max), 'Too long').transform(value => value || null);
const formDate = z.string().trim().transform(value => value || null).pipe(credentialDateSchema.nullable());
const datesInOrder = (value: { issuedOn?: string | null | undefined; expiresOn?: string | null | undefined }) =>
  !value.issuedOn || !value.expiresOn || value.issuedOn <= value.expiresOn;
const textFields = { typeId: idSchema, number: formText(100).optional(), issuedOn: formDate.optional(), expiresOn: formDate.optional() };
/** The same fields as the route's validator already parsed them, where a blank field is now null. */
const parsedFields = { typeId: idSchema, number: formText(100).nullish(), issuedOn: formDate.nullish(), expiresOn: formDate.nullish() };
/** The photo or PDF of the card or certificate: required when the type takes one, refused when it doesn't. */
const file = z.file().min(1).max(credentialProofMaxBytes).meta({ type: 'string', format: 'binary' }).optional();
const ordered = { message: 'Issued after it expires', path: ['expiresOn'] };
/** A staff user's own submission, sent as multipart form fields; the service reads the fields apart from the file. */
export const submitOwnCredentialRequestSchema = z.strictObject({ ...textFields, file }).refine(datesInOrder, ordered);
export const ownCredentialSubmissionFieldsSchema = z.strictObject(parsedFields).refine(datesInOrder, ordered);
/** A portal submission names the household member it is for. */
export const submitPortalCredentialRequestSchema = z.strictObject({ memberId: idSchema, ...textFields, file }).refine(datesInOrder, ordered);
export const portalCredentialSubmissionFieldsSchema = z.strictObject({ memberId: idSchema, ...parsedFields }).refine(datesInOrder, ordered);

/** A type as its holder reads it: its name and what a submission needs, none of the gym's rules. */
export const ownCredentialTypeSchema = z.strictObject({
  id: idSchema, name: z.string(), restricted: z.boolean(), hasNumber: z.boolean(), expires: z.boolean(),
  validityMonths: z.int().nullable(), allowsProof: z.boolean(), allowsSelfSubmission: z.boolean(), archived: z.boolean(),
});
/**
 * A record as its holder reads it: never the provider, the reference or who checked it, and never the file itself. A
 * restricted record shows its status and dates only.
 */
export const ownCredentialRecordSchema = z.strictObject({
  id: idSchema, typeId: idSchema, number: z.string().nullable(), issuedOn: dateSchema.nullable(), expiresOn: dateSchema.nullable(),
  status: credentialRecordStatusSchema, state: credentialStateSchema.exclude(['missing']).nullable(), hasProof: z.boolean(),
  rejectionReason: z.string().nullable(), verifiedAt: instantSchema.nullable(), createdAt: instantSchema,
});
/** One type on the holder: its standing, the record deciding it, every record newest first, whether one is waiting, and whether one may be sent now. */
export const ownCredentialSchema = z.strictObject({
  type: ownCredentialTypeSchema, state: credentialStateSchema,
  /** The record deciding the standing; none when the holder has no record, or when the standing is pending on a submission waiting on a linked staff profile. */
  record: ownCredentialRecordSchema.nullable(),
  history: z.array(ownCredentialRecordSchema),
  /** Whether a submission of this type is waiting for review, including on a linked staff profile whose record stays staff-side. */
  waiting: z.boolean(),
  /**
   * Whether a staff profile linked to the holder holds this type today (a yes only: the staff record stays staff-side).
   * The hold outranks a member record that isn't held, or that is expiring while the hold isn't, and shows as expiring
   * while every record on the profile is; a send is blocked only while the hold is outside the expiring window.
   */
  heldOnProfile: z.boolean(),
  /** The type takes submissions, this login decides for the holder, and no earlier submission is waiting for review and none held on a linked staff profile outside the expiring window. */
  canSubmit: z.boolean(),
});
export const portalCredentialMemberSchema = z.strictObject({
  id: idSchema, name: z.string(),
  /** Whether this login sends credentials for the member: an adult for themselves, the payer for a child. */
  manageable: z.boolean(),
  credentials: z.array(ownCredentialSchema),
});
export const portalCredentialsResponseSchema = portalAnswerSchema(z.strictObject({ data: z.strictObject({
  today: dateSchema, members: z.array(portalCredentialMemberSchema),
}) }));
export const portalCredentialSubmissionResponseSchema = portalAnswerSchema(z.strictObject({ data: ownCredentialRecordSchema }));
/** The signed-in staff user's own credentials; `holder` is null without a staff profile. */
export const ownCredentialsResponseSchema = z.strictObject({ data: z.strictObject({
  today: dateSchema,
  holder: z.strictObject({ staffProfileId: idSchema, memberId: idSchema.nullable(), name: z.string() }).nullable(),
  credentials: z.array(ownCredentialSchema),
}) });
export const ownCredentialSubmissionResponseSchema = z.strictObject({ data: ownCredentialRecordSchema });

/** One submission waiting for review, with its type's name and its holder. */
export const credentialSubmissionSchema = z.strictObject({
  record: credentialRecordSchema, typeName: z.string(), holder: credentialHolderSchema,
});
export const credentialSubmissionListResponseSchema = z.strictObject({
  data: z.array(credentialSubmissionSchema),
  /** More are waiting than the list shows (it shows the oldest 200). */
  more: z.boolean(),
});
export const approveCredentialSubmissionRequestSchema = z.strictObject({ revision: revisionSchema });
export const rejectCredentialSubmissionRequestSchema = z.strictObject({
  revision: revisionSchema,
  reason: z.string().trim().min(1, 'A reason is required').refine(codePoints(500), 'Reason is too long'),
});
/** Whether a type takes submissions from its holders. A restricted type never does. */
export const updateCredentialTypeSubmissionsRequestSchema = z.strictObject({ revision: revisionSchema, allowsSelfSubmission: z.boolean() });

const submissionNote = 'A type that takes no submissions, or is restricted, is refused (reason `no_submission`); a file is '
  + 'required when the type takes one (`proof_required`) and refused when it doesn\'t (`no_proof`); one submission of a type '
  + 'waits at a time (`conflict`, reason `pending`).';
const reviewParams = z.strictObject({ recordId: idSchema });
export const credentialSubmissionContracts = {
  ownCredentials: { method: 'get', path: '/api/credentials/own', permission: { kind: 'staff', capability: 'credentials.read' },
    description: 'The signed-in staff user\'s own credentials; a restricted one shows its status and dates only.',
    response: ownCredentialsResponseSchema },
  submitOwn: { method: 'post', path: '/api/credentials/own/submissions', permission: { kind: 'staff', capability: 'credentials.read' },
    description: `Sends one of the user's own credentials for review; it waits as \`pending\`. ${submissionNote}`,
    contentType: 'multipart/form-data', body: submitOwnCredentialRequestSchema, response: ownCredentialSubmissionResponseSchema },
  submissions: { method: 'get', path: '/api/credentials/submissions', permission: { kind: 'staff', capability: 'credentials.read' },
    description: 'Submissions waiting for review, oldest first.', response: credentialSubmissionListResponseSchema },
  approve: { method: 'post', path: '/api/credentials/submissions/{recordId}/approve', permission: { kind: 'staff', capability: 'credentials.manage' },
    description: 'The submission becomes current, checked by the user now; the type\'s proof retention applies and the holder is emailed. '
      + `Approving one ${ownCredentialNote}`,
    params: reviewParams, body: approveCredentialSubmissionRequestSchema, response: credentialRecordResponseSchema },
  reject: { method: 'post', path: '/api/credentials/submissions/{recordId}/reject', permission: { kind: 'staff', capability: 'credentials.manage' },
    description: 'The submission is rejected with the reason, which the holder is emailed; its file is deleted.',
    params: reviewParams, body: rejectCredentialSubmissionRequestSchema, response: credentialRecordResponseSchema },
  updateTypeSubmissions: { method: 'put', path: '/api/credentials/types/{typeId}/submissions', permission: { kind: 'staff', capability: 'settings.manage' },
    description: 'Refused for a restricted type (reason `restricted`).', params: z.strictObject({ typeId: idSchema }),
    body: updateCredentialTypeSubmissionsRequestSchema, response: credentialTypeResponseSchema },
} as const satisfies Record<string, EndpointContract>;
export const portalCredentialContracts = {
  credentials: { method: 'get', path: '/api/portal/credentials', permission: { kind: 'member', capability: 'credentials.self' },
    description: 'Each household member the login reads, with their credentials, states and history.',
    response: portalCredentialsResponseSchema },
  submit: { method: 'post', path: '/api/portal/credentials/submissions', permission: { kind: 'member', capability: 'credentials.self' },
    description: `An adult sends their own credential, a payer one of a child's; it waits as \`pending\`. ${submissionNote}`,
    contentType: 'multipart/form-data', body: submitPortalCredentialRequestSchema, response: portalCredentialSubmissionResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type OwnCredentialType = z.infer<typeof ownCredentialTypeSchema>;
export type OwnCredentialRecord = z.infer<typeof ownCredentialRecordSchema>;
export type OwnCredential = z.infer<typeof ownCredentialSchema>;
export type PortalCredentialMember = z.infer<typeof portalCredentialMemberSchema>;
export type OwnCredentials = z.infer<typeof ownCredentialsResponseSchema>['data'];
export type CredentialSubmission = z.infer<typeof credentialSubmissionSchema>;
export type RejectCredentialSubmissionRequest = z.input<typeof rejectCredentialSubmissionRequestSchema>;
export type UpdateCredentialTypeSubmissionsRequest = z.input<typeof updateCredentialTypeSubmissionsRequestSchema>;
