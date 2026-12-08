// SPDX-License-Identifier: AGPL-3.0-only
import { operatorContracts } from '@plaingym/shared/contracts';
import { operatorRoute, type OperatorRoute, type OperatorServices } from './operator.js';

const contract = operatorContracts.createGym;

/**
 * Creating a gym with its first owner's login link: `gym-app gyms create`'s service (`services.createGym`), so the two
 * give the same result. An IP address or a name with no dot as the hostname answers 400, and one another gym holds 409;
 * both leave no gym. An identical retry of a create whose owner step or email failed answers the same gym ID. One of a
 * finished create, or of one whose owner was made and has no role there any more, answers 409 with the `details.reason`
 * `already_created`, granting and sending nothing.
 */
export function createOperatorCreateRoutes(services: OperatorServices): readonly OperatorRoute[] {
  return [
    operatorRoute({ ...contract,
      request: { body: { required: true, content: { 'application/json': { schema: contract.body } } } },
      responses: { 201: { description: 'The gym and how its first owner got their sign-in',
        content: { 'application/json': { schema: contract.response } } } } }, async (context) => {
      const { gymId, userId, delivery } = await services.createGym(context.req.valid('json'));
      return context.json(contract.response.parse({ data: { gymId, userId, delivery } }), 201);
    }),
  ];
}
