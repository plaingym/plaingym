// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, onTestFinished } from 'vitest';
import { desc, eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Composition test sets the sandbox gym's language in real PostgreSQL.
import { emailOutbox, gyms, staffProfiles, uuidv7 } from '@plaingym/db';
import { jsonInit } from '../../test/request.js';
import { clock } from './clock.js';
import { appCookieName } from './cookies.js';
import { languageCookie, signInChoiceCookie } from './language.js';
import { useDemoRuntime } from './runtime.fixture.test-helper.js';
import { seedEffect } from '../areas/billing/transitions/effects.test-helper.js';

const app = useDemoRuntime({ sandbox: true }), { database, factory } = app;
const languageSet = /(?:^|,\s*)(?:__Host-)?lang=en\b/;

it('answers each request in its language through the runtime, after the session and never for the kiosk', async () => {
  const sandbox = app.sandbox;
  const bootstrap = async (query: string, cookie?: string) => {
    const response = await app.runtime.app.request(`${sandbox.origin}/api/auth/bootstrap${query}`, { headers: app.headers(sandbox, cookie) });
    expect(response.status, await response.clone().text()).toBe(200);
    return { language: (await response.json()).data.language as string, cookies: response.headers.getSetCookie() };
  };
  const owner = await app.login('owner');
  await database.forGym(sandbox.gymId, tx => tx.update(gyms).set({ language: 'pt-BR' }).where(eq(gyms.id, sandbox.gymId)));

  const visitor = await bootstrap('');
  expect(visitor.language).toBe('pt-BR');
  expect(visitor.cookies.join(', ')).not.toMatch(languageSet);

  const switched = await bootstrap('?lang=en');
  expect(switched.language).toBe('en');
  const kept = switched.cookies.find(cookie => languageSet.test(cookie));
  expect(kept, 'the choice is kept in the lang cookie').toBeDefined();
  expect((await bootstrap('', kept!.split(';')[0])).language).toBe('en');

  // The signed-in person's own language is read from the session the middleware runs after.
  await database.forGym(sandbox.gymId, tx => tx.update(staffProfiles).set({ language: 'en' }));
  expect((await bootstrap('', owner)).language).toBe('en');

  const init = jsonInit({ name: 'Nobody', pin: '0000' });
  const kiosk = await app.runtime.app.request(`${sandbox.origin}/api/kiosk/lookup?lang=en`, { method: 'POST', ...init,
    headers: { ...init.headers, ...app.headers(sandbox), origin: sandbox.origin, authorization: `Bearer ${sandbox.kioskToken}` } });
  expect(kiosk.status, await kiosk.clone().text()).toBe(200);
  expect(kiosk.headers.getSetCookie().join(', ')).not.toMatch(languageSet);
}, 90_000);

it('emails a signed link in its reader\'s language through the runtime\'s sender, whoever asked for it', async () => {
  const sandbox = app.sandbox, gymId = sandbox.gymId;
  const headers = { ...app.headers(sandbox, await app.login('owner')), origin: sandbox.origin, 'content-type': 'application/json' };
  await database.forGym(gymId, tx => tx.update(gyms).set({ language: 'en', memberEmailsEnabled: true }).where(eq(gyms.id, gymId)));
  const send = async (language: string | null) => {
    const email = `reader.${uuidv7()}@example.invalid`;
    const home = await factory('households', gymId, { email });
    await factory('members', gymId, { householdId: home.id, email, language });
    const response = await app.runtime.app.request(`${sandbox.origin}/api/links/send`, { method: 'POST', headers,
      body: JSON.stringify({ purpose: 'update_card', householdId: home.id, channel: 'email', sendGeneration: uuidv7(),
        expiresAt: new Date(clock.now().getTime() + 86_400_000).toISOString() }) });
    expect(response.status, await response.clone().text()).toBe(200);
    const sent = await database.forGym(gymId, tx => tx.select().from(emailOutbox).where(eq(emailOutbox.recipient, email)));
    expect(sent).toHaveLength(1);
    return sent[0]!.subject;
  };

  expect(await send('pt-BR')).toContain('Atualize seu cartão de pagamento');
  expect(await send(null)).not.toContain('Atualize');
}, 90_000);

let restoring = false;

/**
 * Sets the sandbox gym's language and switcher, and every staff profile's own language, until the test ends: the first
 * call in a test keeps what they were and puts it back when the test finishes, so later tests see the sandbox as made.
 */
async function setLanguages(gym: { language: string; languageSwitcher: boolean }, staff: string | null) {
  const gymId = app.sandbox.gymId;
  if (!restoring) {
    restoring = true;
    const [before] = await database.forGym(gymId, tx => tx.select({ language: gyms.language,
      languageSwitcher: gyms.languageSwitcher }).from(gyms).where(eq(gyms.id, gymId)));
    const profiles = await database.forGym(gymId, tx => tx.select({ id: staffProfiles.id,
      language: staffProfiles.language }).from(staffProfiles));
    onTestFinished(async () => {
      restoring = false;
      await database.forGym(gymId, async tx => {
        await tx.update(gyms).set(before!).where(eq(gyms.id, gymId));
        for (const { id, language } of profiles) {
          await tx.update(staffProfiles).set({ language }).where(eq(staffProfiles.id, id));
        }
      });
    });
  }
  await database.forGym(gymId, tx => tx.update(gyms).set(gym).where(eq(gyms.id, gymId)));
  await database.forGym(gymId, tx => tx.update(staffProfiles).set({ language: staff }));
}

/** Asks for a sign-in link to `email` (the sandbox owner's) as a browser holding `cookie`, and returns the mail it got. */
async function askForLink(cookie?: string, email = `owner.${app.sandbox.gymId}@example.invalid`) {
  const sandbox = app.sandbox;
  const response = await app.post('/api/auth/sign-in/magic-link', { email, callbackURL: '/admin' }, sandbox.origin,
    cookie ? { cookie } : {});
  expect(response.status, await response.clone().text()).toBe(200);
  const [sent] = await database.forGym(sandbox.gymId, tx => tx.select().from(emailOutbox)
    .where(eq(emailOutbox.recipient, email)).orderBy(desc(emailOutbox.id)).limit(1));
  const url = /https?:\/\/\S+\/api\/auth\/magic-link\/verify\?\S+/.exec(sent!.text)?.[0];
  expect(url).toBeDefined();
  return { subject: sent!.subject, url: url! };
}

/** The browser's switcher choice: the `lang` cookie and the sign-in page's mark beside it. */
const chose = (language: string) => `${appCookieName(languageCookie)}=${language}; ${appCookieName(signInChoiceCookie)}=${language}`;

it('shows the gym\'s language again once the gym\'s default is chosen after a sign-in page choice, through the runtime', async () => {
  const sandbox = app.sandbox, owner = await app.login('owner');
  await setLanguages({ language: 'en', languageSwitcher: true }, null);
  const shown = async (cookie: string) => {
    const response = await app.runtime.app.request(`${sandbox.origin}/api/auth/bootstrap`, { headers: app.headers(sandbox, cookie) });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()).data.language as string;
  };
  const browser = `${owner}; ${chose('pt-BR')}`;
  expect(await shown(browser)).toBe('pt-BR');

  const saved = await app.runtime.app.request(`${sandbox.origin}/api/account/language`, { method: 'PUT',
    headers: { ...app.headers(sandbox, browser), origin: sandbox.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ language: null }) });
  expect(saved.status, await saved.clone().text()).toBe(200);
  // The answer expires both cookies, so the browser's next page load sends only its session.
  const expired = saved.headers.getSetCookie().filter(cookie => /Max-Age=0/i.test(cookie)).map(cookie => cookie.split('=')[0]);
  expect(expired).toEqual([appCookieName(languageCookie), appCookieName(signInChoiceCookie)]);
  expect(await shown(owner)).toBe('en');
}, 90_000);

