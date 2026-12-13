// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import type { Browser, BrowserContext, Page, TestInfo } from '@playwright/test';
import { test, expect, Client, cached, clientAddress, createClass, demoClient, addDays, localDate, mondayOf, password, type Program, type RecordId } from '../support.js';
import { deliverStripeEvent, fakeStripe, stripeOrigin } from '../portal.js';
import { accessibleLayout } from '../responsive.js';

// The whole app in Brazilian Portuguese, with the real server behind every screen: an install of its own
// (`fresh.localhost`) is set up from the wizard for a gym in Brazil, then read at phone width by its owner, a member,
// a member who chose English, and the check-in kiosk. The visitor's switcher is checked on an English demo gym.
//
// Kiosk and join cookies, device tokens and sign-in cookies are bearer credentials: no traces, and the screenshots
// are the ones taken here, never of a screen that shows one. A member's QR check-in code is masked in them.
test.use({ trace: 'off', screenshot: 'off' });

const origin = 'https://fresh.localhost';
const zone = 'America/Sao_Paulo';
const phone = { width: 360, height: 740 };
const ownerEmail = 'owner@fresh.example.invalid';
const readers = { portuguese: 'bruno@fresh.example.invalid', english: 'taylor@fresh.example.invalid' } as const;
/** Text as a regular expression that matches exactly it. */
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A currency amount as Portuguese (Brazil) writes it, whichever space follows the symbol. */
const reais = (amount: string) => new RegExp('R\\$\\s' + escaped(amount));

type Tag = 'en' | 'pt-BR';
const localesDirectory = new URL('../../locales/', import.meta.url);
function readCatalog(tag: Tag) {
  const messages = new Map<string, string>();
  const directory = new URL(tag + '/', localesDirectory);
  for (const path of readdirSync(directory, { recursive: true, encoding: 'utf8' })) {
    if (!path.endsWith('.json')) continue;
    const namespace = path.replaceAll('\\', '/').slice(0, -'.json'.length);
    for (const [key, value] of Object.entries(JSON.parse(readFileSync(new URL(path.replaceAll('\\', '/'), directory), 'utf8')) as Record<string, string>)) {
      if (key !== '$comment') messages.set(namespace + ':' + key, value);
    }
  }
  return messages;
}
const catalogs = { en: readCatalog('en'), 'pt-BR': readCatalog('pt-BR') };
/** A catalog message with its placeholders filled in, so a spec names what it reads instead of repeating the wording. */
function message(tag: Tag, key: string, values: Record<string, string> = {}) {
  const text = catalogs[tag].get(key);
  if (text === undefined) throw new Error(`No ${tag} message ${key}`);
  return text.replace(/\{([a-zA-Z0-9_]+)\}/g, (placeholder, name: string) => values[name] ?? placeholder);
}
const pt = (key: string, values?: Record<string, string>) => message('pt-BR', key, values);

/**
 * English wording that has no place on a Portuguese screen: every English message the Portuguese catalogs word
 * differently, whole, and those with placeholders as patterns when enough fixed English is left to tell them apart.
 * Wording both languages share ("Menu", "Total") is left out, as are the languages' own names.
 */
