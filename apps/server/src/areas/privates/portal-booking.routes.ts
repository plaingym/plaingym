// SPDX-License-Identifier: AGPL-3.0-only
import { bodyLimit } from 'hono/body-limit';
import { AppError } from '@plaingym/shared';
import { portalPrivatesBookingContracts as contracts } from '@plaingym/shared/contracts';
import { readJsonBody } from '../../core/errors.js';
import type { RouteRegistration } from '../../core/registry.js';
import { portalIdentity, portalRoute } from '../portal/auth.permissions.js';
import { configuredPortalPrivateBooking, type PortalPrivateBooking } from './portal-booking.js';

const json = <T>(schema: T, description: string) => ({ description, content: { 'application/json': { schema } } });
/** Keeps the registration itself (the portal answer helper knows it by identity) and puts it in the private lessons module. */
const privatesModule = (registration: RouteRegistration): RouteRegistration => Object.assign(registration, { moduleId: 'privates' });

/** The portal's booking of private lessons: each route exists only while the gym has private lessons on. */
export function createPortalPrivateBookingRoutes(service: () => PortalPrivateBooking = configuredPortalPrivateBooking): RouteRegistration[] {
  const limit = bodyLimit({ maxSize: 16_000, onError: () => { throw new AppError('invalid_request', 'Request too large'); } });
  return [
    privatesModule(portalRoute({ ...contracts.options, request: { query: contracts.options.query },
      responses: { 200: json(contracts.options.response, 'Lesson types, prices, the member\'s credits and the ways to pay') } }, async ctx => {
      ctx.header('Cache-Control', 'no-store');
      return ctx.json({ data: await service().options(portalIdentity(ctx.get('context')), ctx.req.valid('query').memberId) }, 200);
    })),
    privatesModule(portalRoute({ ...contracts.openTimes, request: { query: contracts.openTimes.query },
      responses: { 200: json(contracts.openTimes.response, 'Open starts with the free instructors') } }, async ctx => {
      ctx.header('Cache-Control', 'no-store');
      return ctx.json({ data: await service().openTimes(portalIdentity(ctx.get('context')), ctx.req.valid('query')) }, 200);
    })),
    privatesModule(portalRoute({ ...contracts.book, middleware: [limit],
      request: { body: { required: true, content: { 'application/json': { schema: contracts.book.body } } } },
      responses: { 201: json(contracts.book.response, 'The new booking'), 200: json(contracts.book.response, 'The first booking of this request') } },
    async ctx => {
      // The validator checks a JSON body only when the request says it sends one; a missing or non-JSON body is the caller's mistake.
      const { replayed, ...data } = await service().book(portalIdentity(ctx.get('context')), await readJsonBody(ctx.req));
      ctx.header('Cache-Control', 'no-store');
      return ctx.json({ data }, replayed ? 200 : 201);
    })),
  ];
}
export const routes: readonly RouteRegistration[] = createPortalPrivateBookingRoutes();
