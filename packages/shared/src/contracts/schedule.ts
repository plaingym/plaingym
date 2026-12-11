// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from './definition.js';
import { classSessionStatusSchema } from './states.js';
import { idSchema, instantSchema, listResponseSchema, paginationSchema, revisionSchema } from './common.js';
import type { RoutePermission } from '../permissions.js';
import { credentialOverrideReasonSchema } from './credentials.requirements.js';

/**
 * A staff override of a coaching requirement. Setting a coach who doesn't hold a credential the class requires current
 * on its day is refused (`conflict`, reason `credential_requirement`) unless a reason is given; an override is audited
 * with it. A coach whose credential lapses later stays the class's coach.
 */
const coachOverride = { overrideReason: credentialOverrideReasonSchema.optional() };

const readSchedule = { kind: 'staff', capability: 'bookings.manage' } as const satisfies RoutePermission;
const manageSchedule = { kind: 'staff', capability: 'schedule.manage' } as const satisfies RoutePermission;
const manageNotes = { kind: 'staff', capability: 'class_notes.manage' } as const satisfies RoutePermission;
const nameSchema = z.string().trim().min(1);
const relatedIdsSchema = z.array(idSchema).refine((ids) => new Set(ids).size === ids.length, 'IDs must be unique');
export const scheduleIdParamsSchema = z.strictObject({ id: idSchema });
export const scheduleRevisionRequestSchema = z.strictObject({ revision: revisionSchema });
/** A cancellation notice goes by email, text, or both. */
export const cancellationNoticeChannelSchema = z.enum(['email', 'sms']);
export const cancellationNoticeChannelsSchema = z.array(cancellationNoticeChannelSchema).min(1).max(2)
  .refine((channels) => new Set(channels).size === channels.length, 'Channels must be unique');
export const cancelSessionRequestSchema = z.strictObject({
  revision: revisionSchema,
  notify: z.boolean().optional(),
  channels: cancellationNoticeChannelsSchema.optional().describe(
    'Choose each channel at most once. Requires notify to be true. Omitting channels with notify set to true sends both email and SMS.',
  ),
  note: z.string().max(1_000).optional(),
});
/** Restoring a cancelled session brings back the bookings its cancellation cancelled; a notice has no note. */
export const restoreSessionRequestSchema = z.strictObject({
  revision: revisionSchema,
  notify: z.boolean().optional(),
  channels: cancellationNoticeChannelsSchema.optional().describe(
    'Choose each channel at most once. Requires notify to be true. Omitting channels with notify set to true sends both email and SMS.',
  ),
});
export { classSessionStatusSchema } from './states.js';
/**
 * Sunday is 0. Local wall time is interpreted in the gym timezone during materialization.
 * A class may name no program (such as open training): its visits then count toward no program's promotion criteria.
 */
export const classTemplateFieldsSchema = z.strictObject({
  name: nameSchema,
  weekday: z.int32().min(0).max(6),
  localStartTime: z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/),
  durationMinutes: z.int32().positive(),
  coachId: idSchema.nullable(),
  capacity: z.int32().positive().nullable(),
  notes: z.string().nullable(),
  programIds: relatedIdsSchema,
  tagIds: relatedIdsSchema,
});
export const createClassTagRequestSchema = z.strictObject({ name: nameSchema });
export const updateClassTagRequestSchema = createClassTagRequestSchema.extend({ revision: revisionSchema });
export const classTagSchema = z.strictObject({
  id: idSchema, name: nameSchema, createdAt: instantSchema, revision: revisionSchema,
});
export const classTagResponseSchema = z.strictObject({ data: classTagSchema });
export const classTagListResponseSchema = listResponseSchema(classTagSchema);
export const classTagListQuerySchema = paginationSchema.extend({ search: z.string().trim().min(1).optional() });
/**
 * A create names one or more weekdays (each at most once) and makes one template per day with the same name, time,
 * duration and mappings.
 */
