// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from './definition.js';
import { idSchema, instantSchema, revisionSchema } from './common.js';
import { portalAnswerSchema, portalMemberParamsSchema, portalMemberResponseSchema } from './portal.js';
import type { RoutePermission } from '../permissions.js';

const manage = { kind: 'staff', capability: 'displays.manage' } as const satisfies RoutePermission;

/** The display link's token: 256 random bits as base64url. */
export const displayLinkTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/**
 * The pages a display link opens, under the gym's own host. `{token}` is the link's token; a removed or replaced
 * token, another gym's, or a malformed one is not found.
 */
export const displayPagePaths = {
  hub: '/display/{token}',
  leaderboard: '/display/{token}/leaderboard',
  /** A member's photo on the leaderboard, by an opaque reference that names no member, file or storage key. */
  leaderboardPhoto: '/display/{token}/leaderboard/photos/{photo}',
  document: '/display/{token}/documents/{id}',
  documentFile: '/display/{token}/documents/{id}/file',
  timer: '/display/{token}/timers/{key}',
} as const;
/** The path of a display page for a token, with the item's ID, timer key or photo reference where the page names one. */
export function displayPagePath(token: string, page: keyof typeof displayPagePaths = 'hub', item?: string): string {
  return displayPagePaths[page].replace('{token}', encodeURIComponent(token))
    .replace(/\{(?:id|key|photo)\}/, encodeURIComponent(item ?? ''));
}
/** A leaderboard photo's reference in its path: opaque base64url, never a member ID or storage key. */
export const leaderboardPhotoReferenceSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);

/**
 * The gym's display settings: its link (null while off) and the leaderboard's switches. They share one revision, 0
 * while the gym has never saved any.
 */
export const displayRevisionSchema = z.int32().min(0);
export const displayLinkSchema = z.strictObject({ token: displayLinkTokenSchema, createdAt: instantSchema });
export const displayLinkStateSchema = z.strictObject({ link: displayLinkSchema.nullable(), revision: displayRevisionSchema });
export const displayLinkResponseSchema = z.strictObject({ data: displayLinkStateSchema });
export const changeDisplayLinkRequestSchema = z.strictObject({ revision: displayRevisionSchema });
/**
 * Creating a link while one exists replaces it (Regenerate): every URL of the old token is not found from then on.
 * `changeTimerAddresses` also gives every round timer a new public key; left out, no timer changes.
 */
export const createDisplayLinkRequestSchema = changeDisplayLinkRequestSchema.extend({ changeTimerAddresses: z.boolean().optional() });

/**
 * The leaderboard's board styles. `list` is the ranked list; `podium` puts the top three on steps; `pips` draws a dot
 * per check-in; `week_grid` a cell per day; `race` bars that grow through the week; `pulse` the gym's check-ins per
 * day, naming no one.
 */
export const leaderboardStyles = ['list', 'podium', 'pips', 'week_grid', 'race', 'pulse'] as const;
export const leaderboardStyleSchema = z.enum(leaderboardStyles);
/** The style of a gym that hasn't picked one. */
export const defaultLeaderboardStyle = 'podium' satisfies z.infer<typeof leaderboardStyleSchema>;
/**
 * The leaderboard is off until a manager turns it on; members under 18 are left out unless `includeMinors`. It draws
 * in the gym's `style`, and shows member photos while `showPhotos` is on (both their defaults until a manager saves).
 */
export const leaderboardSettingsSchema = z.strictObject({ enabled: z.boolean(), includeMinors: z.boolean(), style: leaderboardStyleSchema,
  showPhotos: z.boolean(), revision: displayRevisionSchema });
/**
 * `undatedMembers` counts the members left out while `includeMinors` is off only because they have no birth date: the
 * board could otherwise list them. It is read with the settings and never saved.
 */
export const leaderboardSettingsStateSchema = leaderboardSettingsSchema.extend({ undatedMembers: z.int32().min(0) });
export const leaderboardSettingsResponseSchema = z.strictObject({ data: leaderboardSettingsStateSchema });
/** A save that leaves out `style` or `showPhotos` keeps what is stored. */
export const updateLeaderboardSettingsRequestSchema = leaderboardSettingsSchema.partial({ style: true, showPhotos: true });

