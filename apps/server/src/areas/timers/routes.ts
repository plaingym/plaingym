// SPDX-License-Identifier: AGPL-3.0-only
import type { RouteRegistration } from '../../core/registry.js';
import { routes as screenRoutes } from './screen.routes.js';

/** The staff timer API (`timerContracts`, under `timers.manage`): settings and run control from the admin. */
const staffRoutes: readonly RouteRegistration[] = [];
/** Round timers: the staff API, then the public timer screen. The display link's timer pages live in `areas/displays`. */
export const routes: readonly RouteRegistration[] = [...staffRoutes, ...screenRoutes];
