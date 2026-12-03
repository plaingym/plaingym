// SPDX-License-Identifier: AGPL-3.0-only
import type { RouteRegistration } from '../../core/registry.js';
import type { DisplayTileProvider } from './tiles.js';

/**
 * Gym documents: their pages and file route under the display link (`displayPagePaths.document` and `documentFile`,
 * behind `displayAccess()`) and their staff API (`displayContracts`, under `displays.manage`).
 */
export const routes: readonly RouteRegistration[] = [];
/** A hub tile for each document, in the gym's order. */
export const tiles: DisplayTileProvider = { id: 'documents', order: 20, tiles: async () => [] };
