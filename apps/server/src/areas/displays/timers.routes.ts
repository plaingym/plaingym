// SPDX-License-Identifier: AGPL-3.0-only
import type { MiddlewareHandler } from 'hono';
import type { forGym } from '@plaingym/db';
import type { Clock, Translator } from '@plaingym/shared';
import { displayPagePath, displayPagePaths, timerScreenContracts } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { setPolicy } from '../../core/csp.js';
import { personLocale, withLocale } from '../../core/language.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { createSettingsService } from '../settings/settings.js';
import { brandScheme } from '../../public/pages/theme.js';
import { createTimerScreens, type TimerScreens } from '../timers/screen.js';
import { timerScreenDirectives, timerScreenPage, timerSummary } from '../timers/screen.page.js';
import { timerScreenTranslator, timerStatePath } from '../timers/screen.routes.js';
import { displayPageResponses } from './hub.routes.js';
import { displayAccess } from './link.js';
import type { DisplayTileProvider } from './tiles.js';

export interface DisplayTimerRouteOptions {
  readonly access?: MiddlewareHandler<RequestEnvironment>;
  readonly scope?: typeof forGym;
  readonly clock?: Clock;
  readonly screens?: TimerScreens;
  readonly t?: Translator;
}
const screensOf = (options: DisplayTimerRouteOptions) => options.screens
  ?? createTimerScreens({ ...(options.scope ? { scope: options.scope } : {}), ...(options.clock ? { clock: options.clock } : {}) });

/**
 * The gym's timers under the display link, both behind the display middleware (`displayAccess()`), which checks the
 * token before anything else: the timer page with Start, Pause, Resume and Reset (`displayPagePaths.timer`), and
 * its run action (`timerScreenContracts.displayRun`). The run action takes only those four actions, only on that
 * gym's timers, under the run revision; it changes nothing else. The page reads the state from the timer's public
 * state path, like the public page.
 */
export function createDisplayTimerRoutes(options: DisplayTimerRouteOptions = {}): readonly RouteRegistration[] {
  const screens = screensOf(options), access = options.access ?? displayAccess();
  const settings = createSettingsService(options.scope ? { scope: options.scope } : {});
  const t = options.t ?? timerScreenTranslator;
  const { displayRun } = timerScreenContracts;
  return [
    route({ method: 'get', path: displayPagePaths.timer, permission: { kind: 'public' }, middleware: access,
      request: { params: displayRun.params }, responses: { ...displayPageResponses, 404: { description: 'No such display link or timer' } } }, async (c) => {
      const gymId = c.get('context').gym.gymId, { token, key } = c.req.valid('param');
      const [state, gym] = await Promise.all([screens.state(gymId, key), settings.get(gymId)]);
      c.header('X-Content-Type-Options', 'nosniff');
      setPolicy(c, timerScreenDirectives);
      // A shared screen shows the gym's language, whoever opened it.
      return c.html(withLocale(personLocale(null, c.get('context').gym), () => timerScreenPage({ gymName: gym.name, scheme: brandScheme(gym.branding, 'display'), state,
        statePath: timerStatePath(key), t, runPath: displayRun.path.replace('{token}', encodeURIComponent(token)).replace('{key}', encodeURIComponent(key)),
        hubPath: displayPagePath(token) })), 200);
    }),
    route({ ...displayRun, middleware: access,
      request: { params: displayRun.params, body: { required: true, content: { 'application/json': { schema: displayRun.body } } } },
      responses: { 200: { description: 'The timer after the action', content: { 'application/json': { schema: displayRun.response } } },
        404: { description: 'No such display link or timer' },
        409: { description: 'The run changed since the screen read it, or the action does not apply to it' },
        429: { description: 'Too many wrong display link tokens from this address' } } },
    async (c) => c.json({ data: await screens.run(c.get('context').gym.gymId, c.req.valid('param').key, c.req.valid('json')) }, 200)),
  ];
}
export const routes: readonly RouteRegistration[] = createDisplayTimerRoutes();

/** A hub tile for each of the gym's timers, oldest first, with its rounds and rest. */
export function createTimerTiles(screens?: TimerScreens): DisplayTileProvider {
  const list = screens ?? createTimerScreens();
  return {
    id: 'timers', order: 30,
    async tiles(context) {
      return (await list.list(context.gymId)).map((timer) => ({ id: `timer:${timer.publicKey}`, kind: 'timer' as const, title: timer.name,
        detail: timerSummary(timer, timerScreenTranslator), href: displayPagePath(context.token, 'timer', timer.publicKey) }));
    },
  };
}
export const tiles: DisplayTileProvider = createTimerTiles();
