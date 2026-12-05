// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Composition test sets the sandbox gym's language in real PostgreSQL.
import { gyms, staffProfiles } from '@plaingym/db';
import { jsonInit } from '../../test/request.js';
import { useDemoRuntime } from './runtime.fixture.test-helper.js';

const app = useDemoRuntime({ sandbox: true }), { database } = app;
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