const englishOnly = (() => {
  const shared = new Set(catalogs['pt-BR'].values());
  const languages = (JSON.parse(readFileSync(new URL('languages.json', localesDirectory), 'utf8')) as { languages: { name: string }[] }).languages;
  for (const { name } of languages) shared.add(name);
  const foreign = [...new Set(catalogs.en.values())].filter(text => !shared.has(text));
  const fixed = (text: string) => text.replace(/\{[a-zA-Z0-9_]+\}/g, '').replace(/[^A-Za-z]/g, '').length;
  return {
    whole: new Set(foreign.filter(text => !text.includes('{') && fixed(text) >= 3)),
    patterns: foreign.filter(text => text.includes('{') && fixed(text) >= 14)
      .map(text => new RegExp('^' + text.split(/\{[a-zA-Z0-9_]+\}/).map(escaped).join('.+') + '$')),
  };
})();
/** Lines of visible text, field hints and accessible names that read as English, or as a message key. */
async function leftovers(page: Page) {
  const lines = await page.evaluate(() => {
    const found = [document.title, ...document.body.innerText.split(/[\n\t]/)];
    for (const element of document.querySelectorAll('[aria-label], [placeholder], [title], img[alt]')) {
      for (const name of ['aria-label', 'placeholder', 'title', 'alt']) found.push(element.getAttribute(name) ?? '');
    }
    return found;
  });
  return [...new Set(lines.map(line => line.trim()).filter(line => line && (englishOnly.whole.has(line)
    || englishOnly.patterns.some(pattern => pattern.test(line)) || /(^|\s)[a-z-]+\/[a-z-]+:[A-Za-z]/.test(line))))];
}
/** A member's QR check-in code, on the portal or the admin's member tab, in either language. */
function checkInCodes(page: Page) {
  const named = (text: string) => new RegExp('^' + text.split('{name}').map(escaped).join('.+') + '$');
  return (['en', 'pt-BR'] as const).flatMap(tag => [page.getByAltText(message(tag, 'kiosk/qr:codeImage'), { exact: true }),
    page.getByAltText(named(message(tag, 'portal/checkin:codeImage')))]);
}
/**
 * Reads one screen as a phone shows it: its screenshot (attached), no sideways scrolling, 44 px targets and axe, and,
 * unless the gym's own records are in English, Portuguese throughout. Failures are collected, so one run shows them all.
 */
async function screen(page: Page, info: TestInfo, name: string, { wording = true } = {}) {
  await page.waitForLoadState('networkidle');
  await expect(page.locator('[data-loading]'), name).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: /^(Carregando|Loading)/ }), name).toHaveCount(0);
  const path = info.outputPath(name + '.png');
  await page.screenshot({ path, fullPage: true, mask: checkInCodes(page) });
  await info.attach(name, { path, contentType: 'image/png' });
  await expect.soft(page.locator('html'), name + ': document language').toHaveAttribute('lang', 'pt-BR');
  if (wording) expect.soft(await leftovers(page), name + ': English or message keys on a Portuguese screen').toEqual([]);
  const layout = await accessibleLayout(page, info, name).then(() => undefined, (error: unknown) => String(error));
  expect.soft(layout, name + ': layout and accessibility').toBeUndefined();
}
async function visit(page: Page, info: TestInfo, path: string, name: string, ready?: () => Promise<unknown>) {
  await page.goto(origin + path);
  await expect(page.locator('main').first(), name).toBeVisible();
  await ready?.();
  await screen(page, info, name);
}
/** A phone signed in as `client`, or signed out. */
async function openPhone(browser: Browser, client?: Client) {
  const context = await browser.newContext({ viewport: phone, hasTouch: true, ignoreHTTPSErrors: true, timezoneId: zone });
  if (client) await client.browser(context);
  return { context, page: await context.newPage() };
}
const signedIn = (cookie: string) => Object.assign(new Client(origin), { cookie });

