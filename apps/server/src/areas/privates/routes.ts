// SPDX-License-Identifier: AGPL-3.0-only
import type { RouteRegistration } from '../../core/registry.js';
import { routes as catalogRoutes } from './catalog.routes.js';
import { routes as availabilityRoutes } from './availability.routes.js';
import { routes as bookingRoutes } from './booking.routes.js';
import { routes as listRoutes } from './list.routes.js';
import { routes as packsRoutes } from './packs.routes.js';
import { routes as portalBookingRoutes } from './portal-booking.routes.js';
import { routes as portalPacksRoutes } from './portal-packs.routes.js';

export const routes: readonly RouteRegistration[] = [
  ...catalogRoutes, ...availabilityRoutes, ...bookingRoutes, ...listRoutes, ...packsRoutes, ...portalBookingRoutes, ...portalPacksRoutes,
];
