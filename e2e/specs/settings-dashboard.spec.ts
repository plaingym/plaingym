// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, gymOrigin } from '../support.js';
import { accessibleThemes } from '../responsive.js';

// With a country, so the getting-started panel goes once the roster is ready.
const gym = { id: '00000000-0000-7000-8000-000000000001', name: 'A gym getting ready for its first members', timezone: 'UTC', currency: 'USD', enabledModules: ['website'],
  language: 'en', region: 'US' };
const session = { userId: '00000000-0000-7000-8000-000000000002', displayName: 'Owner', roles: ['owner'], member: false };
const settings = { id: gym.id, name: gym.name, timezone: 'UTC', currency: 'USD', slug: 'first-gym', address: {}, branding: { primaryColor: '#155e55' },
  websiteEnabled: true, existingSiteUrl: null, bookingWindowDays: 14, cancellationCutoffMinutes: 60,
  billingEnabled: false, bankDebitsEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false, smsDailyCap: 1000, retryDays: [3, 7], dropInChargeTypeId: null, revision: 3,
  language: 'en', region: 'US', languageSwitcher: true, createdAt: '2026-11-01T12:00:00Z', updatedAt: '2026-11-01T12:00:00Z' };
const integrations = { revision: 3, sandbox: false, integrationsEditable: true, paymentsEditable: true,
  sms: { configured: false, provider: 'twilio', unreadable: false, accountSid: null, authKind: null, from: null, messagingServiceSid: null },
  email: { source: 'none', unreadable: false, googleConfigured: false, host: null, port: null, security: null, from: null,
    signIn: { password: true, magicLink: false }, signInAfterSave: { password: false, magicLink: true }, signInAfterRemove: null, removeBlocked: false },
  payments: { configured: true, mode: 'live', webhookRegistered: true, accountLocked: false, testData: null, importedCustomersOnly: false },
  backups: null,
};
const publicSite = { revision: 3, tagline: null, about: null, phone: null, email: null,
  primaryColor: '#155e55', accentColor: '#e3eeec', logo: false, logoVersion: null, photos: [] };
const google = { source: 'none', editable: false, unreadable: false, clientId: null, clientSecretSet: false, removeBlocked: false, revision: 3 };
/** A message key shown instead of its text. */
const rawKey = /(?:settings|setup|dashboard)\/[a-z-]+:/;