interface Fixture {
  cookies: { owner: string; portuguese: string; english: string };
  memberId: string; householdId: string; invoiceId: string; dueOn: string; lessonTypeName: string; kioskToken: string;
  className: string;
}
/** The Brazilian gym's records, made once per run through the API after the wizard has set the install up. */
async function populate(): Promise<Fixture> {
  const status = await new Client(origin).request('/api/setup');
  expect(status.status, 'the wizard test sets this install up first').toBe(404);
  const owner = new Client(origin), guest = new Client(origin);
  await owner.login(ownerEmail);
  const gym = (await owner.json<{ data: { currency: string; timezone: string; language: string; region: string | null } }>('/api/settings')).data;
  expect(gym).toMatchObject({ currency: 'BRL', timezone: zone, language: 'pt-BR', region: 'BR' });
  const create = async <T = RecordId>(path: string, body: unknown) => (await owner.json<{ data: T }>(path, 'POST', body)).data;
  const switches = (await owner.json<{ data: { revision: number } }>('/api/settings/go-live')).data;
  await owner.json('/api/settings/go-live', 'PATCH', { revision: switches.revision, memberEmailsEnabled: true });
  const ranks = await create('/api/rank-systems', { name: 'Faixas de jiu-jítsu' });
  await create('/api/ranks', { rankSystemId: ranks.id, name: 'Faixa branca', position: 0, subRanks: [], criteria: [] });
  const program = await create<Program>('/api/programs', { name: 'Jiu-jítsu adulto', rankSystemId: ranks.id, active: true });
  const plan = await create('/api/billing/plans', { name: 'Plano mensal', amountCents: 15_000, currency: 'BRL', interval: 'monthly' });
  await create('/api/waivers/templates', { name: 'Termo de responsabilidade', kind: 'waiver', body: 'Treino por minha conta e risco.' });

  const person = async (firstName: string, lastName: string, email: string, language: Tag) => {
    const household = await create('/api/households', { name: 'Família ' + lastName, email });
    const member = await create('/api/members', { householdId: household.id, firstName, lastName, email, dateOfBirth: '1990-05-10', status: 'active' });
    await owner.json('/api/members/' + member.id, 'PATCH', { revision: member.revision, language });
    return { householdId: household.id, memberId: member.id, email };
  };
  const bruno = await person('Bruno', 'Souza', readers.portuguese, 'pt-BR');
  const taylor = await person('Taylor', 'Reed', readers.english, 'en');
  const held = (await owner.json<{ data: RecordId }>('/api/households/' + bruno.householdId)).data;
  await owner.json(`/api/households/${bruno.householdId}/pin`, 'PUT', { revision: held.revision, pin: '2468' });

  const today = localDate(Date.now(), zone), startsOn = addDays(today, 7), dueOn = addDays(today, 30);
  await create('/api/billing/memberships', { householdId: bruno.householdId, memberId: bruno.memberId, planId: plan.id, startsOn, nextDueOn: startsOn,
    firstPeriod: 'next_billing_date' });
  const invoice = await create('/api/billing/invoices/one-off', { householdId: bruno.householdId, dueOn, source: 'custom', description: 'Quimono',
    currency: 'BRL', amountCents: 15_000, taxRateIds: [] });

  // One class both readers book and staff cancel, so each gets a notice, and one that stays booked.
  const cancelled = await createClass(owner, 'Treino livre', { programId: program.id, capacity: 10 });
  for (const reader of [bruno, taylor]) {
    const booking = await create('/api/bookings', { memberId: reader.memberId, sessionId: cancelled.id, allowWaitlist: false });
    await owner.json(`/api/bookings/${booking.id}/cancel`, 'POST', { notify: true, channels: ['email'] });
  }
  const kept = await createClass(owner, 'Fundamentos', { programId: program.id, capacity: 10, leadMinutes: 50 * 60 });
  await create('/api/bookings', { memberId: bruno.memberId, sessionId: kept.id, allowWaitlist: false });

  const lessons = (await owner.json<{ data: { revision: number } }>('/api/settings/private-lessons')).data;
  await owner.json('/api/settings/private-lessons', 'PATCH', { revision: lessons.revision, enabled: true });
  const profile = await create('/api/staff/profiles', { displayName: 'Mestre Carlos' });
  const instructor = (await owner.json<{ data: RecordId }>('/api/privates/instructors/' + profile.id, 'PUT', { active: true })).data;
  await create(`/api/privates/instructors/${instructor.id}/windows`, { weekday: 1, startTime: '09:00', endTime: '12:00' });
  const lessonTypeName = 'Aula particular de jiu-jítsu';
  const lessonType = await create('/api/privates/lesson-types', { name: lessonTypeName, durationMinutes: 60, instructors: [{ instructorId: instructor.id, amountCents: 20_000 }] });
  const open = (await owner.json<{ data: { startsAt: string }[] }>(
    `/api/privates/open-times?lessonTypeId=${lessonType.id}&from=${addDays(today, 1)}&to=${addDays(today, 15)}&instructorId=${instructor.id}`)).data[0];
  expect(open, 'an open private lesson time').toBeTruthy();
  await create('/api/privates/bookings', { requestId: randomUUID(), memberId: bruno.memberId, lessonTypeId: lessonType.id, instructorId: instructor.id,
    startsAt: open!.startsAt, pay: 'gym' });

  const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
  await create('/api/links', { purpose: 'onboarding', householdId: bruno.householdId, expiresAt });
  await create('/api/link-campaigns', { name: 'Cadastro das famílias', purpose: 'onboarding', expiresAt, reminderSchedule: [], recipients: [{ householdId: taylor.householdId }] });
  const device = await create<{ token: string }>('/api/kiosk/devices', { name: 'Tablet da recepção' });

  const login = async (reader: { householdId: string; memberId: string; email: string }) => {
    const invitation = await create<{ invitationUrl: string }>(`/api/households/${reader.householdId}/portal-invitations`,
      { email: reader.email, delivery: 'print', scope: 'payer', memberId: reader.memberId });
    await guest.json('/api/portal/invitations/accept', 'POST', { token: new URL(invitation.invitationUrl).hash.slice(1), password });
    const client = new Client(origin);
    await client.login(reader.email);
    return client.cookie;
  };
  return { cookies: { owner: owner.cookie, portuguese: await login(bruno), english: await login(taylor) },
    memberId: bruno.memberId, householdId: bruno.householdId, invoiceId: invoice.id, dueOn, lessonTypeName, kioskToken: device.token, className: 'Treino livre' };
}
const gymRecords = () => cached('portuguese-gym', populate);

