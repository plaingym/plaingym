// SPDX-License-Identifier: AGPL-3.0-only
import type { Context, MiddlewareHandler } from 'hono';
import type { z } from 'zod';
import type { forGym } from '@plaingym/db';
import { AppError, createTranslator, type Clock, type Translator } from '@plaingym/shared';
import { displayContracts, displayPagePath, displayPagePaths, type LeaderboardStyle } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { setPolicy } from '../../core/csp.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { createSettingsService } from '../settings/settings.js';
import { displayPageDirectives } from './hub.page.js';
import { displayPageResponses, tokenParams } from './hub.routes.js';
import { createLeaderboardQuery, createLeaderboardSettingsService, type LeaderboardSettingsService } from './leaderboard.js';
import { leaderboardPage, listBoard, type BoardRenderer } from './leaderboard.page.js';
import { pipsBoard } from './leaderboard.pips.js';
import { podiumBoard } from './leaderboard.podium.js';
import { pulseBoard } from './leaderboard.pulse.js';
import { raceBoard } from './leaderboard.race.js';
import { weekGridBoard } from './leaderboard.week-grid.js';
import { displayAccess } from './link.js';
import { displayRefreshBrowserScript, displayRefreshScriptPath } from './refresh.browser.js';
import type { DisplayTileProvider } from './tiles.js';
import linkMessages from '../../../../../locales/en/displays/link.json' with { type: 'json' };
import messages from '../../../../../locales/en/displays/leaderboard.json' with { type: 'json' };

const defaultTranslator = createTranslator({ 'displays/link': linkMessages, 'displays/leaderboard': messages });
/** Each board style's renderer; the page draws the gym's own. */
export const leaderboardBoards: Readonly<Record<LeaderboardStyle, BoardRenderer>> = {
  list: listBoard, podium: podiumBoard, pips: pipsBoard, week_grid: weekGridBoard, race: raceBoard, pulse: pulseBoard,
};
const json = <T extends z.ZodType>(description: string, schema: T) => ({ 200: { description, content: { 'application/json': { schema } } } });
/** Settings answers are per gym and change with every save, so none is cached. */
function staffGym(c: Context<RequestEnvironment>) {
  const { gym, principal } = c.get('context');
  if (principal.kind !== 'staff' || principal.gymId !== gym.gymId) throw new AppError('not_found', 'Gym not found');
  c.header('Cache-Control', 'no-store');
  return { gymId: gym.gymId, actor: { kind: 'user' as const, userId: principal.userId } };
}

/** The refresh script's answer carries the display pages' headers: never cached, never indexed, no Referer. */
const displayScriptHeaders: MiddlewareHandler<RequestEnvironment> = async (c, next) => {
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
  await next();
};

export interface LeaderboardRouteOptions {
  readonly access?: MiddlewareHandler<RequestEnvironment>;
  readonly scope?: typeof forGym;
  readonly clock?: Clock;
  readonly settings?: LeaderboardSettingsService;
  readonly t?: Translator;
}

/** The leaderboard's hub tile: shown only while the leaderboard is on. */
export function createLeaderboardTiles(options: Pick<LeaderboardRouteOptions, 'scope' | 'settings' | 't'> = {}): DisplayTileProvider {
  const settings = options.settings ?? createLeaderboardSettingsService(options.scope ? { scope: options.scope } : {});
  const t = options.t ?? defaultTranslator;
  return {
    id: 'leaderboard', order: 10,
    async tiles(context) {
      if (!(await settings.read(context.gymId)).enabled) return [];
      return [{ id: 'leaderboard', kind: 'leaderboard', title: t('displays/leaderboard:tileTitle'), detail: t('displays/leaderboard:tileDetail'),
        href: displayPagePath(context.token, 'leaderboard') }];
    },
  };
}

/**
 * The weekly check-in leaderboard: its page under the display link in the gym's board style (not found while the
 * leaderboard is off), the page's refresh script, and its settings in Settings → Gym displays under `displays.manage`.
 */
export function createLeaderboardRoutes(options: LeaderboardRouteOptions = {}): readonly RouteRegistration[] {
  const scoped = options.scope ? { scope: options.scope } : {};
  const settings = options.settings ?? createLeaderboardSettingsService({ ...scoped, ...(options.clock ? { clock: options.clock } : {}) });
  const query = createLeaderboardQuery(scoped);
  const gymSettings = createSettingsService(scoped);
  const t = options.t ?? defaultTranslator;
  const { leaderboardSettings, updateLeaderboardSettings } = displayContracts;
  return [
    route({ method: 'get', path: displayPagePaths.leaderboard, permission: { kind: 'public' }, middleware: options.access ?? displayAccess(),
      request: { params: tokenParams }, responses: displayPageResponses }, async (c) => {
      const context = c.get('context'), gymId = context.gym.gymId;
      const current = await settings.read(gymId);
      if (!current.enabled) throw new AppError('not_found', 'Not found.');
      const [board, gym] = await Promise.all([
        query(gymId, context.gym.timezone, { includeMinors: current.includeMinors, now: context.clock.now() }), gymSettings.get(gymId)]);
      setPolicy(c, displayPageDirectives);
      return c.html(leaderboardPage({ gymName: gym.name, board, path: displayPagePath(c.req.valid('param').token, 'leaderboard'), t,
        style: current.style, draw: leaderboardBoards[current.style] }), 200);
    }),
    route({ method: 'get', path: displayRefreshScriptPath, permission: { kind: 'public' }, middleware: displayScriptHeaders,
      responses: { 200: { description: 'The script of a display page that refreshes itself' } } }, (c) => {
      c.header('Content-Type', 'text/javascript; charset=utf-8');
      return c.body(displayRefreshBrowserScript);
    }),
    route({ ...leaderboardSettings, responses: json('The leaderboard settings', leaderboardSettings.response) },
      async (c) => c.json({ data: await settings.read(staffGym(c).gymId) }, 200)),
    route({ ...updateLeaderboardSettings,
      request: { body: { required: true, content: { 'application/json': { schema: updateLeaderboardSettings.body } } } },
      responses: json('The saved leaderboard settings', updateLeaderboardSettings.response) },
    async (c) => c.json({ data: await settings.update(staffGym(c), c.req.valid('json')) }, 200)),
  ];
}
export const routes = createLeaderboardRoutes();
export const tiles = createLeaderboardTiles();
