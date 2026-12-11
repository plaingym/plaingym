// SPDX-License-Identifier: AGPL-3.0-only
import type { RouteRegistration } from '../../core/registry.js';
import { routes as attendanceRoutes } from './attendance.routes.js';
import { routes as coachingRoutes } from './coaching.routes.js';
import { routes as credentialsRoutes } from './credentials.routes.js';
import { routes as membersRoutes } from './members.routes.js';
import { routes as revenueRoutes } from './revenue.routes.js';

export const routes: readonly RouteRegistration[] = [...attendanceRoutes, ...membersRoutes, ...revenueRoutes, ...coachingRoutes,
  ...credentialsRoutes];