test('a fresh install picks Brazil and finishes setup in Portuguese', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const { context, page } = await openPhone(browser);
  const button = (key: string) => page.getByRole('button', { name: pt(key), exact: true });
  const heading = (key: string) => page.getByRole('heading', { name: pt(key), exact: true });
  const field = (key: string) => page.getByLabel(pt(key), { exact: true });
  try {
    await page.goto(origin + '/setup#token=' + process.env.E2E_SETUP_TOKEN);
    await expect(page.getByRole('heading', { name: message('en', 'setup/setup:step0'), exact: true })).toBeVisible();
    await page.getByRole('button', { name: message('en', 'setup/setup:fresh'), exact: true }).click();
    await expect(page.getByRole('heading', { name: message('en', 'setup/country:title'), exact: true })).toBeVisible();
    await page.getByRole('combobox', { name: message('en', 'setup/country:country'), exact: true }).fill('Brasil');
    await page.getByRole('option', { name: 'Brazil (Brasil)', exact: true }).click();
    await page.getByRole('button', { name: message('en', 'setup/country:continue'), exact: true }).click();
    await expect(heading('setup/setup:step1')).toBeVisible();
    await screen(page, info, 'setup-start');
    await field('setup/setup:ownerName').fill('Ana Lima');
    await field('setup/setup:email').fill(ownerEmail);
    await field('setup/setup:password').fill(password);
    await button('setup/setup:continue').click();
    await expect(heading('setup/setup:step2')).toBeVisible();
    await field('setup/setup:gymName').fill('Academia Horizonte');
    await field('setup/setup:timezone').fill(zone);
    await expect(field('setup/setup:currency')).toHaveValue('BRL');
    await screen(page, info, 'setup-gym');
    await button('setup/setup:continue').click();
    await expect(heading('setup/setup:step3')).toBeVisible();
    await button('setup/setup:continue').click();
    await expect(heading('setup/setup:step4')).toBeVisible();
    await expect(field('setup/setup:builtin')).toBeChecked();
    await button('setup/setup:continue').click();
    await expect(heading('setup/setup:step5')).toBeVisible();
    await button('setup/setup:skipEmail').click();
    await expect(heading('setup/google-step:title')).toBeVisible();
    await screen(page, info, 'setup-google');
    await button('setup/google-step:skip').click();
    await expect(heading('setup/setup:step6')).toBeVisible();
    await button('setup/stripe-step:skip').click();
    await expect(heading('setup/setup:step7')).toBeVisible();
    await button('setup/setup:skipBackups').click();
    await expect(heading('setup/setup:step8')).toBeVisible();
    await button('setup/import-step:fresh').click();
    await expect(heading('setup/setup:completeTitle')).toBeVisible();
    await expect(page.getByRole('link', { name: pt('setup/setup:openAdmin'), exact: true })).toHaveAttribute('href', '/admin');
    await screen(page, info, 'setup-complete');
  } finally { await context.close(); }
});

