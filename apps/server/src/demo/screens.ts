// SPDX-License-Identifier: AGPL-3.0-only
import type { forGym } from '@plaingym/db';
import { displayPagePath } from '@plaingym/shared/contracts';
import { createDisplayDocumentService } from '../areas/displays/documents.js';
import { createLeaderboardSettingsService } from '../areas/displays/leaderboard.js';
import { createDisplayLinkService } from '../areas/displays/link.js';
import { createTimerService } from '../areas/timers/service.js';
import { demoCreed, demoTimers } from './seed/displays.js';

/** The gym display pages a sandbox's start page and demo menu link to. */
export const demoScreens = ['display', 'leaderboard', 'creed', 'timer'] as const;
export type DemoScreen = (typeof demoScreens)[number];

/**
 * Where the start page's or the demo menu's link to one of the gym's displays leads: the page under this gym's own
 * display link as it is now, so no page of the app has to hold the token. A private copy's owner may change the
 * displays: a page that is gone leads to the display's first page, and with the link off, to the start page.
 */
export async function demoScreenPath(gymId: string, screen: DemoScreen, scope?: typeof forGym): Promise<string> {
  const options = scope ? { scope } : {};
  const { link } = await createDisplayLinkService(options).read(gymId);
  if (!link) return '/demo';
  const hub = displayPagePath(link.token);
  if (screen === 'leaderboard')
    return (await createLeaderboardSettingsService(options).read(gymId)).enabled ? displayPagePath(link.token, 'leaderboard') : hub;
  if (screen === 'creed') {
    const texts = (await createDisplayDocumentService(options).list(gymId)).filter((document) => document.kind === 'text');
    const creed = texts.find((document) => document.title === demoCreed.title) ?? texts[0];
    return creed ? displayPagePath(link.token, 'document', creed.id) : hub;
  }
  if (screen === 'timer') {
    const timers = await createTimerService(options).list(gymId);
    const timer = timers.find((row) => row.name === demoTimers[0]!.name) ?? timers[0];
    return timer ? displayPagePath(link.token, 'timer', timer.publicKey) : hub;
  }
  return hub;
}
