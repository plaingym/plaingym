// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import '@hono/zod-openapi';
import { eq } from 'drizzle-orm';
import { auditEvents, invoicePaymentIntents, invoices, members, signedLinks, waiverSignatures, waiverTemplates, uuidv7 } from '@plaingym/db';
import englishLinks from '../../../../../locales/en/public/links.json' with { type: 'json' };
import portugueseLinks from '../../../../../locales/pt-BR/public/links.json' with { type: 'json' };
import { createLanguageMiddleware, createOwnLanguageReader } from '../../core/language.js';
import { createTranslator } from '@plaingym/shared';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { portalSignedLinkContracts as contracts, signedLinkActionContracts as actions, type SignedLinkPurposeName } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { setLogSink } from '../../core/log.js';
import { createApp } from '../../app.js';
import { areaContributions } from '../../core/registry-areas.js';
import { authorize } from '../../areas/staff/auth.permissions.js';
import { createSignedLinksService } from '../../areas/links/service.js';
import { createWaiversService } from '../../areas/waivers/waivers.js';
import { createWaiverDocumentDelivery } from '../../areas/waivers/document-delivery.js';
import { waiverDocumentFixture } from '../../areas/waivers/document.fixture.js';
import { createSignedLinkCheckout, CustomerNotLinked } from '../../areas/billing/signed-link-checkout.js';
import { createInvoiceTransitions } from '../../areas/billing/transitions/index.js';
import { registerBillingWebhookHandlers } from '../../areas/billing/webhooks/handlers/index.js';
import type { WebhookHandler } from '../../areas/billing/webhooks/inbox.js';
import { FakePayments } from '../../infra/payments/index.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { demoUploads } from '../../demo/uploads.js';
import { demoSignaturePng } from '../../demo/seed/waivers-image.js';
import { configureLinkPages, receiptCookie } from './links.routes.js';
import { checkoutReceipts } from './receipt.js';
import { publicBrandingReader } from '../pages/service.js';
import { createModuleSettings } from '../../areas/settings/module-settings.js';
import { createLinkPageService } from './service.js';
import { cachedLinkAsset } from './assets.js';
import type { Principal, RequestContext } from '../../core/context.js';
import { createPortalInvitationService } from '../../areas/members/household-users.invitations.js';
import { authConfig } from '../../infra/auth/config.js';
import { createMemberHouseholdContext } from '../../areas/members/household-users.context.js';
import { createAccountService } from '../../infra/auth/accounts.js';
import { reportingEndpoints } from '../../core/csp.js';
import { appCookieName, configureCookies } from '../../core/cookies.js';