/** A gym keeps at most this many display documents. */
export const displayDocumentLimit = 50;
export const displayDocumentKindSchema = z.enum(['text', 'pdf', 'image']);
export const displayDocumentContentTypeSchema = z.enum(['application/pdf', 'image/png', 'image/jpeg']);
const titleSchema = z.string().trim().min(1).max(200);
/** Plain text, shown with its paragraphs; never markup. */
const textBodySchema = z.string().max(10_000).refine((value) => value.trim().length > 0, 'Write some text');
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/);
/** A file this gym uploaded for a display document (PDF: 10 MiB and 20 pages at most; PNG or JPEG image). */
export const displayDocumentFileSchema = z.strictObject({
  key: z.string().min(1).max(500), hash: digestSchema, contentType: displayDocumentContentTypeSchema,
  bytes: z.int().min(1).max(10 * 1024 * 1024), pages: z.int().min(1).max(20).nullable(),
});
export const displayDocumentFileResponseSchema = z.strictObject({ data: displayDocumentFileSchema });
export const displayDocumentSchema = z.strictObject({
  id: idSchema, title: z.string().min(1), kind: displayDocumentKindSchema, body: z.string(),
  file: displayDocumentFileSchema.omit({ key: true, hash: true }).nullable(),
  position: z.int().min(0), revision: revisionSchema, createdAt: instantSchema,
});
export const displayDocumentResponseSchema = z.strictObject({ data: displayDocumentSchema });
export const displayDocumentListResponseSchema = z.strictObject({ data: z.array(displayDocumentSchema).max(displayDocumentLimit) });
/** Text carries its body; a PDF or image names the file uploaded for it, which the server checks again. */
const documentContent = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), title: titleSchema, body: textBodySchema }),
  z.strictObject({ kind: z.literal('pdf'), title: titleSchema, file: z.strictObject({ key: z.string().min(1).max(500), hash: digestSchema }) }),
  z.strictObject({ kind: z.literal('image'), title: titleSchema, file: z.strictObject({ key: z.string().min(1).max(500), hash: digestSchema }) }),
]);
export const createDisplayDocumentRequestSchema = documentContent;
/** A file document left without `file` keeps its file. */
export const updateDisplayDocumentRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), title: titleSchema, body: textBodySchema, revision: revisionSchema }),
  z.strictObject({ kind: z.literal('pdf'), title: titleSchema, file: z.strictObject({ key: z.string().min(1).max(500), hash: digestSchema }).optional(), revision: revisionSchema }),
  z.strictObject({ kind: z.literal('image'), title: titleSchema, file: z.strictObject({ key: z.string().min(1).max(500), hash: digestSchema }).optional(), revision: revisionSchema }),
]);
export const deleteDisplayDocumentRequestSchema = z.strictObject({ revision: revisionSchema });
/** Every document's ID once, in the order the display shows them. */
export const reorderDisplayDocumentsRequestSchema = z.strictObject({
  ids: z.array(idSchema).max(displayDocumentLimit).refine((ids) => new Set(ids).size === ids.length, 'Name each document once'),
});
export const displayDocumentParamsSchema = z.strictObject({ id: idSchema });
export const deleteDisplayDocumentResponseSchema = z.strictObject({ data: z.strictObject({ id: idSchema }) });

/** The leaderboard hide switch: each adult sets their own, and the payer sets it for the household's children. */
export const changeLeaderboardHiddenRequestSchema = z.strictObject({ hidden: z.boolean(), revision: revisionSchema });
/** Whether a member's photo shows on the leaderboard: off until the member, or the payer for a member they manage, turns it on. */
export const changeLeaderboardPhotoRequestSchema = z.strictObject({ showPhoto: z.boolean(), revision: revisionSchema });

