// SPDX-License-Identifier: AGPL-3.0-only
import { operatorContracts } from '@plaingym/shared/contracts';
import { operatorRoute, type OperatorRoute, type OperatorServices } from './operator.js';
import { createOperatorHostnameService, type OperatorHostnameService } from './hostnames.js';

const { addHostname, verifyHostname, removeHostname } = operatorContracts;
const json = <S>(description: string, schema: S) => ({ description, content: { 'application/json': { schema } } });

/** Adding, verifying and removing a gym's hostnames. */
export function createOperatorHostnameRoutes(services: OperatorServices,
  hostnames: OperatorHostnameService = createOperatorHostnameService(services)): readonly OperatorRoute[] {
  return [
    operatorRoute({ ...addHostname, request: { params: addHostname.params,
      body: { required: true, content: { 'application/json': { schema: addHostname.body } } } },
    responses: { 200: json('The hostname, unverified until verify succeeds', addHostname.response) } },
    async (c) => c.json({ data: await hostnames.add(c.req.valid('param').gymId, c.req.valid('json').hostname) }, 200)),
    operatorRoute({ ...verifyHostname, request: { params: verifyHostname.params },
      responses: { 200: json('The verified hostname', verifyHostname.response) } },
    async (c) => { const { gymId, hostname } = c.req.valid('param'); return c.json({ data: await hostnames.verify(gymId, hostname) }, 200); }),
    operatorRoute({ ...removeHostname, request: { params: removeHostname.params },
      responses: { 200: json('The hostname was removed', removeHostname.response) } },
    async (c) => { const { gymId, hostname } = c.req.valid('param'); await hostnames.remove(gymId, hostname);
      return c.json({ data: { removed: true as const } }, 200); }),
  ];
}
