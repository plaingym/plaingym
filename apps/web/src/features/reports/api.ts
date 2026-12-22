// SPDX-License-Identifier: AGPL-3.0-only
import { credentialReportContracts, reportsContracts, type AttendanceReportQuery, type CredentialReportQuery,
  type ReportRangeQuery } from '@plaingym/shared/contracts';
import { api, checked } from '../../lib/api.js';
import { parseResponse } from '../../lib/response.js';

export const reportClient = {
  async attendance(input: AttendanceReportQuery, signal?: AbortSignal) {
    const query = reportsContracts.attendance.query.parse(input);
    return parseResponse(reportsContracts.attendance.response,
      checked(await api.GET('/api/reports/attendance', { params: { query }, ...(signal ? { signal } : {}) }))).data;
  },
  async attendanceHours(input: ReportRangeQuery, signal?: AbortSignal) {
    const query = reportsContracts.attendanceHours.query.parse(input);
    return parseResponse(reportsContracts.attendanceHours.response,
      checked(await api.GET('/api/reports/attendance/hours', { params: { query }, ...(signal ? { signal } : {}) }))).data;
  },
  async members(input: ReportRangeQuery, signal?: AbortSignal) {
    const query = reportsContracts.members.query.parse(input);
    return parseResponse(reportsContracts.members.response,
      checked(await api.GET('/api/reports/members', { params: { query }, ...(signal ? { signal } : {}) }))).data;
  },
  async coaching(input: ReportRangeQuery, signal?: AbortSignal) {
    const query = reportsContracts.coaching.query.parse(input);
    return parseResponse(reportsContracts.coaching.response,
      checked(await api.GET('/api/reports/coaching', { params: { query }, ...(signal ? { signal } : {}) }))).data;
  },
  async credentials(input: CredentialReportQuery, signal?: AbortSignal) {
    const { typeId, holder, state, withinDays, ...order } = credentialReportContracts.credentials.query.parse(input);
    // Absent filters stay out of the URL.
    const query = { ...order, ...(typeId ? { typeId } : {}), ...(holder ? { holder } : {}), ...(state ? { state } : {}),
      ...(withinDays ? { withinDays } : {}) };
    return parseResponse(credentialReportContracts.credentials.response,
      checked(await api.GET('/api/reports/credentials', { params: { query }, ...(signal ? { signal } : {}) }))).data;
  },
  async revenue(input: ReportRangeQuery, signal?: AbortSignal) {
    const query = reportsContracts.revenue.query.parse(input);
    return parseResponse(reportsContracts.revenue.response,
      checked(await api.GET('/api/reports/revenue', { params: { query }, ...(signal ? { signal } : {}) }))).data;
  },
};
export type ReportClient = typeof reportClient;