test('the owner reads the admin in Portuguese, with prices in reais and Brazilian dates, at phone width', async ({ browser }, info) => {
  test.setTimeout(300_000);
  const gym = await gymRecords();
  const { context, page } = await openPhone(browser, signedIn(gym.cookies.owner));
  try {
    const [year, , day] = gym.dueOn.split('-');
    const due = new RegExp(`\\b${Number(day)} de \\p{L}{3}\\.? de ${year}`, 'u');
    await visit(page, info, '/admin/billing/plans', 'admin-plans', () => expect(page.getByText(reais('150,00')).first()).toBeVisible());
    await visit(page, info, '/admin/billing/invoices', 'admin-invoices', async () => {
      await expect(page.getByText(reais('150,00')).first()).toBeVisible();
      await expect(page.getByText(due).first()).toBeVisible();
    });
    await visit(page, info, '/admin/billing/invoices/' + gym.invoiceId, 'admin-invoice', () => expect(page.getByText(due).first()).toBeVisible());
    for (const [path, name] of [['/admin', 'admin-dashboard'], ['/admin/members', 'admin-members'], ['/admin/waivers', 'admin-waivers'],
      ['/admin/campaigns', 'admin-campaigns'], ['/admin/settings', 'admin-settings'], ['/admin/schedule', 'admin-schedule'],
      ['/admin/privates', 'admin-privates'], ['/admin/privates/availability', 'admin-private-availability'], ['/admin/privates/book', 'admin-private-booking'],
      ['/admin/ranks', 'admin-ranks'], ['/admin/staff', 'admin-staff'], ['/admin/leads', 'admin-leads'], ['/admin/announcements', 'admin-announcements'],
      ['/admin/reports', 'admin-reports'], ['/admin/health', 'admin-health'], ['/admin/imports', 'admin-imports'], ['/admin/account', 'admin-account']] as const) {
      await visit(page, info, path, name);
    }
    for (const tab of ['links', 'membership', 'invoices', 'packs', 'waivers', 'portal-access', 'bookings', 'attendance', 'ranks', 'checkin-code', 'kiosk-standing']) {
      // A hash change alone doesn't reload the page: leave it first, so each tab is read from a fresh load.
      await page.goto('about:blank');
      await visit(page, info, `/admin/members/${gym.memberId}#memberTabs.${tab}`, 'admin-member-' + tab,
        () => expect(page.getByRole('tab', { selected: true })).toBeVisible());
    }
  } finally { await context.close(); }
});

