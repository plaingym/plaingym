// SPDX-License-Identifier: AGPL-3.0-only
import type { RouteRegistration } from '../../core/registry.js';
import { routes as checkinRoutes } from './checkin.routes.js';
import { routes as digestRoutes } from './digest.routes.js';
import { routes as proofRoutes } from './proofs.routes.js';
import { routes as recordRoutes } from './records.routes.js';
import { routes as reminderRoutes } from './reminders.routes.js';
import { routes as requirementRoutes } from './requirements.routes.js';
import { routes as reviewRoutes } from './review.routes.js';
import { routes as submissionRoutes } from './submissions.routes.js';
import { routes as typeRoutes } from './types.routes.js';
import { routes as warningRoutes } from './warnings.routes.js';

export const routes: readonly RouteRegistration[] = [
  ...typeRoutes,
  ...recordRoutes,
  ...proofRoutes,
  ...submissionRoutes,
  ...reviewRoutes,
  ...warningRoutes,
  ...checkinRoutes,
  ...reminderRoutes,
  ...digestRoutes,
  ...requirementRoutes,
];