const db = useTestDatabase(), factory = createFactories(db);
async function fixture(purpose: SignedLinkPurposeName = 'pay_invoice', customer = true, demo = false, spoken?: { language: string; region: string }) {
  const clock = new TestClock('2026-10-25T12:00:00Z'), gymId = uuidv7();
  await factory('gyms', gymId, { name: 'North <Gym>', branding: { logoKey: gymId + '/website/logo/one.png' }, billingEnabled: true, ...spoken });
  const language = createLanguageMiddleware({ ownLanguage: createOwnLanguageReader(db.forGym) });
  const household = await factory('households', gymId, { stripeCustomerId: customer ? 'cus_' + gymId : null });
  const member = await factory('members', gymId, { householdId: household.id, firstName: 'Target', dateOfBirth: '2020-01-01' });
  const sibling = await factory('members', gymId, { householdId: household.id, firstName: 'Sibling' });
  const other = await factory('members', gymId, { firstName: 'Other household' });
  const invoice = await factory('invoices', gymId, { householdId: household.id, number: 1, status: 'open' });
  const invoiceB = await factory('invoices', gymId, { householdId: household.id, number: 2, status: 'open' });
  const template = await factory('waiverTemplates', gymId, { name: 'Participation', body: 'Read these original terms.' });
  const links = createSignedLinksService({ scope: db.forGym, clock });
  const mutation = { gymId, actor: { kind: 'system' as const } };
  const create = (kind: SignedLinkPurposeName = purpose) => links.create(mutation, { householdId: household.id,
    expiresAt: new Date(clock.now().getTime() + 7 * 86400_000).toISOString(),
    ...(kind === 'pay_invoice' ? { purpose: kind, invoiceId: invoice.id } : kind === 'sign_waiver' ? { purpose: kind, memberId: member.id } : { purpose: kind }) });
  const link = await create();
  const provider = new FakePayments(gymId, clock), uploads = new FakeUploads(gymId, clock);
  // The household's customer is in the gym's Stripe account: Checkout reads a stored ID the app didn't link before using it.
  if (household.stripeCustomerId) provider.seedCustomer({ id: household.stripeCustomerId, email: household.email ?? 'payer@example.invalid' });
  const uploadsFor = async () => demo ? demoUploads(uploads) : uploads;
  const documentDelivery = createWaiverDocumentDelivery({ uploadsFor, clock, key: new Uint8Array(32).fill(8), originFor: async () => 'https://gym.example.test' });
  const waivers = createWaiversService({ scope: db.forGym, clock, uploadsFor, documentDelivery });
  const checkout = createSignedLinkCheckout({ scope: db.forGym, clock, paymentsFor: async () => provider, originFor: async () => 'https://gym.example.test' });
  const config = authConfig({ AUTH_SECRET: 'onboarding-test-secret-at-least-32-characters', AUTH_PASSWORD_LOGIN: 'on' }, false);
  const portalInvitations = createPortalInvitationService({ config, database: () => db.system.db, scope: db.forGym, householdScope: db.forHousehold, smtpConfigured: async () => false, mailer: async () => null, loginLink: async () => undefined });
  const accounts = createAccountService(config, () => db.system.db);
  const service = configureLinkPages({ brandingFor: publicBrandingReader(db.forGym), portalInvitations, scope: db.forHousehold, waivers, checkout, links, receiptKey: new Uint8Array(32).fill(7), stylesheet: async () => '' });
  const app = (resolvedGym = gymId, principal: Principal = { kind: 'anonymous' }) => createApp({ clock, skipSetup: true, authorize,
    origin: 'https://gym.example.test', contributions: areaContributions,
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: resolvedGym, timezone: 'UTC', enabledModules: new Set(), ...spoken } }); await next(); },
    session: async (c, next) => {
      c.set('context', { ...c.get('context'), principal });
      if (spoken) await language(c, next); else await next();
    },
    rateLimit: { limit: 10000 },
  });
  const handlers = new Map<string, WebhookHandler>();
  const transitions = createInvoiceTransitions({ scope: db.forGym, clock });
  registerBillingWebhookHandlers({ register(type, handler) { handlers.set(type, handler); } }, { scope: db.forGym, clock, transitions });
  async function completeAtStripe(sessionId: string) {
    const session = provider.completeCheckout(sessionId);
    await handlers.get('checkout.session.completed')!({ id: 'evt_' + uuidv7(), type: 'checkout.session.completed', gymId, objectId: session.id, objectKind: 'checkout' },
      { gymId, clock, timezone: 'UTC', attempt: 1, jobId: uuidv7(), payments: provider });
    return session;
  }
  const path = '/api/links/' + purpose.replaceAll('_', '-');
  const request = (url: string = path, method = 'GET', body: unknown = {}, cookie = '', token = link.token, server = app()) => server.request('https://gym.example.test' + url, {
    method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', origin: 'https://gym.example.test', ...(cookie ? { cookie } : {}) },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  });
  return { gymId, clock, household, member, sibling, other, invoice, invoiceB, template, links, link, create, provider, uploads, waivers, checkout, service, app, request, path, mutation, completeAtStripe, accounts, portalInvitations };
}
describe('signed-link pages in the reader\'s language', () => {
  const portugueseGym = { language: 'pt-BR', region: 'BR' };
  const page = async (f: Awaited<ReturnType<typeof fixture>>, cookie = '') => {
    const response = await f.app().request('/l/' + f.link.token, { headers: cookie ? { cookie } : {} });
    expect(response.status).toBe(200);
    return response.text();
  };

  it('follows the link\'s member, not the gym: an English member\'s waiver link at a Portuguese gym is English', async () => {
    const f = await fixture('sign_waiver', true, false, portugueseGym);
    await db.forGym(f.gymId, tx => tx.update(members).set({ language: 'en' }).where(eq(members.id, f.member.id)));
    const html = await page(f);
    expect(html).toContain('<html lang="en"');
    expect(html).toContain(englishLinks.sign_waiver);
    expect(html).not.toContain(portugueseLinks.sign_waiver);
    // A choice the visitor made with the switcher, kept in its cookie, still comes first.
    expect(await page(f, appCookieName('lang') + '=pt-BR')).toContain('<html lang="pt-BR"');
  });

  it('keeps an unavailable link in the request\'s language, as for a made-up token', async () => {
    const f = await fixture('sign_waiver', true, false, portugueseGym);
    await db.forGym(f.gymId, async tx => {
      await tx.update(members).set({ language: 'en' }).where(eq(members.id, f.member.id));
      await tx.update(signedLinks).set({ revokedAt: f.clock.now() }).where(eq(signedLinks.id, f.link.link.id));
    });
    const revoked = await f.app().request('/l/' + f.link.token), madeUp = await f.app().request('/l/' + 'x'.repeat(43));
    expect(revoked.status).toBe(404); expect(madeUp.status).toBe(404);
    expect(await revoked.text()).toContain('<html lang="pt-BR"');
    expect(await madeUp.text()).toContain('<html lang="pt-BR"');
  });

  it('follows the gym for a member who chose no language', async () => {
    const f = await fixture('sign_waiver', true, false, portugueseGym), html = await page(f);
    expect(html).toContain('<html lang="pt-BR"');
    expect(html).toContain(portugueseLinks.sign_waiver);
    expect(html).toContain('Participation');
  });
});

describe('signed-link pages through production registrations', () => {
  it.each([true, false])('starts branding, password and locale reads together for an active=%s token', async active => {
    const f = await fixture(), started = new Set<string>();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const password = vi.spyOn(f.portalInvitations, 'passwordRequired').mockImplementation(async () => {
      started.add('password'); await gate; return false;
    });
    const brandingFor = vi.fn(async () => {
      started.add('branding'); await gate;
      return { name: 'One branded gym', logoKey: f.gymId + '/logo.png' };
    });
    configureLinkPages({ brandingFor, portalInvitations: f.portalInvitations, scope: db.forHousehold,
      waivers: f.waivers, checkout: f.checkout, links: f.links, receiptKey: new Uint8Array(32).fill(7),
      localeFor: async () => { started.add('locale'); await gate; return 'fr-CA'; } });
    const request = f.app().request('/l/' + (active ? f.link.token : 'x'.repeat(43)));
    try { await vi.waitFor(() => expect([...started].sort()).toEqual(['branding', 'locale', 'password'])); }
    finally { release(); password.mockRestore(); }
    const response = await request, html = await response.text();
    expect(response.status).toBe(active ? 200 : 404);
    expect(html).toContain('One branded gym'); expect(html).toContain('lang="fr-CA"');
    expect(brandingFor).toHaveBeenCalledTimes(1);
  });
  it.each(['pay_invoice', 'update_card', 'sign_waiver', 'onboarding'] as const)('brands the active %s page and resolves branding from the request gym', async purpose => {
    const f = await fixture(purpose), page = await (await f.app().request('/l/' + f.link.token)).text();
    expect(page).toContain('North &lt;Gym&gt;'); expect(page).toMatch(/src="\/public\/pages\/logo\/[a-f0-9]+"/);
    const otherGym = uuidv7(); await factory('gyms', otherGym, { name: 'Other Academy' });
    const foreign = await f.app(otherGym).request('/l/' + f.link.token), html = await foreign.text();
    expect(foreign.status).toBe(404); expect(html).toContain('Other Academy'); expect(html).not.toContain('North &lt;Gym&gt;');
  });
  it("shows the request gym's published phone and email, the same read as the public pages, and words the page without them", async () => {
    const f = await fixture('update_card'), otherGym = uuidv7();
    const unset = await (await f.app().request('/l/' + f.link.token)).text();
    expect(unset).not.toContain('href="tel:'); expect(unset).not.toContain('href="mailto:'); expect(unset).toContain('Ask at the gym for help.');
    const missing = await (await f.app().request('/l/' + 'x'.repeat(43))).text();
    expect(missing).toContain('or ask at the gym for a new link.'); expect(missing).not.toContain('href="mailto:');
    const store = createModuleSettings({ scope: db.forGym });
    await store.save({ gymId: f.gymId, actor: { kind: 'system' } }, 'website', (await store.get(f.gymId, 'website')).revision,
      () => ({ value: { phone: '+1 (604) 555-0100', email: 'north@example.test', secret: 'Not public' } }));
    await factory('gyms', otherGym, { name: 'Other Academy', settings: { modules: { website: { email: 'other@example.test' } } } });
    for (const path of ['/l/' + f.link.token, '/l/' + 'x'.repeat(43)]) {
      const page = await (await f.app().request(path)).text();
      expect(page).toContain('href="tel:+16045550100"'); expect(page).toContain('href="mailto:north@example.test"');
      expect(page).not.toContain('Not public'); expect(page).not.toContain('other@example.test');
    }
    const foreign = await (await f.app(otherGym).request('/l/' + f.link.token)).text();
    expect(foreign).toContain('href="mailto:other@example.test"'); expect(foreign).not.toContain('north@example.test'); expect(foreign).not.toContain('href="tel:');
  });
  it('claims onboarding access only for the verified household, rejecting cross-gym and forged household requests', async () => {
    const f = await fixture('onboarding'), otherGym = uuidv7(); await factory('gyms', otherGym);
    const path = '/api/links/onboarding/portal', body = { email: uuidv7() + '@example.test', password: 'onboarding-password-123' };
    expect((await f.request(path, 'POST', body, '', f.link.token, f.app(otherGym))).status).toBe(404);
    expect((await f.request(path, 'POST', { ...body, householdId: f.other.householdId })).status).toBe(400);
    const wrongPurpose = await f.create('update_card');
    expect((await f.request(path, 'POST', body, '', wrongPurpose.token)).status).toBe(403);
    expect((await f.request(path, 'POST', body)).status).toBe(200);
    const user = await f.accounts.findUserByEmail(body.email), households = createMemberHouseholdContext(db.forGym);
    expect(await households.resolve({ gymId: f.gymId, householdId: f.household.id, userId: user!.id })).toMatchObject({ role: 'payer' });
    await expect(households.resolve({ gymId: f.gymId, householdId: f.other.householdId, userId: user!.id })).rejects.toMatchObject({ code: 'not_found' });
    await f.links.revoke(f.mutation, f.link.link.id);
    expect((await f.request(path, 'POST', body)).status).toBe(404);
  });
  it.each(['sign_waiver', 'onboarding'] as const)('demo %s uploads and signs its current waivers and reaches completion', async purpose => {
    const f = await fixture(purpose, true, true);
    let cookie = '';
    if (purpose === 'onboarding') {
      const started = await f.request(f.path + '/checkout', 'POST'); expect(started.status).toBe(200);
      cookie = started.headers.get('set-cookie')!.split(';')[0]!;
      const session = await f.checkout.start(f.gymId, f.link.link.id);
      await f.completeAtStripe(session.session.id);
      expect(await (await f.request(f.path + '/complete', 'POST', {}, cookie)).json()).toEqual({ data: { completed: false } });
    }
    expect((await f.request(f.path + '/signature-images', 'POST', { memberId: f.other.id, pngBase64: demoSignaturePng().toString('base64') })).status)
      .toBe(purpose === 'onboarding' ? 404 : 400);
    for (const person of purpose === 'onboarding' ? [f.member, f.sibling] : [f.member]) {
      const member = purpose === 'onboarding' ? { memberId: person.id } : {};
      const uploaded = await f.request(f.path + '/signature-images', 'POST', { ...member, pngBase64: demoSignaturePng().toString('base64') }, cookie);
      expect(uploaded.status).toBe(200);
      const image = actions.uploadWaiver.response.parse(await uploaded.json()).data;
      const signed = await f.request(f.path + (purpose === 'onboarding' ? '/waivers' : ''), 'POST', { ...member, ...image,
        templateId: f.template.id, templateVersion: 1, consent: true, signer: { kind: 'guardian', name: 'Test Payer', relationship: 'Parent' } }, cookie);
      expect(signed.status).toBe(200);
      expect((await f.uploads.head(image.signatureImageKey))?.contentType).toBe('image/png');
      if (purpose === 'onboarding') expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('active');
    }
    if (purpose === 'onboarding') expect(await (await f.request(f.path + '/complete', 'POST', {}, cookie)).json()).toEqual({ data: { completed: true } });
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('used');
    const page = await f.app().request('https://gym.example.test/l/' + f.link.token);
    expect(page.status).toBe(200); expect(await page.text()).toContain('Already done');
  });
  async function signatureInput(f: Awaited<ReturnType<typeof fixture>>, template = f.template) {
    const response = await f.request(f.path + '/signature-images', 'POST', { pngBase64: demoSignaturePng().toString('base64') });
    expect(response.status).toBe(200);
    return { ...actions.uploadWaiver.response.parse(await response.json()).data, templateId: template.id, templateVersion: template.version,
      consent: true, signer: { kind: 'guardian', name: 'Parent', relationship: 'Parent' } };
  }
  it('keeps the second document usable and consumes the link only with the last current signature', async () => {
    const f = await fixture('sign_waiver');
    const agreement = await factory('waiverTemplates', f.gymId, { name: 'Agreement', kind: 'agreement' });
    expect((await f.request(f.path, 'POST', await signatureInput(f))).status).toBe(200);
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('active');
    const page = await f.app().request('/l/' + f.link.token + '?tablet=1');
    expect(page.status).toBe(200); expect(await page.text()).toContain('data-template="' + agreement.id + '"');
    expect((await f.request()).status).toBe(200);
    expect((await f.request(f.path, 'POST', await signatureInput(f, agreement))).status).toBe(200);
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('used');
    expect(await (await f.app().request('/l/' + f.link.token)).text()).toContain('Already done');
  });
  it.each([
    ['a line break in the name', 'Parent\nNotice: call', 'Parent', undefined, 'Check the signer\'s name and relationship.'],
    ['a tab in the name', 'Pat\tParent', 'Parent', undefined, 'Check the signer\'s name and relationship.'],
    ['a direction override in the relationship', 'Pat Parent', 'Par\u{202E}ent', { language: 'pt-BR', region: 'BR' }, null],
  ] as const)('refuses %s, stores nothing and keeps the link active', async (_case, name, relationship, spoken, message) => {
    const f = await fixture('sign_waiver', true, false, spoken);
    const response = await f.request(f.path, 'POST', { ...await signatureInput(f), signer: { kind: 'guardian', name, relationship } });
    expect(response.status).toBe(400);
    const { error } = await response.json() as { error: { code: string; message: string } };
    expect(error.code).toBe('invalid_request');
    if (message) expect(error.message).toBe(message);
    // The page carries these words, so its script can name the signer fields for this refusal.
    const html = await (await f.app().request('/l/' + f.link.token)).text();
    expect(html).toContain(`data-refusal="signerRefused">${error.message.replaceAll('\'', '&#39;')}<`);
    expect(await db.forGym(f.gymId, tx => tx.select().from(waiverSignatures))).toEqual([]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'waiver.signed')))).toEqual([]);
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('active');
  });
  it('concurrent signing of two documents persists exactly two signatures and one consumption', async () => {
    const f = await fixture('sign_waiver');
    const agreement = await factory('waiverTemplates', f.gymId, { name: 'Agreement', kind: 'agreement' });
    const inputs = await Promise.all([signatureInput(f), signatureInput(f, agreement)]);
    const results = await Promise.all(inputs.map(input => f.request(f.path, 'POST', input)));
    expect(results.map(r => r.status)).toEqual([200, 200]);
    expect(await db.forGym(f.gymId, tx => tx.select().from(waiverSignatures))).toHaveLength(2);
    expect(await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'signed_link.used')))).toHaveLength(1);
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('used');
  });
  it('requires the latest active version and ignores retired families rather than reviving old versions', async () => {
    const f = await fixture('sign_waiver');
    const old = await signatureInput(f);
    // A staff signature on the older version must not satisfy the new current version.
    await f.waivers.sign(f.mutation, { ...old, consent: true, signer: { kind: 'guardian', name: 'Parent', relationship: 'Parent' }, memberId: f.member.id }, { timezone: 'UTC', ipAddress: 'unknown' });
    const current = await factory('waiverTemplates', f.gymId, { name: f.template.name, version: 2 });
    const retired = await factory('waiverTemplates', f.gymId, { name: 'Retired family', version: 1 });
    await factory('waiverTemplates', f.gymId, { name: retired.name, version: 2, retiredAt: f.clock.now() });
    const data = contracts.waiver.response.parse(await (await f.request()).json()).data;
    expect(data.templates.map(t => t.id)).toEqual([current.id]);
    expect(await (await f.app().request('/l/' + f.link.token)).text()).toContain('data-waiver');
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('active');
    expect((await f.request(f.path, 'POST', await signatureInput(f, current))).status).toBe(200);
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('used');
  });
  it('completes an already-fully-signed member link on first open without exposing documents', async () => {
    const f = await fixture('sign_waiver'), input = await signatureInput(f);
    await f.waivers.sign(f.mutation, { ...input, consent: true, signer: { kind: 'guardian', name: 'Parent', relationship: 'Parent' }, memberId: f.member.id }, { timezone: 'UTC', ipAddress: 'unknown' });
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('active');
    const response = await f.app().request('/l/' + f.link.token);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toMatch(/^default-src 'none'; .*; report-uri \/csp-report; report-to csp$/);
    expect(response.headers.get('reporting-endpoints')).toBe(reportingEndpoints);
    const page = await response.text(); expect(page).toContain('Already done'); expect(page).not.toContain('original terms');
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('used');
    expect((await f.request()).status).toBe(404);
  });
  it('renders a friendly HTML unavailable page for a non-active invoice resource', async () => {
    const f = await fixture();
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'draft', number: null }).where(eq(invoices.id, f.invoice.id)));
    const response = await f.app().request('/l/' + f.link.token);
    expect(response.status).toBe(404); expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('content-security-policy')).toContain('report-uri /csp-report; report-to csp');
    expect(response.headers.get('reporting-endpoints')).toBe(reportingEndpoints);
    expect(await response.text()).toContain('This link is unavailable');
  });
  it('uses the configured translation and gym locale on resource, cleared and return pages', async () => {
    const f = await fixture();
    configureLinkPages({ brandingFor: publicBrandingReader(db.forGym), scope: db.forHousehold, waivers: f.waivers, checkout: f.checkout, links: f.links, receiptKey: new Uint8Array(32).fill(7),
      t: createTranslator({ 'public/links': { cleared: 'Effacé', unavailable: 'Indisponible', pay_invoice: 'Payer' } }), localeFor: gymId => { expect(gymId).toBe(f.gymId); return 'fr-CA'; } });
    for (const [path, title] of [['/l/cleared', 'Effacé'], ['/l/return', 'Indisponible'], ['/l/' + f.link.token, 'Payer']]) {
      const page = await (await f.app().request(path!)).text(); expect(page).toContain(title); expect(page).toContain('lang="fr-CA"');
    }
  });
  it('returns a controlled unavailable response for missing built assets, logging each failure once', async () => {
    const f = await fixture(), log = vi.fn(), previous = setLogSink(log);
    const read = vi.fn(async (): Promise<string> => { throw new Error('ENOENT'); });
    try {
      configureLinkPages({ brandingFor: publicBrandingReader(db.forGym), scope: db.forHousehold, waivers: f.waivers, checkout: f.checkout, links: f.links, receiptKey: new Uint8Array(32).fill(7),
        stylesheet: cachedLinkAsset('links.css', read), browserScript: cachedLinkAsset('links.js', read) });
      for (const path of ['/l/styles.css', '/l/client.js']) for (let i = 0; i < 2; i++) {
        const response = await f.app().request(path); expect(response.status).toBe(503);
        expect(await response.text()).toContain('Public page assets are unavailable');
      }
      expect(log).toHaveBeenCalledTimes(2); expect(read).toHaveBeenCalledTimes(2);
    } finally { setLogSink(previous); }
  });
  it('exposes only invoice A; selectors cannot widen it to invoice B or another household', async () => {
    const f = await fixture();
    const response = await f.request(); expect(response.status).toBe(200);
    const data = contracts.invoice.response.parse(await response.json());
    expect(data.data.invoice.invoice.id).toBe(f.invoice.id);
    for (const id of [f.invoiceB.id, uuidv7()]) {
      expect((await f.request(f.path + '?invoiceId=' + id)).status).toBe(400);
      expect((await f.request(f.path + '/checkout', 'POST', { invoiceId: id })).status).toBe(400);
    }
    for (const purpose of ['sign-waiver', 'update-card', 'onboarding']) expect((await f.request('/api/links/' + purpose)).status).toBe(403);
    const otherGym = uuidv7(); await factory('gyms', otherGym);
    expect((await f.request(f.path, 'GET', {}, '', f.link.token, f.app(otherGym))).status).toBe(404);
  });
  it('a member waiver hides siblings, invoices, cards and cross-household upload targets', async () => {
    const f = await fixture('sign_waiver');
    const response = await f.request(); expect(response.status).toBe(200);
    const text = await response.text(); expect(text).toContain(f.member.id); expect(text).not.toContain(f.sibling.id); expect(text).not.toContain(f.other.id);
    for (const purpose of ['pay-invoice', 'update-card', 'onboarding']) expect((await f.request('/api/links/' + purpose)).status).toBe(403);
    for (const memberId of [f.sibling.id, f.other.id]) expect((await f.request(f.path + '/signature-images', 'POST', { memberId, pngBase64: demoSignaturePng().toString('base64') })).status).toBe(400);
    const page = await f.app().request('/l/' + f.link.token + '?tablet=1');
    expect(page.status).toBe(200); expect(await page.text()).toContain('parent or guardian must sign');
    expect(page.headers.get('referrer-policy')).toBe('no-referrer'); expect(page.headers.get('cache-control')).toContain('no-store');
  });
  it('answers with only the current templates\' signatures and reads no signatures for the checks before an action', async () => {
    const f = await fixture('onboarding');
    // Version 2 replaces the template the member signed; another household's signature of it stays out.
    await factory('waiverSignatures', f.gymId, { memberId: f.member.id, templateId: f.template.id });
    const current = await factory('waiverTemplates', f.gymId, { name: 'Participation', version: 2, body: 'Read these newer terms.' });
    const signed = await factory('waiverSignatures', f.gymId, { memberId: f.sibling.id, templateId: current.id });
    await factory('waiverSignatures', f.gymId, { memberId: f.other.id, templateId: current.id });
    const response = await f.request(); expect(response.status).toBe(200);
    const data = contracts.onboarding.response.parse(await response.json()).data;
    expect(data.templates.map(template => template.id)).toEqual([current.id]);
    expect(data.signatures.map(signature => signature.id)).toEqual([signed.id]);
    // Every household read the page service makes, with its arguments.
    const calls: { name: string; args: unknown[] }[] = [];
    const scope: typeof db.forHousehold = (grant, fn) => db.forHousehold(grant, queries => fn(new Proxy(queries, { get(target, key) {
      const method = target[key as keyof typeof target] as (...args: unknown[]) => Promise<unknown>;
      return (...args: unknown[]) => { calls.push({ name: String(key), args }); return method(...args); };
    } })));
    const pages = createLinkPageService({ scope, waivers: f.waivers, checkout: f.checkout });
    const context = { gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() }, clock: f.clock,
      principal: { kind: 'signed_link', gymId: f.gymId, linkId: f.link.link.id, link: { purpose: 'onboarding' } } } as unknown as RequestContext;
    await pages.read(context);
    expect(calls.map(call => call.name)).toEqual(['members', 'waiverTemplates', 'latestSignatures', 'paymentMethods']);
    expect(calls[2]!.args).toEqual([expect.arrayContaining([f.member.id, f.sibling.id]), [current.id]]);
    calls.length = 0;
    await expect(pages.document(context, uuidv7())).rejects.toMatchObject({ code: 'not_found' });
    expect(calls.map(call => call.name)).toEqual(['members', 'waiverTemplates']);
  });
  it('reads every member\'s newest signature of every current template in one household read', async () => {
    const f = await fixture('onboarding');
    const third = await factory('members', f.gymId, { householdId: f.household.id, firstName: 'Third' });
    const templates = [f.template];
    for (const name of ['Second waiver', 'Third waiver', 'Fourth waiver']) templates.push(await factory('waiverTemplates', f.gymId, { name, body: name + ' terms.' }));
    const newer = new Set<string>();
    let offset = 0;
    for (const memberId of [f.member.id, f.sibling.id, third.id]) for (const template of templates) {
      await factory('waiverSignatures', f.gymId, { memberId, templateId: template.id, signedAt: new Date(f.clock.now().getTime() - 100_000 + offset++) });
      newer.add((await factory('waiverSignatures', f.gymId, { memberId, templateId: template.id, signedAt: new Date(f.clock.now().getTime() - 50_000 + offset++) })).id);
    }
    const calls: string[] = [];
    const scope: typeof db.forHousehold = (grant, fn) => db.forHousehold(grant, queries => fn(new Proxy(queries, { get(target, key) {
      const method = target[key as keyof typeof target] as (...args: unknown[]) => Promise<unknown>;
      return (...args: unknown[]) => { calls.push(String(key)); return method(...args); };
    } })));
    const pages = createLinkPageService({ scope, waivers: f.waivers, checkout: f.checkout });
    const context = { gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() }, clock: f.clock,
      principal: { kind: 'signed_link', gymId: f.gymId, linkId: f.link.link.id, link: { purpose: 'onboarding' } } } as unknown as RequestContext;
    const data = await pages.read(context);
    expect(calls).toEqual(['members', 'waiverTemplates', 'latestSignatures', 'paymentMethods']);
    if (data.purpose !== 'onboarding') throw new Error('expected an onboarding answer');
    expect(data.signatures).toHaveLength(12);
    expect(new Set(data.signatures.map(signature => signature.id))).toEqual(newer);
  });
  it.each(['onboarding', 'sign_waiver'] as const)('keeps every signed current template visible past 100 repeated signatures (%s)', async purpose => {
    const f = await fixture(purpose);
    const older = await factory('waiverSignatures', f.gymId, { memberId: f.member.id, templateId: f.template.id,
      signedAt: new Date('2026-10-24T12:00:00Z') });
    const second = await factory('waiverTemplates', f.gymId, { name: 'Second waiver', body: 'Other terms.' });
    let newest = '';
    for (let i = 0; i < 101; i++) {
      const signature = await factory('waiverSignatures', f.gymId, { memberId: f.member.id, templateId: second.id,
        signedAt: new Date(f.clock.now().getTime() + i) });
      newest = signature.id;
    }
    if (purpose === 'onboarding') for (const template of [f.template, second])
      await factory('waiverSignatures', f.gymId, { memberId: f.sibling.id, templateId: template.id });
    await factory('waiverSignatures', f.gymId, { memberId: f.other.id, templateId: second.id });
    const response = await f.request();
    expect(response.status).toBe(200);
    const data = contracts[purpose === 'onboarding' ? 'onboarding' : 'waiver'].response.parse(await response.json()).data;
    expect(data.signatures.map(signature => signature.id)).toEqual(expect.arrayContaining([older.id, newest]));
    expect(data.signatures).toHaveLength(purpose === 'onboarding' ? 4 : 2);
    expect(data.signatures.some(signature => signature.memberId === f.other.id)).toBe(false);
    const html = await (await f.app().request('/l/' + f.link.token)).text();
    expect(html).not.toContain('data-waiver=');
  });
  it.each([['the published contact', true], ['no contact', false]] as const)('words a refused document frame for %s, and on a shared tablet asks to ask at the gym', async (_, published) => {
    const f = await fixture('sign_waiver', true, false, { language: 'en', region: 'CA' });
    if (published) {
      const settings = createModuleSettings({ scope: db.forGym }), { revision } = await settings.get(f.gymId, 'website');
      await settings.save({ gymId: f.gymId, actor: { kind: 'system' } }, 'website', revision, () => ({ value: { email: 'public@example.test' } }));
    }
    const refused = async (query = '') => {
      const response = await f.app().request(`/l/${f.link.token}/documents/${uuidv7()}${query}`);
      expect(response.status).toBe(404);
      return response.text();
    };
    expect(await refused()).toContain(published ? 'contact the gym.' : 'ask at the gym.');
    expect(await refused('?tablet=1')).toContain('ask at the gym.');
  });
  for (const state of ['used', 'revoked', 'expired'] as const) it(`${state} links cannot read or write; used pages are friendly and private`, async () => {
    const f = await fixture('sign_waiver');
    if (state === 'used') await f.links.markUsed({ gymId: f.gymId, linkId: f.link.link.id });
    if (state === 'revoked') await f.links.revoke(f.mutation, f.link.link.id);
    if (state === 'expired') f.clock.set(f.link.link.expiresAt);
    expect((await f.request()).status).toBe(404);
    expect((await f.request(f.path + '/signature-images', 'POST', { pngBase64: demoSignaturePng().toString('base64') })).status).toBe(404);
    const response = await f.app().request('/l/' + f.link.token);
    expect(response.status).toBe(state === 'used' ? 200 : 404);
    const html = await response.text(); expect(html).toContain(state === 'used' ? 'Already done' : 'This link is unavailable');
    expect(html).not.toContain('Target'); expect(html).not.toContain('original terms');
  });
  it.each([false, true])('stores immutable guardian-signed terms and consumes the link (PDF: %s)', async pdfTemplate => {
    const f = await fixture('sign_waiver');
    if (pdfTemplate) {
      const document = await f.waivers.uploadDocument({ gymId: f.gymId, actor: { kind: 'system' } }, await waiverDocumentFixture());
      await db.forGym(f.gymId, tx => tx.update(waiverTemplates).set({ body: '', documentKey: document.key, documentHash: document.hash, documentPages: document.pages, documentBytes: document.bytes }).where(eq(waiverTemplates.id, f.template.id)));
      expect((await f.request(`/api/links/sign-waiver/templates/${f.template.id}/document`)).status).toBe(200);
      const opened = await f.app().request(`/l/${f.link.token}/documents/${f.template.id}`);
      expect(opened.status).toBe(302); expect(opened.headers.get('location')).not.toContain('tablet');
      // A shared tablet's frame keeps its mark through the redirect to the download.
      const framed = await (await f.app().request(`/l/${f.link.token}?tablet=1`)).text();
      expect(framed).toContain(`/l/${f.link.token}/documents/${f.template.id}?tablet=1`);
      const onTablet = await f.app().request(`/l/${f.link.token}/documents/${f.template.id}?tablet=1`);
      expect(new URL(onTablet.headers.get('location')!).searchParams.get('tablet')).toBe('1');
      expect((await f.app(uuidv7()).request(`/l/${f.link.token}/documents/${f.template.id}`)).status).toBe(404);
      expect(await (await f.app().request(`/l/${f.link.token}`)).text()).toContain('Open the document');
    }
    const upload = await f.request(f.path + '/signature-images', 'POST', { pngBase64: demoSignaturePng().toString('base64') });
    expect(upload.status).toBe(200);
    const image = actions.uploadWaiver.response.parse(await upload.json()).data;
    const input = { ...image, templateId: f.template.id, templateVersion: 1, consent: true, signer: { kind: 'self', name: 'Child' } };
    expect((await f.request(f.path, 'POST', input)).status).toBe(400);
    const signed = await f.request(f.path, 'POST', { ...input, signer: { kind: 'guardian', name: 'Parent', relationship: 'Mother' } });
    expect(signed.status, await signed.clone().text()).toBe(200);
    const signature = contracts.signWaiver.response.parse(await signed.json()).data;
    expect(signature.snapshot).toContain(pdfTemplate ? '"document":' : 'Read these original terms.');
    expect(signature.snapshot).toContain('Mother');
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('used');
    expect((await f.request(f.path, 'POST', input)).status).toBe(404);
  });
  it('rechecks revocation after image storage and before signing commits', async () => {
    const f = await fixture('sign_waiver'), put = f.uploads.put.bind(f.uploads);
    vi.spyOn(f.uploads, 'put').mockImplementation(async (...args) => { const result = await put(...args); await f.links.revoke(f.mutation, f.link.link.id); return result; });
    await expect(f.waivers.uploadSignedLink(f.gymId, f.link.link.id, f.member.id, demoSignaturePng())).rejects.toThrow();
    expect(await db.forGym(f.gymId, tx => tx.select().from(waiverSignatures))).toHaveLength(0);
  });
  it('rejects siblings and other households again inside the waiver service, and revocation during rendering rolls back signing', async () => {
    const f = await fixture('sign_waiver');
    for (const id of [f.sibling.id, f.other.id]) await expect(f.waivers.uploadSignedLink(f.gymId, f.link.link.id, id, demoSignaturePng())).rejects.toThrow();
    const image = await f.waivers.uploadSignedLink(f.gymId, f.link.link.id, f.member.id, demoSignaturePng());
    const guarded = createWaiversService({ scope: db.forGym, clock: f.clock, uploadsFor: async () => f.uploads,
      preflight: async () => { await f.links.revoke(f.mutation, f.link.link.id); return new Uint8Array(); } });
    await expect(guarded.signSignedLink(f.gymId, f.link.link.id, { ...image, memberId: f.member.id, templateId: f.template.id, templateVersion: 1,
      consent: true, signer: { kind: 'guardian', name: 'Parent', relationship: 'Parent' } }, { timezone: 'UTC', ipAddress: 'unknown' })).rejects.toThrow();
    expect(await db.forGym(f.gymId, tx => tx.select().from(waiverSignatures))).toHaveLength(0);
  });
  it('concurrent single-use signing creates exactly one immutable signature', async () => {
    const f = await fixture('sign_waiver');
    const image = await f.waivers.uploadSignedLink(f.gymId, f.link.link.id, f.member.id, demoSignaturePng());
    const input = { ...image, memberId: f.member.id, templateId: f.template.id, templateVersion: 1,
      consent: true as const, signer: { kind: 'guardian' as const, name: 'Parent', relationship: 'Parent' } };
    const results = await Promise.allSettled([1, 2].map(() => f.waivers.signSignedLink(f.gymId, f.link.link.id, input, { timezone: 'UTC', ipAddress: 'unknown' })));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(await db.forGym(f.gymId, tx => tx.select().from(waiverSignatures))).toHaveLength(1);
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('used');
  });
  it('concurrent Checkout requests converge; unknown sessions are never replaced, confirmed expired sessions can be renewed', async () => {
    const f = await fixture();
    const [a, b] = await Promise.all([f.checkout.start(f.gymId, f.link.link.id), f.checkout.start(f.gymId, f.link.link.id)]);
    expect(a.session.id).toBe(b.session.id);
    f.provider.setUncertain(a.session.id);
    await expect(f.checkout.start(f.gymId, f.link.link.id)).rejects.toThrow('not available');
    f.provider.setUncertain(a.session.id, false); await f.provider.expireCheckout(a.session.id);
    const replacement = await f.checkout.start(f.gymId, f.link.link.id);
    expect(replacement.session.id).not.toBe(a.session.id);
  });
  it('never hands out Checkout while a charge-runner attempt is unresolved, including a reservation during the provider call', async () => {
    const f = await fixture();
    const create = f.provider.createCheckout.bind(f.provider);
    let sessionId = '';
    vi.spyOn(f.provider, 'createCheckout').mockImplementation(async input => {
      const session = await create(input); sessionId = session.id;
      await factory('paymentAttempts', f.gymId, { invoiceId: f.invoice.id, amountCents: f.invoice.amountCents, currency: f.invoice.currency,
        stripeCustomerId: f.household.stripeCustomerId!, savedPaymentMethod: 'pm_existing', status: 'pending', attemptNumber: 1 });
      return session;
    });
    await expect(f.checkout.start(f.gymId, f.link.link.id)).rejects.toThrow('cannot be paid');
    expect(await f.provider.readPaymentObject({ kind: 'checkout', id: sessionId })).toMatchObject({ status: 'found', value: { object: { status: 'expired' } } });
    await expect(f.checkout.start(f.gymId, f.link.link.id)).rejects.toThrow('cannot be paid');
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('active');
  });
  it('starts and reuses invoice Checkout, then waits for the webhook handler to apply the real invoice transitions', async () => {
    const f = await fixture();
    const first = await f.checkout.start(f.gymId, f.link.link.id), again = await f.checkout.start(f.gymId, f.link.link.id);
    expect(again.session.id).toBe(first.session.id); expect(first.session.metadata).toMatchObject({ gymId: f.gymId, invoiceId: f.invoice.id });
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('active');
    expect(await f.checkout.complete(f.gymId, f.link.link.id, first.session.id)).toBe(false);
    await f.completeAtStripe(first.session.id);
    expect(await f.checkout.complete(f.gymId, f.link.link.id, first.session.id)).toBe(true);
    expect((await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, f.invoice.id))))[0]?.status).toBe('paid');
  });
  it('retries a lost invoice Checkout response within its window and reserves a new key after expiry', async () => {
    const f = await fixture(); f.provider.loseNextResponse('createCheckout');
    await expect(f.checkout.start(f.gymId, f.link.link.id)).rejects.toThrow();
    const recovered = await f.checkout.start(f.gymId, f.link.link.id); expect(recovered.session.mode).toBe('payment');
    const g = await fixture(); g.provider.loseNextResponse('createCheckout');
    const create = vi.spyOn(g.provider, 'createCheckout');
    await expect(g.checkout.start(g.gymId, g.link.link.id)).rejects.toThrow();
    g.clock.advance(24 * 60 * 60 * 1000);
    const later = await g.checkout.start(g.gymId, g.link.link.id);
    expect(later.session.mode).toBe('payment');
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1]![0].idempotencyKey).not.toBe(create.mock.calls[0]![0].idempotencyKey);
    expect((await g.checkout.start(g.gymId, g.link.link.id)).session.id).toBe(later.session.id);
    expect(create).toHaveBeenCalledTimes(2);
    expect(await db.forGym(g.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'billing.checkout.reservation_renewed')))).toHaveLength(1);
  });
  it('uses the existing customer and verifies setup metadata while recovering a missed webhook on return', async () => {
    const f = await fixture('update_card');
    const spy = vi.spyOn(f.provider, 'createCheckout');
    const session = await f.checkout.start(f.gymId, f.link.link.id);
    expect(spy.mock.calls[0]?.[0]).toMatchObject({ customerId: f.household.stripeCustomerId, mode: 'setup' });
    expect(spy.mock.calls[0]?.[0]).not.toHaveProperty('customerEmail');
    expect(session.session.metadata.gymId).toBe(f.gymId);
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('active');
    expect(await f.checkout.complete(f.gymId, f.link.link.id, session.session.id)).toBe(false);
    const completed = f.provider.completeCheckout(session.session.id);
    expect(await f.provider.readPaymentObject({ kind: 'setup', id: completed.setupId! })).toMatchObject({ status: 'found', value: { object: { metadata: { gymId: f.gymId } } } });
    expect(await f.checkout.complete(f.gymId, f.link.link.id, session.session.id)).toBe(true);
    expect(await f.checkout.complete(f.gymId, f.link.link.id, session.session.id)).toBe(true);
  });
  it('shows the friendly unavailable state without creating a new customer', async () => {
    const f = await fixture('update_card', false), spy = vi.spyOn(f.provider, 'createCheckout');
    await expect(f.checkout.start(f.gymId, f.link.link.id)).rejects.toBeInstanceOf(CustomerNotLinked);
    expect(spy).not.toHaveBeenCalled();
    expect((await f.request(f.path + '/checkout', 'POST')).status).toBe(503);
  });
  it('combined onboarding completes only after card confirmation and all household documents', async () => {
    const f = await fixture('onboarding');
    expect((await f.request(f.path + '/signature-images', 'POST', { memberId: f.other.id, pngBase64: demoSignaturePng().toString('base64') })).status).toBe(404);
    const session = await f.checkout.start(f.gymId, f.link.link.id); await f.completeAtStripe(session.session.id);
    expect(await f.checkout.complete(f.gymId, f.link.link.id, session.session.id)).toBe(false);
    for (const m of [f.member, f.sibling]) {
      const image = await f.waivers.uploadSignedLink(f.gymId, f.link.link.id, m.id, demoSignaturePng());
      await f.waivers.signSignedLink(f.gymId, f.link.link.id, { memberId: m.id, templateId: f.template.id, templateVersion: 1, ...image, consent: true,
        signer: { kind: 'guardian', name: 'Parent', relationship: 'Mother' } }, { timezone: 'UTC', ipAddress: 'unknown' });
      expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('active');
    }
    expect(await f.checkout.complete(f.gymId, f.link.link.id, session.session.id)).toBe(true);
  });
  it('offers an onboarding household its own saved default card and completes on keepCard once every document is signed', async () => {
    const f = await fixture('onboarding');
    // Another household's default card is never offered on this link.
    await factory('paymentMethods', f.gymId, { householdId: f.other.householdId, isDefault: true, last4: '1111' });
    const before = await (await f.app().request('/l/' + f.link.token)).text();
    expect(before).not.toContain('data-keep-card'); expect(before).not.toContain('ending in 1111');
    expect(before).toContain('Add or update card securely');
    await factory('paymentMethods', f.gymId, { householdId: f.household.id, isDefault: true, last4: '4242' });
    const page = await (await f.app().request('/l/' + f.link.token)).text();
    expect(page).toContain('data-keep-card'); expect(page).toContain('Keep this card'); expect(page).toContain('Use a different card');
    expect(page).toContain('Card ending in 4242'); expect(page).not.toContain('ending in 1111');
    // Signing alone never uses the link up, and keeping waits for the last document.
    expect(await (await f.request(f.path + '/complete', 'POST', { keepCard: true })).json()).toEqual({ data: { completed: false } });
    for (const m of [f.member, f.sibling]) await factory('waiverSignatures', f.gymId, { memberId: m.id, templateId: f.template.id });
    expect(await (await f.request(f.path + '/complete', 'POST', {})).json()).toEqual({ data: { completed: false } });
    expect((await f.request(f.path + '/complete', 'POST', { keepCard: false })).status).toBe(400);
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('active');
    expect(await (await f.request(f.path + '/complete', 'POST', { keepCard: true })).json()).toEqual({ data: { completed: true } });
    expect((await f.links.resolve(f.gymId, f.link.token)).status).toBe('used');
  });
  it('shows the used page with 200 when the onboarding link was completed while its page rendered', async () => {
    const f = await fixture('onboarding');
    await factory('paymentMethods', f.gymId, { householdId: f.household.id, isDefault: true, last4: '4242' });
    const real = f.checkout.keepableCard;
    // The webhook completes the link between the page's link check and its keep offer.
    vi.spyOn(f.checkout, 'keepableCard').mockImplementationOnce(async (gymId, linkId) => {
      await db.forGym(gymId, tx => tx.update(signedLinks).set({ usedAt: f.clock.now() }).where(eq(signedLinks.id, linkId)));
      return real(gymId, linkId);
    });
    const response = await f.app().request('/l/' + f.link.token), text = await response.text();
    expect(response.status).toBe(200);
    expect(text).toContain('data-state="alreadyDone"'); expect(text).toContain('Already done');
    expect(text).not.toContain('data-keep-card');
  });
  it('refuses keepCard on the update-card and pay-invoice complete routes', async () => {
    for (const purpose of ['update_card', 'pay_invoice'] as const) {
      const f = await fixture(purpose);
      await factory('paymentMethods', f.gymId, { householdId: f.household.id, isDefault: true });
      expect((await f.request(f.path + '/complete', 'POST', { keepCard: true })).status, purpose).toBe(400);
      expect(await (await f.app().request('/l/' + f.link.token)).text(), purpose).not.toContain('data-keep-card');
    }
  });
  it('production composition follows Checkout return cookies and confirms completion without trusting the browser', async () => {
    const f = await fixture('update_card');
    const response = await f.request(f.path + '/checkout', 'POST'); expect(response.status).toBe(200);
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
    const returned = await f.app().request('https://gym.example.test/l/return', { headers: { cookie } });
    expect(returned.headers.get('location')).toBe('/l/' + f.link.token + '?returned=1');
    expect(await (await f.request(f.path + '/complete', 'POST', {}, cookie)).json()).toEqual({ data: { completed: false } });
    const session = await f.checkout.start(f.gymId, f.link.link.id); await f.completeAtStripe(session.session.id);
    expect(await (await f.request(f.path + '/complete', 'POST', {}, cookie)).json()).toEqual({ data: { completed: true } });
    expect(await (await f.app().request('/l/' + f.link.token)).text()).toContain('Already done');
  });
  it('names the receipt cookie __Host- over HTTPS and reads it under that name', async () => {
    const f = await fixture('update_card');
    configureCookies({ hostPrefix: true });
    try {
      const response = await f.request(f.path + '/checkout', 'POST'); expect(response.status).toBe(200);
      const header = response.headers.get('set-cookie')!;
      expect(header).toMatch(/^__Host-plaingym_link_checkout=/); expect(header).toMatch(/;\s*Secure(;|$)/); expect(header).toMatch(/;\s*Path=\/(;|$)/);
      expect(header).toMatch(/;\s*HttpOnly(;|$)/); expect(header).toMatch(/;\s*SameSite=Lax(;|$)/); expect(header).not.toMatch(/domain=/i);
      const value = header.split(';')[0]!.slice(appCookieName(receiptCookie).length + 1);
      const current = appCookieName(receiptCookie) + '=' + value;
      expect((await f.app().request('https://gym.example.test/l/return', { headers: { cookie: current } })).headers.get('location')).toBe('/l/' + f.link.token + '?returned=1');
      const session = await f.checkout.start(f.gymId, f.link.link.id); await f.completeAtStripe(session.session.id);
      const completed = await f.request(f.path + '/complete', 'POST', {}, current);
      expect(await completed.json()).toEqual({ data: { completed: true } });
      const expired = completed.headers.getSetCookie().filter(cookie => /Max-Age=0/i.test(cookie)).map(cookie => cookie.slice(0, cookie.indexOf('=')));
      expect(expired).toEqual(['__Host-plaingym_link_checkout']);
    } finally { configureCookies({ hostPrefix: false }); }
  });
  it('over HTTPS reads no receipt from a cookie under the unprefixed name alone', async () => {
    const f = await fixture('update_card');
    configureCookies({ hostPrefix: true });
    try {
      const response = await f.request(f.path + '/checkout', 'POST'); expect(response.status).toBe(200);
      const value = response.headers.get('set-cookie')!.split(';')[0]!.slice(appCookieName(receiptCookie).length + 1);
      // A valid receipt under the name used before the `__Host-` prefix, which another host under the parent domain could set.
      const old = receiptCookie + '=' + value;
      expect((await f.app().request('https://gym.example.test/l/return', { headers: { cookie: old } })).status).toBe(404);
      const session = await f.checkout.start(f.gymId, f.link.link.id); await f.completeAtStripe(session.session.id);
      expect(await (await f.request(f.path + '/complete', 'POST', {}, old)).json()).toEqual({ data: { completed: false } });
    } finally { configureCookies({ hostPrefix: false }); }
  });
  it('sends a completed portal Checkout back to the portal billing page, and keeps the page for an open link', async () => {
    const f = await fixture('update_card');
    const receipts = checkoutReceipts(new Uint8Array(32).fill(7));
    const session = await f.checkout.start(f.gymId, f.link.link.id);
    const cookie = receiptCookie + '=' + receipts.seal({ token: f.link.token, gymId: f.gymId, linkId: f.link.link.id, sessionId: session.session.id,
      expires: Date.now() + 60_000, tablet: false, portal: true });
    const returned = () => f.app().request('https://gym.example.test/l/' + f.link.token + '?returned=1', { headers: { cookie } });
    // Still open: the page stays, so its script can confirm the result.
    expect((await returned()).status).toBe(200);
    await f.completeAtStripe(session.session.id);
    expect(await f.checkout.complete(f.gymId, f.link.link.id, session.session.id)).toBe(true);
    const done = await returned();
    expect(done.status).toBe(302); expect(done.headers.get('location')).toBe('/portal/billing');
    // Without the portal flag, a card link's return keeps the used link's page.
    const plain = receiptCookie + '=' + receipts.seal({ token: f.link.token, gymId: f.gymId, linkId: f.link.link.id, sessionId: session.session.id,
      expires: Date.now() + 60_000, tablet: false });
    const page = await f.app().request('https://gym.example.test/l/' + f.link.token + '?returned=1', { headers: { cookie: plain } });
    expect(await page.text()).toContain('Already done');
  });
  it('confirms the payment to a payer back from the Checkout that paid a pay link its webhook completed first', async () => {
    const f = await fixture('pay_invoice');
    const receipts = checkoutReceipts(new Uint8Array(32).fill(7));
    const session = await f.checkout.start(f.gymId, f.link.link.id);
    await f.completeAtStripe(session.session.id);
    expect(await f.checkout.complete(f.gymId, f.link.link.id, session.session.id)).toBe(true);
    const seal = ({ tablet = false, linkId = f.link.link.id, sessionId = session.session.id } = {}) => receiptCookie + '=' + receipts.seal({
      token: f.link.token, gymId: f.gymId, linkId, sessionId, expires: Date.now() + 60_000, tablet });
    const page = await f.app().request('https://gym.example.test/l/' + f.link.token + '?returned=1', { headers: { cookie: seal() } });
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(body).toContain('data-state="paid"'); expect(body).toContain('<h1 class="text-2xl font-bold">You&#39;re all set</h1>');
    expect(body).toContain('<p>Your payment has been confirmed. Thank you.</p>');
    expect(body).toContain('href="/portal">Member portal</a></section><p id="feedback"'); expect(body).not.toContain('Already done');
    // Without the host prefix the receipt is expired under its plain name only.
    expect(page.headers.getSetCookie().filter(cookie => /Max-Age=0/i.test(cookie)).map(cookie => cookie.slice(0, cookie.indexOf('='))))
      .toEqual([receiptCookie]);
    // The used link's generic page stays everywhere else: opened without returning from Checkout, on a front-desk tablet
    // (whose page clears itself), with no receipt, with another link's receipt, or with a receipt for a Checkout session
    // this browser started but didn't pay with.
    const used = async (path: string, cookie?: string) =>
      (await f.app().request('https://gym.example.test/l/' + f.link.token + path, cookie ? { headers: { cookie } } : {})).text();
    for (const text of [await used('', seal()), await used('?returned=1&tablet=1', seal({ tablet: true })), await used('?returned=1&tablet=1', seal()),
      await used('?returned=1'), await used('?returned=1', seal({ linkId: uuidv7() })), await used('?returned=1', seal({ sessionId: 'cs_abandoned' }))]) {
      expect(text).toContain('data-state="alreadyDone"'); expect(text).toContain('Already done');
    }
  });
  it('says that the gym is checking a payment that didn’t match, offers no second one, and leaves other invoices’ links alone', async () => {
    const f = await fixture('pay_invoice'), said = 'Your payment arrived and the gym is checking it.';
    const shown = async (token: string) => (await f.app().request('https://gym.example.test/l/' + token)).text();
    expect(await shown(f.link.token)).toContain('data-checkout');
    const review = await factory('invoicePaymentIntents', f.gymId, { invoiceId: f.invoice.id, kind: 'review', sequence: null, reviewReason: 'checkout_refused',
      checkoutSessionId: 'cs_done', mismatch: 'amount', reportedAmountCents: 9000, reportedCurrency: 'USD' });
    const page = await shown(f.link.token);
    expect(page).toContain(`<p role="status">${said}`); expect(page).not.toContain('data-checkout');
    const otherLink = await f.links.create(f.mutation, { purpose: 'pay_invoice', invoiceId: f.invoiceB.id, householdId: f.household.id,
      expiresAt: new Date(f.clock.now().getTime() + 86400_000).toISOString() });
    expect(await shown(otherLink.token)).toContain('data-checkout');
    await expect(f.checkout.start(f.gymId, f.link.link.id)).rejects.toMatchObject({ code: 'conflict', details: { reason: ['checkout_review'] } });
    await db.forGym(f.gymId, tx => tx.update(invoicePaymentIntents).set({ resolvedAt: f.clock.now(), resolvedCode: 'released' }).where(eq(invoicePaymentIntents.id, review.id)));
    expect(await shown(f.link.token)).toContain('data-checkout');
  });
  for (const [name, contract] of Object.entries({ ...contracts, ...actions })) {
    if (contract.permission.kind !== 'signed_link' || contract.permission.purpose === 'unsubscribe') continue;
    const purpose = contract.permission.purpose;
    it(`${name} requires its exact link purpose; no staff, portal or kiosk credential substitutes`, async () => {
      const f = await fixture(purpose);
      const server = f.app();
      for (const principal of [{ kind: 'anonymous' }, ...['owner', 'admin', 'coach', 'front_desk'].map(role => ({ kind: 'staff', gymId: f.gymId, userId: uuidv7(), roles: [role] })),
        { kind: 'kiosk', gymId: f.gymId, deviceId: uuidv7() }, { kind: 'member', userId: uuidv7(), scope: { gymId: f.gymId, householdId: f.household.id, role: 'payer', memberId: null } }] as Principal[]) {
        const response = await f.app(f.gymId, principal).request(contract.path, { method: contract.method.toUpperCase(), headers: { 'content-type': 'application/json' }, ...(contract.method === 'post' ? { body: '{}' } : {}) });
        expect(response.status).toBe(401);
      }
      const other = await f.create(purpose === 'pay_invoice' ? 'update_card' : 'pay_invoice');
      expect((await f.request(contract.path, contract.method.toUpperCase(), {}, '', other.token, server)).status).toBe(403);
      // For write endpoints, invalid payload is reached only after successful authorization.
      const allowed = await f.request(contract.path, contract.method.toUpperCase());
      expect([200, 400]).toContain(allowed.status);
      const gymB = uuidv7(); await factory('gyms', gymB);
      expect((await f.request(contract.path, contract.method.toUpperCase(), {}, '', f.link.token, f.app(gymB))).status).toBe(404);
    });
  }
});
