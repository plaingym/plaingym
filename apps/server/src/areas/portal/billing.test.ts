// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line database/system-tables -- The test reads the database's lock table to know the second start is waiting; it touches no gym data.
import { and, eq, sql } from 'drizzle-orm';
import { householdUsers, invoices, members, paymentMethods, signedLinks, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line no-restricted-imports -- Initialize the default app-role pools for the production registrations; no raw queries.
import { initializeDatabase, closeDatabase } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError } from '@plaingym/shared';
import { portalContracts as contracts } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { createApp } from '../../core/app.js';
import { areaContributions } from '../../core/registry-areas.js';
import type { Principal } from '../../core/context.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakePayments, type CheckoutSession } from '../../infra/payments/index.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { demoUploads } from '../../demo/uploads.js';
import type { PdfInput } from '../../infra/pdf/index.js';
import { checkoutReceipts } from '../../public/links/receipt.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createSignedLinksService } from '../links/service.js';
import { createSignedLinkCheckout } from '../billing/signed-link-checkout.js';
import { createWebhookInbox } from '../billing/webhooks/inbox.js';
import { createWebhookInboxRoutes } from '../billing/webhooks/inbox.routes.js';
import { composeBillingWebhooks } from '../billing/webhooks/handlers/composition.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { usableLots } from '../billing/packs/index.js';
import { createPortalBillingService, type PortalCheckout } from './billing.js';
import { configurePortalBilling, createPortalBillingRoutes } from './billing.routes.js';
import { adultPrincipal, answerFor, bothHouseholds, otherPayerPrincipal, outsidePrincipals, payerPrincipal, portalApp, portalFixture, send } from './household.fixture.js';

