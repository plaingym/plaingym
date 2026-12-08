// SPDX-License-Identifier: AGPL-3.0-only
import { operatorContracts } from '@plaingym/shared/contracts';
import { operatorRoute, type OperatorRoute, type OperatorServices } from './operator.js';
import { createGymStatusService, type GymStatusAction } from './status.js';

/** Suspending and resuming a gym. */
export function createOperatorStatusRoutes(services: OperatorServices): readonly OperatorRoute[] {
  const change = createGymStatusService(services);
  const statusRoute = (contract: typeof operatorContracts.suspendGym | typeof operatorContracts.resumeGym, action: GymStatusAction,
    description: string, refused: string) => operatorRoute({ ...contract, request: { params: contract.params },
    responses: {
      200: { description, content: { 'application/json': { schema: contract.response } } },
      404: { description: 'No gym has this ID' },
      409: { description: refused },
      ...(action === 'resume' ? { 503: { description: "Couldn't check whether a deletion of the gym started; the gym stays suspended, so send the call again" } } : {}),
    } }, async (context) => context.json({ data: await change(context.req.valid('param').gymId, action) }, 200));
  return [
    statusRoute(operatorContracts.suspendGym, 'suspend', 'The gym is suspended', 'The gym is being deleted'),
    statusRoute(operatorContracts.resumeGym, 'resume', 'The gym is active',
      "The gym is being deleted, or is suspended with a deletion that started and didn't finish"),
  ];
}
