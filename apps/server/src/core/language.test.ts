// SPDX-License-Identifier: AGPL-3.0-only
import { setTimeout as delay } from 'node:timers/promises';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { formatCount } from '@plaingym/shared';
import { formatMinorUnits } from '@plaingym/shared/money';
import { locales } from '@plaingym/shared/locales';
import { FakeJobs } from '../infra/jobs/index.js';
import { clock } from './clock.js';
import type { GymContext, Principal, RequestEnvironment } from './context.js';
import { configureCookies } from './cookies.js';
import {
  createContextTranslator, createLanguageMiddleware, currentFormattingLocale, currentLanguage, personLocale, preferSavedLanguage, signInChoice,
  withDefaultLocale, withLocale, withPrincipalLanguage,
} from './language.js';

// Built at module scope, as the areas build theirs: it reads the language of whichever request or job calls it.
const t = createContextTranslator();
const shellOnly = createContextTranslator({ 'shell/shell': locales.en!['shell/shell']! });
// A message no pt-BR file has, as in an incomplete pack (its namespace is made up, so no later translation adds it):
// it shows in English on a Portuguese page.
const untranslated = createContextTranslator({ 'test/untranslated': { message: 'Only in English' } });

const gyms: Record<string, GymContext> = {
  english: { gymId: 'gym-en', timezone: 'UTC', enabledModules: new Set() },
  brazil: { gymId: 'gym-br', timezone: 'America/Sao_Paulo', enabledModules: new Set(), language: 'pt-BR', region: 'BR', languageSwitcher: true },
  closed: { gymId: 'gym-off', timezone: 'UTC', enabledModules: new Set(), language: 'en', region: null, languageSwitcher: false },
};
const principals: Record<string, Principal> = {
  anonymous: { kind: 'anonymous' },
  englishMember: { kind: 'member', userId: 'user-member', scope: { gymId: 'gym-br', householdId: 'household', role: 'member', memberId: 'member-en' } },
  staff: { kind: 'staff', userId: 'user-staff', gymId: 'gym-br', roles: ['coach'] },
  kiosk: { kind: 'kiosk', gymId: 'gym-en', deviceId: 'device' },
};
const own: Record<string, string> = { 'member-en': 'en', 'user-staff': 'pt-BR' };

function app() {
  const reads: string[] = [];
  const server = new Hono<RequestEnvironment>();
  server.use('*', async (context, next) => {
    context.set('context', { requestId: 'request', clock, gym: gyms[context.req.header('x-gym') ?? 'english']!,
      principal: principals[context.req.header('x-principal') ?? 'anonymous']! });
    await next();
  });
  server.use('*', createLanguageMiddleware({ ownLanguage: async (_gymId, principal) => {
    reads.push(principal.kind);
    return principal.kind === 'staff' ? own[principal.userId] : principal.kind === 'member' ? own[principal.scope.memberId ?? ''] : undefined;
  } }));
  server.get('/page', async (context) => {
    // A slow handler keeps concurrent requests overlapping.
    await delay(Number(context.req.query('wait') ?? 0));
    return context.json({ text: t('shell/shell:passwordSubmit'), other: untranslated('test/untranslated:message'), shell: shellOnly('shell/shell:signOut'),
      language: currentLanguage(), locale: currentFormattingLocale(), context: context.get('context').language,
      money: formatMinorUnits(123456, 'BRL', currentFormattingLocale()), count: formatCount(1234, currentFormattingLocale()) });
  });
  return { server, reads };
}
type Page = { text: string; other: string; shell: string; language: string; locale: string; context: string; money: string; count: string };
const page = async (server: Hono<RequestEnvironment>, path = '/page', headers: Record<string, string> = {}) => {
  const response = await server.request(path, { headers });
  return { body: await response.json() as Page, cookie: response.headers.get('set-cookie') };
};

