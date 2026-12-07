// SPDX-License-Identifier: AGPL-3.0-only
// The language of the `/api/links` answers through the production runtime: the link's reader's, as on its pages.
import { expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Composition test sets the sandbox gym's language in real PostgreSQL.
import { gyms, signedLinks, uuidv7 } from '@plaingym/db';
import english from '../../../../../locales/en/waivers/validation.json' with { type: 'json' };
import portuguese from '../../../../../locales/pt-BR/waivers/validation.json' with { type: 'json' };
import englishDocuments from '../../../../../locales/en/waivers/waivers.json' with { type: 'json' };
import portugueseDocuments from '../../../../../locales/pt-BR/waivers/waivers.json' with { type: 'json' };
import { issueUnsubscribeLink } from '../../areas/announcements/unsubscribe.js';
import { createSignedLinksService } from '../../areas/links/service.js';
import { clock } from '../../core/clock.js';
import { appCookieName } from '../../core/cookies.js';
import { useDemoRuntime } from '../../core/runtime.fixture.test-helper.js';
import { demoSignaturePng } from '../../demo/seed/waivers-image.js';

const app = useDemoRuntime({ sandbox: true }), { database, factory } = app;
const messages = { en: english, 'pt-BR': portuguese };
const documents = { en: englishDocuments, 'pt-BR': portugueseDocuments };
type Language = keyof typeof messages;
const notPng = Buffer.from('not a png').toString('base64');
let invoiceNumber = 900_000;

async function setGym(language: Language, languageSwitcher = true) {
  const { gymId } = app.sandbox;
  await database.forGym(gymId, tx => tx.update(gyms).set({ language, languageSwitcher }).where(eq(gyms.id, gymId)));
}

/** A household whose billing address is its adult member's, who chose `language`, with a child and a link of each purpose. */
async function household(language: Language | null) {
  const { gymId } = app.sandbox, email = `link.${uuidv7()}@example.invalid`;
  const home = await factory('households', gymId, { email });
  const member = await factory('members', gymId, { householdId: home.id, email, language, dateOfBirth: '1990-01-01' });
  const child = await factory('members', gymId, { householdId: home.id, dateOfBirth: '2020-01-01' });
  const template = await factory('waiverTemplates', gymId);
  const invoice = await factory('invoices', gymId, { householdId: home.id, number: ++invoiceNumber, status: 'open' });
  const links = createSignedLinksService({ scope: database.forGym, clock });
  const shared = { householdId: home.id, expiresAt: new Date(clock.now().getTime() + 86_400_000).toISOString() };
  const create = async (resource: { purpose: 'sign_waiver'; memberId: string } | { purpose: 'pay_invoice'; invoiceId: string }
    | { purpose: 'update_card' | 'onboarding' }) => links.create({ gymId, actor: { kind: 'system' } }, { ...resource, ...shared });
  const waiver = await create({ purpose: 'sign_waiver', memberId: member.id });
  return { member, child, template, waiver: waiver.token, waiverId: waiver.link.id,
    onboarding: (await create({ purpose: 'onboarding' })).token,
    pay: (await create({ purpose: 'pay_invoice', invoiceId: invoice.id })).token,
    card: (await create({ purpose: 'update_card' })).token,
    unsubscribe: await database.forGym(gymId, tx => issueUnsubscribeLink(tx, gymId, member.id, clock.now())) };
}

async function call(token: string, path: string, body?: unknown, cookie?: string) {
  const sandbox = app.sandbox;
  const response = await app.runtime.app.request(`${sandbox.origin}/api/links/${path}`, {
    method: body === undefined ? 'GET' : 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    headers: { ...app.headers(sandbox, cookie), origin: sandbox.origin, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  });
  const answer = await response.json() as { data?: Record<string, unknown>; error?: { code: string; message: string }; cardSetupUnavailable?: boolean };
  return { status: response.status, answer, cookies: response.headers.getSetCookie().join(', ') };
}
const chose = (language: Language) => `${appCookieName('lang')}=${language}`;
const refusal = async (...request: Parameters<typeof call>) => {
  const { status, answer } = await call(...request);
  return [status, answer.error?.message];
};

/** Every refusal the signing routes write in a language, for a waiver link and a household's onboarding link. */
async function expectRefusals(home: Awaited<ReturnType<typeof household>>, language: Language, cookie?: string) {
  const text = messages[language];
  for (const [token, base, signing, whom] of [
    [home.waiver, 'sign-waiver', 'sign-waiver', {}], [home.onboarding, 'onboarding', 'onboarding/waivers', { memberId: home.member.id }],
  ] as const) {
    expect(await refusal(token, `${base}/signature-images`, { ...whom, pngBase64: notPng }, cookie)).toEqual([400, text.invalidPng]);
    const uploaded = await call(token, `${base}/signature-images`, { ...whom, pngBase64: demoSignaturePng().toString('base64') }, cookie);
    expect(uploaded.status).toBe(200);
    const request = { ...whom, ...uploaded.answer.data, templateId: home.template.id, templateVersion: home.template.version,
      consent: true, signer: { kind: 'self', name: 'Test Signer' } };
    expect(await refusal(token, signing, { ...request, templateVersion: home.template.version + 1 }, cookie)).toEqual([409, text.templateReview]);
    expect(await refusal(token, signing, { ...request, signatureImageHash: '0'.repeat(64) }, cookie)).toEqual([400, text.imageDigest]);
  }
  // The child chose no language: the household's onboarding link still answers its reader.
  const uploaded = await call(home.onboarding, 'onboarding/signature-images', { memberId: home.child.id, pngBase64: demoSignaturePng().toString('base64') }, cookie);
  expect(uploaded.status).toBe(200);
  expect(await refusal(home.onboarding, 'onboarding/waivers', { memberId: home.child.id, ...uploaded.answer.data,
    templateId: home.template.id, templateVersion: home.template.version, consent: true, signer: { kind: 'self', name: 'Test Child' } }, cookie))
    .toEqual([400, text.guardian]);
}

it.each([['en', 'pt-BR'], ['pt-BR', 'en']] as const)('answers a link of a %s member at a %s gym in the member\'s language, after the switcher\'s cookie',
  async (own, gym) => {
    await setGym(gym);
    const home = await household(own);
    await expectRefusals(home, own);
    await expectRefusals(home, gym, chose(gym));
    // With the switcher off the cookie is ignored, as on the link's pages.
    await setGym(gym, false);
    expect(await refusal(home.waiver, 'sign-waiver/signature-images', { pngBase64: notPng }, chose(gym))).toEqual([400, messages[own].invalidPng]);
  }, 90_000);

it('writes the other answers the same in either language', async () => {
  await setGym('pt-BR');
  const home = await household('en');
  const answers = async (language: Language) => {
    const written: unknown[] = [];
    for (const [token, path, body] of [
      [home.waiver, 'sign-waiver'], [home.onboarding, 'onboarding'], [home.pay, 'pay-invoice'], [home.card, 'update-card'],
      // Subscribed again first, so both rounds read the same state.
      [home.unsubscribe, 'unsubscribe', { optedOut: false }], [home.unsubscribe, 'unsubscribe'], [home.unsubscribe, 'unsubscribe', { optedOut: true }],
      [home.pay, 'pay-invoice/checkout', {}], [home.card, 'update-card/checkout', {}], [home.onboarding, 'onboarding/checkout', {}],
      [home.pay, 'pay-invoice/complete', {}], [home.card, 'update-card/complete', {}], [home.onboarding, 'onboarding/complete', {}],
      [home.waiver, `sign-waiver/templates/${home.template.id}/document`], [home.waiver, 'update-card'],
    ] as const) {
      const { status, answer } = await call(token, path, body, chose(language));
      written.push([path, status, answer.data ?? answer.error?.message ?? answer.cardSetupUnavailable]);
    }
    return written;
  };
  expect(await answers('pt-BR')).toEqual(await answers('en'));
}, 90_000);

it('follows the link\'s reader over a signed-in browser, and the gym for a reader who chose none', async () => {
  await setGym('pt-BR');
  const owner = await app.login('owner');
  const upload = (token: string, cookie?: string) => refusal(token, 'sign-waiver/signature-images', { pngBase64: notPng }, cookie);
  expect(await upload((await household('en')).waiver, owner)).toEqual([400, english.invalidPng]);
  expect(await upload((await household(null)).waiver)).toEqual([400, portuguese.invalidPng]);
}, 90_000);

async function page(path: string, cookie?: string) {
  const sandbox = app.sandbox;
  const response = await app.runtime.app.request(sandbox.origin + path, { headers: app.headers(sandbox, cookie) });
  const text = await response.text();
  return { status: response.status, text, language: /<html\s[^>]*lang="([^"]+)"/i.exec(text)?.[1] };
}

it('opens a link page in the language its address asks for, and refuses any other query key', async () => {
  await setGym('en');
  const home = await household('en');
  const opened = async (query: string) => {
    const { status, language } = await page(`/l/${home.waiver}${query}`);
    return [status, language];
  };
  expect(await opened('?lang=pt-BR')).toEqual([200, 'pt-BR']);
  expect(await opened('?lang=zz')).toEqual([200, 'en']);
  expect((await opened('?lang=pt-BR&other=1'))[0]).toBe(400);
  const unknown = await page(`/l/${'x'.repeat(43)}?lang=pt-BR`);
  expect([unknown.status, unknown.language]).toEqual([404, 'pt-BR']);
  await setGym('en', false);
  expect(await opened('?lang=pt-BR')).toEqual([200, 'en']);
}, 90_000);

/** A document's retry page: its status, its language, and whether it is written in that language. */
async function retry(token: string, cookie?: string, templateId: string = uuidv7()) {
  const { status, language, text } = await page(`/l/${token}/documents/${templateId}`, cookie);
  return [status, language, text.includes(documents[language as Language].documentRetryTitle)];
}

it.each([['en', 'pt-BR'], ['pt-BR', 'en']] as const)('keeps a used link\'s document page in its %s reader\'s language at a %s gym, still not found',
  async (own, gym) => {
    await setGym(gym);
    const home = await household(own), { gymId } = app.sandbox;
    // A tab left open after signing still points at the document.
    await database.forGym(gymId, tx => tx.update(signedLinks).set({ usedAt: clock.now() }).where(eq(signedLinks.id, home.waiverId)));
    expect(await retry(home.waiver, undefined, home.template.id)).toEqual([404, own, true]);
    expect(await retry(home.waiver, chose(gym), home.template.id)).toEqual([404, gym, true]);
    expect(await retry('x'.repeat(43))).toEqual([404, gym, true]);
  }, 90_000);

it('writes a document\'s retry page for the link\'s reader, and an unavailable link\'s for the request', async () => {
  await setGym('en');
  const home = await household('pt-BR'), { gymId } = app.sandbox;
  expect(await retry(home.waiver)).toEqual([404, 'pt-BR', true]);
  expect(await retry(home.waiver, chose('en'))).toEqual([404, 'en', true]);
  expect(await retry('x'.repeat(43))).toEqual([404, 'en', true]);
  await database.forGym(gymId, tx => tx.update(signedLinks).set({ revokedAt: clock.now() }).where(eq(signedLinks.id, home.waiverId)));
  expect(await retry(home.waiver)).toEqual([404, 'en', true]);
}, 90_000);

it('answers a link that does not resolve as before, whatever its member chose', async () => {
  await setGym('pt-BR');
  const home = await household('en'), { gymId } = app.sandbox;
  await database.forGym(gymId, tx => tx.update(signedLinks).set({ revokedAt: clock.now() }).where(eq(signedLinks.id, home.waiverId)));
  for (const token of [home.waiver, 'x'.repeat(43)]) {
    const { status, answer, cookies } = await call(token, 'sign-waiver/signature-images', { pngBase64: notPng });
    expect([status, answer.error]).toEqual([404, { code: 'not_found', message: 'Link not found' }]);
    expect(cookies).not.toContain('lang=');
  }
}, 90_000);
