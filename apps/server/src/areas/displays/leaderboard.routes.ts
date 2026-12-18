// SPDX-License-Identifier: AGPL-3.0-only
import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { forGym } from '@plaingym/db';
import { AppError, type Clock, type Translator } from '@plaingym/shared';
import { displayContracts, displayPagePath, displayPagePaths, leaderboardStyleSchema, type LeaderboardSettings, type LeaderboardStyle }
  from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { setPolicy } from '../../core/csp.js';
import { createContextTranslator, personLocale, withLocale } from '../../core/language.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { sandboxSettings } from '../../demo/config.js';
import { currentDemoGym } from '../../demo/request.js';
import { createSettingsService } from '../settings/settings.js';
import { brandScheme } from '../../public/pages/theme.js';
import { displayPageDirectives } from './hub.page.js';
import { displayPageResponses, tokenParams } from './hub.routes.js';
import { createLeaderboardQuery, createLeaderboardSettingsService, type LeaderboardSettingsService } from './leaderboard.js';
import { leaderboardPage, listBoard, styledPath, type BoardRenderer } from './leaderboard.page.js';
import { configuredLeaderboardPhotos, leaderboardPhotoPaths, readLeaderboardPhoto, type LeaderboardPhotoUploads } from './leaderboard.photos.js';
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

const defaultTranslator = createContextTranslator({ 'displays/link': linkMessages, 'displays/leaderboard': messages });
/** Each board style's renderer; the page draws the gym's own. */
export const leaderboardBoards: Readonly<Record<LeaderboardStyle, BoardRenderer>> = {
  list: listBoard, podium: podiumBoard, pips: pipsBoard, week_grid: weekGridBoard, race: raceBoard, pulse: pulseBoard,
};
const json = <T extends z.ZodType>(description: string, schema: T) => ({ 200: { description, content: { 'application/json': { schema } } } });
const photoParams = tokenParams.extend({ photo: z.string().max(128) });
const binary = { schema: z.string().meta({ format: 'binary' }) };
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
  /** The gym's uploads the photos are read from; the runtime's (`configureLeaderboardPhotos`) by default. Without any, no photo shows. */
  readonly uploadsFor?: LeaderboardPhotoUploads;
  /** Whether the request's gym is a demo gym, whose page offers the style switcher; by default `isDemoGym`. */
  readonly demoGym?: (gymId: string) => boolean;
}

/**
 * A demo sandbox (the showcase or a private copy) in demo mode: the demo request guard, mounted only in demo mode,
 * holds the request's gym, and only a sandbox's settings carry its demo state.
 */
export const isDemoGym = (gymId: string) => sandboxSettings(currentDemoGym(gymId)?.settings) !== null;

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
 * leaderboard is off; in a demo gym, with a style switcher and the style `?style=` names), each shown member photo under the same link (not found while the leaderboard or its photos are
 * off), the page's refresh script, and its settings in Settings → Gym displays under `displays.manage`.
 */
