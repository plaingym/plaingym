// SPDX-License-Identifier: AGPL-3.0-only
import type { Page, Response, TestInfo } from '@playwright/test';
import { test, expect, demoClient, type RecordId } from '../support.js';
import { accessibleLayout } from '../responsive.js';
import { deliverStripeEvent, fakeStripe, stripeOrigin } from '../portal.js';

// Signed-link credentials stay out of traces.
test.use({ trace: 'off', screenshot: 'off' });

async function check(page: Page, info: TestInfo, name: string) {
  await expect(page.locator('[role=status]').filter({ hasText: /Loading/ })).toHaveCount(0);
  await accessibleLayout(page, info, name);
  await info.attach(name, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
}

// The demo sandbox has billing live against the fake Stripe, and its student login is the household's payer. Each width
// makes its own lesson type and pack, and private lessons are turned off again afterwards if they were off.
for (const width of [360, 1280]) {
  test(`private lessons turned on, a lesson pack created and sold at the desk, and bought in the portal at ${width}px`, async ({ browser, sandboxes }, info) => {
    test.setTimeout(240_000);
    const sandbox = sandboxes[0]!, owner = await demoClient(sandbox, 'owner'), student = await demoClient(sandbox, 'student');
    const before = (await owner.json<{ data: { enabled: boolean } }>('/api/settings/private-lessons')).data;
    const memberId = (await student.json<{ data: { memberId: string } }>('/api/portal/context')).data.memberId;
    const suffix = width + ' ' + crypto.randomUUID().slice(0, 8), typeName = 'Pack lessons ' + suffix, packName = 'Five privates ' + suffix;
    const staff = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width === 360, ignoreHTTPSErrors: true });
    const portal = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width === 360, ignoreHTTPSErrors: true });
    try {
      await owner.browser(staff); const page = await staff.newPage();
      // Settings → Private lessons turns them on.
      await page.goto(sandbox.origin + '/admin/settings#settingsSections.settings.private-lessons');
      const lessons = page.locator('section[id="settingsSections.settings.private-lessons"]');
      if (!before.enabled) {
        await lessons.getByLabel('Private lessons on', { exact: true }).check();
        await lessons.getByRole('button', { name: 'Save private lesson settings', exact: true }).click();
        await expect(lessons.getByText('Private lesson settings saved.', { exact: true })).toBeVisible();
      }
      await expect(lessons.getByLabel('Private lessons on', { exact: true })).toBeChecked();
      const type = (await owner.json<{ data: RecordId }>('/api/privates/lesson-types', 'POST', { name: typeName, durationMinutes: 60 })).data;

      // Settings → Private lesson packs creates the pack, choosing its lesson type from the catalog.
      await page.goto(sandbox.origin + '/admin/settings#settingsSections.privates.packs');
      const packs = page.locator('section[id="settingsSections.privates.packs"]');
      await packs.getByRole('button', { name: 'Create private lesson pack', exact: true }).click();
      const editor = page.getByRole('dialog', { name: 'Create private lesson pack', exact: true });
      await editor.getByLabel('Lesson type', { exact: true }).selectOption(type.id);
      await editor.getByLabel('Name', { exact: true }).fill(packName);
      await editor.getByLabel(/^Price \(/).fill('120');
      await editor.getByLabel('Lessons', { exact: true }).fill('5');
      await check(page, info, `pack-editor-${width}`);
      await editor.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(packs.getByRole('heading', { name: packName, exact: true })).toBeVisible();
      await check(page, info, `pack-settings-${width}`);
      const pack = (await owner.json<{ data: (RecordId & { name: string })[] }>('/api/privates/packs?limit=100')).data.find(row => row.name === packName)!;

      // The member's Private lessons tab sells it as an invoice.
      await page.goto(sandbox.origin + '/admin/members/' + memberId + '#memberTabs.privates.packs');
      const panel = page.getByRole('tabpanel', { name: 'Private lessons', exact: true });
      await panel.getByRole('button', { name: 'Sell a pack', exact: true }).click();
      const sale = page.getByRole('dialog', { name: 'Sell a pack', exact: true });
      await sale.getByLabel('Private lesson pack', { exact: true }).selectOption(pack.id);
      await check(page, info, `pack-sale-${width}`);
      await sale.getByRole('button', { name: 'Sell a pack', exact: true }).click();
      const invoice = page.getByRole('dialog', { name: 'Invoice', exact: true });
      await expect(invoice.getByRole('button', { name: 'Record cash or check' })).toBeVisible();
      await check(page, info, `pack-sale-invoice-${width}`);
      await invoice.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);

      // The payer buys the same pack in the portal, with the price it lists.
      await student.browser(portal); const member = await portal.newPage();
      const packsPage = sandbox.origin + '/portal/privates/packs';
      const offer = member.getByRole('listitem').filter({ hasText: packName });
      const buy = async () => {
        const answered = member.waitForResponse((response: Response) => response.request().method() === 'POST'
          && new URL(response.url()).pathname === `/api/portal/privates/packs/${pack.id}/buy`);
        await offer.getByRole('button', { name: /^Buy / }).click();
        // The page leaves for Checkout as soon as it has the answer, so only its status is read here.
        expect((await answered).status()).toBe(200);
        await member.waitForURL(url => url.origin === stripeOrigin);
      };
      /** The household's open invoices, as its payer reads them. */
      const open = async () => (await student.json<{ data: (RecordId & { status: string })[] }>('/api/portal/invoices?status=open&limit=100'))
        .data.map(row => row.id).sort();
      await member.goto(packsPage);
      await expect(offer).toContainText('$120.00');
      await check(member, info, `portal-packs-${width}`);
      const unpaid = await open();
      await buy();
      const issued = await open();
      expect(issued.filter(id => !unpaid.includes(id))).toHaveLength(1);
      // Leaving Checkout comes back to the packs page, and buying again continues the same invoice.
      await member.getByRole('link', { name: 'Back', exact: true }).click();
      await member.waitForURL(url => url.origin === sandbox.origin && url.pathname === '/portal/privates/packs');
      await buy();
      expect(await open()).toEqual(issued);
      const sessionId = new URL(member.url()).pathname.split('/').pop()!;
      await member.getByLabel('Card number', { exact: true }).fill('4242 4242 4242 4242');
      await member.getByRole('button', { name: 'Pay', exact: true }).click();
      await member.waitForURL(url => url.origin === sandbox.origin && url.pathname.startsWith('/l/'));
      // The fake Checkout sends no webhook itself; the signed completion records the payment and grants the lessons.
      const session = await fakeStripe().json<Record<string, unknown>>('/v1/checkout/sessions/' + sessionId);
      expect(session).toMatchObject({ status: 'complete', metadata: { gym_id: sandbox.gymId } });
      await deliverStripeEvent('checkout.session.completed', session);
      const [bought] = issued.filter(id => !unpaid.includes(id));
      await expect.poll(async () => (await student.json<{ data: { invoice: { status: string } } }>('/api/portal/invoices/' + bought)).data.invoice.status,
        { timeout: 60_000 }).toBe('paid');
      await expect.poll(async () => (await owner.json<{ data: { balances: { lessonTypeName: string; balance: number }[] } }>(
        `/api/privates/members/${memberId}/credits`)).data.balances.find(row => row.lessonTypeName === typeName)?.balance ?? 0,
      { timeout: 60_000 }).toBe(5);
      const credit = member.getByRole('listitem').filter({ hasText: typeName }).filter({ hasText: '5 lessons left' });
      // The grant has landed, so the page lists the credits once it has loaded.
      await member.goto(packsPage);
      await expect(credit).toBeVisible();
      await check(member, info, `portal-credits-${width}`);
    } finally {
      await staff.close(); await portal.close();
      if (!before.enabled) {
        const now = (await owner.json<{ data: { revision: number } }>('/api/settings/private-lessons')).data;
        await owner.json('/api/settings/private-lessons', 'PATCH', { enabled: false, revision: now.revision });
      }
    }
  });
}
