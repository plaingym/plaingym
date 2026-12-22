// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { attendanceReportQuerySchema, attendanceReportResponseSchema, coachingReportQuerySchema, coachingReportResponseSchema,
  reportRangeQuerySchema, reportsContracts } from './reports.js';

describe('reports contracts', () => {
  it.each([
    { from: '2025-01', to: '2026-12' }, { from: '2026-11', to: '2026-11' },
  ])('accepts an inclusive range up to 24 months: %j', query => {
    expect(reportRangeQuerySchema.parse(query)).toEqual(query);
  });
  it.each([
    { from: '2024-11', to: '2026-11' }, { from: '2026-12', to: '2026-11' },
    { from: '2026-00', to: '2026-11' }, { from: '2026-1', to: '2026-11' },
    { from: '0000-01', to: '0000-02' }, { from: '2026-01', to: '2026-13' },
    { from: '2026-01-01', to: '2026-11' },
  ])('rejects an invalid range: %j', query => {
    expect(reportRangeQuerySchema.safeParse(query).success).toBe(false);
    expect(attendanceReportQuerySchema.safeParse({ ...query, granularity: 'week' }).success).toBe(false);
  });
  it('requires explicit granularity and the reports permission', () => {
    const range = { from: '2026-01', to: '2026-11' };
    expect(attendanceReportQuerySchema.safeParse(range).success).toBe(false);
    expect(attendanceReportQuerySchema.safeParse({ ...range, granularity: 'day' }).success).toBe(false);
    expect(attendanceReportQuerySchema.parse({ ...range, granularity: 'week' }).granularity).toBe('week');
    expect(reportsContracts.attendance).toMatchObject({ method: 'get', path: '/api/reports/attendance',
      permission: { kind: 'staff', capability: 'reports.read' } });
    expect(reportsContracts.revenue).toMatchObject({ method: 'get', path: '/api/reports/revenue',
      permission: { kind: 'staff', capability: 'reports.revenue' } });
    expect(attendanceReportResponseSchema.safeParse({ data: { ...range, granularity: 'month', timezone: 'UTC', buckets: [] } }).success).toBe(true);
  });
  it('gives every attendance period a tag list beside its programs, with nullable IDs and names', () => {
    const counts = { checkIns: 2, uniqueMembers: 1 }, id = '0190f5f0-0000-7000-8000-000000000001';
    const period = { startDate: '2026-10-01', endDate: '2026-11-01', startsAt: '2026-10-01T04:00:00.000Z',
      endsAt: '2026-11-01T04:00:00.000Z', partial: false, inProgress: false, programs: [], totals: counts };
    const answer = (bucket: object) => ({ data: { from: '2026-10', to: '2026-10', granularity: 'month', timezone: 'UTC', buckets: [bucket] } });
    const tags = [{ tagId: id, tagName: 'Striking', ...counts }, { tagId: null, tagName: null, ...counts }];
    expect(attendanceReportResponseSchema.safeParse(answer({ ...period, tags })).success).toBe(true);
    expect(attendanceReportResponseSchema.safeParse(answer({ ...period, tags: [] })).success).toBe(true);
    expect(attendanceReportResponseSchema.safeParse(answer(period)).success).toBe(false);
    for (const row of [{ programId: id, tagName: 'Striking', ...counts }, { tagId: id, ...counts },
      { tagId: id, tagName: 'Striking', checkIns: -1, uniqueMembers: 1 }])
      expect(attendanceReportResponseSchema.safeParse(answer({ ...period, tags: [row] })).success).toBe(false);
  });
  it('serves check-ins by weekday and hour at reports.read, with only the hours that have any', () => {
    const range = { from: '2026-10', to: '2026-11' };
    expect(reportsContracts.attendanceHours).toMatchObject({ method: 'get', path: '/api/reports/attendance/hours',
      permission: { kind: 'staff', capability: 'reports.read' } });
    const schema = reportsContracts.attendanceHours.response;
    const slot = { weekday: 0, hour: 23, checkIns: 2 };
    const data = { ...range, timezone: 'UTC', weekStartsOn: 1, averageFrom: '2026-10-01', weekdayCounts: [9, 9, 9, 9, 8, 8, 9],
      checkIns: 2, withoutTime: 0, hours: [slot] };
    expect(schema.safeParse({ data }).success).toBe(true);
    expect(schema.safeParse({ data: { ...data, checkIns: 0, hours: [] } }).success).toBe(true);
    for (const wrong of [{ weekStartsOn: 7 }, { weekdayCounts: [9] }, { averageFrom: '2026-10' }, { withoutTime: -1 },
      { hours: [{ ...slot, weekday: 7 }] },
      { hours: [{ ...slot, hour: 24 }] }, { hours: [{ ...slot, checkIns: 0 }] }])
      expect(schema.safeParse({ data: { ...data, ...wrong } }).success).toBe(false);
  });
  it('serves the coaching report at reports.read with the month range and both scopes', () => {
    const range = { from: '2026-10', to: '2026-11' }, id = '0190f5f0-0000-7000-8000-000000000001';
    expect(reportsContracts.coaching).toMatchObject({ method: 'get', path: '/api/reports/coaching',
      permission: { kind: 'staff', capability: 'reports.read' } });
    expect(coachingReportQuerySchema.parse(range)).toEqual(range);
    expect(coachingReportQuerySchema.safeParse({ ...range, granularity: 'week' }).success).toBe(false);
    expect(coachingReportQuerySchema.safeParse({ from: '2024-11', to: '2026-11' }).success).toBe(false);
    const bucket = { startDate: '2026-10-01', endDate: '2026-11-01', startsAt: '2026-10-01T04:00:00.000Z',
      endsAt: '2026-11-01T04:00:00.000Z', partial: false, inProgress: false };
    const answer = (scope: string, taught: number) => ({ data: { ...range, timezone: 'UTC', scope,
      coaches: [{ staffProfileId: id, name: 'A' }],
      buckets: [{ ...bucket, coaches: [{ staffProfileId: id, taught, covered: 0 }], totals: { taught, covered: 0 } }] } });
    expect(coachingReportResponseSchema.safeParse(answer('all', 3)).success).toBe(true);
    expect(coachingReportResponseSchema.safeParse(answer('own', 0)).success).toBe(true);
    expect(coachingReportResponseSchema.safeParse(answer('team', 3)).success).toBe(false);
    expect(coachingReportResponseSchema.safeParse(answer('all', -1)).success).toBe(false);
    expect(coachingReportResponseSchema.safeParse(answer('all', 1.5)).success).toBe(false);
  });
});