it('writes the login switch page in the request\'s language through the runtime', async () => {
  const sandbox = app.sandbox, student = await app.login('student');
  await setLanguages({ language: 'en', languageSwitcher: true }, null);
  // The page leaves the token usable, so one link serves every visit.
  const { url } = await askForLink();
  const open = async (cookie: string, query = '') => {
    const page = await app.runtime.app.request(url + query, { headers: app.headers(sandbox, cookie) });
    expect(page.status, await page.clone().text()).toBe(200);
    expect(page.headers.get('set-cookie')).toBeNull();
    return page.text();
  };
  const portuguese = /<html lang="pt-BR"><head>.*<title>Entrar com outra conta\?<\/title>/s;
  const english = /<html lang="en"><head>.*<title>Sign in as someone else\?<\/title>/s;

  expect(await open(student)).toMatch(english);
  // At an English gym, for a visitor whose cookie says Portuguese.
  expect(await open(`${student}; ${chose('pt-BR')}`)).toMatch(portuguese);
  // A `?lang=` choice applies to the answer, which keeps no cookie of it (`open` checks).
  expect(await open(student, '&lang=pt-BR')).toMatch(portuguese);
  // At a Portuguese gym.
  await setLanguages({ language: 'pt-BR', languageSwitcher: true }, null);
  expect(await open(student)).toMatch(portuguese);
  expect(await open(`${student}; ${chose('en')}`)).toMatch(english);
  // With the switcher off, the gym's language whatever the browser holds.
  await setLanguages({ language: 'pt-BR', languageSwitcher: false }, null);
  expect(await open(`${student}; ${chose('en')}`)).toMatch(portuguese);
  await setLanguages({ language: 'en', languageSwitcher: false }, null);
  expect(await open(`${student}; ${chose('pt-BR')}`)).toMatch(english);
}, 90_000);

