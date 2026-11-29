// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from '../definition.js';
import { dateSchema, idSchema, instantSchema, revisionSchema } from '../common.js';

// Every route needs `privates.teach`. The service then lets an instructor change only their own windows and time off
// (the owner and admins change anyone's) and read only their own (front desk, the owner and admins read anyone's).
const teach = { kind: 'staff', capability: 'privates.teach' } as const;

/** A local wall time `HH:MM`, 00:00 to 23:59. */
export const privateWallTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
/** An end wall time: 00:01 to 23:59, or 24:00 for midnight at the end of the day. */
export const privateEndTimeSchema = z.union([privateWallTimeSchema, z.literal('24:00')]);
export const privateWeekdaySchema = z.int().min(0).max(6);
/** Minutes after local midnight of a wall time; 24:00 is 1440. */
export function privateWallMinutes(time: string): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

/** A weekly window in the gym's local time: weekday 0 is Sunday. */
export const privateAvailabilityWindowSchema = z.strictObject({
  id: idSchema, instructorId: idSchema, weekday: privateWeekdaySchema,
  startTime: privateWallTimeSchema, endTime: privateEndTimeSchema, revision: revisionSchema,
});
export type PrivateAvailabilityWindow = z.infer<typeof privateAvailabilityWindowSchema>;
export const privateTimeOffSchema = z.strictObject({
  id: idSchema, instructorId: idSchema, startsAt: instantSchema, endsAt: instantSchema, revision: revisionSchema,
});
export type PrivateTimeOff = z.infer<typeof privateTimeOffSchema>;
export const privateAvailabilityInstructorSchema = z.strictObject({ id: idSchema, displayName: z.string(), active: z.boolean() });
export type PrivateAvailabilityInstructor = z.infer<typeof privateAvailabilityInstructorSchema>;

// The end must be after the start (else 400). The service checks it once it has found the instructor, window or time off, so
// a request aimed at another gym's record is refused as not found whatever times it carries.
export const createPrivateWindowRequestSchema = z.strictObject({
  weekday: privateWeekdaySchema, startTime: privateWallTimeSchema, endTime: privateEndTimeSchema,
});
export type CreatePrivateWindowRequest = z.infer<typeof createPrivateWindowRequestSchema>;
/** The fields given replace the stored ones; the end must still be after the start. */
export const updatePrivateWindowRequestSchema = z.strictObject({
  weekday: privateWeekdaySchema.optional(), startTime: privateWallTimeSchema.optional(), endTime: privateEndTimeSchema.optional(),
  revision: revisionSchema,
});
export type UpdatePrivateWindowRequest = z.infer<typeof updatePrivateWindowRequestSchema>;
export const deletePrivateAvailabilityRequestSchema = z.strictObject({ revision: revisionSchema });
export type DeletePrivateAvailabilityRequest = z.infer<typeof deletePrivateAvailabilityRequestSchema>;
/** A whole local day, or a range of local wall times on one date (the end may be 24:00). */
export const createPrivateTimeOffRequestSchema = z.union([
  z.strictObject({ date: dateSchema, wholeDay: z.literal(true) }),
  z.strictObject({ date: dateSchema, startTime: privateWallTimeSchema, endTime: privateEndTimeSchema }),
]);
export type CreatePrivateTimeOffRequest = z.infer<typeof createPrivateTimeOffRequestSchema>;

export const privateAvailabilityInstructorParamsSchema = z.strictObject({ instructorId: idSchema });
export const privateWindowParamsSchema = z.strictObject({ windowId: idSchema });
export const privateTimeOffParamsSchema = z.strictObject({ timeOffId: idSchema });

/**
 * The instructors the caller may open: every instructor for staff who read anyone's, else only their own. `self` is the
 * caller's own instructor, or null when they don't teach private lessons; `canManage` says they may change anyone's.
 */
export const privateAvailabilityInstructorsResponseSchema = z.strictObject({ data: z.strictObject({
  self: idSchema.nullable(), canManage: z.boolean(), instructors: z.array(privateAvailabilityInstructorSchema),
}) });
export type PrivateAvailabilityInstructors = z.infer<typeof privateAvailabilityInstructorsResponseSchema>['data'];
/** An instructor's windows (by weekday and start) and the time off that hasn't ended yet (by start). */
export const privateAvailabilityResponseSchema = z.strictObject({ data: z.strictObject({
  instructor: privateAvailabilityInstructorSchema,
  windows: z.array(privateAvailabilityWindowSchema), timeOff: z.array(privateTimeOffSchema),
}) });
export type PrivateAvailability = z.infer<typeof privateAvailabilityResponseSchema>['data'];
export const privateWindowResponseSchema = z.strictObject({ data: privateAvailabilityWindowSchema });
/** `conflicts` names the held or confirmed bookings the time off overlaps; they stay booked. */
export const privateTimeOffResponseSchema = z.strictObject({ data: z.strictObject({
  timeOff: privateTimeOffSchema, conflicts: z.array(idSchema),
}) });
export const privateAvailabilityDeletedResponseSchema = z.strictObject({ data: z.null() });

export const privateAvailabilityContracts = {
  listInstructors: { method: 'get', path: '/api/privates/availability/instructors', permission: teach,
    response: privateAvailabilityInstructorsResponseSchema, successStatus: 200 },
  read: { method: 'get', path: '/api/privates/instructors/{instructorId}/availability', permission: teach,
    description: 'An instructor\'s weekly windows and the time off ending after now. Instructors read only their own; '
      + 'front desk, owners and admins read anyone\'s.',
    params: privateAvailabilityInstructorParamsSchema, response: privateAvailabilityResponseSchema, successStatus: 200 },
  createWindow: { method: 'post', path: '/api/privates/instructors/{instructorId}/windows', permission: teach,
    description: 'Adds a weekly window. Windows on one weekday may not overlap (409 `window_overlaps`). Instructors change '
      + 'only their own; owners and admins change anyone\'s.',
    params: privateAvailabilityInstructorParamsSchema, body: createPrivateWindowRequestSchema, response: privateWindowResponseSchema,
    successStatus: 201 },
  updateWindow: { method: 'patch', path: '/api/privates/windows/{windowId}', permission: teach,
    params: privateWindowParamsSchema, body: updatePrivateWindowRequestSchema, response: privateWindowResponseSchema, successStatus: 200 },
  deleteWindow: { method: 'delete', path: '/api/privates/windows/{windowId}', permission: teach,
    params: privateWindowParamsSchema, body: deletePrivateAvailabilityRequestSchema, response: privateAvailabilityDeletedResponseSchema,
    successStatus: 200 },
  createTimeOff: { method: 'post', path: '/api/privates/instructors/{instructorId}/time-off', permission: teach,
    description: 'Adds time off for a whole local day or a range of local times. Bookings it overlaps stay booked and are '
      + 'listed in `conflicts`.',
    params: privateAvailabilityInstructorParamsSchema, body: createPrivateTimeOffRequestSchema, response: privateTimeOffResponseSchema,
    successStatus: 201 },
  deleteTimeOff: { method: 'delete', path: '/api/privates/time-off/{timeOffId}', permission: teach,
    params: privateTimeOffParamsSchema, body: deletePrivateAvailabilityRequestSchema, response: privateAvailabilityDeletedResponseSchema,
    successStatus: 200 },
} as const satisfies Record<string, EndpointContract>;
