// SPDX-License-Identifier: AGPL-3.0-only
import { reportsContracts } from '@plaingym/shared/contracts';
import { reportRoute } from './report-route.js';
import { createAttendanceReportService } from './attendance.js';
import { createAttendanceHoursReportService } from './attendance.hours.js';

export function createAttendanceReportRoutes(service = createAttendanceReportService(), hours = createAttendanceHoursReportService()) {
  return [reportRoute(reportsContracts.attendance, 'Attendance by program and class tag in gym-local periods', service),
    reportRoute(reportsContracts.attendanceHours, 'Check-ins by gym-local weekday and hour', hours)];
}
export const routes = createAttendanceReportRoutes();
