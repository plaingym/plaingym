// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, clientAddress, gymOrigin, type Client } from '../support.js';
import { accessibleLayout } from '../responsive.js';

// Both flows run through the admin screens of the ordinary gym, and put back what they change: other specs share the stack.

interface Timer { id: string; name: string; revision: number; run: { status: string } }
interface LinkState { link: { token: string } | null; revision: number }
interface Leaderboard { enabled: boolean; includeMinors: boolean; style: string; showPhotos: boolean; revision: number }
const styleNames: Record<string, string> = { list: 'List', podium: 'Podium', pips: 'Pips', week_grid: 'Week grid', race: 'Race', pulse: 'Gym pulse' };

const timers = async (owner: Client) => (await owner.json<{ data: Timer[] }>('/api/timers')).data;
const displayLink = async (owner: Client) => (await owner.json<{ data: LinkState }>('/api/displays/link')).data;
const leaderboard = async (owner: Client) => (await owner.json<{ data: Leaderboard }>('/api/displays/leaderboard')).data;
async function setLeaderboard(owner: Client, enabled: boolean, includeMinors: boolean, style?: string) {
  const { revision } = await leaderboard(owner);
  await owner.json('/api/displays/leaderboard', 'PUT', { enabled, includeMinors, ...(style ? { style } : {}), revision });
}