export const createClassTemplateRequestSchema = classTemplateFieldsSchema.omit({ weekday: true }).extend({
  ...coachOverride,
  weekdays:z.array(classTemplateFieldsSchema.shape.weekday).min(1).refine((days) => new Set(days).size === days.length, 'Choose each weekday at most once'),
});
/** Full replacement keeps weekday, local time, duration and mappings in one revision-guarded save. */
export const updateClassTemplateRequestSchema = classTemplateFieldsSchema.extend({ revision: revisionSchema, ...coachOverride });
export const classTemplateSchema = classTemplateFieldsSchema.extend({
  id: idSchema, createdAt: instantSchema, revision: revisionSchema,
});
export const classTemplateResponseSchema = z.strictObject({ data: classTemplateSchema });
/** Every template a create made, in the order of the requested weekdays. */
export const createClassTemplateResponseSchema = z.strictObject({ data: z.array(classTemplateSchema).min(1) });
export const classTemplateListResponseSchema = listResponseSchema(classTemplateSchema);
export const classTemplateListQuerySchema = paginationSchema.extend({
  coachId: idSchema.optional(), programId: idSchema.optional(), tagId: idSchema.optional(),
});
const sessionFieldsSchema = z.strictObject({
  name: nameSchema,
  startsAt: instantSchema,
  endsAt: instantSchema,
  coachId: idSchema.nullable(),
  capacity: z.int32().positive().nullable(),
  notes: z.string().nullable(),
  programIds: relatedIdsSchema,
  tagIds: relatedIdsSchema,
});
const orderedTimes = (value: { startsAt: string; endsAt: string }) => Date.parse(value.endsAt) > Date.parse(value.startsAt);
export const createClassSessionRequestSchema = sessionFieldsSchema.extend(coachOverride).refine(orderedTimes, {
  path: ['endsAt'], message: 'Session must end after it starts',
});
export const updateClassSessionRequestSchema = sessionFieldsSchema.extend({ revision: revisionSchema, ...coachOverride }).refine(orderedTimes, {
  path: ['endsAt'], message: 'Session must end after it starts',
});
/** A session's open cover request: its requesting coach (a staff profile) and their note. */
export const classCoverRequestSchema = z.strictObject({
  id: idSchema, requestedBy: z.strictObject({ id: idSchema, name: z.string() }), note: z.string().nullable(), createdAt: instantSchema,
});
export const classSessionSchema = sessionFieldsSchema.extend({
  id: idSchema, templateId: idSchema.nullable(), status: classSessionStatusSchema,
  cancelBefore: instantSchema,
  /** The session's open cover request, or null; derived by the server for responses. */
  coverRequest: classCoverRequestSchema.nullable().optional(),
  createdAt: instantSchema, revision: revisionSchema,
}).refine(orderedTimes, { path: ['endsAt'], message: 'Session must end after it starts' });
export const classSessionResponseSchema = z.strictObject({ data: classSessionSchema });
export const restoreSessionResponseSchema = z.strictObject({ data: classSessionSchema, restoredBookings: z.int().nonnegative().optional() });
export const classSessionListResponseSchema = listResponseSchema(classSessionSchema);
/** Filter interval is [from, until); compare instants, including explicit DST offsets. */
export const classSessionListQuerySchema = paginationSchema.extend({
  from: instantSchema, until: instantSchema,
  coachId: idSchema.optional(), programId: idSchema.optional(), tagId: idSchema.optional(),
  status: classSessionStatusSchema.optional(),
}).refine((value) => Date.parse(value.until) > Date.parse(value.from), {
  path: ['until'], message: 'Range must end after it starts',
});
export const swapSessionCoachRequestSchema = z.strictObject({ coachId: idSchema.nullable(), revision: revisionSchema, ...coachOverride });
export const updateSessionNotesRequestSchema = z.strictObject({ notes: z.string().nullable(), revision: revisionSchema });
/** Capacity changes use the same session lock as booking, cancellation and waitlist promotion. */
export const updateSessionCapacityRequestSchema = z.strictObject({ capacity: z.int32().positive().nullable(), revision: revisionSchema });
/** Asking for cover takes an optional note for the coaches who could take the class. */
export const requestCoverRequestSchema = z.strictObject({ note: z.string().max(500).optional() });
/** Withdrawing or taking a cover request names the request; the session's revision is read under its lock. */
export const coverRequestActionSchema = z.strictObject({ requestId: idSchema });
/** Taking cover names the request, with an override reason when the class requires a credential the caller lacks. */
export const coverSessionRequestSchema = coverRequestActionSchema.extend(coachOverride);
const removedResponseSchema = z.strictObject({ data: z.strictObject({ id: idSchema }) });

