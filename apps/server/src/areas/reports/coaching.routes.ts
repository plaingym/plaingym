// SPDX-License-Identifier: AGPL-3.0-only
import { reportsContracts } from '@plaingym/shared/contracts';
import { reportRoute } from './report-route.js';
import { createCoachingReportService } from './coaching.js';

export function createCoachingReportRoutes(service = createCoachingReportService()) {
  return [reportRoute(reportsContracts.coaching, 'Classes each coach taught, and covered, in gym-local months', service)];
}
export const routes = createCoachingReportRoutes();
