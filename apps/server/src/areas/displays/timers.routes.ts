// SPDX-License-Identifier: AGPL-3.0-only
import type { RouteRegistration } from '../../core/registry.js';
import type { DisplayTileProvider } from './tiles.js';

/**
 * The gym's timers under the display link: the timer page with its controls (`displayPagePaths.timer`) and its run
 * action (`timerScreenContracts.displayRun`), both behind `displayAccess()`. Only that gym's timers, only run actions.
 */
export const routes: readonly RouteRegistration[] = [];
/** A hub tile for each of the gym's timers. */
export const tiles: DisplayTileProvider = { id: 'timers', order: 30, tiles: async () => [] };
