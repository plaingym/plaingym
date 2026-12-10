// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect, gymOrigin } from '../support.js';
import { accessibleLayout } from '../responsive.js';

// A person's own language at phone and desktop widths, in English and in Portuguese, against fixture answers: the server's
// own routes and rules are covered by its tests; here the screens, the saves they send and the reload into the language.
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const gymId = id(1), userId = id(2), householdId = id(3), memberId = id(4), childId = id(5);
const gym = (switcher = true) => ({ id: gymId, name: 'Language Test Gym', timezone: 'UTC', currency: 'USD', enabledModules: [], language: 'en',
  ...(switcher ? {} : { languageSwitcher: false }) });
const list = (data: unknown[]) => ({ data, pagination: { limit: 100, offset: 0, total: data.length } });
const sms = { phoneValid: false, phoneE164: null, notices: null, announcements: null };
const notFound = { status: 404, json: { error: { code: 'not_found' } } };

for (const width of [360, 1280]) {
  test(`a member chooses their own language in the portal at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const own = { id: memberId, firstName: 'Pat', lastName: 'Rivera', email: null, phone: null, sms, dateOfBirth: '1980-04-02', photoKey: null,
      status: 'active', emergencyContacts: [], language: null as string | null, manageable: true, revision: 1 };
    const child = { ...own, id: childId, firstName: 'Kim', dateOfBirth: '2016-06-01' };
    const writes: { path: string; household: string | null; body: unknown }[] = [];
    await page.route('**/api/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (path === '/api/demo') return route.fulfill({ json: { data: { mode: 'disabled' } } });
      if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: { gym: gym(),
        ...(own.language ? { language: own.language } : {}),
        session: { userId, displayName: 'Pat Rivera', roles: [], member: true }, login: { password: true, magicLink: false } } } });
      if (path === '/api/portal/households') return route.fulfill({ json: { data: { current: householdId, households: [{ householdId, name: 'Rivera household', role: 'payer' }] } } });
      if (path === '/api/portal/context') return route.fulfill({ json: { householdId, data: { role: 'payer', memberId } } });
      if (request.method() === 'PUT' && path.endsWith('/language')) {
        writes.push({ path, household: await request.headerValue('x-portal-household'), body: request.postDataJSON() });
        const target = path.includes(childId) ? child : own;
        target.language = request.postDataJSON().language; target.revision++;
        return route.fulfill({ json: { householdId, data: target } });
      }
      if (path === '/api/portal/household') return route.fulfill({ json: { householdId, data: { id: householdId, name: 'Rivera household',
        email: 'pat@example.test', phone: null, sms: { phoneValid: false, phoneE164: null, notices: null }, address: {}, billingDay: 1, revision: 1 } } });
      if (path === '/api/portal/members') return route.fulfill({ json: { householdId, ...list([own, child]) } });
      if (path === `/api/portal/members/${memberId}`) return route.fulfill({ json: { householdId, data: own } });
      if (path.endsWith('/memberships')) return route.fulfill({ json: { householdId, ...list([]) } });
      return route.fulfill(notFound);
    });
    await page.goto(gymOrigin + '/portal/household');
    // The payer sets a child's language on the household page, in the child's closed details; the portal stays as it is.
    await page.locator('summary[aria-label="Details and settings for Kim Rivera"]').click();
    const childLanguage = page.getByLabel('Language for Kim Rivera');
    await expect(childLanguage).toHaveValue('');
    await expect(childLanguage.locator('option').first()).toHaveText('Gym default (English)');
    await childLanguage.selectOption('pt-BR');
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toEqual({ path: `/api/portal/members/${childId}/language`, household: householdId, body: { language: 'pt-BR', revision: 1 } });
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');

    // The header's account menu saves the member's own language, and the portal reloads in it.
    await page.locator('[aria-controls="account-menu"]').click();
    const menuLanguage = page.locator('#account-menu').getByLabel('Language');
    await expect(menuLanguage).toHaveValue('');
    await accessibleLayout(page, info, 'portal-language-menu-en-' + width);
    await info.attach('portal-language-menu-en-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    await menuLanguage.selectOption('pt-BR');
    await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
    expect(writes[1]).toEqual({ path: `/api/portal/members/${memberId}/language`, household: householdId, body: { language: 'pt-BR', revision: 1 } });
    await page.locator('[aria-controls="account-menu"]').click();
    await expect(page.locator('#account-menu').getByLabel('Idioma')).toHaveValue('pt-BR');
    await expect(page.locator('#account-menu').getByRole('button', { name: 'Sair' })).toBeVisible();
    await accessibleLayout(page, info, 'portal-language-menu-pt-BR-' + width);
    await info.attach('portal-language-menu-pt-BR-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  });

  test(`a visitor switches the sign-in page's language, unless the gym turned it off, at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    let switcher = true;
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url()), path = url.pathname;
      if (path === '/api/demo') return route.fulfill({ json: { data: { mode: 'disabled' } } });
      // The server keeps a listed `?lang=` while the switcher is on; this fixture answers as it would.
      const chosen = switcher ? url.searchParams.get('lang') : null;
      if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: { gym: gym(switcher), ...(chosen ? { language: chosen } : {}),
        session: null, login: { password: true, magicLink: false } } } });
      return route.fulfill(notFound);
    });
    await page.goto(gymOrigin + '/login');
    const language = page.getByLabel('Language', { exact: true });
    await expect(language).toHaveValue('en');
    await accessibleLayout(page, info, 'sign-in-language-en-' + width);
    await info.attach('sign-in-language-en-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    await language.selectOption('pt-BR');
    await expect(page).toHaveURL(/\/login\?lang=pt-BR$/);
    // The sign-in page's choice is marked as one to keep after signing in, under both names on an HTTPS install.
    expect((await page.context().cookies()).filter(cookie => cookie.name.endsWith('lang_choice'))
      .map(cookie => [cookie.name, cookie.value, cookie.secure]).sort()).toEqual([['__Host-lang_choice', 'pt-BR', true], ['lang_choice', 'pt-BR', false]]);
    await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
    await expect(page.getByText('Entre na sua academia')).toBeVisible();
    await expect(page.getByLabel('Idioma', { exact: true })).toHaveValue('pt-BR');
    await accessibleLayout(page, info, 'sign-in-language-pt-BR-' + width);
    await info.attach('sign-in-language-pt-BR-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });

    switcher = false;
    await page.goto(gymOrigin + '/login');
    await expect(page.getByLabel('Password', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Language', { exact: true })).toHaveCount(0);
  });

  test(`a password sign-in answered in a saved language opens the admin in it at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    let signedIn = false;
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/demo') return route.fulfill({ json: { data: { mode: 'disabled' } } });
      if (path === '/api/auth/sign-in/email') { signedIn = true; return route.fulfill({ json: {} }); }
      if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: { gym: gym(), language: signedIn ? 'pt-BR' : 'en',
        session: signedIn ? { userId, displayName: 'Owner', roles: ['owner'], member: false } : null, login: { password: true, magicLink: false } } } });
      return route.fulfill(notFound);
    });
    await page.goto(gymOrigin + '/login');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await page.getByLabel('Email address').fill('owner@example.invalid');
    await page.getByLabel('Password', { exact: true }).fill('a-password-123');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page).toHaveURL(/\/admin$/);
    await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
    await info.attach('admin-after-sign-in-pt-BR-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  });

  test(`a staff user chooses their own admin language at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    let own: string | null = null;
    const saves: unknown[] = [];
    await page.route('**/api/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (path === '/api/demo') return route.fulfill({ json: { data: { mode: 'disabled' } } });
      if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: { gym: gym(), ...(own ? { language: own } : {}),
        session: { userId, displayName: 'Owner', roles: ['owner'], member: false }, login: { password: true, magicLink: false, google: false } } } });
      if (path === '/api/account/language') { saves.push(request.postDataJSON()); own = request.postDataJSON().language; return route.fulfill({ json: { data: { language: own } } }); }
      if (path === '/api/account') return route.fulfill({ json: { data: { email: 'owner@example.invalid', password: true, googleLinked: false, roles: ['owner'],
        households: [], pendingEmail: null, emailChange: 'no_email', emailChangeProof: 'password', language: own } } });
      return route.fulfill(notFound);
    });
    await page.goto(gymOrigin + '/admin/account');
    await page.locator('[aria-controls="account-menu"]').click();
    const language = page.locator('#account-menu').getByLabel('Language');
    await expect(language).toHaveValue('');
    await expect(page.locator('#account-menu').getByText('Only you see the admin in this language.')).toBeVisible();
    await accessibleLayout(page, info, 'admin-language-en-' + width);
    await info.attach('admin-language-en-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    await language.selectOption('pt-BR');
    await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
    expect(saves).toEqual([{ language: 'pt-BR' }]);
    await page.locator('[aria-controls="account-menu"]').click();
    await expect(page.locator('#account-menu').getByLabel('Idioma')).toHaveValue('pt-BR');
    await accessibleLayout(page, info, 'admin-language-pt-BR-' + width);
    await info.attach('admin-language-pt-BR-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
  });
}