/** Settings → Gym displays: the link, the leaderboard settings and the documents, under `displays.manage`. */
export const displayContracts = {
  link: { method: 'get', path: '/api/displays/link', permission: manage, response: displayLinkResponseSchema },
  createLink: { method: 'post', path: '/api/displays/link', permission: manage, body: createDisplayLinkRequestSchema, response: displayLinkResponseSchema },
  removeLink: { method: 'delete', path: '/api/displays/link', permission: manage, body: changeDisplayLinkRequestSchema, response: displayLinkResponseSchema },
  leaderboardSettings: { method: 'get', path: '/api/displays/leaderboard', permission: manage, response: leaderboardSettingsResponseSchema },
  updateLeaderboardSettings: { method: 'put', path: '/api/displays/leaderboard', permission: manage, body: updateLeaderboardSettingsRequestSchema, response: leaderboardSettingsResponseSchema },
  documents: { method: 'get', path: '/api/displays/documents', permission: manage, response: displayDocumentListResponseSchema },
  /** Multipart upload of one PDF or image (`file`); the answer names it for creating or updating a document. */
  uploadDocumentFile: { method: 'post', path: '/api/displays/document-files', permission: manage, contentType: 'multipart/form-data', response: displayDocumentFileResponseSchema },
  createDocument: { method: 'post', path: '/api/displays/documents', permission: manage, body: createDisplayDocumentRequestSchema, response: displayDocumentResponseSchema, successStatus: 201 },
  updateDocument: { method: 'put', path: '/api/displays/documents/{id}', permission: manage, params: displayDocumentParamsSchema, body: updateDisplayDocumentRequestSchema, response: displayDocumentResponseSchema },
  deleteDocument: { method: 'delete', path: '/api/displays/documents/{id}', permission: manage, params: displayDocumentParamsSchema, body: deleteDisplayDocumentRequestSchema, response: deleteDisplayDocumentResponseSchema },
  reorderDocuments: { method: 'put', path: '/api/displays/document-order', permission: manage, body: reorderDisplayDocumentsRequestSchema, response: displayDocumentListResponseSchema },
} as const satisfies Record<string, EndpointContract>;

/**
 * The portal's leaderboard switches, on the pattern of the SMS consent switch: hide from the board, and show the
 * member's photo on it. An ID outside the login's grant is not found.
 */
export const portalLeaderboardContracts = {
  changeMemberHidden: { method: 'put', path: '/api/portal/members/{memberId}/leaderboard', permission: { kind: 'member', capability: 'leaderboard.self' },
    params: portalMemberParamsSchema, body: changeLeaderboardHiddenRequestSchema, response: portalAnswerSchema(portalMemberResponseSchema) },
  changeMemberPhoto: { method: 'put', path: '/api/portal/members/{memberId}/leaderboard-photo', permission: { kind: 'member', capability: 'leaderboard.self' },
    params: portalMemberParamsSchema, body: changeLeaderboardPhotoRequestSchema, response: portalAnswerSchema(portalMemberResponseSchema) },
} as const satisfies Record<string, EndpointContract>;

export type DisplayLink = z.infer<typeof displayLinkSchema>;
export type DisplayLinkState = z.infer<typeof displayLinkStateSchema>;
export type DisplayLinkResponse = z.infer<typeof displayLinkResponseSchema>;
export type ChangeDisplayLinkRequest = z.infer<typeof changeDisplayLinkRequestSchema>;
export type CreateDisplayLinkRequest = z.infer<typeof createDisplayLinkRequestSchema>;
export type LeaderboardStyle = z.infer<typeof leaderboardStyleSchema>;
export type LeaderboardSettings = z.infer<typeof leaderboardSettingsSchema>;
export type LeaderboardSettingsState = z.infer<typeof leaderboardSettingsStateSchema>;
export type UpdateLeaderboardSettingsRequest = z.infer<typeof updateLeaderboardSettingsRequestSchema>;
export type DisplayDocumentKind = z.infer<typeof displayDocumentKindSchema>;
export type DisplayDocumentFile = z.infer<typeof displayDocumentFileSchema>;
export type DisplayDocument = z.infer<typeof displayDocumentSchema>;
export type CreateDisplayDocumentRequest = z.infer<typeof createDisplayDocumentRequestSchema>;
export type UpdateDisplayDocumentRequest = z.infer<typeof updateDisplayDocumentRequestSchema>;
export type ReorderDisplayDocumentsRequest = z.infer<typeof reorderDisplayDocumentsRequestSchema>;
export type ChangeLeaderboardHiddenRequest = z.infer<typeof changeLeaderboardHiddenRequestSchema>;
export type ChangeLeaderboardPhotoRequest = z.infer<typeof changeLeaderboardPhotoRequestSchema>;
