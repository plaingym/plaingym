// SPDX-License-Identifier: AGPL-3.0-only
import type { OperatorRoute, OperatorServices } from './operator.js';
import { createOperatorCreateRoutes } from './create.routes.js';
import { createOperatorHostnameRoutes } from './hostnames.routes.js';
import { createOperatorStatusRoutes } from './status.routes.js';
import { createOperatorDeleteRoutes } from './delete.routes.js';

/**
 * Every operator action's routes, which only the operator app mounts (`createOperatorApi`). They are not gym routes, so
 * `core/registry-areas.ts` doesn't list this barrel and the gym API's document never names them.
 */
export function createOperatorRoutes(services: OperatorServices): readonly OperatorRoute[] {
  return [...createOperatorCreateRoutes(services), ...createOperatorHostnameRoutes(services),
    ...createOperatorStatusRoutes(services), ...createOperatorDeleteRoutes(services)];
}
