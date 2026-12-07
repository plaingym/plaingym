// SPDX-License-Identifier: AGPL-3.0-only
import { Client, test, expect, clientAddress, demoClient, type Person, type RecordId } from '../support.js';

// The device token and the signed photo link are credentials, so they stay out of traces. `trace` applies to a whole
// file, which is why this test has its own.
test.use({ trace: 'off' });

test.beforeAll(async () => {
  test.setTimeout(180_000);
  const client = new Client('https://demo.localhost');
  await expect.poll(async () => (await client.request<{ data?: { showcase?: string } }>('/api/demo')).body?.data?.showcase ?? '',
    { timeout: 150_000, intervals: [2_000], message: 'The showcase is ready' }).not.toBe('');
});

test('in a private copy at 360px, the kiosk loads a member photo from the object storage', async ({ page, sandboxes }) => {
  const sandbox = sandboxes[0]!, owner = await demoClient(sandbox, 'owner');
  const member = (await owner.json<{ data: Person[] }>('/api/members?search=Tobi')).data
    .find((person) => person.firstName === 'Tobi' && person.lastName === 'Adeyemi')!;
  const home = (await owner.json<{ data: RecordId }>('/api/households/' + member.householdId)).data;
  await owner.json('/api/households/' + member.householdId + '/pin', 'PUT', { revision: home.revision, pin: '5937' });
  await page.context().setExtraHTTPHeaders({ 'x-forwarded-for': clientAddress() });
  await page.setViewportSize({ width: 360, height: 900 });
  await page.goto(sandbox.origin + '/kiosk#token=' + sandbox.kioskToken);
  await page.getByRole('button', { name: 'Name and PIN', exact: true }).click();
  await page.getByLabel('Your name', { exact: true }).fill('Tobi Adeyemi');
  await page.getByLabel('Household PIN', { exact: true }).fill('5937');
  await page.getByRole('button', { name: 'Find me', exact: true }).click();
  await expect(page.getByRole('heading', { name: "Who's checking in?", exact: true })).toBeVisible();
  // The signed link is a credential: only its origin and the picture's width are compared. A policy violation fails the test.
  const photo = page.locator('main img[src^="https://s3.localhost/"]').first();
  await expect.poll(() => photo.evaluate((image: HTMLImageElement) => image.complete ? image.naturalWidth : 0)).toBeGreaterThan(0);
});