it('writes the login switch page in the signed-in person\'s own language through the runtime', async () => {
  const sandbox = app.sandbox, gymId = sandbox.gymId, owner = await app.login('owner'), student = await app.login('student');
  // A link to another staff login, whose own language never decides the page the owner's browser gets.
  const email = `other.${uuidv7()}@example.invalid`;
  const user = await factory('authUser', gymId, { email });
  await factory('staffRoles', gymId, { userId: user.id, role: 'coach' });
  const { url } = await askForLink(undefined, email);
  const open = async (cookie: string, query = '') => {
    const page = await app.runtime.app.request(url + query, { headers: app.headers(sandbox, cookie) });
    expect(page.status, await page.clone().text()).toBe(200);
    expect(page.headers.get('set-cookie')).toBeNull();
    const text = await page.text();
    expect(text).toContain(email);
    return /<html lang="([^"]+)">.*<title>([^<]+)<\/title>/s.exec(text)?.slice(1);
  };
  const portuguese = ['pt-BR', 'Entrar com outra conta?'], english = ['en', 'Sign in as someone else?'];

  // Nothing saved: the gym's.
  await setLanguages({ language: 'en', languageSwitcher: true }, null);
  expect(await open(owner)).toEqual(english);
  // Portuguese saved at an English gym, for staff only: a member with nothing saved still gets the gym's.
  await setLanguages({ language: 'en', languageSwitcher: true }, 'pt-BR');
  expect(await open(owner)).toEqual(portuguese);
  expect(await open(student)).toEqual(english);
  // The switcher's choice still comes first, while the gym has the switcher on.
  expect(await open(`${owner}; ${chose('en')}`)).toEqual(english);
  expect(await open(owner, '&lang=en')).toEqual(english);
  await setLanguages({ language: 'en', languageSwitcher: false }, 'pt-BR');
  expect(await open(`${owner}; ${chose('en')}`)).toEqual(portuguese);
}, 90_000);

it('writes a sign-in link asked for with Português chosen in its reader\'s language through the runtime', async () => {
  // A sandbox captures sign-in links in its own mail, written in the same recipient's locale as every sign-in link.
  const english = 'Sign in to your demo gym', portuguese = 'Entre na sua academia de demonstração';
  await setLanguages({ language: 'en', languageSwitcher: true }, null);
  // A person with no language saved gets the gym's, whatever the asking page showed.
  expect((await askForLink(chose('pt-BR'))).subject).toBe(english);
  // A person with one gets their own.
  await setLanguages({ language: 'en', languageSwitcher: true }, 'pt-BR');
  expect((await askForLink(chose('pt-BR'))).subject).toBe(portuguese);
  expect((await askForLink(chose('en'))).subject).toBe(portuguese);
}, 90_000);

it('sends a billing notice to each staff member in their own language through the runtime', async () => {
  const gymId = app.sandbox.gymId;
  await setLanguages({ language: 'en', languageSwitcher: true }, null);
  // An admin who reads Portuguese, beside the sandbox's owner, who has no language saved.
  const reader = `reader.${uuidv7()}@example.invalid`;
  const user = await factory('authUser', gymId, { email: reader });
  await factory('staffRoles', gymId, { userId: user.id, role: 'admin' });
  await factory('staffProfiles', gymId, { userId: user.id, displayName: 'Reader', language: 'pt-BR' });
  const home = await factory('households', gymId);
  const invoice = await factory('invoices', gymId, { householdId: home.id, status: 'paid', number: 9101 });
  const effectId = await seedEffect(database.forGym, gymId, { kind: 'staff_notice', invoiceId: invoice.id });

  await app.handlers.get('billing.transitions.effect')!({ effectId }, { gymId, timezone: 'UTC', clock, jobId: uuidv7(), attempt: 1 });

  const subjectTo = async (email: string) => (await database.forGym(gymId, tx => tx.select().from(emailOutbox)
    .where(eq(emailOutbox.recipient, email)).orderBy(desc(emailOutbox.id)).limit(1)))[0]?.subject;
  expect(await subjectTo(reader)).toBe('Pagamento em duplicidade na fatura 9101');
  expect(await subjectTo(`owner.${gymId}@example.invalid`)).toBe('Duplicate payment for invoice 9101');
}, 90_000);
