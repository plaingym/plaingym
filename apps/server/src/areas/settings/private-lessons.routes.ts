// SPDX-License-Identifier: AGPL-3.0-only
import { AppError } from '@plaingym/shared';
import { privateLessonSettingsContracts } from '@plaingym/shared/contracts';
import { route } from '../../core/registry.js';
import { createPrivateLessonSettingsService } from './private-lessons.js';

/** No `moduleId`: these are the routes that turn private lessons on, so they exist while it is off. */
export function createPrivateLessonSettingsRoutes(service = createPrivateLessonSettingsService()) {
  const { getPrivateLessonSettings: get, updatePrivateLessonSettings: update } = privateLessonSettingsContracts;
  return [
    route({ ...get, responses: { 200: { description: 'Private lesson settings', content: { 'application/json': { schema: get.response } } } } },
      async (c) => c.json({ data: await service.get(c.get('context').gym.gymId) }, 200)),
    route({ ...update, request: { body: { required: true, content: { 'application/json': { schema: update.body } } } },
      responses: { 200: { description: 'Updated private lesson settings', content: { 'application/json': { schema: update.response } } } },
    }, async (c) => {
      const { gym, principal } = c.get('context');
      if (principal.kind !== 'staff' || principal.gymId !== gym.gymId) throw new AppError('not_found', 'Gym not found');
      const data = await service.update({ gymId: gym.gymId, actor: { kind: 'user', userId: principal.userId } }, c.req.valid('json'));
      return c.json({ data }, 200);
    }),
  ];
}
export const routes = createPrivateLessonSettingsRoutes();
