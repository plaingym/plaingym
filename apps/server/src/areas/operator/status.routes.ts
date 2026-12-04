// SPDX-License-Identifier: AGPL-3.0-only
import { operatorContracts } from '@plaingym/shared/contracts';
import { operatorRoute, type OperatorRoute, type OperatorServices } from './operator.js';
import { createGymStatusService, type GymStatusAction } from './status.js';

/** Suspending and resuming a gym. */
export function createOperatorStatusRoutes(services: OperatorServices): readonly OperatorRoute[] {
  const change = createGymStatusService(services);
  const statusRoute = (contract: typeof operatorContracts.suspendGym | typeof operatorContracts.resumeGym, action: GymStatusAction,
    description: string) => operatorRoute({ ...contract, request: { params: contract.params },
    responses: {
      200: { description, content: { 'application/json': { schema: contract.response } } },
      404: { description: 'No gym has this ID' },
      409: { description: 'The gym is being deleted' },
    } }, async (context) => context.json({ data: await change(context.req.valid('param').gymId, action) }, 200));
  return [
    statusRoute(operatorContracts.suspendGym, 'suspend', 'The gym is suspended'),
    statusRoute(operatorContracts.resumeGym, 'resume', 'The gym is active'),
  ];
}
