// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { EndpointContract } from './definition.js';
import { attendanceSourceSchema } from './states.js';
import { dateSchema, idSchema, instantSchema, listResponseSchema, paginationSchema } from './common.js';
import type { RoutePermission } from '../permissions.js';

const manageAttendance = { kind: 'staff', capability: 'attendance.manage' } as const satisfies RoutePermission;
export { attendanceSourceSchema } from './states.js';
export const attendanceSchema = z.strictObject({
  id: idSchema, memberId: idSchema, sessionId: idSchema.nullable(), programId: idSchema.nullable(),
  occurredAt: instantSchema, source: attendanceSourceSchema, createdAt: instantSchema,
});
export const attendanceResponseSchema = z.strictObject({ data: attendanceSchema });
/** A staff override may record a visit even when the member needs more credits. */
export const recordAttendanceResponseSchema = z.strictObject({ data: attendanceSchema.extend({ needsCredits: z.boolean().optional() }) });
export const attendanceListResponseSchema = listResponseSchema(attendanceSchema);
/** The longest reason staff may give for checking in a member a credential requirement would refuse. */
export const attendanceOverrideReasonLimit = 500;
/**
 * Source and import deduplication keys are assigned by the service, never by the coach form. A visit without a
 * session counts toward a program's promotion criteria only through the program staff picked for it. `overrideReason`
 * checks in a member who is past a credential check-in requirement's grace period; the reason is kept with the visit
 * (the audit says only that there was one), and it is ignored when nothing refuses the visit.
 */
export const recordAttendanceRequestSchema = z.strictObject({
  memberId: idSchema, sessionId: idSchema.nullable(), programId: idSchema.nullable(),
  occurredAt: instantSchema.optional(),
  overrideReason: z.string().trim().min(1).max(attendanceOverrideReasonLimit).optional(),
});
/**
 * The refusal (409, `details.reason`) of a staff check-in without `overrideReason` for a member past a credential
 * check-in requirement's grace period, judged on the visit's day in the gym's zone. `details.types` names the required
 * types the member lacks that the caller may read; a type the caller may not read is left out, never named.
 */
export const attendanceCredentialRefusal = 'credential_required';
export const attendanceCredentialRefusalDetailsSchema = z.object({
  reason: z.array(z.string()).refine(reasons => reasons.includes(attendanceCredentialRefusal)),
  types: z.array(z.string()).default([]),
});
export const attendanceListQuerySchema = paginationSchema.extend({
  memberId: idSchema.optional(), sessionId: idSchema.optional(), programId: idSchema.optional(),
  tagId: idSchema.optional(), source: attendanceSourceSchema.optional(),
  since: instantSchema.optional(), until: instantSchema.optional(),
}).refine((value) => !value.since || !value.until || Date.parse(value.until) > Date.parse(value.since), {
  path: ['until'], message: 'Range must end after it starts',
});
/** Counts include the start instant and exclude until, matching attendance history filters. */
export const attendanceTotalsQuerySchema = z.strictObject({
  memberId: idSchema, since: instantSchema.optional(), until: instantSchema.optional(),
}).refine((value) => !value.since || !value.until || Date.parse(value.until) > Date.parse(value.since), {
  path: ['until'], message: 'Range must end after it starts',
});
/**
 * `total` counts every visit and `openMat` the visits without a class session. A visit counts toward each program it
 * is attributed to (its own program, or its session's programs) and each of its session's tags.
 */
export const attendanceTotalsSchema = z.strictObject({
  memberId: idSchema, total: z.int().nonnegative(), openMat: z.int().nonnegative(),
  byProgram: z.array(z.strictObject({ programId: idSchema, count: z.int().nonnegative() })),
  byTag: z.array(z.strictObject({ tagId: idSchema, count: z.int().nonnegative() })),
});
export const attendanceTotalsResponseSchema = z.strictObject({ data: attendanceTotalsSchema });
export const attendanceActivityQuerySchema = z.strictObject({ memberId: idSchema });
/**
 * One member's visits over the last twelve months, by day in the gym's zone: `days` holds only the days with a visit,
 * oldest first, between `from` and `to` (today), both included, and `total` is their sum. `thisWeek` counts the current
 * week, which starts on Monday. `streakWeeks` is how many weeks in a row have a visit; the current week adds to it once
 * it has one and doesn't end it before the week is over.
 */
export const attendanceActivitySchema = z.strictObject({
  from: dateSchema, to: dateSchema,
  days: z.array(z.strictObject({ date: dateSchema, count: z.int().positive() })),
  total: z.int().nonnegative(), thisWeek: z.int().nonnegative(), streakWeeks: z.int().nonnegative(),
});
export const attendanceActivityResponseSchema = z.strictObject({ data: attendanceActivitySchema });
/** Duplicate member/session or import-source keys return the original record. Staff may undo live visits. */
export const attendanceContracts = {
  record: { method: 'post', path: '/api/attendance', permission: manageAttendance, body: recordAttendanceRequestSchema, response: recordAttendanceResponseSchema },
  undo: { method: 'post', path: '/api/attendance/{id}/undo', permission: manageAttendance, params: z.strictObject({ id: idSchema }), response: attendanceResponseSchema },
  list: { method: 'get', path: '/api/attendance', permission: manageAttendance, query: attendanceListQuerySchema, response: attendanceListResponseSchema },
  totals: { method: 'get', path: '/api/attendance/totals', permission: manageAttendance, query: attendanceTotalsQuerySchema, response: attendanceTotalsResponseSchema },
  activity: { method: 'get', path: '/api/attendance/activity', permission: manageAttendance, query: attendanceActivityQuerySchema, response: attendanceActivityResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type AttendanceSource = z.infer<typeof attendanceSourceSchema>;
export type Attendance = z.infer<typeof attendanceSchema>;
export type RecordAttendanceRequest = z.infer<typeof recordAttendanceRequestSchema>;
export type AttendanceListQuery = z.infer<typeof attendanceListQuerySchema>;
export type AttendanceTotalsQuery = z.infer<typeof attendanceTotalsQuerySchema>;
export type AttendanceTotals = z.infer<typeof attendanceTotalsSchema>;
export type AttendanceActivityQuery = z.infer<typeof attendanceActivityQuerySchema>;
export type AttendanceActivity = z.infer<typeof attendanceActivitySchema>;

export type AttendanceResponse = z.infer<typeof attendanceResponseSchema>;
export type AttendanceListResponse = z.infer<typeof attendanceListResponseSchema>;
export type AttendanceTotalsResponse = z.infer<typeof attendanceTotalsResponseSchema>;