/** Contract metadata only. Stale revisions use the shared conflict error (409). */
export const scheduleContracts = {
  listTags: { method: 'get', path: '/api/schedule/tags', permission: readSchedule, query: classTagListQuerySchema, response: classTagListResponseSchema },
  createTag: { method: 'post', path: '/api/schedule/tags', permission: manageSchedule, body: createClassTagRequestSchema, response: classTagResponseSchema },
  updateTag: { method: 'put', path: '/api/schedule/tags/{id}', permission: manageSchedule, params: scheduleIdParamsSchema, body: updateClassTagRequestSchema, response: classTagResponseSchema },
  deleteTag: { method: 'delete', path: '/api/schedule/tags/{id}', permission: manageSchedule, params: scheduleIdParamsSchema, body: scheduleRevisionRequestSchema, response: removedResponseSchema },
  listTemplates: { method: 'get', path: '/api/schedule/templates', permission: readSchedule, query: classTemplateListQuerySchema, response: classTemplateListResponseSchema },
  getTemplate: { method: 'get', path: '/api/schedule/templates/{id}', permission: readSchedule, params: scheduleIdParamsSchema, response: classTemplateResponseSchema },
  createTemplate: { method: 'post', path: '/api/schedule/templates', permission: manageSchedule, body: createClassTemplateRequestSchema, response: createClassTemplateResponseSchema },
  updateTemplate: { method: 'put', path: '/api/schedule/templates/{id}', permission: manageSchedule, params: scheduleIdParamsSchema, body: updateClassTemplateRequestSchema, response: classTemplateResponseSchema },
  deleteTemplate: { method: 'delete', path: '/api/schedule/templates/{id}', permission: manageSchedule, params: scheduleIdParamsSchema, body: scheduleRevisionRequestSchema, response: removedResponseSchema },
  listSessions: { method: 'get', path: '/api/schedule/sessions', permission: readSchedule, query: classSessionListQuerySchema, response: classSessionListResponseSchema },
  getSession: { method: 'get', path: '/api/schedule/sessions/{id}', permission: readSchedule, params: scheduleIdParamsSchema, response: classSessionResponseSchema },
  createSession: { method: 'post', path: '/api/schedule/sessions', permission: manageSchedule, body: createClassSessionRequestSchema, response: classSessionResponseSchema },
  updateSession: { method: 'put', path: '/api/schedule/sessions/{id}', permission: manageSchedule, params: scheduleIdParamsSchema, body: updateClassSessionRequestSchema, response: classSessionResponseSchema },
  cancelSession: { method: 'post', path: '/api/schedule/sessions/{id}/cancel', permission: manageSchedule, params: scheduleIdParamsSchema, body: cancelSessionRequestSchema, response: classSessionResponseSchema },
  restoreSession: { method: 'post', path: '/api/schedule/sessions/{id}/restore', permission: manageSchedule, params: scheduleIdParamsSchema, body: restoreSessionRequestSchema, response: restoreSessionResponseSchema },
  swapCoach: { method: 'post', path: '/api/schedule/sessions/{id}/coach', permission: manageSchedule, params: scheduleIdParamsSchema, body: swapSessionCoachRequestSchema, response: classSessionResponseSchema },
  requestCover: { method: 'post', path: '/api/schedule/sessions/{id}/cover-request', permission: manageSchedule, params: scheduleIdParamsSchema, body: requestCoverRequestSchema, response: classSessionResponseSchema },
  withdrawCover: { method: 'post', path: '/api/schedule/sessions/{id}/cover-request/withdraw', permission: manageSchedule, params: scheduleIdParamsSchema, body: coverRequestActionSchema, response: classSessionResponseSchema },
  coverSession: { method: 'post', path: '/api/schedule/sessions/{id}/cover', permission: manageSchedule, params: scheduleIdParamsSchema, body: coverSessionRequestSchema, response: classSessionResponseSchema },
  updateNotes: { method: 'patch', path: '/api/schedule/sessions/{id}/notes', permission: manageNotes, params: scheduleIdParamsSchema, body: updateSessionNotesRequestSchema, response: classSessionResponseSchema },
  updateCapacity: { method: 'patch', path: '/api/schedule/sessions/{id}/capacity', permission: manageSchedule, params: scheduleIdParamsSchema, body: updateSessionCapacityRequestSchema, response: classSessionResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type ClassTag = z.infer<typeof classTagSchema>;
export type CreateClassTagRequest = z.infer<typeof createClassTagRequestSchema>;
export type UpdateClassTagRequest = z.infer<typeof updateClassTagRequestSchema>;
export type ClassTagListQuery = z.infer<typeof classTagListQuerySchema>;
export type ClassTemplate = z.infer<typeof classTemplateSchema>;
export type CreateClassTemplateRequest = z.infer<typeof createClassTemplateRequestSchema>;
export type UpdateClassTemplateRequest = z.infer<typeof updateClassTemplateRequestSchema>;
export type ClassTemplateListQuery = z.infer<typeof classTemplateListQuerySchema>;
export type ClassSession = z.infer<typeof classSessionSchema>;
export type ClassCoverRequest = z.infer<typeof classCoverRequestSchema>;
export type RequestCoverRequest = z.infer<typeof requestCoverRequestSchema>;
export type CoverRequestAction = z.infer<typeof coverRequestActionSchema>;
export type CoverSessionRequest = z.infer<typeof coverSessionRequestSchema>;
export type CreateClassSessionRequest = z.infer<typeof createClassSessionRequestSchema>;
export type UpdateClassSessionRequest = z.infer<typeof updateClassSessionRequestSchema>;
export type ClassSessionListQuery = z.infer<typeof classSessionListQuerySchema>;
export type SwapSessionCoachRequest = z.infer<typeof swapSessionCoachRequestSchema>;
export type UpdateSessionNotesRequest = z.infer<typeof updateSessionNotesRequestSchema>;
export type UpdateSessionCapacityRequest = z.infer<typeof updateSessionCapacityRequestSchema>;
export type ScheduleRevisionRequest = z.infer<typeof scheduleRevisionRequestSchema>;
export type CancelSessionRequest = z.infer<typeof cancelSessionRequestSchema>;
export type RestoreSessionRequest = z.infer<typeof restoreSessionRequestSchema>;

export type ClassTagResponse = z.infer<typeof classTagResponseSchema>;
export type ClassTagListResponse = z.infer<typeof classTagListResponseSchema>;
export type ClassTemplateResponse = z.infer<typeof classTemplateResponseSchema>;
export type CreateClassTemplateResponse = z.infer<typeof createClassTemplateResponseSchema>;
export type ClassTemplateListResponse = z.infer<typeof classTemplateListResponseSchema>;
export type ClassSessionResponse = z.infer<typeof classSessionResponseSchema>;
export type RestoreSessionResponse = z.infer<typeof restoreSessionResponseSchema>;
export type ClassSessionListResponse = z.infer<typeof classSessionListResponseSchema>;