const db = useTestDatabase(), factory = createFactories(db), origin = 'https://gym.example.test', secret = 'synthetic-signing-secret';
const receiptKey = new Uint8Array(32).fill(7), receipts = checkoutReceipts(receiptKey);
beforeAll(() => initializeDatabase(db.appUrl));
afterAll(closeDatabase);
async function fixture(currency = 'USD') {
  const f = await portalFixture(factory, { currency, billingEnabled: true, memberEmailsEnabled: true });
  const clock = new TestClock('2026-10-29T16:00:00Z'), fake = new FakePayments(f.gymId, clock, secret), uploads = new FakeUploads(f.gymId, clock);
  fake.seedCustomer({ id: f.household.stripeCustomerId!, email: f.household.email! });
  const open = await factory('invoices', f.gymId, { householdId: f.household.id, number: 7, status: 'open', amountCents: 2500, dueOn: '2026-10-20' });
  await factory('invoiceLineItems', f.gymId, { householdId: f.household.id, invoiceId: open.id, description: 'Mat fee', amountCents: 2500 });
  const paid = await factory('invoices', f.gymId, { householdId: f.household.id, number: 6, status: 'paid', amountCents: 1000, dueOn: '2026-09-20', paidAt: new Date('2026-09-21T10:00:00Z') });
  await factory('invoiceLineItems', f.gymId, { householdId: f.household.id, invoiceId: paid.id, description: 'Seminar', amountCents: 1000, quantity: 1200 });
  const draft = await factory('invoices', f.gymId, { householdId: f.household.id, status: 'draft', amountCents: 500, dueOn: '2026-11-20' });
  const other = await factory('invoices', f.gymId, { householdId: f.otherHousehold.id, number: 8, status: 'open', amountCents: 900, dueOn: '2026-10-21' });
  const card = await factory('paymentMethods', f.gymId, { householdId: f.household.id, isDefault: true, expiryMonth: 4, expiryYear: 2029 });
  const revoked = await factory('paymentMethods', f.gymId, { householdId: f.household.id, revokedAt: new Date('2026-10-01Z') });
  const paymentsFor = async () => fake;
  const checkout = createSignedLinkCheckout({ scope: db.forGym, clock, paymentsFor, originFor: async () => origin });
  const service = createPortalBillingService({ households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold, clock,
    links: createSignedLinksService({ scope: db.forGym, clock }), checkout: () => checkout, uploadsFor: () => async () => uploads });
  // The shared webhook inbox records payments and cards through the invoice transitions and the idempotent card writer.
  const jobs = new FakeJobs(clock), settings = createGymSettingsAccessor({ scope: db.forGym, clock });
  const inbox = createWebhookInbox({ scope: db.forGym, system: db.forSystem, clock, jobs, gymSettings: settings, paymentsFor });
  composeBillingWebhooks({ scope: db.forGym, clock, inbox, jobs, settings, paymentsFor, prepare: async () => ({ email: new FakeEmail(), origin }),
    staffRecipients: async () => [], async afterCheckoutRecorded(gymId, linkId, sessionId) {
      try { await checkout.complete(gymId, linkId, sessionId); } catch (error) { if (!(error instanceof AppError && error.code === 'not_found')) throw error; }
    } });
  const webhooks = createApp({ clock, skipSetup: true, contributions: { routes: createWebhookInboxRoutes(inbox) },
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
    session: async (_c, next) => { await next(); }, authorize: () => async (_c, next) => { await next(); } });
  async function webhook(session: CheckoutSession) {
    const eventId = 'evt_' + uuidv7(), body = JSON.stringify({ id: eventId, type: 'checkout.session.completed', gymId: f.gymId, objectKind: 'checkout', objectId: session.id });
    const response = await webhooks.request(origin + '/webhooks/stripe', { method: 'POST', body, headers: { 'stripe-signature': fake.signWebhook(new TextEncoder().encode(body)) } });
    expect(response.status).toBe(200);
    await inbox.dispatch({ eventId, replay: false }, { gymId: f.gymId, clock, timezone: 'UTC', attempt: 1, jobId: uuidv7() });
  }
  const app = (principal: Principal, production = false) => {
    if (production) configurePortalBilling({ checkout, receiptKey, uploadsFor: async () => uploads });
    return portalApp(db, f, principal, production ? areaContributions.routes ?? [] : createPortalBillingRoutes(service, () => receipts), clock);
  };
  const invoice = async (id: string) => (await db.forGym(f.gymId, tx => tx.select().from(invoices).where(eq(invoices.id, id))))[0]!;
  return { ...f, clock, fake, uploads, open, paid, draft, other, card, revoked, checkout, app, webhook, invoice };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const json = async <T>(response: Response, schema: { parse(value: unknown): T }) => { expect(response.status).toBe(200); return schema.parse(await response.json()); };
/** Every billing route with a valid request for an invoice, so a denial is never a validation error. */
const routes = (invoiceId: string) => [['GET', '/api/portal/invoices'], ['GET', `/api/portal/invoices/${invoiceId}`], ['GET', `/api/portal/invoices/${invoiceId}/receipt`],
  ['POST', `/api/portal/invoices/${invoiceId}/checkout`], ['GET', '/api/portal/payment-methods'], ['POST', '/api/portal/payment-methods/checkout']] as const;
/** How many advisory lock requests of this test database are waiting, read on a connection no start uses. */
async function advisoryWaiters(): Promise<number> {
  // eslint-disable-next-line database/system-tables -- The lock-table probe.
  return (await db.system.db.execute(sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())`))[0]!.n as number;
}
const portalLinks = (f: Fixture) => db.forGym(f.gymId, tx => tx.select().from(signedLinks).where(eq(signedLinks.createdBy, f.payerUser.id)));

describe('portal billing routes', () => {
  it('reads payer and adult class balances through the production registrations, agreeing with usableLots', async () => {
    const f = await fixture(), expiry = new Date('2099-11-12T05:00:00Z');
    const lot = await factory('classCreditEntries', f.gymId, { memberId: f.adult.id, credits: 8, expiresAt: expiry });
    await factory('classCreditEntries', f.gymId, { memberId: f.adult.id, lotId: lot.id, credits: -3 });
    const spent = await factory('classCreditEntries', f.gymId, { memberId: f.adult.id, credits: 2 });
    await factory('classCreditEntries', f.gymId, { memberId: f.adult.id, lotId: spent.id, credits: -2 });
    await factory('classCreditEntries', f.gymId, { memberId: f.adult.id, credits: 99, expiresAt: f.clock.now() });
    await factory('classCreditEntries', f.gymId, { memberId: f.child.id, credits: 3 });
    await factory('classCreditEntries', f.gymId, { memberId: f.outsider.id, credits: 77 });
    const path = '/api/portal/credits';
    const response = await f.app(payerPrincipal(f), true).request(path);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const payer = await json(response, contracts.classCredits.response);
    expect(payer.householdId).toBe(f.household.id);
    expect(payer.data.map(row => row.memberId)).toEqual([f.adult.id, f.child.id]);
    const adult = await json(await f.app(adultPrincipal(f)).request(path), contracts.classCredits.response);
    expect(adult.data).toEqual([{ memberId: f.adult.id, firstName: 'Alex', lastName: 'Rivera', balance: 5, soonestExpiry: expiry.toISOString() }]);
    const lots = await db.forGym(f.gymId, tx => usableLots(tx, f.adult.id, f.clock.now()));
    expect(adult.data[0]!.balance).toBe(lots.reduce((total, lot) => total + lot.remaining, 0));
    expect(adult.data[0]!.soonestExpiry).toBe(lots[0]!.expiresAt!.toISOString());
    expect((await json(await f.app(otherPayerPrincipal(f)).request(path), contracts.classCredits.response)).data.map(row => row.memberId)).toEqual([f.outsider.id]);
  });
  it('hides an erased member whose credit lots remain', async () => {
    const f = await fixture();
    await factory('classCreditEntries', f.gymId, { memberId: f.adult.id, credits: 4 });
    await factory('classCreditEntries', f.gymId, { memberId: f.child.id, credits: 3 });
    await db.forGym(f.gymId, tx => tx.update(members).set({ anonymizedAt: f.clock.now() }).where(eq(members.id, f.child.id)));
    const payer = await json(await f.app(payerPrincipal(f)).request('/api/portal/credits'), contracts.classCredits.response);
    expect(payer.data.map(row => row.memberId)).toEqual([f.adult.id]);
  });
  it('denies forged household and gym claims, revoked grants, and non-member principals on the credit read', async () => {
    const f = await fixture(), other = await fixture(), path = '/api/portal/credits';
    await factory('classCreditEntries', f.gymId, { memberId: f.child.id, credits: 2 });
    expect((await json(await f.app(adultPrincipal(f)).request(path), contracts.classCredits.response)).data).toEqual([]);
    const payer = payerPrincipal(f);
    if (payer.kind !== 'member') throw new Error('Expected member');
    for (const principal of [...outsidePrincipals(f), { ...payer, scope: { ...payer.scope, householdId: f.otherHousehold.id } },
      { ...payer, scope: { ...payer.scope, gymId: other.gymId } }])
      expect([403, 404]).toContain((await f.app(principal).request(path)).status);
    await db.forGym(f.gymId, tx => tx.delete(householdUsers).where(eq(householdUsers.userId, f.payerUser.id)));
    expect([403, 404]).toContain((await f.app(payer).request(path)).status);
  });
  it('rejects stale card and invoice Checkout without creating links, calling Stripe or replacing the receipt cookie', async () => {
    const f = await fixture(), principals = await bothHouseholds(factory, f), server = f.app(principals.other);
    const checkout = vi.spyOn(f.fake, 'createCheckout');
    for (const path of ['/api/portal/payment-methods/checkout', `/api/portal/invoices/${f.open.id}/checkout`]) {
      const response = await server.request(path, { method: 'POST', headers: {
        origin: 'http://localhost', 'X-Portal-Household': f.household.id, cookie: 'receipt=pending-invoice',
      } });
      expect(response.status).toBe(409);
      expect(response.headers.get('Set-Cookie')).toBeNull();
    }
    expect(checkout).not.toHaveBeenCalled();
    expect(await portalLinks(f)).toHaveLength(0);
  });
  it.each([[32, 'CAD', 'below_minimum'], [1255, 'KWD', 'off_step']] as const)(
    'offers manual payment for %s %s without creating a pay link or Checkout', async (amountCents, currency, reason) => {
      const f = await fixture(currency), create = vi.spyOn(f.fake, 'createCheckout');
      await db.forGym(f.gymId, tx => tx.update(invoices).set({ amountCents }).where(eq(invoices.id, f.open.id)));
      const response = await send(f.app(payerPrincipal(f)), 'POST', `/api/portal/invoices/${f.open.id}/checkout`);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { details: { reason: [reason] }, message: expect.stringContaining('manual payment') } });
      expect(create).not.toHaveBeenCalled();
      expect(await portalLinks(f)).toHaveLength(0);
      expect(await f.invoice(f.open.id)).toMatchObject({ status: 'open', checkoutSessionId: null });
    });
  it.each(['USD', 'KWD'])('refuses zero %s invoices without a manual-payment reason or a live link, and preserves household and gym isolation', async currency => {
    const f = await fixture(currency), create = vi.spyOn(f.fake, 'createCheckout');
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ amountCents: 0 }).where(eq(invoices.id, f.open.id)));
    const path = `/api/portal/invoices/${f.open.id}/checkout`;
    const response = await send(f.app(payerPrincipal(f)), 'POST', path);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { message: 'No payment is needed' } });
    expect(create).not.toHaveBeenCalled();
    expect(await portalLinks(f)).toHaveLength(0);
    expect((await send(f.app(otherPayerPrincipal(f)), 'POST', path)).status).toBe(404);
    const other = await fixture(currency);
    expect((await send(other.app(payerPrincipal(other)), 'POST', path)).status).toBe(404);
  });
  it('shows the payer invoices, details and saved cards, never drafts or revoked cards', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    const list = await json(await server.request('/api/portal/invoices'), contracts.invoices.response);
    expect(list.data.map(row => row.id)).toEqual([f.open.id, f.paid.id]);
    expect((await json(await server.request('/api/portal/invoices?status=paid'), contracts.invoices.response)).data.map(row => row.id)).toEqual([f.paid.id]);
    const detail = await json(await server.request(`/api/portal/invoices/${f.open.id}`), contracts.invoice.response);
    expect(detail.data.lines.map(line => line.description)).toEqual(['Mat fee']);
    expect((await server.request(`/api/portal/invoices/${f.draft.id}`)).status).toBe(404);
    const cards = await json(await server.request('/api/portal/payment-methods'), contracts.paymentMethods.response);
    expect(cards.data).toEqual([{ id: f.card.id, type: 'card', bankName: null, brand: 'visa', last4: '4242',
      expiryMonth: 4, expiryYear: 2029, isDefault: true }]);
  });
  it('pays an open invoice through the shared Checkout; only the webhook transitions change the invoice', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    const response = await send(server, 'POST', `/api/portal/invoices/${f.open.id}/checkout`);
    const started = await json(response, contracts.payInvoice.response);
    expect(started.data.url).toMatch(/^https:\/\/checkout\.invalid\//);
    const [link] = await portalLinks(f);
    expect(link).toMatchObject({ purpose: 'pay_invoice', invoiceId: f.open.id, householdId: f.household.id, usedAt: null });
    // Stripe returns to /l/return; the sealed receipt binds that return to the internal link without exposing it to Stripe.
    const cookie = /plaingym_link_checkout=([^;]+)/.exec(response.headers.get('set-cookie') ?? '')?.[1];
    const receipt = receipts.open(cookie, f.clock.now(), { gymId: f.gymId, linkId: link!.id });
    expect(receipt).toMatchObject({ linkId: link!.id, tablet: false, portal: true });
    const sessionId = receipt!.sessionId;
    expect(await f.invoice(f.open.id)).toMatchObject({ status: 'open', checkoutSessionId: sessionId });
    await f.webhook(f.fake.completeCheckout(sessionId));
    expect(await f.invoice(f.open.id)).toMatchObject({ status: 'paid' });
    expect((await portalLinks(f))[0]!.usedAt).not.toBeNull();
    // A paid invoice can't start another Checkout, and now has a receipt.
    expect((await send(server, 'POST', `/api/portal/invoices/${f.open.id}/checkout`)).status).toBe(409);
    const download = await json(await server.request(`/api/portal/invoices/${f.open.id}/receipt`), contracts.receipt.response);
    expect(download.data.url).toMatch(/^https:\/\/uploads\.invalid\//);
  });
  it('updates the card through Checkout in setup mode and the shared card writer', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    const response = await send(server, 'POST', '/api/portal/payment-methods/checkout');
    await json(response, contracts.updateCard.response);
    const [link] = await portalLinks(f);
    expect(link).toMatchObject({ purpose: 'update_card', invoiceId: null });
    const cookie = /plaingym_link_checkout=([^;]+)/.exec(response.headers.get('set-cookie') ?? '')?.[1];
    const session = f.fake.completeCheckout(receipts.open(cookie, f.clock.now(), { gymId: f.gymId })!.sessionId);
    expect(session.mode).toBe('setup');
    await f.webhook(session);
    const cards = await db.forGym(f.gymId, tx => tx.select().from(paymentMethods).where(and(eq(paymentMethods.householdId, f.household.id), eq(paymentMethods.processorId, session.paymentMethodId!))));
    expect(cards).toHaveLength(1);
    expect((await portalLinks(f))[0]!.usedAt).not.toBeNull();
  });
  it('keeps only the newest portal Checkout link usable', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    for (let n = 0; n < 3; n++) expect((await send(server, 'POST', `/api/portal/invoices/${f.open.id}/checkout`)).status).toBe(200);
    expect((await send(server, 'POST', '/api/portal/payment-methods/checkout')).status).toBe(200);
    const links = (await portalLinks(f)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    expect(links.filter(link => link.purpose === 'pay_invoice' && !link.revokedAt)).toHaveLength(1);
    expect(links.filter(link => link.purpose === 'pay_invoice' && link.revokedAt)).toHaveLength(2);
    expect(links.filter(link => link.purpose === 'update_card' && !link.revokedAt)).toHaveLength(1);
  });
  it('answers 503 and revokes the minted link when Stripe is not configured', async () => {
    const f = await fixture();
    const unconfigured = createSignedLinkCheckout({ scope: db.forGym, clock: f.clock, originFor: async () => origin,
      paymentsFor: async () => { throw new AppError('unavailable', 'Stripe is not configured for this gym'); } });
    const service = createPortalBillingService({ households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold, clock: f.clock,
      links: createSignedLinksService({ scope: db.forGym, clock: f.clock }), checkout: () => unconfigured, uploadsFor: () => async () => f.uploads });
    const server = portalApp(db, f, payerPrincipal(f), createPortalBillingRoutes(service, () => receipts), f.clock);
    expect((await send(server, 'POST', '/api/portal/payment-methods/checkout')).status).toBe(503);
    expect((await portalLinks(f)).map(link => link.revokedAt === null)).toEqual([false]);
  });
  /** A billing service over the fixture's database whose Checkout is the given one. */
  const withCheckout = (f: Fixture, checkout: PortalCheckout, linkScope = db.forGym) => portalApp(db, f, payerPrincipal(f), createPortalBillingRoutes(
    createPortalBillingService({ households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold, clock: f.clock,
      links: createSignedLinksService({ scope: linkScope, clock: f.clock }), checkout: () => checkout, uploadsFor: () => async () => f.uploads }),
    () => receipts), f.clock);
  it('starts the portal’s Checkout as a portal start', async () => {
    const f = await fixture(), seen: Parameters<PortalCheckout['start']>[] = [];
    const server = withCheckout(f, { start: async (...args) => { seen.push(args); return f.checkout.start(...args); } });
    expect((await send(server, 'POST', `/api/portal/invoices/${f.open.id}/checkout`)).status).toBe(200);
    expect(seen[0]![4]).toBe(true);
    expect((await send(server, 'POST', '/api/portal/payment-methods/checkout')).status).toBe(200);
    expect(seen[1]![4]).toBe(true);
  });
  it.each([['an invoice', 'pay_invoice'], ['the card', 'update_card']] as const)('answers 409 checkout_in_progress to the start whose link a simultaneous start for %s revoked', async (_label, purpose) => {
    const f = await fixture(), gate = Promise.withResolvers<void>(), linkIds: string[] = [];
    let calls = 0;
    const server = withCheckout(f, { start: async (...args) => {
      linkIds.push(args[1]);
      if (++calls === 1) await gate.promise;
      return f.checkout.start(...args);
    } });
    const path = purpose === 'pay_invoice' ? `/api/portal/invoices/${f.open.id}/checkout` : '/api/portal/payment-methods/checkout';
    const first = send(server, 'POST', path);
    await vi.waitFor(() => expect(calls).toBe(1));
    const second = await send(server, 'POST', path);
    expect(second.status).toBe(200);
    gate.resolve();
    const answer = await first;
    expect(answer.status).toBe(409);
    expect(await answer.json()).toMatchObject({ error: { code: 'conflict', details: { reason: ['checkout_in_progress'] } } });
    const links = new Map((await portalLinks(f)).map(link => [link.id, link]));
    expect(links.size).toBe(2);
    expect(links.get(linkIds[0]!)!.revokedAt).not.toBeNull();
    expect(links.get(linkIds[1]!)!.revokedAt).toBeNull();
    if (purpose === 'pay_invoice') {
      const cookie = /plaingym_link_checkout=([^;]+)/.exec(second.headers.get('set-cookie') ?? '')?.[1];
      const receipt = receipts.open(cookie, f.clock.now(), { gymId: f.gymId, linkId: linkIds[1]! });
      expect(receipt).not.toBeNull();
      expect(await f.invoice(f.open.id)).toMatchObject({ checkoutSessionId: receipt!.sessionId });
    }
  });
  it('still answers 404 when a missing link is not explained by a simultaneous start of this login', async () => {
    const f = await fixture(), links = createSignedLinksService({ scope: db.forGym, clock: f.clock }), path = `/api/portal/invoices/${f.open.id}/checkout`;
    const system = { gymId: f.gymId, actor: { kind: 'system' as const } };
    // The link is still usable: a not_found from elsewhere is not a conflict.
    const missing = withCheckout(f, { start: async () => { throw new AppError('not_found', 'Signed link or resource not found'); } });
    expect((await send(missing, 'POST', path)).status).toBe(404);
    expect((await portalLinks(f)).map(link => link.revokedAt === null)).toEqual([false]);
    // The link was revoked, but no other unrevoked link of this login explains it.
    const revoking = withCheckout(f, { start: async (...args) => { await links.revoke(system, args[1]); return f.checkout.start(...args); } });
    expect((await send(revoking, 'POST', path)).status).toBe(404);
    // Another user's unrevoked link for the same invoice and household doesn't explain it either.
    const staffLink = await links.create({ gymId: f.gymId, actor: { kind: 'user', userId: f.staffUser.id } },
      { householdId: f.household.id, purpose: 'pay_invoice', invoiceId: f.open.id, expiresAt: new Date(f.clock.now().getTime() + 60 * 60 * 1000).toISOString() });
    expect((await send(revoking, 'POST', path)).status).toBe(404);
    expect((await portalLinks(f)).every(link => link.revokedAt !== null)).toBe(true);
    expect((await db.forGym(f.gymId, tx => tx.select().from(signedLinks).where(eq(signedLinks.id, staffLink.link.id))))[0]!.revokedAt).toBeNull();
    // Nor does this login's used link for the invoice, which a revoke leaves unrevoked: no start of it is running.
    const used = await links.create({ gymId: f.gymId, actor: { kind: 'user', userId: f.payerUser.id } },
      { householdId: f.household.id, purpose: 'pay_invoice', invoiceId: f.open.id, expiresAt: new Date(f.clock.now().getTime() + 60 * 60 * 1000).toISOString() });
    await db.forGym(f.gymId, tx => tx.update(signedLinks).set({ usedAt: f.clock.now() }).where(eq(signedLinks.id, used.link.id)));
    expect((await send(revoking, 'POST', path)).status).toBe(404);
    // Nor does an older unused link of this login: only a newer start revokes a link.
    const older = await links.create({ gymId: f.gymId, actor: { kind: 'user', userId: f.payerUser.id } },
      { householdId: f.household.id, purpose: 'pay_invoice', invoiceId: f.open.id, expiresAt: new Date(f.clock.now().getTime() + 60 * 60 * 1000).toISOString() });
    expect((await send(revoking, 'POST', path)).status).toBe(404);
    expect((await db.forGym(f.gymId, tx => tx.select().from(signedLinks).where(eq(signedLinks.id, older.link.id))))[0]!.revokedAt).toBeNull();
  });
  it.each([
    ['pay_invoice', 'made two minutes ago', 120_000, 404], ['pay_invoice', 'just made', 0, 409],
    ['update_card', 'made two minutes ago', 120_000, 404], ['update_card', 'just made', 0, 409],
  ] as const)('answers a revoked %s link’s start by the age of a newer one whose Checkout never opened: %s', async (purpose, _name, age, status) => {
    const f = await fixture(), links = createSignedLinksService({ scope: db.forGym, clock: f.clock });
    const server = withCheckout(f, { start: async (...args) => {
      f.clock.advance(1_000);
      const input = { householdId: f.household.id, expiresAt: new Date(f.clock.now().getTime() + 60 * 60 * 1000).toISOString() };
      await links.create({ gymId: f.gymId, actor: { kind: 'user', userId: f.payerUser.id } },
        purpose === 'pay_invoice' ? { ...input, purpose, invoiceId: f.open.id } : { ...input, purpose });
      await links.revoke({ gymId: f.gymId, actor: { kind: 'system' } }, args[1]);
      f.clock.advance(age);
      return f.checkout.start(...args);
    } });
    const answer = await send(server, 'POST', purpose === 'pay_invoice' ? `/api/portal/invoices/${f.open.id}/checkout` : '/api/portal/payment-methods/checkout');
    expect(answer.status).toBe(status);
    const body = await answer.json() as { error: { details?: { reason?: string[] } } };
    expect((body.error.details?.reason ?? []).includes('checkout_in_progress')).toBe(status === 409);
  });
  it.each([['an invoice', 'pay_invoice'], ['the card', 'update_card']] as const)(
    'still answers 409 checkout_in_progress for %s when the newer start’s Checkout opened long ago', async (_label, purpose) => {
      const f = await fixture(), gate = Promise.withResolvers<void>();
      let calls = 0;
      const server = withCheckout(f, { start: async (...args) => {
        if (++calls === 1) await gate.promise;
        return f.checkout.start(...args);
      } });
      const path = purpose === 'pay_invoice' ? `/api/portal/invoices/${f.open.id}/checkout` : '/api/portal/payment-methods/checkout';
      const first = send(server, 'POST', path);
      await vi.waitFor(() => expect(calls).toBe(1));
      expect((await send(server, 'POST', path)).status).toBe(200);
      f.clock.advance(60 * 60_000);
      gate.resolve();
      const answer = await first;
      expect(answer.status).toBe(409);
      expect(await answer.json()).toMatchObject({ error: { details: { reason: ['checkout_in_progress'] } } });
    });
  /** More card links for the household than one page of its links holds, all sent by staff and newer than the portal's. */
  async function staffCardLinks(f: Fixture) {
    const expiresAt = new Date(f.clock.now().getTime() + 60 * 60 * 1000).toISOString();
    const links = createSignedLinksService({ scope: db.forGym, clock: f.clock }), ids: string[] = [];
    // One call refuses a household twice, so each link is its own.
    for (let n = 0; n < 101; n++) {
      ids.push((await links.create({ gymId: f.gymId, actor: { kind: 'user', userId: f.staffUser.id } },
        { householdId: f.household.id, purpose: 'update_card', expiresAt })).link.id);
    }
    return async () => (await db.forGym(f.gymId, tx => tx.select().from(signedLinks).where(eq(signedLinks.createdBy, f.staffUser.id))))
      .filter(link => ids.includes(link.id) && link.revokedAt !== null);
  }
  const linkOf = (f: Fixture, response: Response) => {
    const cookie = /plaingym_link_checkout=([^;]+)/.exec(response.headers.get('set-cookie') ?? '')?.[1];
    return receipts.open(cookie, f.clock.now(), { gymId: f.gymId })!;
  };
  it('revokes this login’s earlier card link however many links staff sent the household since', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    const first = await send(server, 'POST', '/api/portal/payment-methods/checkout');
    expect(first.status).toBe(200);
    const p1 = linkOf(f, first).linkId;
    f.clock.advance(60_000);
    const revokedStaffLinks = await staffCardLinks(f);
    const second = await send(server, 'POST', '/api/portal/payment-methods/checkout');
    expect(second.status).toBe(200);
    const p2 = linkOf(f, second).linkId;
    const links = new Map((await portalLinks(f)).map(link => [link.id, link]));
    expect(links.get(p1)!.revokedAt).not.toBeNull();
    expect(links.get(p2)!.revokedAt).toBeNull();
    expect(await revokedStaffLinks()).toEqual([]);
  });
  it('answers 409 checkout_in_progress for the card however many links staff sent the household since', async () => {
    const f = await fixture(), gate = Promise.withResolvers<void>();
    let calls = 0;
    const server = withCheckout(f, { start: async (...args) => {
      if (++calls === 1) await gate.promise;
      return f.checkout.start(...args);
    } });
    const path = '/api/portal/payment-methods/checkout';
    const first = send(server, 'POST', path);
    await vi.waitFor(() => expect(calls).toBe(1));
    expect((await send(server, 'POST', path)).status).toBe(200);
    f.clock.advance(60_000);
    await staffCardLinks(f);
    gate.resolve();
    const answer = await first;
    expect(answer.status).toBe(409);
    expect(await answer.json()).toMatchObject({ error: { code: 'conflict', details: { reason: ['checkout_in_progress'] } } });
  });
  it('answers 409 checkout_in_progress to a start whose takeover of an earlier Checkout the other start overtook', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f)), path = `/api/portal/invoices/${f.open.id}/checkout`;
    expect((await send(server, 'POST', path)).status).toBe(200);
    const gates = { firstExpire: Promise.withResolvers<void>(), secondExpire: Promise.withResolvers<void>(), firstCreate: Promise.withResolvers<void>() };
    const signals = { firstExpire: Promise.withResolvers<void>(), secondExpire: Promise.withResolvers<void>(), firstCreate: Promise.withResolvers<void>() };
    const expire = f.fake.expireCheckout.bind(f.fake), create = f.fake.createCheckout.bind(f.fake);
    let expiries = 0, creates = 0;
    vi.spyOn(f.fake, 'expireCheckout').mockImplementation(async id => {
      const call = ++expiries;
      if (call === 1) { signals.firstExpire.resolve(); await gates.firstExpire.promise; }
      else if (call === 2) { signals.secondExpire.resolve(); await gates.secondExpire.promise; }
      return expire(id);
    });
    vi.spyOn(f.fake, 'createCheckout').mockImplementation(async request => {
      const session = await create(request);
      if (++creates === 1) { signals.firstCreate.resolve(); await gates.firstCreate.promise; }
      return session;
    });
    const one = send(server, 'POST', path);
    await signals.firstExpire.promise;
    const two = send(server, 'POST', path);
    await signals.secondExpire.promise;
    gates.firstExpire.resolve();
    await signals.firstCreate.promise;
    gates.secondExpire.resolve();
    const lost = await two;
    expect(lost.status).toBe(409);
    expect(await lost.json()).toMatchObject({ error: { code: 'conflict', details: { reason: ['checkout_in_progress'] } } });
    gates.firstCreate.resolve();
    const won = await one;
    expect(won.status).toBe(200);
    const { sessionId } = linkOf(f, won);
    expect(await f.invoice(f.open.id)).toMatchObject({ checkoutSessionId: sessionId });
    expect(await f.fake.readPaymentObject({ kind: 'checkout', id: sessionId })).toMatchObject({ value: { object: { status: 'open' } } });
  });
  /** The payer's links that are neither used nor revoked. */
  const usableLinks = async (f: Fixture) => (await portalLinks(f)).filter(link => !link.revokedAt && !link.usedAt).map(link => link.id).sort();
  /** The answer opens a Checkout that still works, through the only link of the login that does; returns its session. */
  async function onlyWorkingPage(f: Fixture, response: Response, linkId: string) {
    expect(response.status, await response.clone().text()).toBe(200);
    const receipt = linkOf(f, response);
    expect(receipt.linkId).toBe(linkId);
    expect(await f.fake.readPaymentObject({ kind: 'checkout', id: receipt.sessionId })).toMatchObject({ value: { object: { status: 'open' } } });
    expect(await usableLinks(f)).toEqual([linkId]);
    return receipt.sessionId;
  }
  it.each([['an invoice', 'pay_invoice'], ['the card', 'update_card']] as const)('leaves a newer start for %s its link when the older start finishes while it still runs', async (_label, purpose) => {
    const f = await fixture(), linkIds: string[] = [];
    const opened = Promise.withResolvers<void>(), older = Promise.withResolvers<void>(), newer = Promise.withResolvers<void>();
    const server = withCheckout(f, { start: async (...args) => {
      const call = linkIds.push(args[1]);
      if (call === 2) await newer.promise;
      const started = await f.checkout.start(...args);
      if (call === 1) { opened.resolve(); await older.promise; }
      return started;
    } });
    const path = purpose === 'pay_invoice' ? `/api/portal/invoices/${f.open.id}/checkout` : '/api/portal/payment-methods/checkout';
    const first = send(server, 'POST', path);
    await opened.promise;
    const second = send(server, 'POST', path);
    await vi.waitFor(() => expect(linkIds).toHaveLength(2));
    older.resolve();
    expect((await first).status).toBe(200);
    expect(await usableLinks(f)).toEqual([...linkIds].sort());
    newer.resolve();
    await onlyWorkingPage(f, await second, linkIds[1]!);
  });
  it('leaves one working page for the card when the first start’s link commits only after a second start began', async () => {
    const f = await fixture(), path = '/api/portal/payment-methods/checkout';
    const inside = Promise.withResolvers<void>(), commit = Promise.withResolvers<void>();
    let hold = true;
    const scope: typeof db.forGym = (gymId, work) => {
      const mine = hold; hold = false;
      return db.forGym(gymId, async tx => {
        const result = await work(tx);
        if (mine) { inside.resolve(); await commit.promise; }
        return result;
      });
    };
    const server = withCheckout(f, f.checkout, scope);
    const first = send(server, 'POST', path);
    await inside.promise;
    f.clock.advance(1_000);
    let finished = false;
    const second = Promise.resolve(send(server, 'POST', path)).finally(() => { finished = true; });
    // Wait on the database's own state, with no timer: the second start is either waiting for the first link or finished.
    let waiting = false;
    for (let tries = 0; tries < 5_000 && !waiting && !finished; tries++) waiting = await advisoryWaiters() > 0;
    commit.resolve();
    const answers = await Promise.all([first, second]);
    // The first start opened its Checkout before the second revoked its link, or was told the second one had.
    expect([200, 409]).toContain(answers[0].status);
    if (answers[0].status === 409) expect(await answers[0].json()).toMatchObject({ error: { details: { reason: ['checkout_in_progress'] } } });
    const linkIds = (await portalLinks(f)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).map(link => link.id);
    expect(linkIds).toHaveLength(2);
    await onlyWorkingPage(f, answers[1], linkIds[1]!);
    expect(waiting).toBe(true);
  });
  it('leaves one working page when the older start finishes after a newer start has expired its Checkout', async () => {
    const f = await fixture(), linkIds: string[] = [], path = `/api/portal/invoices/${f.open.id}/checkout`;
    const opened = Promise.withResolvers<void>(), older = Promise.withResolvers<void>();
    const expired = Promise.withResolvers<void>(), newer = Promise.withResolvers<void>();
    const server = withCheckout(f, { start: async (...args) => {
      const call = linkIds.push(args[1]);
      const started = await f.checkout.start(...args);
      if (call === 1) { opened.resolve(); await older.promise; }
      return started;
    } });
    const expire = f.fake.expireCheckout.bind(f.fake);
    vi.spyOn(f.fake, 'expireCheckout').mockImplementationOnce(async id => {
      const answer = await expire(id);
      expired.resolve();
      await newer.promise;
      return answer;
    });
    const first = send(server, 'POST', path);
    await opened.promise;
    const second = send(server, 'POST', path);
    await expired.promise;
    older.resolve();
    expect((await first).status).toBe(200);
    newer.resolve();
    const sessionId = await onlyWorkingPage(f, await second, linkIds[1]!);
    expect(await f.invoice(f.open.id)).toMatchObject({ checkoutSessionId: sessionId });
  });
  it.each(['stores the replayed Checkout', 'replaces the Checkout it has expired'] as const)('ends with one working page when the older start reserves first and finishes before the newer one, replaying it, %s', async before => {
    const f = await fixture(), linkIds: string[] = [], path = `/api/portal/invoices/${f.open.id}/checkout`;
    const server = withCheckout(f, { start: async (...args) => { linkIds.push(args[1]); return f.checkout.start(...args); } });
    const reserved = Promise.withResolvers<void>(), older = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>(), newer = Promise.withResolvers<void>();
    const hold = async () => { held.resolve(); await newer.promise; };
    const create = f.fake.createCheckout.bind(f.fake), expire = f.fake.expireCheckout.bind(f.fake);
    const keys: string[] = [], sessions: string[] = [];
    vi.spyOn(f.fake, 'createCheckout').mockImplementation(async request => {
      const call = keys.push(request.idempotencyKey);
      const session = await create(request);
      sessions.push(session.id);
      if (call === 1) { reserved.resolve(); await older.promise; }
      if (call === 2 && before === 'stores the replayed Checkout') await hold();
      return session;
    });
    if (before === 'replaces the Checkout it has expired') vi.spyOn(f.fake, 'expireCheckout').mockImplementationOnce(async id => {
      const answer = await expire(id);
      await hold();
      return answer;
    });
    const first = send(server, 'POST', path);
    await reserved.promise;
    const second = send(server, 'POST', path);
    await held.promise;
    // The newer start replayed the older one's reservation: the same key, so the same session.
    expect([keys[1], sessions[1]]).toEqual([keys[0], sessions[0]]);
    older.resolve();
    const answer = await first;
    if (before === 'stores the replayed Checkout') {
      expect(answer.status).toBe(200);
      expect(await usableLinks(f)).toEqual([...linkIds].sort());
    } else {
      // The newer start has closed the page the older one would open.
      expect(answer.status).toBe(409);
      expect(await answer.json()).toMatchObject({ error: { code: 'conflict', details: { reason: ['checkout_in_progress'] } } });
      expect(await usableLinks(f)).toEqual([linkIds[1]]);
    }
    newer.resolve();
    const sessionId = await onlyWorkingPage(f, await second, linkIds[1]!);
    expect(sessionId).not.toBe(sessions[0]);
    expect(await f.invoice(f.open.id)).toMatchObject({ checkoutSessionId: sessionId });
  });
  it('reports receipts as unavailable when storage refuses them', async () => {
    const f = await fixture();
    const service = createPortalBillingService({ households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold, clock: f.clock,
      checkout: () => f.checkout, uploadsFor: () => async () => ({ put: async () => { throw new AppError('forbidden', 'Uploads are disabled in the demo'); } }) as never });
    const server = portalApp(db, f, payerPrincipal(f), createPortalBillingRoutes(service, () => receipts), f.clock);
    expect((await server.request(`/api/portal/invoices/${f.paid.id}/receipt`)).status).toBe(503);
  });
  it.each([['partially_refunded', 400, '$4.00', 'Partially refunded'], ['refunded', 1000, '$10.00', 'Refunded']])('names the gym and totals successful refunds on a %s receipt', async (status, amountCents, amount, label) => {
    const f = await fixture(), render = vi.fn(async (_input: PdfInput) => new Uint8Array([37, 80, 68, 70]));
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status }).where(eq(invoices.id, f.paid.id)));
    for (const cents of [100, Number(amountCents) - 100]) {
      const payment = await factory('payments', f.gymId, { invoiceId: f.paid.id, amountCents: cents });
      await factory('refunds', f.gymId, { paymentId: payment.id, amountCents: cents, status: 'succeeded' });
    }
    const payment = await factory('payments', f.gymId, { invoiceId: f.paid.id });
    for (const status of ['pending', 'failed', 'canceled']) await factory('refunds', f.gymId, { paymentId: payment.id, status, amountCents: 99 });
    for (const invoice of [f.open, f.other]) {
      const payment = await factory('payments', f.gymId, { invoiceId: invoice.id });
      await factory('refunds', f.gymId, { paymentId: payment.id, amountCents: 999, status: 'succeeded' });
    }
    const service = createPortalBillingService({ households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold, clock: f.clock,
      checkout: () => f.checkout, uploadsFor: () => async () => f.uploads, render });
    const server = portalApp(db, f, payerPrincipal(f), createPortalBillingRoutes(service, () => receipts), f.clock);
    expect((await server.request(`/api/portal/invoices/${f.paid.id}/receipt`)).status).toBe(200);
    const input = render.mock.calls[0]![0];
    const text = input.blocks.map(block => block.kind === 'text' ? block.text : '');
    expect(text[0]).toBe('Test Gym');
    expect(input.footer).toBe('Test Gym · Invoice #6');
    expect(text).toEqual(expect.arrayContaining(['Receipt for invoice #6', 'Paid on Sep 21, 2026', 'Seminar × 1,200: $10.00', 'Total: $10.00', String(label), `Refunded: ${amount}`]));
    expect((await server.request(`/api/portal/invoices/${f.other.id}/receipt`)).status).toBe(404);
    expect(render).toHaveBeenCalledOnce();
  });
  it('shows the payer what a lost dispute returned, and asks only for the invoice staff made to collect it again', async () => {
    const f = await fixture(), render = vi.fn(async (_input: PdfInput) => new Uint8Array([37, 80, 68, 70]));
    const service = createPortalBillingService({ households: createMemberHouseholdContext(db.forGym), householdScope: db.forHousehold, clock: f.clock,
      checkout: () => f.checkout, uploadsFor: () => async () => f.uploads, render });
    const as = (principal: Principal) => portalApp(db, f, principal, createPortalBillingRoutes(service, () => receipts), f.clock);
    const server = as(payerPrincipal(f)), receipt = `/api/portal/invoices/${f.paid.id}/receipt`;
    const text = () => render.mock.lastCall![0].blocks.map(block => block.kind === 'text' ? block.text : '');
    const list = async () => (await json(await server.request('/api/portal/invoices'), contracts.invoices.response)).data;
    expect((await list()).every(row => !('reversedCents' in row))).toBe(true);
    expect((await server.request(receipt)).status).toBe(200);
    expect(text().filter(line => line.includes('Returned by the bank'))).toEqual([]);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ disputeId: 'dp_portal', disputeStatus: 'lost', reversedCents: 700 }).where(eq(invoices.id, f.paid.id)));
    // The invoice keeps its status, so the member is never told that it is due again.
    expect((await list()).find(row => row.id === f.paid.id)).toMatchObject({ status: 'paid', amountCents: 1000, reversedCents: 700 });
    const detail = await json(await server.request(`/api/portal/invoices/${f.paid.id}`), contracts.invoice.response);
    expect(detail.data.invoice).toMatchObject({ id: f.paid.id, status: 'paid', reversedCents: 700 });
    expect(JSON.stringify(detail)).not.toContain('dp_portal');
    expect((await send(server, 'POST', `/api/portal/invoices/${f.paid.id}/checkout`)).status).toBe(409);
    expect((await server.request(receipt)).status).toBe(200);
    expect(text()).toEqual(expect.arrayContaining(['Total: $10.00', 'Returned by the bank: $7.00']));
    const again = await factory('invoices', f.gymId, { householdId: f.household.id, number: 10, status: 'open', amountCents: 700,
      dueOn: '2026-10-29', collectsInvoiceId: f.paid.id });
    expect((await list()).filter(row => row.status === 'open').map(row => row.id)).toEqual([again.id, f.open.id]);
    for (const other of [as(otherPayerPrincipal(f)), as(adultPrincipal(f))])
      for (const id of [f.paid.id, again.id])
        for (const [method, path] of routes(id).filter(([, path]) => path.includes(id))) expect((await send(other, method, path)).status, `${method} ${path}`).toBe(404);
    expect((await send(server, 'POST', `/api/portal/invoices/${again.id}/checkout`)).status).toBe(200);
    expect(await f.invoice(f.paid.id)).toMatchObject({ status: 'paid', checkoutSessionId: null, reversedCents: 700 });
  });
  it('downloads a real PDF through the production routes in a demo sandbox and reuses its bounded copy', async () => {
    const f = await fixture(), uploads = demoUploads(f.uploads);
    configurePortalBilling({ checkout: f.checkout, receiptKey, uploadsFor: async () => uploads });
    const server = portalApp(db, f, payerPrincipal(f), areaContributions.routes ?? [], f.clock);
    const download = await json(await server.request(`/api/portal/invoices/${f.paid.id}/receipt`), contracts.receipt.response);
    const again = await json(await server.request(`/api/portal/invoices/${f.paid.id}/receipt`), contracts.receipt.response);
    expect(again.data.url).toBe(download.data.url);
    const key = decodeURIComponent(new URL(download.data.url).pathname.slice(1));
    const bytes = new Uint8Array(await new Response(await uploads.get(key)).arrayBuffer());
    expect(new TextDecoder().decode(bytes.subarray(0, 5))).toBe('%PDF-');
    expect(await f.uploads.list()).toHaveLength(1);
    await expect(uploads.put(`${f.gymId}/photo.png`, bytes, 'application/pdf')).rejects.toMatchObject({ code: 'forbidden' });
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'refunded' }).where(eq(invoices.id, f.paid.id)));
    const payment = await factory('payments', f.gymId, { invoiceId: f.paid.id, amountCents: 1000 });
    await factory('refunds', f.gymId, { paymentId: payment.id, amountCents: 1000, status: 'succeeded' });
    const refunded = await json(await server.request(`/api/portal/invoices/${f.paid.id}/receipt`), contracts.receipt.response);
    expect(refunded.data.url).not.toBe(download.data.url);
    expect(await f.uploads.list()).toHaveLength(2);
  });
  it('renders a receipt only for paid invoices', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    const download = await json(await server.request(`/api/portal/invoices/${f.paid.id}/receipt`), contracts.receipt.response);
    const key = decodeURIComponent(new URL(download.data.url).pathname.slice(1));
    expect(key.startsWith(`${f.gymId}/receipts/${f.paid.id}/`)).toBe(true);
    const head = await f.uploads.head(key);
    expect(head).toMatchObject({ contentType: 'application/pdf' });
    expect(head!.deletedAt).not.toBeNull();
    expect((await server.request(`/api/portal/invoices/${f.open.id}/receipt`)).status).toBe(409);
  });
  it('refuses Checkout for invoices that are not payable and revokes the unused link when Checkout is unavailable', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    const voided = await factory('invoices', f.gymId, { householdId: f.household.id, number: 9, status: 'void', amountCents: 100 });
    expect((await send(server, 'POST', `/api/portal/invoices/${voided.id}/checkout`)).status).toBe(409);
    expect((await send(server, 'POST', `/api/portal/invoices/${f.paid.id}/checkout`)).status).toBe(409);
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: true }).where(eq(invoices.id, f.open.id)));
    expect((await send(server, 'POST', `/api/portal/invoices/${f.open.id}/checkout`)).status).toBe(409);
    const links = await portalLinks(f);
    expect(links).toHaveLength(1);
    expect(links[0]!.revokedAt).not.toBeNull();
    expect(await f.invoice(f.open.id)).toMatchObject({ status: 'open', checkoutSessionId: null });
  });
  it('gives an adult non-payer no billing access at all', async () => {
    const f = await fixture(), server = f.app(adultPrincipal(f));
    for (const [method, path] of routes(f.open.id)) expect((await send(server, method, path)).status, `${method} ${path}`).toBe(404);
    expect(await portalLinks(f)).toEqual([]);
  });
  it('returns 404 for other households, other gyms and non-member sessions on every route', async () => {
    const f = await fixture(), foreign = await fixture(), server = f.app(payerPrincipal(f));
    for (const id of [f.other.id, foreign.open.id])
      for (const [method, path] of routes(id).filter(([, path]) => path.includes(id))) expect((await send(server, method, path)).status, `${method} ${path}`).toBe(404);
    const other = f.app(otherPayerPrincipal(f));
    expect((await json(await other.request('/api/portal/invoices'), contracts.invoices.response)).data.map(row => row.id)).toEqual([f.other.id]);
    expect((await json(await other.request('/api/portal/payment-methods'), contracts.paymentMethods.response)).data).toEqual([]);
    for (const [method, path] of routes(f.open.id).filter(([, path]) => path.includes(f.open.id))) expect((await send(other, method, path)).status).toBe(404);
    for (const principal of [payerPrincipal(foreign), ...outsidePrincipals(f)]) {
      const outside = f.app(principal);
      for (const [method, path] of routes(f.open.id)) expect([404], `${method} ${path}`).toContain((await send(outside, method, path)).status);
    }
    expect(await db.forGym(f.gymId, tx => tx.select().from(signedLinks))).toEqual([]);
    expect(await f.invoice(f.open.id)).toMatchObject({ status: 'open', checkoutSessionId: null });
  });
  it('serves the production registrations with the configured Checkout', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f), true);
    expect((await server.request('/api/portal/invoices')).status).toBe(200);
    expect((await send(server, 'POST', '/api/portal/payment-methods/checkout')).status).toBe(200);
  });
  it('names the household the session has open on every answer, for a login with two households', async () => {
    const f = await fixture(), { home, other } = await bothHouseholds(factory, f), server = f.app(home);
    for (const [method, path] of [['GET', '/api/portal/invoices'], ['GET', `/api/portal/invoices/${f.open.id}`], ['GET', `/api/portal/invoices/${f.paid.id}/receipt`],
      ['POST', `/api/portal/invoices/${f.open.id}/checkout`], ['GET', '/api/portal/payment-methods'], ['POST', '/api/portal/payment-methods/checkout']] as const)
      await answerFor(await send(server, method, path), f.household.id, `${method} ${path}`);
    const elsewhere = f.app(other);
    for (const path of ['/api/portal/invoices', `/api/portal/invoices/${f.other.id}`, '/api/portal/payment-methods'])
      await answerFor(await elsewhere.request(path), f.otherHousehold.id, path);
  });
});