for (const width of [360, 1280]) {
  test(`the owner adds, starts, pauses and removes a round timer at ${width}px`, async ({ page, install }, info) => {
    const owner = install.clients.owner, name = `Floor timer ${width}`;
    const named = async () => (await timers(owner)).filter((timer) => timer.name === name);
    await page.setViewportSize({ width, height: 800 });
    await page.context().setExtraHTTPHeaders({ 'x-forwarded-for': clientAddress() });
    await owner.browser(page.context());
    try {
      await page.goto(gymOrigin + '/admin/settings#settingsSections.timers.settings');
      const section = page.locator('section[id="settingsSections.timers.settings"]');
      await section.getByRole('button', { name: 'Add timer', exact: true }).click();
      const form = page.getByRole('dialog', { name: 'New timer', exact: true });
      await form.getByLabel('Name', { exact: true }).fill(name);
      await form.getByLabel('Rounds', { exact: true }).fill('3');
      await form.getByLabel('Round length', { exact: true }).fill('3:00');
      await form.getByLabel('Rest between rounds', { exact: true }).fill('1:00');
      await accessibleLayout(page, info, `new-timer-${width}`);
      await form.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(form).toBeHidden();
      await expect(section.getByText(`Saved ${name}.`, { exact: true })).toBeVisible();

      const card = section.getByRole('region', { name, exact: true });
      await expect(card.getByText('3 rounds of 3:00, 1:00 rest between', { exact: true })).toBeVisible();
      await expect(card.getByText('Ready', { exact: true })).toBeVisible();
      await card.getByRole('button', { name: 'Start', exact: true }).click();
      await expect(card.getByText('Round 1 of 3', { exact: true })).toBeVisible();
      await card.getByRole('button', { name: 'Pause', exact: true }).click();
      await expect(card.getByRole('button', { name: 'Resume', exact: true })).toBeEnabled();
      await expect(card.getByText('Round 1 of 3 · Paused', { exact: true })).toBeVisible();
      expect((await named()).map((timer) => timer.run.status)).toEqual(['paused']);
      await accessibleLayout(page, info, `timers-${width}`);

      await card.getByRole('button', { name: 'Delete', exact: true }).click();
      await page.getByRole('dialog', { name: 'Delete timer', exact: true }).getByRole('button', { name: 'Delete timer', exact: true }).click();
      await expect(card).toHaveCount(0);
      await expect(section.getByText(`Deleted ${name}.`, { exact: true })).toBeVisible();
      expect(await named()).toEqual([]);
    } finally {
      for (const timer of await named()) await owner.json('/api/timers/' + timer.id, 'DELETE', { revision: timer.revision });
    }
  });

  test(`the owner turns the leaderboard on and a screen opens it through the display link at ${width}px`, async ({ page, browser, install }, info) => {
    const owner = install.clients.owner;
    const linkBefore = await displayLink(owner), before = await leaderboard(owner);
    let screenContext: Awaited<ReturnType<typeof browser.newContext>> | undefined;
    try {
      // The switch is turned on through the screen, so it starts off.
      if (before.enabled) await setLeaderboard(owner, false, before.includeMinors);
      await page.setViewportSize({ width, height: 800 });
      await page.context().setExtraHTTPHeaders({ 'x-forwarded-for': clientAddress() });
      await owner.browser(page.context());
      await page.goto(gymOrigin + '/admin/settings#settingsSections.displays.link');
      const section = page.locator('section[id="settingsSections.displays.link"]');
      const openDisplay = section.getByRole('link', { name: 'Open display', exact: true });
      if (!linkBefore.link) {
        await section.getByRole('button', { name: 'Create display link', exact: true }).click();
        await expect(openDisplay).toBeVisible();
        // A new link moves the revision the leaderboard panel saves with, and the panel may not have read it yet:
        // a save before then is refused as a conflict. Loading the screen afresh starts the panel from the new one.
        await page.reload();
      }
      await expect(openDisplay).toBeVisible();

      const panel = section.getByRole('region', { name: 'Weekly leaderboard', exact: true });
      const enabled = panel.getByRole('checkbox', { name: 'Show the leaderboard', exact: true });
      await expect(enabled).not.toBeChecked();
      await enabled.check();
      // The board style: one radio per style, the gym's own checked; the screen draws the one saved.
      const styles = panel.getByRole('group', { name: 'Board style', exact: true });
      await expect(styles.getByRole('radio')).toHaveCount(6);
      await expect(styles.getByRole('radio', { name: styleNames[before.style], exact: true })).toBeChecked();
      const pickedStyle = before.style === 'list' ? 'podium' : 'list';
      await styles.getByRole('radio', { name: styleNames[pickedStyle], exact: true }).check();
      await panel.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(panel.getByText('Leaderboard settings saved.', { exact: true })).toBeVisible();
      const openLeaderboard = panel.getByRole('link', { name: 'Open leaderboard', exact: true });
      await expect(openLeaderboard).toBeVisible();
      expect(await leaderboard(owner)).toMatchObject({ enabled: true, style: pickedStyle });
      // The photo switch shows the gym's stored choice, laid out with the rest of the panel at this width.
      const photos = panel.getByRole('checkbox', { name: 'Show member photos', exact: true });
      await expect(photos).toBeVisible();
      if (before.showPhotos) await expect(photos).toBeChecked(); else await expect(photos).not.toBeChecked();
      await accessibleLayout(page, info, `gym-displays-${width}`);
      const hubUrl = (await openDisplay.getAttribute('href'))!, boardUrl = (await openLeaderboard.getAttribute('href'))!;

      // The gym's screen has the display link and no sign-in.
      screenContext = await browser.newContext({ viewport: { width, height: 800 }, ignoreHTTPSErrors: true,
        extraHTTPHeaders: { 'x-forwarded-for': clientAddress() } });
      const screen = await screenContext.newPage();
      await screen.goto(hubUrl);
      await screen.getByRole('navigation', { name: 'Pages on this display', exact: true }).locator('a[data-kind="leaderboard"]').click();
      await expect(screen).toHaveURL(boardUrl);
      await expect(screen.getByRole('heading', { level: 1, name: "This week's check-ins", exact: true })).toBeVisible();
      await expect(screen.locator('[data-week]')).toBeVisible();
      await expect(screen.locator(`[data-board="${pickedStyle}"]`)).toHaveCount(1);
      await expect(screen.getByRole('button', { name: 'Pause updates', exact: true })).toBeVisible();
      await accessibleLayout(screen, info, `display-leaderboard-${width}`);
    } finally {
      await screenContext?.close();
      const now = await leaderboard(owner);
      if (now.enabled !== before.enabled || now.includeMinors !== before.includeMinors || now.style !== before.style) {
        await setLeaderboard(owner, before.enabled, before.includeMinors, before.style);
      }
      const link = await displayLink(owner);
      if (!linkBefore.link && link.link) await owner.json('/api/displays/link', 'DELETE', { revision: link.revision });
    }
  });
}
