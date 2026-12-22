// SPDX-License-Identifier: AGPL-3.0-only
// Shared fixtures for component tests and the standalone browser check.
import type { AttendanceHoursReportResponse, AttendanceReportResponse, CoachingReportResponse, CredentialReportResponse, MembersReportResponse, RevenueReportResponse } from '@plaingym/shared/contracts';

export const fixtureId = '01900000-0000-7000-8000-000000000001';
export const tagId = '01900000-0000-7000-8000-000000000011', otherTagId = '01900000-0000-7000-8000-000000000012';
const range = { from: '2026-10', to: '2026-11', timezone: 'America/Los_Angeles' };
const buckets = [
  { startDate: '2026-10-01', endDate: '2026-11-01', startsAt: '2026-10-01T07:00:00Z', endsAt: '2026-11-01T07:00:00Z', partial: false, inProgress: false },
  { startDate: '2026-11-01', endDate: '2026-12-01', startsAt: '2026-11-01T07:00:00Z', endsAt: '2026-12-01T08:00:00Z', partial: false, inProgress: true },
];
export const attendanceFixture: AttendanceReportResponse['data'] = { ...range, granularity: 'month', buckets: buckets.map((bucket, index) => ({ ...bucket,
  programs: index === 0 ? [{ programId: fixtureId, programName: '=Program, "adults"\nMonday', checkIns: 7, uniqueMembers: 3 },
    { programId: null, programName: null, checkIns: 2, uniqueMembers: 2 }] : [],
  // Visits to a class with both tags count under each, so the tag rows add up to more than the total.
  tags: index === 0 ? [{ tagId, tagName: '+Tag, "no-gi"', checkIns: 6, uniqueMembers: 3 },
    { tagId: otherTagId, tagName: 'Striking', checkIns: 4, uniqueMembers: 2 },
    { tagId: null, tagName: null, checkIns: 2, uniqueMembers: 2 }] : [],
  totals: { checkIns: index === 0 ? 9 : 0, uniqueMembers: index === 0 ? 4 : 0 },
})) };
/** The same nine check-ins by weekday (0 is Sunday) and hour, for a gym whose week starts on Sunday, read on 10 November. */
export const busyHoursFixture: AttendanceHoursReportResponse['data'] = { ...range, weekStartsOn: 0,
  averageFrom: '2026-10-01', weekdayCounts: [6, 6, 6, 5, 6, 6, 6], checkIns: 9, withoutTime: 0,
  hours: [{ weekday: 1, hour: 6, checkIns: 1 }, { weekday: 1, hour: 18, checkIns: 4 }, { weekday: 3, hour: 18, checkIns: 2 },
    { weekday: 6, hour: 10, checkIns: 2 }] };
export const membersFixture: MembersReportResponse['data'] ={ ...range, buckets: buckets.map((bucket, index) => ({ ...bucket,
  activeAtStart: index === 0 ? 10 : 0, new: 2, imported: 1, cancelled: 3, netChange: 0, activeAtEnd: 10, frozenAtEnd: 2,
  churn: index === 0 ? { numerator: 3, denominator: 10 } : null,
})) };
export const coachId = '01900000-0000-7000-8000-00000000000a', otherCoachId = '01900000-0000-7000-8000-00000000000b';
export const coachingFixture: CoachingReportResponse['data'] = { ...range, scope: 'all',
  coaches: [{ staffProfileId: coachId, name: 'Avery Coach' }, { staffProfileId: otherCoachId, name: '=Blake, "Coach"' }],
  buckets: buckets.map((bucket, index) => ({ ...bucket,
    coaches: [{ staffProfileId: coachId, taught: index === 0 ? 3 : 0, covered: index === 0 ? 1 : 0 },
      { staffProfileId: otherCoachId, taught: index === 0 ? 2 : 1, covered: 0 }],
    totals: { taught: index === 0 ? 5 : 1, covered: index === 0 ? 1 : 0 } })) };
export const coachingOwnFixture: CoachingReportResponse['data'] = { ...coachingFixture, scope: 'own', coaches: [coachingFixture.coaches[0]!],
  buckets: coachingFixture.buckets.map(bucket => ({ ...bucket, coaches: [bucket.coaches[0]!],
    totals: { taught: bucket.coaches[0]!.taught, covered: bucket.coaches[0]!.covered } })) };
export const revenueFixture: RevenueReportResponse['data'] = { ...range, currencies: ['USD', 'JPY', 'KWD'].map(currency => ({ currency,
  buckets: buckets.map((bucket, index) => ({ ...bucket,
    groups: [
      { kind: 'plan', id: fixtureId, name: '@Plan, "adults"\nMonthly', payments: 5000, refunds: index === 0 ? 0 : 6000, reversals: index === 0 ? 700 : 0, net: index === 0 ? 4300 : -1000 },
      { kind: 'tax', id: fixtureId, name: 'Local tax', payments: 500, refunds: 0, reversals: 0, net: 500 },
      { kind: 'discount', id: null, name: null, payments: -100, refunds: 0, reversals: 0, net: -100 },
    ], totals: { payments: 5400, refunds: index === 0 ? 0 : 6000, reversals: index === 0 ? 700 : 0, net: index === 0 ? 4700 : -600,
      netBeforeTax: index === 0 ? 4200 : -1100, netTax: 500 },
  })),
})) };
export const membershipTypeId = '01900000-0000-7000-8000-000000000021', checkTypeId = '01900000-0000-7000-8000-000000000022';
const memberId = '01900000-0000-7000-8000-000000000031', staffId = '01900000-0000-7000-8000-000000000032';
/** A governing body membership with a formula-like holder name, and a restricted background check on a coach. */
export const credentialsFixture: CredentialReportResponse['data'] = { today: '2026-11-15',
  types: [{ id: checkTypeId, name: 'Background check', holders: 'staff', restricted: true },
    { id: membershipTypeId, name: 'Governing body membership', holders: 'both', restricted: false }],
  rows: [
    { holder: { kind: 'member', id: memberId, name: '=Avery, "Member"' }, typeId: membershipTypeId, state: 'expired',
      recordId: fixtureId, number: 'GB-1', issuedOn: '2025-11-01', expiresOn: '2026-10-31' },
    { holder: { kind: 'staff', id: staffId, name: 'Blake Coach' }, typeId: checkTypeId, state: 'expiring',
      recordId: tagId, number: null, issuedOn: '2024-11-20', expiresOn: '2026-11-20' },
    { holder: { kind: 'staff', id: staffId, name: 'Blake Coach' }, typeId: membershipTypeId, state: 'missing',
      recordId: null, number: null, issuedOn: null, expiresOn: null },
  ] };
