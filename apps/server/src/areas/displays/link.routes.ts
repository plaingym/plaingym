// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'hono';
import type { z } from 'zod';
import { AppError } from '@plaingym/shared';
import { displayContracts } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { createDisplayLinkService, type DisplayLinkService } from './link.js';

/** Every answer carries the token, so none is cached. */
function mutation(c: Context<RequestEnvironment>) {
  const { gym, principal } = c.get('context');
  if (principal.kind !== 'staff' || principal.gymId !== gym.gymId) throw new AppError('not_found', 'Gym not found');
  c.header('Cache-Control', 'no-store');
  return { gymId: gym.gymId, actor: { kind: 'user' as const, userId: principal.userId } };
}
const json = <T extends z.ZodType>(description: string, schema: T) => ({ 200: { description, content: { 'application/json': { schema } } } });

/** Settings → Gym displays: read, create or regenerate, and turn off the display link, under `displays.manage`. */
export function createDisplayLinkRoutes(service: DisplayLinkService = createDisplayLinkService()): readonly RouteRegistration[] {
  const { link, createLink, removeLink } = displayContracts;
  return [
    route({ ...link, responses: json('The display link, or null while it is off', link.response) },
      async (c) => c.json({ data: await service.read(mutation(c).gymId) }, 200)),
    route({ ...createLink, request: { body: { required: true, content: { 'application/json': { schema: createLink.body } } } },
      responses: json('The new display link; any earlier one is gone, and with changeTimerAddresses so is every timer\'s old public key', createLink.response) },
    async (c) => c.json({ data: await service.create(mutation(c), c.req.valid('json')) }, 200)),
    route({ ...removeLink, request: { body: { required: true, content: { 'application/json': { schema: removeLink.body } } } },
      responses: json('The display link, now off', removeLink.response) },
    async (c) => c.json({ data: await service.remove(mutation(c), c.req.valid('json')) }, 200)),
  ];
}
export const routes = createDisplayLinkRoutes();