// Fixtures exercise the production bundle without adding data to the shared install.
for (const width of [360, 1280]) test(`settings sections and an empty dashboard at ${width}px in both themes`, async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width, height: 800 });
  let rosterReady = false;
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/demo') return route.fulfill({ json: { data: { mode: 'disabled' } } });
    if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: { gym, session, login: { password: true, magicLink: false } } } });
    if (path === '/api/settings') return route.fulfill(route.request().method() === 'GET' ? { json: { data: settings } }
      : { status: 500, json: { error: { code: 'internal_error' } } });
    if (path === '/api/settings/go-live') return route.fulfill({ json: { data: { revision: 3, billingEnabled: false, memberEmailsEnabled: false,
      memberSmsEnabled: false,
      items: [{ id: 'members_imported', status: rosterReady ? 'ready' : 'needs_attention', message: 'Add your first members.' },
        { id: 'reconciliation_complete', status: 'needs_attention', modeChanged: true, message: 'Resolve pending payment attempts or refunds. The last check read Stripe test mode. Check restored payments again in live mode before turning billing on.' }],
      restoreReconciliation: { restoreId: '00000000-0000-7000-8000-000000000003', snapshotAt: '2026-11-01T12:00:00Z',
        checkedAt: '2026-11-02T12:00:00Z', inspected: 0, unresolved: 0, stripeConfigured: true, stripeMode: 'test' },
    } } });
    if (path === '/api/settings/integrations') return route.fulfill({ json: { data: integrations } });
    if (path === '/api/website') return route.fulfill({ json: { data: publicSite } });
    if (path === '/api/settings/integrations/google') return route.fulfill({ json: { data: google } });
    if (path === '/api/dashboard') return route.fulfill({ json: { data: { generatedAt: '2026-11-01T12:00:00Z', hasRankedPrograms: false,
      widgets: [{ id: 'active_members', titleKey: 'dashboard/dashboard:widget.active_members', status: 'ready', count: rosterReady ? 12 : 0 }] } } });
    // Unrelated sections' unavailable reads stay local and safely rendered.
    return route.fulfill({ status: 404, json: { error: { code: 'not_found' } } });
  });
  await page.goto(gymOrigin + '/admin/settings');
  const menu = page.getByRole('navigation', { name: 'Settings sections' });
  await expect(menu.getByRole('link').first()).toHaveText('Gym details');
  await expect(menu.getByRole('link', { name: 'Google sign-in' })).toHaveCount(0);
  await expect(page.locator('main section[id]').first()).toHaveAttribute('id', 'settingsSections.settings.general');
  // The brand color and the three optional Brand colors, each once and only in Gym details.
  await expect(page.locator('input[type="color"]')).toHaveCount(4);
  await expect(page.locator('input[type="color"][name="primaryColor"]')).toHaveCount(1);
  const modeNote = page.getByRole('note').filter({ hasText: 'The last check read Stripe test mode.' });
  await expect(modeNote).toHaveCount(2);
  await expect(modeNote.first()).toContainText('again in live mode before turning billing on');
  await expect(modeNote.first()).toContainText('Resolve pending payment attempts or refunds.');
  await expect(page.getByLabel('Logo storage key')).toHaveCount(0);
  await expect(page.getByText('Advanced logo settings', { exact: true })).toHaveCount(0);
  const details = page.getByRole('form', { name: 'Gym details', exact: true });
  await details.getByRole('button', { name: 'Save changes' }).click();
  const failure = page.getByRole('alert').filter({ hasText: 'Unable to save or load settings.' }).first();
  await expect(failure).toHaveAttribute('data-variant', 'error');
  await expect(failure).toBeFocused();
  await accessibleThemes(page, info, 'settings-sections-failure-' + width);
  await menu.getByRole('link', { name: 'Go-live', exact: true }).click();
  await expect(page).toHaveURL(/#settingsSections.settings.go-live$/);
  await page.goto(gymOrigin + '/admin');
  await expect(page.getByRole('heading', { name: 'Get your gym ready' })).toBeVisible();
  for (const name of ['Add classes', 'Add membership plans', 'Add members', 'Import members', 'Review go-live checklist'])
    await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
  // A new gym shows no zero tiles beside its first steps.
  await expect(page.getByRole('heading', { name: 'Active members' })).toHaveCount(0);
  await accessibleThemes(page, info, 'dashboard-getting-started-' + width);
  await page.getByRole('link', { name: 'Review go-live checklist', exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/settings#settingsSections.settings.go-live$/);
  const goLive = page.locator('section[id="settingsSections.settings.go-live"]');
  await expect(goLive).toBeFocused();
  await expect(goLive).toBeInViewport();
  const headerBottom = await page.locator('header').first().evaluate(header => header.getBoundingClientRect().bottom);
  await expect.poll(async () => (await goLive.getByRole('heading', { name: 'Go-live', exact: true }).boundingBox())?.y ?? -1)
    .toBeGreaterThanOrEqual(headerBottom);
  await accessibleThemes(page, info, 'settings-go-live-from-dashboard-' + width);
  rosterReady = true;
  await page.goto(gymOrigin + '/admin');
  await expect(page.getByRole('heading', { name: 'Active members' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Get your gym ready' })).toHaveCount(0);
});

// A Brazilian gym, from fixtures: Portuguese runs longer than English, so these are checked on a phone.
const brazil = { ...gym, language: 'pt-BR', region: 'BR', currency: 'BRL', timezone: 'America/Sao_Paulo' };

for (const width of [360, 1280]) test(`language and region with no country and a stored language no pack has at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 800 });
  let stored = { ...settings, language: 'xx-YY', region: null as string | null };
  const saves: unknown[] = [];
  const others: Record<string, unknown> = { '/api/settings/integrations': integrations, '/api/website': publicSite, '/api/settings/integrations/google': google,
    '/api/settings/go-live': { revision: 3, billingEnabled: false, memberEmailsEnabled: false, memberSmsEnabled: false, items: [] },
    '/api/dashboard': { generatedAt: '2026-11-01T12:00:00Z', hasRankedPrograms: false,
      widgets: [{ id: 'active_members', titleKey: 'dashboard/dashboard:widget.active_members', status: 'ready', count: 12 }] } };
  // While set, the reads of two panels below the linked one wait for it, so their failures arrive after the link has landed.
  let lateReads: Promise<void> | null = null;
  const latePanels: Record<string, string> = { '/api/kiosk/devices': 'settingsSections.kiosk.devices', '/api/displays/link': 'settingsSections.displays.link' };
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (path === '/api/demo') return route.fulfill({ json: { data: { mode: 'disabled' } } });
    if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: { gym: { id: gym.id, name: gym.name, timezone: 'UTC', currency: 'USD',
      enabledModules: ['website'], language: 'en' }, session, login: { password: true, magicLink: false } } } });
    if (Object.hasOwn(latePanels, path)) await lateReads;
    if (path === '/api/settings/language') {
      const body = request.postDataJSON();
      saves.push(body);
      stored = { ...stored, ...body, revision: body.revision + 1 };
      return route.fulfill({ json: { data: stored } });
    }
    if (path === '/api/settings') return route.fulfill({ json: { data: stored } });
    if (Object.hasOwn(others, path)) return route.fulfill({ json: { data: others[path] } });
    return route.fulfill({ status: 404, json: { error: { code: 'not_found' } } });
  });
  await page.goto(gymOrigin + '/admin/settings');
  const form = page.getByRole('form', { name: 'Language and region' });
  const language = form.getByLabel('Language', { exact: true });
  await expect(language).toHaveValue('xx-YY');
  await expect(language.locator('option:checked')).toHaveText('xx-YY');
  await form.getByLabel('Billing currency').fill('CAD');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await expect(form.getByRole('alert')).toHaveText('The app no longer has the language xx-YY. Choose another to save these settings.');
  expect(saves).toEqual([]);
  await accessibleThemes(page, info, 'language-region-unlisted-' + width);
  // With a shipped language chosen, the currency saves without a country; the language change loads the page again.
  await language.selectOption('en');
  // The fields already read as chosen before the page loads again, so wait for that load before leaving the page.
  const reloaded = page.waitForEvent('load');
  await form.getByRole('button', { name: 'Save changes' }).click();
  await reloaded;
  await expect.poll(() => saves).toEqual([{ revision: 3, language: 'en', region: null, currency: 'CAD', languageSwitcher: true }]);
  await expect(language).toHaveValue('en');
  await expect(form.getByLabel('Billing currency')).toHaveValue('CAD');
  // With the country the only thing left, the dashboard says so and its link lands on this panel, below the settings above it.
  await page.goto(gymOrigin + '/admin');
  await expect(page.getByRole('heading', { name: 'Add your gym\'s country' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Get your gym ready' })).toHaveCount(0);
  await accessibleThemes(page, info, 'dashboard-country-only-' + width);
  let releaseReads = () => {};
  lateReads = new Promise<void>(resolve => { releaseReads = resolve; });
  await page.getByRole('link', { name: 'Choose your country', exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/settings#language-and-region$/);
  await expect(form).toBeFocused();
  const headerBottom = await page.locator('header').first().evaluate(header => header.getBoundingClientRect().bottom);
  const title = form.getByRole('heading', { name: 'Language and region' });
  await expect(title).toBeInViewport();
  await expect.poll(async () => (await title.boundingBox())?.y ?? -1).toBeGreaterThanOrEqual(headerBottom);
  // The later panels' reads fail now. Each says so where it is, and the page stays on the panel the link opened.
  releaseReads();
  for (const section of Object.values(latePanels)) await expect(page.locator(`section[id="${section}"]`).getByRole('alert')).toBeAttached();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(form).toBeFocused();
  await expect(title).toBeInViewport();
  await accessibleThemes(page, info, 'settings-language-region-from-dashboard-' + width);
});

test('settings and an empty dashboard in Brazilian Portuguese at 360px in both themes', async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/demo') return route.fulfill({ json: { data: { mode: 'disabled' } } });
    if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: { gym: brazil, session, login: { password: true, magicLink: false } } } });
    if (path === '/api/settings') return route.fulfill({ json: { data: { ...settings, language: 'pt-BR', region: 'BR', currency: 'BRL', timezone: brazil.timezone } } });
    if (path === '/api/settings/go-live') return route.fulfill({ json: { data: { revision: 3, billingEnabled: false, memberEmailsEnabled: false,
      memberSmsEnabled: false, items: [{ id: 'members_imported', status: 'needs_attention', message: 'Adicione seus primeiros alunos.' }] } } });
    if (path === '/api/settings/integrations') return route.fulfill({ json: { data: integrations } });
    if (path === '/api/website') return route.fulfill({ json: { data: publicSite } });
    if (path === '/api/settings/integrations/google') return route.fulfill({ json: { data: google } });
    if (path === '/api/dashboard') return route.fulfill({ json: { data: { generatedAt: '2026-11-01T12:00:00Z', hasRankedPrograms: false,
      widgets: [{ id: 'active_members', titleKey: 'dashboard/dashboard:widget.active_members', status: 'ready', count: 0 }] } } });
    return route.fulfill({ status: 404, json: { error: { code: 'not_found' } } });
  });
  await page.goto(gymOrigin + '/admin/settings');
  await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
  const menu = page.getByRole('navigation', { name: 'Seções das configurações' });
  await expect(menu.getByRole('link').first()).toHaveText('Dados da academia');
  await expect(page.getByRole('form', { name: 'Dados da academia', exact: true })).toBeVisible();
  await expect(page.locator('section[id="settingsSections.settings.go-live"]').getByRole('heading', { name: 'Entrada no ar', exact: true })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(rawKey);
  await accessibleThemes(page, info, 'settings-sections-pt-BR-360');
  await page.goto(gymOrigin + '/admin');
  await expect(page.getByRole('heading', { name: 'Prepare sua academia' })).toBeVisible();
  for (const name of ['Adicionar aulas', 'Adicionar planos', 'Adicionar alunos', 'Importar alunos', 'Revisar a lista de entrada no ar'])
    await expect(page.getByRole('link', { name, exact: true })).toBeVisible();
  await expect(page.locator('body')).not.toContainText(rawKey);
  await accessibleThemes(page, info, 'dashboard-getting-started-pt-BR-360');
});

test('the setup wizard’s steps in Brazilian Portuguese at 360px in both themes', async ({ page }, info) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 360, height: 800 });
  // The country screen's choice, which the wizard keeps in the browser until the gym details save it.
  await page.addInitScript(() => localStorage.setItem('setup.country', JSON.stringify({ region: 'BR', language: 'pt-BR', currency: 'BRL' })));
  let step = 1, googleSkipped = false;
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/demo') return route.fulfill({ json: { data: { mode: 'disabled' } } });
    if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: { gym: brazil, session, login: { password: true, magicLink: false } } } });
    if (path === '/api/setup') return route.fulfill({ json: { data: { currentStep: step, completedSteps: Array.from({ length: step }, (_, i) => i),
      completed: false, revision: 3, googleSkipped, backupsLater: false } } });
    if (path === '/api/content-packs/catalog') return route.fulfill({ json: { data: [] } });
    return route.fulfill({ status: 404, json: { error: { code: 'not_found' } } });
  });
  const screens = [
    { at: 1, skipped: false, heading: 'Crie sua conta de proprietário' },
    { at: 2, skipped: false, heading: 'Dados da academia' },
    { at: 3, skipped: false, heading: 'O que você ensina?' },
    { at: 4, skipped: false, heading: 'Seu site' },
    { at: 5, skipped: false, heading: 'Envio de e-mails' },
    { at: 6, skipped: false, heading: 'Entrada com o Google (opcional)' },
    { at: 6, skipped: true, heading: 'Pagamentos' },
    { at: 7, skipped: true, heading: 'Proteja sua academia com backups' },
    { at: 8, skipped: true, heading: 'Importar ou começar do zero' },
  ];
  for (const { at, skipped, heading } of screens) {
    step = at; googleSkipped = skipped;
    await page.goto(gymOrigin + '/setup');
    await expect(page.getByRole('heading', { name: 'Configure sua academia', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: heading, exact: true }).first()).toBeVisible();
    await expect(page.locator('body')).not.toContainText(rawKey);
    await accessibleThemes(page, info, `setup-pt-BR-${at}${skipped ? '' : '-first'}-360`);
  }
});

for (const width of [360, 1280]) test(`website saves after a brand color change at ${width}px`, async ({ page }, info) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width, height: 800 });
  let current = { ...settings }, saves = 0;
  let website = { revision: current.revision, tagline: 'Train together', about: null, phone: null, email: null,
    primaryColor: current.branding.primaryColor, accentColor: '#112233' as string | null, logo: false, logoVersion: null, photos: [] };
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/demo') return route.fulfill({ json: { data: { mode: 'disabled' } } });
    if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: { gym, session, login: { password: true, magicLink: false } } } });
    if (path === '/api/settings') {
      if (route.request().method() !== 'GET') {
        current = { ...current, ...route.request().postDataJSON(), revision: current.revision + 1 };
        website = { ...website, primaryColor: current.branding.primaryColor, revision: current.revision };
      }
      return route.fulfill({ json: { data: current } });
    }
    if (path === '/api/website') {
      if (route.request().method() === 'PUT') {
        saves++;
        const body = route.request().postDataJSON();
        expect(body).toMatchObject({ revision: current.revision, primaryColor: '#123456', tagline: 'Unsaved website text' });
        expect(body).not.toHaveProperty('accentColor');
        current = { ...current, revision: current.revision + 1 };
        website = { ...website, ...body, accentColor: null, revision: current.revision };
      }
      return route.fulfill({ json: { data: website } });
    }
    if (path === '/api/settings/integrations/google') return route.fulfill({ json: { data: { source: 'none', editable: false,
      unreadable: false, clientId: null, clientSecretSet: false, removeBlocked: false, revision: 3 } } });
    return route.fulfill({ status: 404, json: { error: { code: 'not_found' } } });
  });
  await page.goto(gymOrigin + '/admin/settings');
  await page.getByRole('textbox', { name: 'Tagline' }).fill('Unsaved website text');
  await page.getByRole('link', { name: 'Change your brand color in Gym details' }).click();
  await page.locator('input[type="color"][name="primaryColor"]').fill('#123456');
  await page.getByRole('form', { name: 'Gym details', exact: true }).getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Changes saved.', { exact: true })).toBeVisible();
  const websiteLink = page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Website', exact: true });
  await websiteLink.scrollIntoViewIfNeeded();
  const headerBottom = await page.getByRole('banner').evaluate(header => header.getBoundingClientRect().bottom);
  expect((await websiteLink.boundingBox())!.y).toBeGreaterThanOrEqual(headerBottom);
  await websiteLink.click();
  const save = page.getByRole('button', { name: 'Save website', exact: true });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.getByText('Website saved.', { exact: true })).toBeVisible();
  expect(saves).toBe(1);
  await accessibleThemes(page, info, 'website-after-brand-save-' + width);
});
