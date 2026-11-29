// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, gymOrigin, type Person, type RecordId } from '../support.js';
import { accessibleLayout } from '../responsive.js';

// The install's gym has private lessons off: the member's private lesson tab still lists credits, and offers no sale.
for (const width of [360, 1280]) {
  test(`private lesson credits tab at ${width}px`, async ({ browser, install }, info) => {
    const owner = install.clients.owner;
    const home = (await owner.json<{ data: RecordId }>('/api/households', 'POST', { name: `Privates ${width} family` })).data;
    const member = (await owner.json<{ data: Person }>('/api/members', 'POST', { householdId: home.id, firstName: 'Private', lastName: String(width), status: 'active' })).data;
    const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width === 360, ignoreHTTPSErrors: true });
    await owner.browser(context); const page = await context.newPage();
    try {
      await page.goto(gymOrigin + '/admin/members/' + member.id + '#memberTabs.privates.packs');
      const panel = page.getByRole('tabpanel', { name: 'Private lessons', exact: true });
      await expect(panel.getByText('No private lesson credits yet.')).toBeVisible();
      await expect(panel.getByText(/^Private lessons are off\./)).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Sell a pack', exact: true })).toHaveCount(0);
      await expect(page.locator('[role=status]').filter({ hasText: /Loading/ })).toHaveCount(0);
      await accessibleLayout(page, info, 'private-credits-' + width);
      await info.attach('private-credits-' + width, { body: await panel.screenshot(), contentType: 'image/png' });
    } finally { await context.close(); }
  });
}
