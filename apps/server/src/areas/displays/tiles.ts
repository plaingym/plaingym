// SPDX-License-Identifier: AGPL-3.0-only
import type { Clock, Translator } from '@plaingym/shared';

/** One tile on the display hub: a page the display link opens. */
export interface DisplayTile {
  /** Unique on the hub, such as `leaderboard`, `document:<id>` or `timer:<key>`. */
  readonly id: string;
  readonly kind: 'leaderboard' | 'document' | 'timer';
  readonly title: string;
  /** A line under the title, such as a timer's rounds or a document's kind. */
  readonly detail?: string;
  /** The page's path under the display link (`displayPagePath`). */
  readonly href: string;
}
/** What a tile provider knows about the request: the resolved gym and the link's token, for building its paths. */
export interface DisplayTileContext {
  readonly gymId: string;
  readonly timezone: string;
  readonly token: string;
  readonly clock: Clock;
  readonly t: Translator;
}
/**
 * The hub asks each provider for its tiles, in `order`, and shows them in that order. A provider whose feature is off
 * (the leaderboard while switched off) gives none.
 */
export interface DisplayTileProvider {
  readonly id: string;
  readonly order: number;
  tiles(context: DisplayTileContext): Promise<readonly DisplayTile[]>;
}
