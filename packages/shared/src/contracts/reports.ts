// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import { dateSchema, idSchema, instantSchema } from './common.js';
import type { EndpointContract } from './definition.js';
import { membersReportCountsSchema } from './reports/members.js';
import { createRevenueReportResponseSchema } from './reports/revenue.js';
export * from './reports/revenue.js';

export const reportMonthSchema = z.string().regex(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/);
const monthIndex = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5));
/** Inclusive month range. The current gym-local month is checked by the service's injected clock. */
export const reportRangeQuerySchema = z.strictObject({ from: reportMonthSchema, to: reportMonthSchema })
  .refine(value => value.from <= value.to, 'Range ends before it starts')
  .refine(value => monthIndex(value.to) - monthIndex(value.from) < 24, 'Range exceeds 24 months');
export const attendanceReportQuerySchema = reportRangeQuerySchema.safeExtend({ granularity: z.enum(['week', 'month']) });
/** endDate and endsAt are exclusive; inProgress uses the request clock, independently of clipped partial weeks. */
export const reportBucketSchema = z.strictObject({
  startDate: dateSchema, endDate: dateSchema, startsAt: instantSchema, endsAt: instantSchema, partial: z.boolean(),
  inProgress: z.boolean(),
});
const counts = { checkIns: z.int().nonnegative(), uniqueMembers: z.int().nonnegative() };
export const attendanceReportResponseSchema = z.strictObject({ data: z.strictObject({
  from: reportMonthSchema, to: reportMonthSchema, timezone: z.string(), granularity: z.enum(['week', 'month']),
  buckets: z.array(reportBucketSchema.extend({
    programs: z.array(z.strictObject({ programId: idSchema.nullable(), programName: z.string().nullable(), ...counts })),
    /** Visits by the class tags of their session; null ID and name count the visits with no tag. */
    tags: z.array(z.strictObject({ tagId: idSchema.nullable(), tagName: z.string().nullable(), ...counts })),
    totals: z.strictObject(counts),
  })),
}) });
/** A day of the week, 0 (Sunday) to 6 (Saturday), as `weekday` in `@plaingym/shared/time` numbers them. */
const weekdaySchema = z.int().min(0).max(6);
export const attendanceHoursReportResponseSchema = z.strictObject({ data: z.strictObject({
  from: reportMonthSchema, to: reportMonthSchema, timezone: z.string(),
  /** The day the gym's week starts on, by its country's custom. */
  weekStartsOn: weekdaySchema,
  /** The day the weekly average counts from: the later of the range's start and the gym's first check-in. */
  averageFrom: dateSchema,
  /** How many of each weekday, Sunday first, has come from `averageFrom` to the range's end or today in the gym. */
  weekdayCounts: z.array(z.int().nonnegative()).length(7),
  checkIns: z.int().nonnegative(),
  /** Those of `checkIns` imported with a date and no time, which `hours` leaves out. */
  withoutTime: z.int().nonnegative(),
  /** The other check-ins by gym-local weekday and hour of day; an hour with none is left out. */
  hours: z.array(z.strictObject({ weekday: weekdaySchema, hour: z.int().min(0).max(23), checkIns: z.int().positive() })),
}) });
export const membersReportQuerySchema = reportRangeQuerySchema;
export const membersReportResponseSchema = z.strictObject({ data: z.strictObject({
  from: reportMonthSchema, to: reportMonthSchema, timezone: z.string(),
  buckets: z.array(reportBucketSchema.extend(membersReportCountsSchema.shape)),
}) });
export const revenueReportResponseSchema = createRevenueReportResponseSchema(reportRangeQuerySchema, reportBucketSchema);
export const coachingReportQuerySchema = reportRangeQuerySchema;
const coachingCounts = { taught: z.int().nonnegative(), covered: z.int().nonnegative() };
/** `scope: 'own'` answers only for the viewer's own staff profile; owners and admins get `all`. */
export const coachingReportResponseSchema = z.strictObject({ data: z.strictObject({
  from: reportMonthSchema, to: reportMonthSchema, timezone: z.string(), scope: z.enum(['all', 'own']),
  coaches: z.array(z.strictObject({ staffProfileId: idSchema, name: z.string() })),
  buckets: z.array(reportBucketSchema.extend({
    coaches: z.array(z.strictObject({ staffProfileId: idSchema, ...coachingCounts })),
    totals: z.strictObject(coachingCounts),
  })),
}) });
export const reportsContracts = {
  revenue: { method: 'get', path: '/api/reports/revenue',
    permission: { kind: 'staff', capability: 'reports.revenue' },
    query: reportRangeQuerySchema, response: revenueReportResponseSchema },
  attendance: { method: 'get', path: '/api/reports/attendance',
    permission: { kind: 'staff', capability: 'reports.read' },
    query: attendanceReportQuerySchema, response: attendanceReportResponseSchema },
  attendanceHours: { method: 'get', path: '/api/reports/attendance/hours',
    permission: { kind: 'staff', capability: 'reports.read' },
    query: reportRangeQuerySchema, response: attendanceHoursReportResponseSchema },
  members: { method: 'get', path: '/api/reports/members',
    permission: { kind: 'staff', capability: 'reports.read' },
    additionalPermissions: [{ kind: 'staff', capability: 'billing.read' }],
    query: membersReportQuerySchema, response: membersReportResponseSchema },
  coaching: { method: 'get', path: '/api/reports/coaching',
    permission: { kind: 'staff', capability: 'reports.read' },
    query: coachingReportQuerySchema, response: coachingReportResponseSchema },
} as const satisfies Record<string, EndpointContract>;

export type ReportRangeQuery = z.infer<typeof reportRangeQuerySchema>;
export type ReportBucket = z.infer<typeof reportBucketSchema>;
export type AttendanceReportQuery = z.infer<typeof attendanceReportQuerySchema>;
export type AttendanceReportResponse = z.infer<typeof attendanceReportResponseSchema>;
export type AttendanceHoursReportResponse = z.infer<typeof attendanceHoursReportResponseSchema>;
export type MembersReportQuery = z.infer<typeof membersReportQuerySchema>;
export type MembersReportResponse = z.infer<typeof membersReportResponseSchema>;
export type CoachingReportQuery = z.infer<typeof coachingReportQuerySchema>;
export type CoachingReportResponse = z.infer<typeof coachingReportResponseSchema>;