describe('request language', () => {
  it('shows a pt-BR gym\'s shell in Portuguese and the rest in English, with Brazilian formats', async () => {
    const { body } = await page(app().server, '/page', { 'x-gym': 'brazil' });
    expect(body).toMatchObject({ text: 'Entrar', shell: 'Sair', language: 'pt-BR', locale: 'pt-BR', context: 'pt-BR', count: '1.234' });
    expect(body.other).toBe('Only in English');
    expect(body.money.replace(/\s/g, ' ')).toBe('R$ 1.234,56');
  });
  it('keeps an English gym with no country exactly as before', async () => {
    const { body, cookie } = await page(app().server);
    expect(body).toMatchObject({ text: 'Sign in', language: 'en', locale: 'en', count: '1,234' });
    expect(cookie).toBeNull();
  });
  it('shows a member set to English at a pt-BR gym in English, with the gym\'s country for formats', async () => {
    const { body } = await page(app().server, '/page', { 'x-gym': 'brazil', 'x-principal': 'englishMember' });
    expect(body).toMatchObject({ text: 'Sign in', language: 'en', locale: 'en-BR' });
  });
  it('takes ?lang= on an English gym, keeps it in the cookie, and reads the cookie on the next page', async () => {
    const { server } = app();
    const first = await page(server, '/page?lang=pt-BR');
    expect(first.body).toMatchObject({ text: 'Entrar', language: 'pt-BR', locale: 'pt-BR' });
    expect(first.cookie).toMatch(/^lang=pt-BR; Max-Age=31536000; Path=\/; HttpOnly; SameSite=Lax$/);
    const next = await page(server, '/page', { cookie: 'lang=pt-BR' });
    expect(next.body).toMatchObject({ text: 'Entrar', language: 'pt-BR' });
    expect(next.cookie).toBeNull();
    // A tag in any case names the same pack.
    expect((await page(server, '/page?lang=PT-br')).body.language).toBe('pt-BR');
  });
  it('ignores an unknown or unshipped tag, and answers in the gym\'s language', async () => {
    const { server } = app();
    for (const tag of ['xx', 'pt', 'es-MX', '']) {
      const { body, cookie } = await page(server, `/page?lang=${tag}`);
      expect(body.language, tag).toBe('en');
      expect(cookie, tag).toBeNull();
    }
    expect((await page(server, '/page?lang=xx', { 'x-gym': 'brazil' })).body.language).toBe('pt-BR');
    expect((await page(server, '/page', { 'x-gym': 'brazil', cookie: 'lang=xx' })).body.language).toBe('pt-BR');
  });
  it('ignores ?lang= and the cookie while the gym has the switcher off, and on the kiosk', async () => {
    const { server } = app();
    const closed = await page(server, '/page?lang=pt-BR', { 'x-gym': 'closed', cookie: 'lang=pt-BR' });
    expect(closed.body.language).toBe('en');
    expect(closed.cookie).toBeNull();
    expect((await page(server, '/page?lang=pt-BR', { 'x-principal': 'kiosk', cookie: 'lang=pt-BR' })).body.language).toBe('en');
  });
  it('puts the switcher before the person\'s own language, and reads their own only without a choice', async () => {
    const { server, reads } = app();
    expect((await page(server, '/page', { 'x-gym': 'brazil', 'x-principal': 'englishMember', cookie: 'lang=pt-BR' })).body.language).toBe('pt-BR');
    expect((await page(server, '/page?lang=en', { 'x-gym': 'brazil', 'x-principal': 'staff', cookie: 'lang=pt-BR' })).body.language).toBe('en');
    expect(reads).toEqual([]);
    expect((await page(server, '/page', { 'x-principal': 'staff' })).body.language).toBe('pt-BR');
    expect(reads).toEqual(['staff']);
  });
  it('never lets one request\'s language reach another\'s', async () => {
    const { server } = app();
    const requests = Array.from({ length: 24 }, (_, index) => index % 3);
    const answers = await Promise.all(requests.map((kind, index) => page(server,
      `/page?wait=${(index * 7) % 11}${kind === 2 ? '&lang=pt-BR' : ''}`, { 'x-gym': kind === 1 ? 'brazil' : 'english' })));
    expect(answers.map(({ body }) => body.text)).toEqual(requests.map((kind) => (kind === 0 ? 'Sign in' : 'Entrar')));
  });
});

