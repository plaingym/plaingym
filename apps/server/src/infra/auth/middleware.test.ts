// SPDX-License-Identifier: AGPL-3.0-only
// The language an auth path is answered in, with the options the app's language middleware was built with.
import { expect, it } from 'vitest';
import { languagePacks } from '@plaingym/shared';
import { createApp } from '../../core/app.js';
import type { Principal } from '../../core/context.js';
import { appCookieName } from '../../core/cookies.js';
import { createLanguageMiddleware, currentLanguage, languageCookie } from '../../core/language.js';
import { sessionMiddleware } from './middleware.js';
import type { AuthService, BoundSession } from './service.js';

const gymId = 'gym-a', verify = '/api/auth/magic-link/verify';
const staff: Principal = { kind: 'staff', gymId, userId: 'user-a', roles: ['coach'] };

/** An app whose auth library answers with the current language, for a browser whose session read gives `session`. */
function app(session: () => Promise<BoundSession | null>, packs = languagePacks) {
  const calls: string[] = [];
  const bound = {
    async checkedSession() { calls.push('session'); return session(); },
    async handler() { return new Response(currentLanguage()); },
  };
  const server = createApp({ skipSetup: true, authorize: () => async (_context, next) => next(),
    resolveGym: async (context, next) => {
      context.set('context', { ...context.get('context'), gym: { gymId, timezone: 'UTC', enabledModules: new Set(), language: 'en' } });
      await next();
    },
    session: sessionMiddleware({ auth: { bind: () => bound } as unknown as AuthService,
      resolve: () => ({ gymId, origin: 'https://gym.example.test', clientIp: '192.0.2.1' }),
      principal: async () => { calls.push('principal'); return staff; } }),
    language: createLanguageMiddleware({ packs, ownLanguage: async (gym, principal) => {
      calls.push(`language ${gym} ${principal.kind}`);
      return principal.kind === 'staff' ? 'pt-BR' : null;
    } }) });
  return { calls, answer: async (path: string, init: RequestInit = {}) => {
    calls.length = 0;
    return (await server.request('https://gym.example.test' + path, init)).text();
  } };
}
const signedIn = async (): Promise<BoundSession> => ({ userId: 'user-a', sessionId: 'session-a', householdId: null, userName: 'A', userEmail: 'a@example.test' });

it('answers a login link in the signed-in person\'s own language, and no other auth path', async () => {
  const { calls, answer } = app(signedIn);
  expect(await answer(verify)).toBe('pt-BR');
  expect(calls).toEqual(['language gym-a anonymous', 'session', 'principal', 'language gym-a staff']);
  for (const [path, method] of [['/api/auth/get-session', 'GET'], ['/api/auth/magic-link/switch', 'POST'], [verify, 'POST']] as const) {
    expect(await answer(path, { method }), `${method} ${path}`).toBe('en');
    expect(calls).toEqual(['language gym-a anonymous']);
  }
});

it('reads no session for the language when the visitor chose one', async () => {
  const { calls, answer } = app(signedIn);
  expect(await answer(verify + '?lang=en')).toBe('en');
  expect(await answer(verify, { headers: { cookie: `${appCookieName(languageCookie)}=en` } })).toBe('en');
  expect(calls).toEqual([]);
});

it('takes no language from a missing session or one of another gym, and leaves the answer to the auth library', async () => {
  for (const session of [async () => null, async () => { throw new Error('session_gym_mismatch'); }]) {
    const { calls, answer } = app(session);
    expect(await answer(verify)).toBe('en');
    expect(calls).toEqual(['language gym-a anonymous', 'session']);
  }
});

it('uses the packs the language middleware was built with', async () => {
  const { answer } = app(signedIn, languagePacks.filter((pack) => pack.tag !== 'pt-BR'));
  expect(await answer(verify)).toBe('en');
  expect(await answer('/api/auth/get-session?lang=pt-BR')).toBe('en');
});
