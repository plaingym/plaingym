// SPDX-License-Identifier: AGPL-3.0-only
import type { Context } from 'hono';
import type { z } from 'zod';
import { AppError } from '@plaingym/shared';
import { timerContracts } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { createTimerPresetService, type TimerPresetService } from './presets.js';
import { routes as screenRoutes } from './screen.routes.js';
import { createTimerService, type TimerService } from './service.js';

/**
 * Staff timer list reads one client address may make each minute. Each open Settings → Timers screen reads the list
 * once a second (60) and a gym's screens behind one address share the budget: room for ten of them and some slack.
 * These reads don't count toward the app's flood limit; the app counts them against this budget before the sign-in
 * and permission checks (`core/app.ts`).
 */
export const timerListLimit = 720;

/** The signed-in staff member of this gym; every timer answer carries the public key, so none is cached. */
function staff(c: Context<RequestEnvironment>) {
  const { gym, principal } = c.get('context');
  if (principal.kind !== 'staff' || principal.gymId !== gym.gymId) throw new AppError('not_found', 'Gym not found');
  c.header('Cache-Control', 'no-store');
  return { gymId: gym.gymId, actor: { kind: 'user' as const, userId: principal.userId } };
}
const json = <T extends z.ZodType>(status: 200 | 201, description: string, schema: T) =>
  ({ [status]: { description, content: { 'application/json': { schema } } } }) as { [K in typeof status]: { description: string; content: { 'application/json': { schema: T } } } };
const body = <T extends z.ZodType>(schema: T) => ({ body: { required: true, content: { 'application/json': { schema } } } });

/** The staff timer API (`timerContracts`, under `timers.manage`): presets, settings, public keys and run control from the admin. */
export function createTimerRoutes(service: TimerService = createTimerService(), presetService: TimerPresetService = createTimerPresetService()): readonly RouteRegistration[] {
  const { presets, list, get, create, update, remove, run, newPublicKey } = timerContracts;
  return [
    route({ ...presets, responses: json(200, 'The content packs\' ready-made timers, the gym\'s applied packs first', presets.response) },
      async (c) => c.json({ data: await presetService.list(staff(c).gymId) }, 200)),
    route({ ...list, responses: { ...json(200, 'The gym\'s timers, oldest first, and the server\'s time', list.response),
      429: { description: 'Too many reads from this address' } } },
      async (c) => {
        const data = await service.list(staff(c).gymId);
        return c.json({ data, serverTime: c.get('context').clock.now().toISOString() }, 200);
      }),
    route({ ...get, request: { params: get.params }, responses: json(200, 'The timer', get.response) },
      async (c) => c.json({ data: await service.read(staff(c).gymId, c.req.valid('param').id) }, 200)),
    route({ ...create, request: body(create.body), responses: json(201, 'The new timer', create.response) },
      async (c) => c.json({ data: await service.create(staff(c), c.req.valid('json')) }, 201)),
    route({ ...update, request: { params: update.params, ...body(update.body) },
      responses: json(200, 'The timer, saved and its run reset', update.response) },
    async (c) => c.json({ data: await service.update(staff(c), c.req.valid('param').id, c.req.valid('json')) }, 200)),
    route({ ...remove, request: { params: remove.params, ...body(remove.body) }, responses: json(200, 'The deleted timer\'s ID', remove.response) },
      async (c) => c.json({ data: await service.remove(staff(c), c.req.valid('param').id, c.req.valid('json')) }, 200)),
    route({ ...run, request: { params: run.params, ...body(run.body) }, responses: json(200, 'The timer with its run after the action', run.response) },
      async (c) => c.json({ data: (await service.run(staff(c).gymId, c.req.valid('param').id, c.req.valid('json'))) }, 200)),
    route({ ...newPublicKey, request: { params: newPublicKey.params, ...body(newPublicKey.body) },
      responses: json(200, 'The timer with its new public key; the old key no longer works', newPublicKey.response) },
    async (c) => c.json({ data: await service.newPublicKey(staff(c), c.req.valid('param').id, c.req.valid('json')) }, 200)),
  ];
}
const staffRoutes = createTimerRoutes();
/** Round timers: the staff API, then the public timer screen. The display link's timer pages live in `areas/displays`. */
export const routes: readonly RouteRegistration[] = [...staffRoutes, ...screenRoutes];
