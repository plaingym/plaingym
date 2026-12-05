// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { forGym, gyms } from '@plaingym/db';
import { displayPagePath } from '@plaingym/shared/contracts';
import { createDisplayDocumentService } from '../areas/displays/documents.js';
import { createLeaderboardSettingsService } from '../areas/displays/leaderboard.js';
import { createDisplayLinkService } from '../areas/displays/link.js';
import { createTimerService } from '../areas/timers/service.js';
import { sandboxFlavourId, sandboxSettings } from './config.js';
import { currentDemoGym } from './request.js';
import { demoFlavours } from './seed/flavours/index.js';

/** The gym display pages a sandbox's start page and demo menu link to. */
export const demoScreens = ['display', 'leaderboard', 'creed', 'timer'] as const;
export type DemoScreen = (typeof demoScreens)[number];

/** The flavour the gym was seeded as (its settings name it; none is the default). Nothing for an id no flavour has now. */
async function flavourOfGym(gymId: string, scope: typeof forGym) {
  const gym = currentDemoGym(gymId) ?? (await scope(gymId, (tx) => tx.select().from(gyms).where(eq(gyms.id, gymId))))[0];
  return demoFlavours.get(sandboxFlavourId(sandboxSettings(gym?.settings) ?? {}));
}

/**
 * Where the start page's or the demo menu's link to one of the gym's displays leads: the page under this gym's own
 * display link as it is now, so no page of the app has to hold the token. The creed and timer links look for the creed
 * title and first timer name of the gym's own flavour. A private copy's owner may change the displays: without those,
 * the link leads to the first text document or timer, without any to the display's first page, and with the link off,
 * to the start page.
 */
export async function demoScreenPath(gymId: string, screen: DemoScreen, scope?: typeof forGym): Promise<string> {
  const options = scope ? { scope } : {};
  const { link } = await createDisplayLinkService(options).read(gymId);
  if (!link) return '/demo';
  const hub = displayPagePath(link.token);
  if (screen === 'leaderboard')
    return (await createLeaderboardSettingsService(options).read(gymId)).enabled ? displayPagePath(link.token, 'leaderboard') : hub;
  if (screen === 'creed') {
    const title = (await flavourOfGym(gymId, scope ?? forGym))?.creed.title;
    const texts = (await createDisplayDocumentService(options).list(gymId)).filter((document) => document.kind === 'text');
    const creed = texts.find((document) => document.title === title) ?? texts[0];
    return creed ? displayPagePath(link.token, 'document', creed.id) : hub;
  }
  if (screen === 'timer') {
    const name = (await flavourOfGym(gymId, scope ?? forGym))?.timers[0]?.name;
    const timers = await createTimerService(options).list(gymId);
    const timer = timers.find((row) => row.name === name) ?? timers[0];
    return timer ? displayPagePath(link.token, 'timer', timer.publicKey) : hub;
  }
  return hub;
}
