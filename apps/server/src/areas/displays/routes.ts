// SPDX-License-Identifier: AGPL-3.0-only
import type { RouteRegistration } from '../../core/registry.js';
import { createHubRoutes } from './hub.routes.js';
import { routes as linkRoutes } from './link.routes.js';
import { routes as leaderboardRoutes, tiles as leaderboardTiles } from './leaderboard.routes.js';
import { routes as documentRoutes, tiles as documentTiles } from './documents.routes.js';
import { routes as timerRoutes, tiles as timerTiles } from './timers.routes.js';
import type { DisplayTileProvider } from './tiles.js';

/** Every hub tile provider, each from its own page's route file. */
export const tileProviders: readonly DisplayTileProvider[] = [leaderboardTiles, documentTiles, timerTiles];
export const routes: readonly RouteRegistration[] = [
  ...linkRoutes, ...createHubRoutes({ providers: tileProviders }), ...leaderboardRoutes, ...documentRoutes, ...timerRoutes,
];
