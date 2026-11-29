// SPDX-License-Identifier: AGPL-3.0-only
import { z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { AppError } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { route, type RouteRegistration } from '../../core/registry.js';
import { readJsonBody } from '../../core/errors.js';
import type { RequestContext } from '../../core/context.js';
import { createAvailabilityService, type AvailabilityActor, type AvailabilityService } from './availability.js';

/** The staff caller in the request's own gym; anything else never reaches a handler past the permission check. */
function staffActor(context: RequestContext): AvailabilityActor {
  const principal = context.principal;
  if (principal.kind !== 'staff' || principal.gymId !== context.gym.gymId) throw new AppError('not_found', 'Resource not found');
  return { gymId: context.gym.gymId, userId: principal.userId, roles: principal.roles };
}

type Handler = (service: AvailabilityService, actor: AvailabilityActor, params: Record<string, string>, body: unknown,
  context: RequestContext) => Promise<unknown>;

export function createAvailabilityRoutes(supplied?: AvailabilityService): RouteRegistration[] {
  // The request clock keeps "time off ending after now" and audit times consistent with the rest of the request.
  const service = (context: RequestContext) => supplied ?? createAvailabilityService({ clock: context.clock });
  function availabilityRoute(contract: c.EndpointContract, handler: Handler) {
    const params = contract.params instanceof z.ZodObject ? contract.params : undefined;
    const status = contract.successStatus ?? 200;
    return route({ ...contract,
      middleware: [bodyLimit({ maxSize: 8_192, onError: () => { throw new AppError('invalid_request', 'Request too large'); } })],
      request: { ...(params ? { params } : {}),
        ...(contract.body ? { body: { required: true, content: { 'application/json': { schema: contract.body } } } } : {}) },
      responses: { [status]: { description: 'Private lesson availability', content: { 'application/json': { schema: contract.response } } } },
    }, async ctx => {
      const context = ctx.get('context'), actor = staffActor(context);
      const body = contract.body ? await readJsonBody(ctx.req) : undefined;
      const data = await handler(service(context), actor, ctx.req.param(), body, context);
      ctx.header('Cache-Control', 'no-store');
      return ctx.json(contract.response.parse({ data }) as { data: unknown }, status);
    });
  }
  const contracts = c.privateAvailabilityContracts;
  // The screen lists instructors from `GET /api/privates/instructors` (`catalog.routes.ts`), which every staff role reads.
  return [
    availabilityRoute(contracts.read, (s, actor, p) => s.read(actor, p.instructorId!)),
    availabilityRoute(contracts.createWindow, (s, actor, p, body) =>
      s.createWindow(actor, p.instructorId!, c.createPrivateWindowRequestSchema.parse(body))),
    availabilityRoute(contracts.updateWindow, (s, actor, p, body) =>
      s.updateWindow(actor, p.windowId!, c.updatePrivateWindowRequestSchema.parse(body))),
    availabilityRoute(contracts.deleteWindow, (s, actor, p, body) =>
      s.deleteWindow(actor, p.windowId!, c.deletePrivateAvailabilityRequestSchema.parse(body))),
    availabilityRoute(contracts.createTimeOff, (s, actor, p, body, context) =>
      s.createTimeOff(actor, p.instructorId!, c.createPrivateTimeOffRequestSchema.parse(body), context.gym.timezone)),
    availabilityRoute(contracts.deleteTimeOff, (s, actor, p, body) =>
      s.deleteTimeOff(actor, p.timeOffId!, c.deletePrivateAvailabilityRequestSchema.parse(body))),
  ];
}
export const routes: readonly RouteRegistration[] = createAvailabilityRoutes();