export function createLeaderboardRoutes(options: LeaderboardRouteOptions = {}): readonly RouteRegistration[] {
  const scoped = options.scope ? { scope: options.scope } : {};
  const settings = options.settings ?? createLeaderboardSettingsService({ ...scoped, ...(options.clock ? { clock: options.clock } : {}) });
  const query = createLeaderboardQuery(scoped);
  const gymSettings = createSettingsService(scoped);
  const t = options.t ?? defaultTranslator;
  const uploads = () => options.uploadsFor ?? configuredLeaderboardPhotos();
  const demo = options.demoGym ?? isDemoGym;
  /** A settings answer also says how many members only a missing birth date leaves out; the display pages never count them. */
  const withUndated = async (gymId: string, current: LeaderboardSettings) => ({ ...current, undatedMembers: await settings.undatedMembers(gymId) });
  const { leaderboardSettings, updateLeaderboardSettings } = displayContracts;
  return [
    route({ method: 'get', path: displayPagePaths.leaderboard, permission: { kind: 'public' }, middleware: options.access ?? displayAccess(),
      request: { params: tokenParams }, responses: displayPageResponses }, async (c) => {
      const context = c.get('context'), gymId = context.gym.gymId, { token } = c.req.valid('param'), now = context.clock.now();
      const current = await settings.read(gymId);
      if (!current.enabled) throw new AppError('not_found', 'Not found.');
      const photo = current.showPhotos && uploads() ? { photo: leaderboardPhotoPaths(token, gymId, now) } : {};
      const [board, gym] = await Promise.all([
        query(gymId, context.gym.timezone, { includeMinors: current.includeMinors, now, ...photo }), gymSettings.get(gymId)]);
      setPolicy(c, displayPageDirectives);
      const path = displayPagePath(token, 'leaderboard'), switcher = demo(gymId);
      // Only in a demo gym does the address choose a style, for this visitor alone; elsewhere the gym's setting decides.
      const chosen = switcher ? leaderboardStyleSchema.safeParse(c.req.query('style')).data : undefined, style = chosen ?? current.style;
      // A shared screen shows the gym's language and formats, whoever opened it.
      return c.html(withLocale(personLocale(null, context.gym), () => leaderboardPage({ gymName: gym.name, scheme: brandScheme(gym.branding, 'display'), board,
        path: chosen ? styledPath(path, chosen) : path, t, style, draw: leaderboardBoards[style],
        ...(switcher ? { switcher: { path } } : {}) })), 200);
    }),
    route({ method: 'get', path: displayPagePaths.leaderboardPhoto, permission: { kind: 'public' }, middleware: options.access ?? displayAccess(),
      request: { params: photoParams }, responses: { ...displayPageResponses, 200: { description: 'A member\'s photo on the leaderboard',
        content: { 'image/jpeg': binary, 'image/png': binary, 'image/webp': binary } } } }, async (c) => {
      const context = c.get('context'), gymId = context.gym.gymId, { token, photo } = c.req.valid('param');
      const current = await settings.read(gymId), uploadsFor = uploads();
      if (!current.enabled || !current.showPhotos || !uploadsFor) throw new AppError('not_found', 'Not found.');
      const file = await readLeaderboardPhoto({ query, uploadsFor, gymId, timezone: context.gym.timezone, token, reference: photo,
        includeMinors: current.includeMinors, now: context.clock.now() });
      // The image is shown inside the page; opened on its own it can run nothing.
      setPolicy(c, ["default-src 'none'", 'sandbox', "frame-ancestors 'none'"]);
      return c.body(file.body, 200, { 'Content-Type': file.contentType, 'Content-Length': String(file.body.byteLength), 'X-Content-Type-Options': 'nosniff' });
    }),
    route({ method: 'get', path: displayRefreshScriptPath, permission: { kind: 'public' }, middleware: displayScriptHeaders,
      responses: { 200: { description: 'The script of a display page that refreshes itself' } } }, (c) => {
      c.header('Content-Type', 'text/javascript; charset=utf-8');
      return c.body(displayRefreshBrowserScript);
    }),
    route({ ...leaderboardSettings, responses: json('The leaderboard settings', leaderboardSettings.response) },
      async (c) => { const { gymId } = staffGym(c); return c.json({ data: await withUndated(gymId, await settings.read(gymId)) }, 200); }),
    route({ ...updateLeaderboardSettings,
      request: { body: { required: true, content: { 'application/json': { schema: updateLeaderboardSettings.body } } } },
      responses: json('The saved leaderboard settings', updateLeaderboardSettings.response) },
    async (c) => { const actor = staffGym(c); return c.json({ data: await withUndated(actor.gymId, await settings.update(actor, c.req.valid('json'))) }, 200); }),
  ];
}
export const routes = createLeaderboardRoutes();
export const tiles = createLeaderboardTiles();