describe('a principal resolved after the middleware', () => {
  // The route learns the member only after the middleware ran for an anonymous request, as a signed link's does.
  function late() {
    const reads: string[] = [];
    const server = new Hono<RequestEnvironment>();
    server.use('*', async (context, next) => {
      context.set('context', { requestId: 'request', clock, gym: gyms[context.req.header('x-gym') ?? 'brazil']!, principal: principals.anonymous! });
      await next();
    });
    server.use('*', createLanguageMiddleware({ ownLanguage: async () => null }));
    server.get('/answer', async (context) => {
      const before = currentLanguage();
      context.set('context', { ...context.get('context'), principal: principals.englishMember! });
      const during = await withPrincipalLanguage(context, async () => {
        await delay(1);
        return [t('shell/shell:passwordSubmit'), currentLanguage(), currentFormattingLocale(), context.get('context').language];
      }, { ownLanguage: async (_gymId, principal) => { reads.push(principal.kind); return 'en'; } });
      return context.json({ before, during, after: currentLanguage() });
    });
    return { server, reads };
  }
  const answer = async (server: Hono<RequestEnvironment>, path = '/answer', headers: Record<string, string> = {}) => {
    const response = await server.request(path, { headers });
    return { body: await response.json() as { before: string; during: string[]; after: string }, cookies: response.headers.getSetCookie() };
  };

  it('answers in that person\'s language, with the gym\'s country, only while the callback runs', async () => {
    const { server, reads } = late();
    expect((await answer(server)).body).toEqual({ before: 'pt-BR', during: ['Sign in', 'en', 'en-BR', 'en'], after: 'pt-BR' });
    expect(reads).toEqual(['member']);
  });
  it('keeps the switcher\'s choice first, without reading the person\'s own or setting the cookie again', async () => {
    const { server, reads } = late();
    const asked = await answer(server, '/answer?lang=pt-BR', { cookie: 'lang=en' });
    expect(asked.body.during).toEqual(['Entrar', 'pt-BR', 'pt-BR', 'pt-BR']);
    expect(asked.cookies).toHaveLength(1);
    const kept = await answer(server, '/answer', { cookie: 'lang=pt-BR' });
    expect(kept.body.during[1]).toBe('pt-BR');
    expect(kept.cookies).toEqual([]);
    expect(reads).toEqual([]);
  });
  it('ignores ?lang= and the cookie while the gym has the switcher off', async () => {
    const { server, reads } = late();
    const closed = await answer(server, '/answer?lang=pt-BR', { 'x-gym': 'closed', cookie: 'lang=pt-BR' });
    expect(closed.body.during[1]).toBe('en');
    expect(closed.cookies).toEqual([]);
    expect(reads).toEqual(['member']);
  });
});

