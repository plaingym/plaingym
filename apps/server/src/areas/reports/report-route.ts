// SPDX-License-Identifier: AGPL-3.0-only
import { AppError } from '@plaingym/shared';
import type { EndpointContract } from '@plaingym/shared/contracts';
import type { z } from 'zod';
import { route } from '../../core/registry.js';
import type { ReportContext } from './range.js';

/** Shared staff scope and response policy for the report endpoints; the service sees the staff viewer. */
export function reportRoute<Q extends z.ZodObject>(
  contract: EndpointContract & { method: 'get'; query: Q }, description: string,
  service: { get(context: ReportContext, query: z.output<Q>): Promise<{ data: unknown }> },
) {
  return route({ ...contract, request: { query: contract.query },
    responses: { 200: { description, content: { 'application/json': { schema: contract.response } } } },
  }, async c => {
    const context = c.get('context'), principal = context.principal;
    if (principal.kind !== 'staff' || principal.gymId !== context.gym.gymId)
      throw new AppError('not_found', 'Gym not found');
    c.header('Cache-Control', 'no-store');
    // Hono cannot infer ComputeInput for an unresolved generic schema; route validation above establishes Q's output.
    const request = c.req as typeof c.req & { valid(target: 'query'): z.output<Q> };
    return c.json(await service.get({ gymId: context.gym.gymId, timezone: context.gym.timezone, clock: context.clock,
      region: context.gym.region, staff: { userId: principal.userId, roles: principal.roles } }, request.valid('query')), 200);
  });
}