test('a Portuguese member reads the portal in Portuguese, and a member set to English reads it in English', async ({ browser }, info) => {
  test.setTimeout(300_000);
  const gym = await gymRecords();
  const member = await openPhone(browser, signedIn(gym.cookies.portuguese));
  try {
    const page = member.page;
    await visit(page, info, '/portal', 'portal-home', () => expect(page.getByRole('heading', { name: pt('portal/shell:home'), exact: true })).toBeVisible());
    for (const [path, name] of [['/portal/schedule', 'portal-schedule'], ['/portal/checkin', 'portal-checkin'], ['/portal/progress', 'portal-progress'],
      ['/portal/billing', 'portal-billing'], ['/portal/waivers', 'portal-waivers'], ['/portal/household', 'portal-household'], ['/portal/account', 'portal-account'],
      ['/portal/privates', 'portal-privates'], ['/portal/privates/packs', 'portal-private-packs']] as const) {
      await visit(page, info, path, name);
    }
    await visit(page, info, '/portal/privates/book', 'portal-private-booking', async () => {
      await page.getByLabel(pt('privates/portal:lessonType'), { exact: true }).selectOption({ index: 1 });
      // Next week's Monday, the instructor's day.
      await page.getByLabel(pt('privates/portal:date'), { exact: true }).fill(addDays(mondayOf(localDate(Date.now(), zone)), 7));
      await expect(page.getByText(reais('200,00')).first()).toBeVisible();
    });
  } finally { await member.context.close(); }

  const english = await openPhone(browser, signedIn(gym.cookies.english));
  try {
    const page = english.page;
    await page.goto(origin + '/portal');
    await expect(page.getByRole('heading', { name: message('en', 'portal/shell:home'), exact: true })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await accessibleLayout(page, info, 'portal-home-english');
    await info.attach('portal-home-english', { body: await page.screenshot({ fullPage: true, mask: checkInCodes(page) }), contentType: 'image/png' });
  } finally { await english.context.close(); }
});

test('each member\'s booking cancellation email is in their own language', async () => {
  const gym = await gymRecords();
  const mail = new Client('https://mail.localhost');
  interface Mail { ID: string; Subject: string; To: { Address: string }[] }
  const notice = async (address: string, subject: string) => {
    let found: Mail | undefined;
    await expect.poll(async () => {
      const list = await mail.json<{ messages: Mail[] }>('/api/v1/messages?limit=500');
      const received = list.messages.filter(item => item.To.some(to => to.Address.toLowerCase() === address));
      found = received.find(item => item.Subject === subject);
      return received.map(item => item.Subject);
    }, { timeout: 45_000, message: 'The cancellation notice reaches the mail catcher' }).toContain(subject);
    return (await mail.json<{ Text: string }>('/api/v1/message/' + found!.ID)).Text;
  };
  expect(await notice(readers.portuguese, pt('bookings/bookings:cancelNoticeSubject', { name: gym.className })))
    .toContain(pt('bookings/bookings:cancelNoticeFooter'));
  expect(await notice(readers.english, message('en', 'bookings/bookings:cancelNoticeSubject', { name: gym.className })))
    .toContain(message('en', 'bookings/bookings:cancelNoticeFooter'));
});

test('the kiosk takes a name and PIN, or a QR code, in Portuguese', async ({ browser }, info) => {
  test.setTimeout(180_000);
  const gym = await gymRecords();
  const { context, page } = await openPhone(browser);
  const button = (key: string) => page.getByRole('button', { name: pt(key), exact: true });
  const choices = () => expect(page.getByRole('heading', { name: pt('kiosk/kiosk:howCheckIn'), exact: true })).toBeVisible();
  try {
    await page.goto(origin + '/kiosk');
    await page.getByLabel(pt('kiosk/kiosk:token'), { exact: true }).fill(gym.kioskToken);
    await button('kiosk/kiosk:saveToken').click();
    await choices();
    await screen(page, info, 'kiosk-choice');
    // A camera with nothing to read, so the scanner itself stays on screen (the test browser has no camera).
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
        enumerateDevices: async () => [{ kind: 'videoinput' }],
        getUserMedia: async () => {
          const canvas = document.createElement('canvas');
          canvas.width = 640; canvas.height = 480;
          const context = canvas.getContext('2d')!;
          const draw = () => context.clearRect(0, 0, canvas.width, canvas.height);
          draw(); setInterval(draw, 100);
          return canvas.captureStream(10);
        },
      } });
    });
    await button('kiosk/kiosk:scanQr').click();
    await expect(page.getByText(pt('kiosk/qr:cameraHelp'), { exact: true })).toBeVisible();
    await expect(page.locator('video')).toBeVisible();
    await screen(page, info, 'kiosk-qr');
    await button('kiosk/qr:done').click();
    await choices();
    await button('kiosk/kiosk:namePin').click();
    await page.getByLabel(pt('kiosk/kiosk:name'), { exact: true }).fill('Bruno Souza');
    await page.getByLabel(pt('kiosk/kiosk:pin'), { exact: true }).fill('2468');
    await screen(page, info, 'kiosk-pin');
    await button('kiosk/kiosk:find').click();
    await expect(page.getByRole('heading', { name: pt('kiosk/kiosk:whoIsHere'), exact: true })).toBeVisible();
    await screen(page, info, 'kiosk-members');
  } finally { await context.close(); }
});

/** Draws one stroke on a waiver's signature canvas, as a finger would. */
async function sign(page: Page, index: number) {
  const canvas = page.locator('fieldset[data-waiver]:visible canvas').nth(index);
  await canvas.scrollIntoViewIfNeeded();
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.15, box.y + box.height * 0.7);
  await page.mouse.down();
  for (const step of [0.3, 0.45, 0.6, 0.75, 0.85]) await page.mouse.move(box.x + box.width * step, box.y + box.height * (step % 0.3 + 0.3), { steps: 4 });
  await page.mouse.up();
}

