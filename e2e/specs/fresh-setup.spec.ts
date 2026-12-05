// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, Client, gymOrigin, password } from '../support.js';
import { accessibleLayout, reachable, sizes } from '../responsive.js';
import { check, viewports } from './mobile-screens.js';

// The fresh-setup project runs before any test can initialize the install fixture.
test('phone-first fresh wizard completes with disabled discovery, reachable actions and axe A/AA at three sizes', async ({ page }, info) => {
  test.setTimeout(240_000);
  const guest = new Client(gymOrigin);
  const status = await guest.request<{ data: { currentStep: number; completed: boolean } }>('/api/setup');
  expect(status.status, status.text).toBe(200);
  expect(status.body.data).toMatchObject({ currentStep: 0, completed: false });
  // A valid request with a bad snapshot reaches the runtime's restore coordinator without starting a restore.
  const restore = await guest.request('/api/setup/restore', 'POST', {
    choice: 'restore', snapshotPrefix: 'invalid-snapshot', privateKey: 'AGE-SECRET-KEY-1TEST',
    source: { endpoint: 'https://s3.example.invalid', region: 'auto', bucket: 'backups', accessKeyId: 'test', secretAccessKey: 'test' },
  }, { 'x-setup-token': process.env.E2E_SETUP_TOKEN! });
  expect(restore.status, restore.text).toBe(400);
  expect(restore.body).toMatchObject({ error: { code: 'invalid_request', message: 'Invalid snapshot prefix' } });
  const probes: string[] = [];
  const requests: string[] = [];
  const capture = async (name: string, width: number) => {
    if (viewports.some(({ viewport }) => viewport.width === width)) await check(page, info, `setup-${name}-${width}`);
    else {
      await accessibleLayout(page, info, `setup-${name}-${width}`);
      await page.screenshot({ path: info.outputPath(`${name}-${width}.png`), fullPage: true });
    }
  };
  // Paths and error messages only: setup tokens and request/response bodies are credentials.
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    requests.push(`request ${request.method()} ${path}`);
    if (path === '/api/demo' || path === '/api/demo/status') probes.push(path);
  });
  page.on('requestfailed', request => requests.push(`failed ${new URL(request.url()).pathname} ${request.failure()?.errorText}`));
  page.on('response', response => requests.push(`response ${response.status()} ${new URL(response.url()).pathname}`));
  // The first screen comes before any gym exists: the country fills the language and currency, kept in the browser, and
  // the wizard starts again in the chosen language at once.
  await page.setViewportSize(sizes[0]!);
  await page.goto(gymOrigin + '/setup#token=' + process.env.E2E_SETUP_TOKEN);
  await expect(page.getByRole('heading', { name: 'Where is your gym?', exact: true })).toBeVisible();
  for (const size of sizes) { await page.setViewportSize(size); await capture('country', size.width); }
  await page.getByRole('combobox', { name: 'Country', exact: true }).fill('Brasil');
  await page.getByRole('option', { name: 'Brazil (Brasil)', exact: true }).click();
  await expect(page.getByLabel('Language', { exact: true })).toHaveValue('pt-BR');
  await expect(page.getByLabel('Billing currency (three letters)', { exact: true })).toHaveValue('BRL');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Começar do zero ou restaurar um backup', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
  for (const size of sizes) { await page.setViewportSize(size); await capture('start-pt-BR', size.width); }
  await page.getByRole('button', { name: 'Mudar país', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Onde fica sua academia?', exact: true })).toBeVisible();
  for (const size of sizes) { await page.setViewportSize(size); await capture('country-pt-BR', size.width); }
  await page.getByRole('combobox', { name: 'País', exact: true }).fill('Estados Unidos');
  // In Portuguese the country's own name shows beside it.
  await page.getByRole('option', { name: 'Estados Unidos (United States)', exact: true }).click();
  await expect(page.getByLabel('Idioma', { exact: true })).toHaveValue('en');
  await page.getByRole('button', { name: 'Continuar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Start fresh or restore a backup', exact: true })).toBeVisible();
  await expect(page.getByText('United States · English · USD', { exact: true })).toBeVisible();
  // Nothing about the gym was saved: the choice waits in the browser for the gym details.
  expect((await guest.json<{ data: { currentStep: number } }>('/api/setup')).data.currentStep).toBe(0);
  probes.length = 0;
  for (const { width, height } of sizes) {
    await page.goto('about:blank');
    await page.setViewportSize({ width, height });
    const [response] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === '/api/demo'),
      page.goto(gymOrigin + '/setup#token=' + process.env.E2E_SETUP_TOKEN),
    ]).catch(async error => {
      await info.attach('setup-discovery-requests', { body: requests.join('\n'), contentType: 'text/plain' });
      throw error;
    });
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({ data: { mode: 'disabled' } });
    await expect(page.getByRole('heading', { name: 'Start fresh or restore a backup', exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Try again', exact: true })).toHaveCount(0);
    await capture('start', width);
    await page.getByRole('button', { name: 'Restore a backup', exact: true }).click();
    await expect(page.getByLabel('Snapshot ID or snapshots/ID/ prefix')).toBeVisible();
    await reachable(page.getByRole('button', { name: 'Restore a backup', exact: true }), page);
    await capture('restore', width);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await page.getByRole('button', { name: 'Start fresh', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Create your owner account', exact: true })).toBeVisible();
    await expect(page.getByRole('alert')).toHaveCount(0);
  }
  expect(probes).toEqual(['/api/demo', '/api/demo', '/api/demo']);
  expect((await guest.json<{ data: { currentStep: number } }>('/api/setup')).data.currentStep).toBe(0);
  const checkStep = async (name: string, action: string) => {
    for (const size of sizes) {
      await page.setViewportSize(size);
      await page.evaluate(() => scrollTo(0, 0));
      await reachable(page.getByRole('button', { name: action, exact: true }), page);
      const actions = page.getByRole('group', { name: 'Setup actions', exact: true });
      await expect(actions).toHaveCount(1);
      for (const button of await actions.getByRole('button').all()) await reachable(button, page);
      await capture(name, size.width);
    }
    await page.setViewportSize(sizes[0]!);
  };
  await checkStep('owner', 'Save and continue');
  await page.getByLabel('Your name', { exact: true }).fill('QA Owner');
  await page.getByLabel('Email address', { exact: true }).fill('owner@example.invalid');
  await page.getByLabel('Password (12–128 characters)', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Save and continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Gym details', exact: true })).toBeVisible();
  await checkStep('gym', 'Save and continue');
  // An invalid save stays on this screen and preserves the owner's input.
  await page.getByRole('button', { name: 'Save and continue', exact: true }).click();
  await expect(page.getByLabel('Gym name', { exact: true })).toBeFocused();
  await page.getByLabel('Gym name', { exact: true }).fill('QA academy');
  await page.getByLabel('Timezone', { exact: true }).fill('UTC');
  await page.getByRole('button', { name: 'Save and continue', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: /Brazilian Jiu-Jitsu/ })).toBeVisible();
  await checkStep('packs', 'Save and continue');
  await page.getByRole('checkbox', { name: /Brazilian Jiu-Jitsu/ }).check();
  await page.getByRole('button', { name: 'Save and continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Your website', exact: true })).toBeVisible();
  await checkStep('website', 'Save and continue');
  await page.getByRole('radio', { name: 'I already have a website', exact: true }).check();
  await page.getByRole('button', { name: 'Save and continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Email delivery', exact: true })).toBeVisible();
  await expect(page.getByLabel('SMTP hostname', { exact: true })).toHaveAccessibleDescription(/Your sending service's SMTP server/);
  await expect(page.getByLabel('Sender email address', { exact: true })).toHaveAccessibleDescription(/The From address, on a domain your sending service has verified/);
  await page.getByLabel('SMTP port', { exact: true }).fill('2525');
  await page.getByRole('checkbox', { name: /Use implicit TLS/ }).check();
  await expect(page.getByText(/Implicit TLS is on, but the port isn't 465/)).toBeVisible();
  await checkStep('email', 'Send test email and save');
  await page.getByRole('button', { name: 'Skip email configuration', exact: true }).click();
  // The optional Google page sits between email and payments on an install whose configuration doesn't set Google.
  await expect(page.getByRole('heading', { name: 'Google sign-in (optional)', exact: true })).toBeVisible();
  await checkStep('google', 'Save Google client');
  await page.getByRole('button', { name: 'Skip Google sign-in', exact: true }).click();
  // The payments step belongs to the payment integration; exercise its existing skip unchanged.
  await expect(page.getByLabel('Restricted Stripe key', { exact: true })).toBeVisible();
  await checkStep('payments', 'Validate and connect');
  await page.getByRole('button', { name: 'Set up later', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Protect your gym with backups', exact: true })).toBeVisible();
  await checkStep('backups', 'Generate backup key');
  await page.getByRole('button', { name: 'Set up later', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Import or start fresh', exact: true })).toBeVisible();
  await checkStep('finish', 'Start fresh');
  await page.getByRole('button', { name: 'Import a CSV', exact: true }).click();
  await expect(page.getByLabel('CSV file (UTF-8, up to 20 MB)', { exact: true })).toBeVisible();
  await checkStep('import', 'Back');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Start fresh', exact: true }).click();
  await expect(page.getByText('Setup is complete. Billing and member emails are off until you turn them on.', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Setup complete', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open admin', exact: true })).toHaveAttribute('href', '/admin');
  // The shard's later fixtures must see a completed install rather than initialize it again.
  const completed = await guest.request('/api/setup');
  expect(completed.status, completed.text).toBe(404);
  for (const { width, height } of sizes) {
    await page.setViewportSize({ width, height });
    await capture('complete', width);
  }
  expect(probes).toEqual(['/api/demo', '/api/demo', '/api/demo']);
});