for (const [width, pick, saved, shown] of [[360, 'pt-BR', 'pt-BR', 'pt-BR'], [360, '', null, 'en'], [1280, 'pt-BR', 'pt-BR', 'pt-BR']] as const) {
  test(`a staff user with no language saved chooses ${pick || 'the gym\'s default'} over the sign-in page's choice at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    // The browser keeps the choice until the save, as the server's cookie does.
    let kept = true;
    const saves: unknown[] = [];
    await page.route('**/api/**', async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (path === '/api/demo') return route.fulfill({ json: { data: { mode: 'disabled' } } });
      if (path === '/api/auth/bootstrap') return route.fulfill({ json: { data: { gym: gym(), language: kept ? 'pt-BR' : shown,
        session: { userId, displayName: 'Owner', roles: ['owner'], member: false }, login: { password: true, magicLink: false, google: false } } } });
      if (path === '/api/account/language') { saves.push(request.postDataJSON()); kept = false; return route.fulfill({ json: { data: { language: saved } } }); }
      if (path === '/api/account') return route.fulfill({ json: { data: { email: 'owner@example.invalid', password: true, googleLinked: false, roles: ['owner'],
        households: [], pendingEmail: null, emailChange: 'no_email', emailChangeProof: 'password', language: kept ? null : saved } } });
      return route.fulfill(notFound);
    });
    await page.goto(gymOrigin + '/admin/account');
    await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
    await page.locator('[aria-controls="account-menu"]').click();
    const language = page.locator('#account-menu').getByLabel('Idioma');
    await expect(language.locator('option:checked')).toHaveText('Português (navegador)');
    // The closed select shows the whole option: its text, padding and arrow fit the menu.
    expect(await language.evaluate((select: HTMLSelectElement) => {
      const style = getComputedStyle(select), context = document.createElement('canvas').getContext('2d')!;
      context.font = `${style.fontSize} ${style.fontFamily}`;
      return select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20 - context.measureText(select.selectedOptions[0]!.text).width;
    })).toBeGreaterThanOrEqual(0);
    await accessibleLayout(page, info, 'admin-kept-language-' + width);
    await info.attach('admin-kept-language-' + width, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    // The save makes the app load the page again: wait for that load, so the reload below can't meet it. `lang` alone
    // doesn't tell, as the page can show `shown` before the choice.
    const reloaded = page.waitForEvent('load');
    await language.selectOption(pick);
    await reloaded;
    await expect(page.locator('html')).toHaveAttribute('lang', shown);
    expect(saves).toEqual([{ language: saved }]);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', shown);
    await page.locator('[aria-controls="account-menu"]').click();
    await expect(page.locator('#account-menu').getByLabel(shown === 'en' ? 'Language' : 'Idioma')).toHaveValue(pick);
  });
}