describe('the switcher\'s choice once its visitor is signed in', () => {
  function signedIn(saved: string | null | undefined) {
    const reads: string[] = [];
    const server = new Hono<RequestEnvironment>();
    server.use('*', async (context, next) => {
      context.set('context', { requestId: 'request', clock, gym: gyms[context.req.header('x-gym') ?? 'brazil']!,
        principal: principals[context.req.header('x-principal') ?? 'englishMember']! });
      await next();
    });
    const ownLanguage = async (_gymId: string, principal: Principal) => { reads.push(principal.kind); return saved; };
    server.use('*', createLanguageMiddleware({ ownLanguage }));
    server.get('/read', async (context) => context.json({ preferred: await preferSavedLanguage(context, { ownLanguage }) ?? null }));
    server.get('/choice', (context) => context.json({ choice: signInChoice(context) ?? null }));
    const get = async (path: string, headers: Record<string, string>) => {
      const response = await server.request(path, { headers });
      return { body: await response.json() as { preferred?: unknown; choice?: unknown }, cookies: response.headers.getSetCookie() };
    };
    return { get, reads };
  }
  const expired = (cookies: string[]) => cookies.filter((cookie) => /Max-Age=0/.test(cookie)).map((cookie) => cookie.split('=')[0]);

  it('lets a saved language win: the choice and the sign-in page\'s mark are expired', async () => {
    const { get } = signedIn('en');
    const answer = await get('/read', { cookie: 'lang=pt-BR; lang_choice=pt-BR' });
    expect(answer.body.preferred).toEqual({ language: 'en', formattingLocale: 'en-BR' });
    expect(expired(answer.cookies)).toEqual(['lang', 'lang_choice']);
    // A choice equal to the saved one goes too, so a later change of the saved one shows.
    expect(expired((await get('/read', { cookie: 'lang=en' })).cookies)).toEqual(['lang']);
  });
  it('keeps the choice of someone with none saved, or with one no pack has', async () => {
    for (const saved of [null, undefined, 'xx-YY']) {
      const answer = await signedIn(saved).get('/read', { cookie: 'lang=pt-BR; lang_choice=pt-BR' });
      expect(answer.body.preferred, String(saved)).toBeNull();
      expect(answer.cookies, String(saved)).toEqual([]);
    }
  });
  it('leaves a page asked for with ?lang= its language, and reads nothing without a choice or with the switcher off', async () => {
    const { get, reads } = signedIn('en');
    const asked = await get('/read?lang=pt-BR', { cookie: 'lang=pt-BR' });
    expect(asked.body.preferred).toBeNull();
    expect(expired(asked.cookies)).toEqual([]);
    expect((await get('/read', {})).cookies).toEqual([]);
    expect((await get('/read', { 'x-gym': 'closed', cookie: 'lang=pt-BR' })).cookies).toEqual([]);
    expect((await get('/read', { 'x-principal': 'kiosk', cookie: 'lang=pt-BR' })).cookies).toEqual([]);
    // The middleware read the person's own for the requests without a choice; the preference itself read nothing.
    expect(reads).toEqual(['member', 'member', 'kiosk']);
  });
  it('knows the sign-in page\'s choice only by the mark that names it', async () => {
    const { get } = signedIn(null);
    expect((await get('/choice', { cookie: 'lang=pt-BR; lang_choice=pt-BR' })).body.choice).toBe('pt-BR');
    for (const cookie of ['lang=pt-BR', 'lang_choice=pt-BR', 'lang=pt-BR; lang_choice=en', 'lang=xx; lang_choice=xx'])
      expect((await get('/choice', { cookie })).body.choice, cookie).toBeNull();
    expect((await get('/choice', { 'x-gym': 'closed', cookie: 'lang=pt-BR; lang_choice=pt-BR' })).body.choice).toBeNull();
  });
  it('reads the mark under the same name rule as the choice on an HTTPS install', async () => {
    configureCookies({ hostPrefix: true });
    try {
      const { get } = signedIn(null);
      expect((await get('/choice', { cookie: '__Host-lang=pt-BR; __Host-lang_choice=pt-BR' })).body.choice).toBe('pt-BR');
      expect((await get('/choice', { cookie: '__Host-lang=pt-BR; lang_choice=pt-BR' })).body.choice).toBeNull();
      const won = await signedIn('en').get('/read', { cookie: '__Host-lang=pt-BR; __Host-lang_choice=pt-BR' });
      expect(expired(won.cookies)).toEqual(['__Host-lang', '__Host-lang_choice']);
    } finally {
      configureCookies({ hostPrefix: false });
    }
  });
});

