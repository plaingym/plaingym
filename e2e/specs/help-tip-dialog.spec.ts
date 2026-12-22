// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, gymOrigin } from '../support.js';

// A help tip inside a modal dialog, tapped on a real touch screen: the waiver editor has one. Nothing is published.
test.use({ hasTouch: true });

test('a tap inside a dialog closes only its help tip, and a tap on the backdrop also asks about unsaved changes', async ({ install, page, context }) => {
  await install.clients.owner.browser(context);
  const dialog = page.getByRole('dialog', { name: 'New template', exact: true });
  const tip = page.getByRole('dialog', { name: 'Versions', exact: true });
  const question = dialog.getByRole('alert').filter({ hasText: 'Discard your unsaved changes?' });
  const openTip = async () => {
    await dialog.getByRole('button', { name: 'More about Versions', exact: true }).tap();
    await expect(tip).toBeVisible();
  };
  // A phone's dialog fills the screen; a wider one leaves a backdrop around it.
  for (const size of [{ width: 360, height: 740 }, { width: 1280, height: 800 }]) {
    await page.setViewportSize(size);
    await page.goto(gymOrigin + '/admin/waivers');
    await page.getByRole('button', { name: 'New template', exact: true }).tap();
    await dialog.getByLabel('Template name', { exact: true }).fill('Unsaved draft');

    await openTip();
    await dialog.getByRole('heading', { name: 'New template', exact: true }).tap();
    await expect(tip).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(question).toHaveCount(0);

    const box = (await dialog.boundingBox())!;
    if (size.width < 640) {
      expect(box).toEqual({ x: 0, y: 0, ...size });
      continue;
    }
    expect(box.x).toBeGreaterThan(20);
    await openTip();
    await page.touchscreen.tap(10, 10);
    await expect(tip).toBeHidden();
    await expect(dialog).toBeVisible();
    await expect(question).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Keep editing', exact: true })).toBeFocused();
  }
});
