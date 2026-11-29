// SPDX-License-Identifier: AGPL-3.0-only
import { z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { AppError } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { route, type RouteRegistration } from '../../core/registry.js';
import { readJsonBody } from '../../core/errors.js';
import type { RequestContext } from '../../core/context.js';
import { createPrivatesCatalogService, type PrivatesCatalogService } from './catalog.js';
import { createPrivateInstructorService, type PrivateInstructorService } from './instructors.js';

/** The signed-in staff member of the request's own gym, as the actor of a change. */
export function privatesMutation(context: RequestContext) {
  if (context.principal.kind !== 'staff' || context.principal.gymId !== context.gym.gymId) throw new AppError('not_found', 'Resource not found');
  return { gymId: context.gym.gymId, actor: { kind: 'user' as const, userId: context.principal.userId } };
}
/** A staff route of the private lessons module: it exists only while the gym has private lessons on. */
export function privatesRoute(contract: c.EndpointContract,
  handler: (ctx: RequestContext, params: Record<string, string>, query: unknown, body: unknown) => Promise<unknown>): RouteRegistration {
  const params = contract.params instanceof z.ZodObject ? contract.params : undefined;
  const query = contract.query instanceof z.ZodObject ? contract.query : undefined;
  const status = contract.successStatus ?? 200;
  return { ...route({ ...contract,
    middleware: [bodyLimit({ maxSize: 64_000, onError: () => { throw new AppError('invalid_request', 'Request too large'); } })],
    request: { ...(params ? { params } : {}), ...(query ? { query } : {}),
      ...(contract.body ? { body: { required: true, content: { 'application/json': { schema: contract.body } } } } : {}) },
    responses: { [status]: { description: 'Private lessons response', content: { 'application/json': { schema: contract.response } } } },
  }, async ctx => {
    const context = ctx.get('context'); privatesMutation(context);
    const body = contract.body ? await readJsonBody(ctx.req) : undefined;
    const result = await handler(context, ctx.req.param(), ctx.req.query(), body);
    ctx.header('Cache-Control', 'no-store');
    return ctx.json(contract.response.parse(result) as { data: unknown }, status);
  }), moduleId: 'privates' };
}

export function createPrivatesCatalogRoutes(service?: PrivatesCatalogService, instructors?: PrivateInstructorService) {
  const types = service ?? createPrivatesCatalogService(), staff = instructors ?? createPrivateInstructorService();
  const contracts = c.privatesCatalogContracts;
  return [
    privatesRoute(contracts.listLessonTypes, async (ctx, _p, q) => types.list(ctx.gym.gymId, q)),
    privatesRoute(contracts.getLessonType, async (ctx, p) => ({ data: await types.get(ctx.gym.gymId, p.lessonTypeId!) })),
    privatesRoute(contracts.createLessonType, async (ctx, _p, _q, b) =>
      ({ data: await types.create(privatesMutation(ctx), c.createPrivateLessonTypeRequestSchema.parse(b)) })),
    privatesRoute(contracts.updateLessonType, async (ctx, p, _q, b) =>
      ({ data: await types.update(privatesMutation(ctx), p.lessonTypeId!, c.updatePrivateLessonTypeRequestSchema.parse(b)) })),
    privatesRoute(contracts.listInstructors, async (ctx, _p, q) => staff.list(ctx.gym.gymId, q)),
    privatesRoute(contracts.setInstructor, async (ctx, p, _q, b) =>
      ({ data: await staff.set(privatesMutation(ctx), p.staffProfileId!, c.setPrivateInstructorRequestSchema.parse(b)) })),
  ];
}
export const routes: readonly RouteRegistration[] = createPrivatesCatalogRoutes();
