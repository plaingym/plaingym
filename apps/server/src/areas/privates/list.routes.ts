// SPDX-License-Identifier: AGPL-3.0-only
import { AppError } from '@plaingym/shared';
import { portalPrivatesListContracts as portal, privatesListContracts as staff } from '@plaingym/shared/contracts';
import type { RequestContext } from '../../core/context.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { portalIdentity, portalRoute } from '../portal/auth.permissions.js';
import { runtimeCancellation, type PrivateCancellation } from './cancel.js';
import { createPortalPrivatesService, createPrivatesListService, type PortalPrivatesService, type PrivatesListService, type PrivatesViewer } from './list.js';

/** The signed-in staff member of the request's own gym. */
function viewer(context: RequestContext): PrivatesViewer {
  const { principal } = context;
  if (principal.kind !== 'staff' || principal.gymId !== context.gym.gymId) throw new AppError('not_found', 'Resource not found');
  return { gymId: context.gym.gymId, userId: principal.userId, roles: principal.roles };
}
const ok = <T>(description: string, schema: T) => ({ 200: { description, content: { 'application/json': { schema } } } });
const json = <T>(schema: T) => ({ required: true, content: { 'application/json': { schema } } });

export function createPrivatesListRoutes(options: {
  list?: PrivatesListService; portal?: PortalPrivatesService; cancellation?: () => PrivateCancellation;
} = {}): RouteRegistration[] {
  const service = options.list ?? createPrivatesListService(), cancellation = options.cancellation ?? runtimeCancellation;
  const household = options.portal ?? createPortalPrivatesService({ cancellation });
  return [
    // Staff routes stay while the gym has private lessons off: staff still list, mark and cancel the bookings it has.
    route({ ...staff.list, request: { query: staff.list.query }, responses: ok('Private lesson bookings', staff.list.response) }, async c => {
      c.header('Cache-Control', 'no-store');
      return c.json(await service.list(viewer(c.get('context')), c.req.valid('query')), 200);
    }),
    route({ ...staff.get, request: { params: staff.get.params }, responses: ok('Private lesson booking', staff.get.response) }, async c => {
      c.header('Cache-Control', 'no-store');
      return c.json({ data: await service.get(viewer(c.get('context')), c.req.valid('param').bookingId) }, 200);
    }),
    route({ ...staff.attendance, request: { params: staff.attendance.params, body: json(staff.attendance.body) },
      responses: ok('Marked private lesson booking', staff.attendance.response) }, async c => {
      c.header('Cache-Control', 'no-store');
      return c.json({ data: await service.mark(viewer(c.get('context')), c.req.valid('param').bookingId, c.req.valid('json')) }, 200);
    }),
    route({ ...staff.cancel, request: { params: staff.cancel.params, body: json(staff.cancel.body) },
      responses: ok('Cancelled private lesson booking', staff.cancel.response) }, async c => {
      const who = viewer(c.get('context')), { by, revision } = c.req.valid('json');
      const result = await cancellation().cancel({ gymId: who.gymId }, { bookingId: c.req.valid('param').bookingId, by, revision,
        actor: { kind: 'staff', userId: who.userId } });
      c.header('Cache-Control', 'no-store');
      return c.json({ data: { booking: await service.view(who.gymId, result.booking.id), outcome: result.outcome } }, 200);
    }),
    // The portal's routes exist only while the gym has private lessons on.
    privatesModule(portalRoute({ ...portal.list, request: { query: portal.list.query }, responses: ok('My private lessons', portal.list.response) }, async c => {
      c.header('Cache-Control', 'no-store');
      return c.json(await household.list(portalIdentity(c.get('context')), c.req.valid('query')), 200);
    })),
    privatesModule(portalRoute({ ...portal.cancel, request: { params: portal.cancel.params }, responses: ok('My cancelled private lesson', portal.cancel.response) }, async c => {
      c.header('Cache-Control', 'no-store');
      return c.json({ data: await household.cancel(portalIdentity(c.get('context')), c.req.valid('param').bookingId) }, 200);
    })),
  ];
}
/** Keeps the registration itself (the portal answer helper knows it by identity) and puts it in the private lessons module. */
const privatesModule = (registration: RouteRegistration): RouteRegistration => Object.assign(registration, { moduleId: 'privates' });
export const routes: readonly RouteRegistration[] = createPrivatesListRoutes();