test('a visitor switches an English gym\'s website to Portuguese and joins in it', async ({ browser, sandboxes }, info) => {
  test.setTimeout(240_000);
  const sandbox = sandboxes[1]!, owner = await demoClient(sandbox, 'owner');
  const settings = async () => (await owner.json<{ data: { revision: number; websiteEnabled: boolean } }>('/api/settings')).data;
  const website = async (on: boolean) => {
    const current = await settings();
    if (current.websiteEnabled !== on) await owner.json('/api/settings', 'PATCH', { revision: current.revision, websiteEnabled: on });
  };
  const wasOn = (await settings()).websiteEnabled;
  await website(true);
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({ viewport: phone, hasTouch: true, ignoreHTTPSErrors: true, extraHTTPHeaders: { 'x-forwarded-for': clientAddress() } });
    const page = await context.newPage();
    await page.goto(sandbox.origin + '/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await page.getByRole('link', { name: 'Português (Brasil)', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'pt-BR');
    // The gym's own text stays as it wrote it, in English, so these screens aren't read for English wording.
    await screen(page, info, 'visitor-website', { wording: false });

    // The choice is kept for the pages that follow.
    await page.goto(sandbox.origin + '/join');
    await expect(page.getByRole('heading', { name: pt('public/join:title'), exact: true })).toBeVisible();
    await screen(page, info, 'visitor-join-plans', { wording: false });
    await page.getByRole('link', { name: new RegExp('^' + escaped(pt('public/join:choose', { plan: '' }))) }).first().click();
    const lastName = 'Visitante' + randomBytes(3).toString('hex'), fullName = 'Rita ' + lastName;
    const name = (key: string) => pt('public/join:' + key);
    const label = (key: string) => page.getByLabel(name(key), { exact: true });
    await label('contactName').fill(fullName);
    await label('email').fill(`join-${randomBytes(6).toString('hex')}@example.invalid`);
    await label('firstName').fill('Rita');
    await label('lastName').fill(lastName);
    await label('dateOfBirth').fill('1994-05-06');
    // Only the visible documents belong to the chosen household size.
    const waivers = page.locator('fieldset[data-waiver]:visible');
    const documents = await waivers.count();
    expect(documents).toBeGreaterThan(0);
    for (let index = 0; index < documents; index++) {
      const waiver = waivers.nth(index);
      await waiver.getByRole('combobox', { name: name('signerKind'), exact: true }).selectOption('self');
      await waiver.getByLabel(name('signerName'), { exact: true }).fill(fullName);
      await sign(page, index);
      await waiver.getByLabel(name('consent'), { exact: true }).check();
    }
    await screen(page, info, 'visitor-join-form', { wording: false });
    await page.getByRole('button', { name: pt('public/join:submit'), exact: true }).click();
    await page.waitForURL(url => url.origin === stripeOrigin);
    const sessionId = new URL(page.url()).pathname.split('/').pop()!;
    await page.getByLabel('Card number', { exact: true }).fill('4242 4242 4242 4242');
    await page.getByRole('button', { name: 'Pay', exact: true }).click();
    await page.waitForURL(url => url.origin === sandbox.origin && url.pathname === '/join/return');
    await expect(page.getByRole('heading', { name: pt('public/join:confirmingTitle'), exact: true })).toBeVisible();
    await deliverStripeEvent('checkout.session.completed', await fakeStripe().json<Record<string, unknown>>('/v1/checkout/sessions/' + sessionId));
    await expect(page.getByRole('heading', { name: pt('public/join:welcomeTitle'), exact: true })).toBeVisible({ timeout: 30_000 });
    await screen(page, info, 'visitor-join-welcome', { wording: false });
    // The new member keeps the language the visitor chose.
    const [joined] = (await owner.json<{ data: { id: string }[] }>('/api/members?search=' + lastName)).data;
    expect((await owner.json<{ data: { language: string | null } }>('/api/members/' + joined!.id)).data.language).toBe('pt-BR');
  } finally {
    await context?.close();
    await website(wasOn);
  }
});