describe('recipient language', () => {
  const english = gyms.english!;
  it('renders a job\'s message to a pt-BR member in Portuguese when an English request queued and ran it', async () => {
    const jobs = new FakeJobs(), seen: string[] = [];
    jobs.handle('notify', async (payload) => {
      seen.push(currentLanguage());
      const { language } = payload as { language: string | null };
      seen.push(withLocale(personLocale(language, english), () => t('shell/shell:passwordSubmit')));
      seen.push(t('shell/shell:passwordSubmit'));
    });
    const server = new Hono<RequestEnvironment>();
    server.use('*', async (context, next) => { context.set('context', { requestId: 'r', clock, gym: english, principal: { kind: 'anonymous' } }); await next(); });
    server.use('*', createLanguageMiddleware({ ownLanguage: async () => null }));
    server.post('/queue', async (context) => {
      await jobs.enqueue('notify', { language: 'pt-BR' }, { gymId: english.gymId, timezone: 'UTC' });
      await jobs.runNext();
      return context.json({ language: currentLanguage() });
    });
    expect(await (await server.request('/queue', { method: 'POST' })).json()).toEqual({ language: 'en' });
    expect(seen).toEqual(['en', 'Entrar', 'Sign in']);
  });
  it('starts a job in English when a Portuguese request queued and ran it', async () => {
    const jobs = new FakeJobs(), seen: string[] = [];
    jobs.handle('notify', async (payload) => {
      const { language } = payload as { language: string | null };
      seen.push(currentLanguage(), t('shell/shell:passwordSubmit'), withLocale(personLocale(language, gyms.brazil!), () => t('shell/shell:passwordSubmit')));
    });
    await withLocale(personLocale('pt-BR', english), async () => {
      await jobs.enqueue('notify', { language: null }, { gymId: english.gymId, timezone: 'UTC' });
      await jobs.runNext();
      // The request is still in its own language afterwards.
      expect(currentLanguage()).toBe('pt-BR');
    });
    // A recipient with no language of their own follows their gym's.
    expect(seen).toEqual(['en', 'Sign in', 'Entrar']);
  });
  it('restores the caller\'s locale after rendering for someone else', async () => {
    await withLocale(personLocale(null, gyms.brazil!), async () => {
      expect(withLocale(personLocale('en', gyms.brazil!), () => t('shell/shell:passwordSubmit'))).toBe('Sign in');
      await delay(1);
      expect(t('shell/shell:passwordSubmit')).toBe('Entrar');
      expect(withDefaultLocale(currentFormattingLocale)).toBe('en');
    });
    expect(currentLanguage()).toBe('en');
  });
  it('shows a message\'s count in the current formatting locale, whichever locale the translator served before', () => {
    const render = (count: number) => t('displays/leaderboard:checkins', { count });
    const brazil = () => withLocale(personLocale(null, gyms.brazil!), () => [render(1), render(1234)]);
    expect(brazil()).toEqual(['1 check-in', '1.234 check-ins']);
    // One language, two countries: each reads its own formats from the same translator.
    expect(withLocale(personLocale('en', { language: 'en', region: 'DE' }), () => render(1234))).toBe('1.234 check-ins');
    expect([render(1), render(1234)]).toEqual(['1 check-in', '1,234 check-ins']);
    expect(withLocale(personLocale('en', gyms.brazil!), () => render(1234))).toBe('1,234 check-ins');
    expect(brazil()).toEqual(['1 check-in', '1.234 check-ins']);
    // English text standing in for a language that lacks it keeps that locale's formats.
    const missing = createContextTranslator({ 'test/untranslated': { items_one: 'One item', items_other: '{count} items' } });
    expect(withLocale(personLocale('pt-BR', english), () => missing('test/untranslated:items', { count: 1234 }))).toBe('1.234 items');
    expect(missing('test/untranslated:items', { count: 1234 })).toBe('1,234 items');
  });
  it('shows a request\'s counts in the gym\'s formats', async () => {
    const server = new Hono<RequestEnvironment>();
    server.use('*', async (context, next) => {
      context.set('context', { requestId: 'r', clock, gym: context.req.header('x-gym') ? gyms.brazil! : english, principal: { kind: 'anonymous' } });
      await next();
    });
    server.use('*', createLanguageMiddleware({ ownLanguage: async () => null }));
    server.get('/count', (context) => context.text(t('public/join:people', { count: 1234 })));
    expect(await (await server.request('/count', { headers: { 'x-gym': 'brazil' } })).text()).toBe('1.234 pessoas');
    expect(await (await server.request('/count')).text()).toBe('1,234 people');
  });
  it('resolves a person\'s locale from their own language, the gym\'s, and English', () => {
    expect(personLocale(null, gyms.brazil!)).toEqual({ language: 'pt-BR', formattingLocale: 'pt-BR' });
    expect(personLocale('en', gyms.brazil!)).toEqual({ language: 'en', formattingLocale: 'en-BR' });
    expect(personLocale('xx', english)).toEqual({ language: 'en', formattingLocale: 'en' });
    expect(personLocale('pt-BR', { language: 'en', region: 'PT' })).toEqual({ language: 'pt-BR', formattingLocale: 'pt-PT' });
  });
});
