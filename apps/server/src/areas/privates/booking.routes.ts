// SPDX-License-Identifier: AGPL-3.0-only
import { bodyLimit } from 'hono/body-limit';
import { AppError } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { route, type RouteRegistration } from '../../core/registry.js';
import { readJsonBody } from '../../core/errors.js';
import type { RequestContext } from '../../core/context.js';
import { configuredPrivateBookings, type PrivateBookingService } from './booking.js';

const contracts = c.privatesBookingContracts;
/** The signed-in staff member of the request's own gym. */
function staffOf(context: RequestContext) {
  if (context.principal.kind !== 'staff' || context.principal.gymId !== context.gym.gymId) throw new AppError('not_found', 'Resource not found');
  return { gymId: context.gym.gymId, actor: { kind: 'user' as const, userId: context.principal.userId } };
}
const json = (schema: c.EndpointContract['response'], description: string) =>
  ({ description, content: { 'application/json': { schema } } });

/** Staff booking of private lessons: each route exists only while the gym has private lessons on. */
export function createPrivateBookingRoutes(read: () => PrivateBookingService | undefined = configuredPrivateBookings): readonly RouteRegistration[] {
  const service = () => read() ?? (() => { throw new AppError('unavailable', 'Private lesson booking is not available'); })();
  const limit = bodyLimit({ maxSize: 16_000, onError: () => { throw new AppError('invalid_request', 'Request too large'); } });
  return [
    { ...route({ ...contracts.options, request: { query: contracts.options.query },
      responses: { 200: json(contracts.options.response, 'Lesson types, prices and the member\'s credits') } }, async ctx => {
      const context = ctx.get('context'), { gymId } = staffOf(context);
      const query = ctx.req.valid('query');
      ctx.header('Cache-Control', 'no-store');
      return ctx.json(contracts.options.response.parse({ data: await service().options(gymId, query.memberId) }), 200);
    }), moduleId: 'privates' },
    { ...route({ ...contracts.openTimes, request: { query: contracts.openTimes.query },
      responses: { 200: json(contracts.openTimes.response, 'Open starts with the free instructors') } }, async ctx => {
      const context = ctx.get('context'), { gymId } = staffOf(context);
      const query = ctx.req.valid('query');
      ctx.header('Cache-Control', 'no-store');
      return ctx.json(contracts.openTimes.response.parse({ data: await service().staffOpenTimes(gymId, query) }), 200);
    }), moduleId: 'privates' },
    { ...route({ ...contracts.book, middleware: [limit],
      request: { body: { required: true, content: { 'application/json': { schema: contracts.book.body } } } },
      responses: { 201: json(contracts.book.response, 'The new booking'), 200: json(contracts.book.response, 'The first booking of this request') } },
    async ctx => {
      const context = ctx.get('context'), mutation = staffOf(context);
      // The validator checks a JSON body only when the request says it sends one; a missing or non-JSON body is the caller's mistake.
      const result = await service().book(mutation, await readJsonBody(ctx.req), { kind: 'staff' });
      ctx.header('Cache-Control', 'no-store');
      return ctx.json(contracts.book.response.parse({ data: result.booking }), result.replayed ? 200 : 201);
    }), moduleId: 'privates' },
  ];
}
export const routes: readonly RouteRegistration[] = createPrivateBookingRoutes();
