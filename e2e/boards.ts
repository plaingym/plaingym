// SPDX-License-Identifier: AGPL-3.0-only
import type { Page } from '@playwright/test';
import { localDate, weekStartOf } from './dates.js';
import { Client, expect, test } from './support.js';

// The demo's showcase in a run that crosses into a new day or week. A board counts only its own week; demo gyms keep UTC.

export const showcase = 'https://showcase.demo.localhost';

/**
 * When the showcase's board was filled: the demo fills a gym's board as it makes it the showcase, a day before the expiry
 * it then names. Read it before opening a board, since a showcase replaced in between is filled later, never earlier.
 */
export async function showcaseFilledAt() {
  const demo = await new Client(showcase).json<{ data: { expiresAt: string } }>('/api/demo');
  return Date.parse(demo.data.expiresAt) - 86_400_000;
}

/**
 * Checks that the board `page` shows lists ten places, and says whether it does. A demo gym's sample check-ins are of the
 * week it was filled in, so once that week has turned its board lists only the check-ins made since: none on the showcase,
 * which gains none, until the demo's next showcase takes over. Only then, with the board's week later than the week of
 * `filledAt`, are fewer places accepted; without `filledAt`, never.
 */
export async function listsPlaces(page: Page, filledAt?: number, timeout?: number) {
  const board = page.locator('[data-board]');
  await expect(board).toBeAttached();
  const places = board.locator('li[data-place]');
  if (filledAt !== undefined && (await page.locator('[data-week]').getAttribute('data-week'))! > weekStartOf(filledAt, 'UTC')
    && await places.count() < 10) return false;
  await expect(places).toHaveCount(10, timeout === undefined ? {} : { timeout });
  return true;
}

/**
 * Waits, once a showcase is ready, for one that lasts `limit` more: the demo replaces it when the date turns, which
 * changes its display links under a test that holds one. A wait adds to the test's time limit.
 */
export async function awaitLastingShowcase(limit: number) {
  const lasts = async () => localDate(await showcaseFilledAt(), 'UTC') === localDate(Date.now() + limit, 'UTC');
  if (await lasts()) return;
  // Up to `limit` for the day to end, then as long as a showcase may take to be ready.
  const wait = limit + 150_000;
  test.setTimeout(test.info().timeout + wait);
  await expect.poll(lasts, { timeout: wait, intervals: [5_000], message: 'The new day\'s showcase takes over' }).toBe(true);
}
