// SPDX-License-Identifier: AGPL-3.0-only
import { operatorContracts } from '@plaingym/shared/contracts';
import { operatorRoute, type OperatorRoute, type OperatorServices } from './operator.js';
import { createOperatorGymDelete } from './delete.js';

/** Deleting a gym and its uploads. */
export function createOperatorDeleteRoutes(services: OperatorServices): readonly OperatorRoute[] {
  const contract = operatorContracts.deleteGym, remove = createOperatorGymDelete(services);
  return [operatorRoute({ ...contract,
    request: { params: contract.params, body: { required: true, content: { 'application/json': { schema: contract.body } } } },
    responses: {
      200: { description: 'Gym deleted, with its rows and uploads', content: { 'application/json': { schema: contract.response } } },
      404: { description: 'No such gym' },
      409: { description: "The slug doesn't match the gym's, or the gym changed while the call ran" },
      503: { description: "The gym's running jobs didn't finish in time; the gym stays deleting, so send the call again" },
    },
  }, async (context) => {
    await remove(context.req.valid('param').gymId, context.req.valid('json').slug);
    return context.json({ data: { deleted: true as const } }, 200);
  })];
}
