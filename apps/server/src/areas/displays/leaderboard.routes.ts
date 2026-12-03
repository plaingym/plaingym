// SPDX-License-Identifier: AGPL-3.0-only
import type { RouteRegistration } from '../../core/registry.js';
import type { DisplayTileProvider } from './tiles.js';

/**
 * The weekly check-in leaderboard: its page under the display link (`displayPagePaths.leaderboard`, behind
 * `displayAccess()`) and its settings API (`displayContracts.leaderboardSettings`, under `displays.manage`).
 */
export const routes: readonly RouteRegistration[] = [];
/** The leaderboard's hub tile, shown only while the leaderboard is on. */
export const tiles: DisplayTileProvider = { id: 'leaderboard', order: 10, tiles: async () => [] };
