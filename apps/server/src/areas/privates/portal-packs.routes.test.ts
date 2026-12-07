// SPDX-License-Identifier: AGPL-3.0-only
import '@hono/zod-openapi';
import { describe, expect, it, vi } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { auditEvents, households, invoices, members, paymentAttempts, privateCreditEntries, privateLessonPackSales, privateLessonPacks, privateLessonTypes, signedLinks,
  taxRates, uuidv7 } from '@plaingym/db';
// eslint-disable-next-line database/system-tables, no-restricted-imports -- A third connection holds a table lock on the disposable database.
import { openConnection } from '@plaingym/db/client';
import { useTestDatabase } from '@plaingym/db/testing/database';
import { createFactories } from '@plaingym/db/testing/factories';
import { AppError } from '@plaingym/shared';
import { privatesPortalPacksContracts as contracts } from '@plaingym/shared/contracts';
import { TestClock } from '../../core/clock.js';
import { createApp } from '../../core/app.js';
import type { Principal } from '../../core/context.js';
import { FakeJobs } from '../../infra/jobs/index.js';
import { FakeEmail } from '../../infra/email/index.js';
import { FakePayments, type CheckoutSession } from '../../infra/payments/index.js';
import { FakeUploads } from '../../infra/storage/index.js';
import { checkoutReceipts } from '../../public/links/receipt.js';
import { createGymSettingsAccessor } from '../settings/settings.js';
import { createSignedLinksService } from '../links/service.js';
import { createSignedLinkCheckout } from '../billing/signed-link-checkout.js';
import { createWebhookInbox } from '../billing/webhooks/inbox.js';
import { createWebhookInboxRoutes } from '../billing/webhooks/inbox.routes.js';
import { composeBillingWebhooks } from '../billing/webhooks/handlers/composition.js';
import { createMembershipService } from '../billing/memberships.js';
import { createInvoiceTransitions } from '../billing/transitions/index.js';
import { createTransitionEffects } from '../billing/transitions/effects.js';
import { readEffects } from '../billing/transitions/effects.test-helper.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { createPortalAuthorization, isPortalRoute } from '../portal/auth.permissions.js';
import { createPortalBillingService } from '../portal/billing.js';
import { adultPrincipal, otherPayerPrincipal, outsidePrincipals, payerPrincipal, portalFixture, rememberPortalApp, send } from '../portal/household.fixture.js';
import { createPrivatePackCatalogService } from './packs.js';
import { createPrivatePackCredits } from './packs.credits.js';
import { createPrivatePackSalesService } from './packs.sales.js';
import { createPortalPrivatePacksService } from './portal-packs.js';
import { createPortalPrivatePackRoutes, routes } from './portal-packs.routes.js';

const db = useTestDatabase(), factory = createFactories(db), origin = 'https://gym.example.test', secret = 'synthetic-signing-secret';
const receipts = checkoutReceipts(new Uint8Array(32).fill(7));

/** A gym with private lessons on, a payer household (payer, child, adult member login) and a second household, one pack. */
async function fixture(gym: { billingEnabled?: boolean; currency?: string } = {}) {
  const f = await portalFixture(factory, { currency: 'USD', billingEnabled: true, memberEmailsEnabled: true, privateLessonsEnabled: true, ...gym });
  const clock = new TestClock('2027-03-01T17:00:00Z'), fake = new FakePayments(f.gymId, clock, secret), uploads = new FakeUploads(f.gymId, clock);
  fake.seedCustomer({ id: f.household.stripeCustomerId!, email: f.household.email! });
  const type = await factory('privateLessonTypes', f.gymId, { name: 'One-to-one' });
  const pack = await factory('privateLessonPacks', f.gymId, { lessonTypeId: type.id, name: 'Five privates', lessons: 5, amountCents: 35000, expiryDays: 90 });
  const settings = createGymSettingsAccessor({ scope: db.forGym, clock }), base = { scope: db.forGym, clock, settings };
  const transitions = createInvoiceTransitions(base), credits = createPrivatePackCredits(base);
  const sales = createPrivatePackSalesService({ ...base, transitions }), paymentsFor = async () => fake;
  /** Runs after the portal's own checks and before the sale, as staff changing the member meanwhile would. */
  const hooks = { beforeSale: async (): Promise<unknown> => undefined, settings: {} as { currency?: string } };
  const racedSales: typeof sales = { async sell(...args) { await hooks.beforeSale(); return sales.sell(...args); } };
  /** The gym settings the portal reads, with `hooks.settings` laid over them. */
  const portalSettings = { get: async (gymId: string) => ({ ...await settings.get(gymId), ...hooks.settings }) };
  const checkout = createSignedLinkCheckout({ scope: db.forGym, clock, paymentsFor, originFor: async () => origin });
  const households = createMemberHouseholdContext(db.forGym);
  const billing = createPortalBillingService({ households, householdScope: db.forHousehold, clock, links: createSignedLinksService({ scope: db.forGym, clock }),
    checkout: () => checkout, uploadsFor: () => async () => uploads });
  const catalog = createPrivatePackCatalogService(base);
  const service = createPortalPrivatePacksService({ households, householdScope: db.forHousehold, scope: db.forGym, clock,
    catalog, settings: portalSettings, sales: () => racedSales, billing: () => billing });
  const mounted = createPortalPrivatePackRoutes(service, () => receipts);
  // The shared webhook inbox records the Checkout's payment through the invoice transitions; their effects grant the credits.
  const jobs = new FakeJobs(clock), inbox = createWebhookInbox({ scope: db.forGym, system: db.forSystem, clock, jobs, gymSettings: settings, paymentsFor });
  composeBillingWebhooks({ scope: db.forGym, clock, inbox, jobs, settings, paymentsFor, prepare: async () => ({ email: new FakeEmail(), origin }),
    staffRecipients: async () => [], async afterCheckoutRecorded(gymId, linkId, sessionId) {
      try { await checkout.complete(gymId, linkId, sessionId); } catch (error) { if (!(error instanceof AppError && error.code === 'not_found')) throw error; }
    } });
  const effects = createTransitionEffects({ ...base, jobs, transitions, memberships: createMembershipService(base), payments: paymentsFor,
    notifications: { receipt: vi.fn(async () => {}), dunning: vi.fn(async () => {}), staffNotice: vi.fn(async () => {}) },
    retry: vi.fn(async () => {}), afterInvoicePaid: (gymId, invoiceId) => credits.grant(gymId, invoiceId) });
  const webhooks = createApp({ clock, skipSetup: true, contributions: { routes: createWebhookInboxRoutes(inbox) },
    resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: new Set() } }); await next(); },
    session: async (_c, next) => { await next(); }, authorize: () => async (_c, next) => { await next(); } });
  const job = { jobId: uuidv7(), gymId: f.gymId, timezone: 'UTC', clock, attempt: 1 };
  /** Delivers a completed Checkout's webhook (twice with `replay`), then runs every paid effect as the effect job would. */
  async function webhook(session: CheckoutSession, replay = false) {
    const eventId = 'evt_' + uuidv7(), body = JSON.stringify({ id: eventId, type: 'checkout.session.completed', gymId: f.gymId, objectKind: 'checkout', objectId: session.id });
    for (let n = 0; n < (replay ? 2 : 1); n++) {
      const response = await webhooks.request(origin + '/webhooks/stripe', { method: 'POST', body, headers: { 'stripe-signature': fake.signWebhook(new TextEncoder().encode(body)) } });
      expect(response.status).toBe(200);
      await inbox.dispatch({ eventId, replay: n > 0 }, { gymId: f.gymId, clock, timezone: 'UTC', attempt: 1, jobId: uuidv7() });
    }
    const rows = await readEffects(db.forGym, f.gymId, { kind: 'activate_memberships' });
    for (let n = 0; n < (replay ? 2 : 1); n++)
      for (const row of rows) await effects.run(row.id, job);
  }
  function app(principal: Principal, modules: ReadonlySet<string> = new Set(['privates'])) {
    return rememberPortalApp(createApp({ clock, skipSetup: true, origin: 'http://localhost', contributions: { routes: mounted },
      resolveGym: async (c, next) => { c.set('context', { ...c.get('context'), gym: { gymId: f.gymId, timezone: 'UTC', enabledModules: modules } }); await next(); },
      session: async (c, next) => { c.set('context', { ...c.get('context'), principal }); await next(); },
      authorize: createPortalAuthorization(households) }), principal);
  }
  const stored = () => db.forGym(f.gymId, async tx => ({ invoices: await tx.select().from(invoices), sales: await tx.select().from(privateLessonPackSales),
    links: await tx.select().from(signedLinks), ledger: await tx.select().from(privateCreditEntries),
    audits: (await tx.select().from(auditEvents).where(inArray(auditEvents.action, ['billing.invoice.issued', 'privates.pack.sold']))) }));
  return { ...f, clock, fake, type, pack, app, webhook, stored, settings, hooks, sales, catalog };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const buy = (server: ReturnType<Fixture['app']>, packId: string, memberId: string, requestId = uuidv7()) =>
  send(server, 'POST', `/api/portal/privates/packs/${packId}/buy`, { requestId, memberId });
async function bought(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  return contracts.buyPortalPrivatePack.response.parse(await response.json());
}
const list = async (server: ReturnType<Fixture['app']>, memberId?: string) => {
  const response = await server.request('/api/portal/privates/packs' + (memberId ? '?memberId=' + memberId : ''));
  return { status: response.status, body: response.status === 200 ? contracts.listPortalPrivatePacks.response.parse(await response.json()) : undefined };
};

describe('portal private lesson pack routes', () => {
  it('registers both contracts with the private lessons module through the household answer helper', () => {
    expect(routes.map(route => route.id).sort()).toEqual(Object.values(contracts).map(contract => `${contract.method.toUpperCase()} ${contract.path}`).sort());
    for (const route of routes) {
      expect(route.moduleId, route.id).toBe('privates');
      expect(isPortalRoute(route), route.id).toBe(true);
    }
    // The published description names every refusal a continued purchase can meet.
    expect(contracts.buyPortalPrivatePack.description).toContain('invoice_held');
    expect(contracts.buyPortalPrivatePack.description).toContain('still pending');
  });

  it('buys for the payer and for a child: one open invoice each, a Checkout, and the same invoice for a repeated request', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f)), requestId = uuidv7();
    const own = await bought(await buy(server, f.pack.id, f.payer.id, requestId));
    expect(own.householdId).toBe(f.household.id);
    expect(own.data.checkoutUrl).toMatch(/^https:\/\/checkout\.invalid\//);
    const child = await bought(await buy(server, f.pack.id, f.child.id));
    const again = await buy(server, f.pack.id, f.payer.id, requestId);
    // The return cookie binds Stripe's return to the internal link, as the billing page's Checkout does.
    const cookie = /plaingym_link_checkout=([^;]+)/.exec(again.headers.get('set-cookie') ?? '')?.[1];
    const repeated = await bought(again);
    expect(repeated.data.invoiceId).toBe(own.data.invoiceId);
    expect(receipts.open(cookie, f.clock.now(), { gymId: f.gymId })).toMatchObject({ portal: true, tablet: false });
    const rows = await f.stored();
    expect(rows.invoices.map(row => row.id).sort()).toEqual([own.data.invoiceId, child.data.invoiceId].sort());
    for (const row of rows.invoices) expect(row).toMatchObject({ householdId: f.household.id, kind: 'one_off', status: 'open', amountCents: 35000, dueOn: '2027-03-01' });
    expect(rows.sales.map(row => [row.memberId, row.invoiceId, row.requestId]).sort()).toEqual([[f.payer.id, own.data.invoiceId, requestId],
      [f.child.id, child.data.invoiceId, expect.any(String)]].sort());
    expect(rows.links.filter(link => link.purpose === 'pay_invoice' && !link.revokedAt).map(link => link.invoiceId).sort())
      .toEqual([own.data.invoiceId, child.data.invoiceId].sort());
    // The same request ID for another member is refused, and issues nothing.
    expect((await buy(server, f.pack.id, f.child.id, requestId)).status).toBe(409);
    expect((await f.stored()).invoices).toHaveLength(2);
  });

  it('grants the credits once to that member when the invoice is paid, and shows them', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    const response = await buy(server, f.pack.id, f.child.id);
    const cookie = /plaingym_link_checkout=([^;]+)/.exec(response.headers.get('set-cookie') ?? '')?.[1];
    const started = await bought(response);
    const session = f.fake.completeCheckout(receipts.open(cookie, f.clock.now(), { gymId: f.gymId })!.sessionId);
    await f.webhook(session, true);
    const rows = await f.stored();
    expect(rows.invoices).toMatchObject([{ id: started.data.invoiceId, status: 'paid' }]);
    expect(rows.ledger).toMatchObject([{ memberId: f.child.id, kind: 'grant', credits: 5, lessonTypeId: f.type.id }]);
    const child = await list(server, f.child.id);
    expect(child.body?.data).toMatchObject({ memberId: f.child.id, credits: [{ lessonTypeId: f.type.id, lessonTypeName: 'One-to-one', balance: 5 }] });
    expect(child.body?.data.credits[0]!.soonestExpiry).not.toBeNull();
    expect((await list(server)).body?.data).toMatchObject({ memberId: f.payer.id, credits: [] });
  });

  it('lists active packs a card can pay, and each login only its own members\' credits', async () => {
    const f = await fixture();
    await factory('privateLessonPacks', f.gymId, { lessonTypeId: f.type.id, name: 'Archived', active: false });
    await factory('privateLessonPacks', f.gymId, { lessonTypeId: f.type.id, name: 'Comp', amountCents: 0 });
    await factory('privateLessonPacks', f.gymId, { lessonTypeId: f.type.id, name: 'Tiny', amountCents: 10 });
    async function grant(memberId: string, householdId: string, credits: number) {
      const invoice = await factory('invoices', f.gymId, { householdId, number: credits, status: 'paid', amountCents: 35000, dueOn: '2027-02-01', paidAt: new Date('2027-02-01T12:00:00Z') });
      const sale = await factory('privateLessonPackSales', f.gymId, { invoiceId: invoice.id, householdId, memberId, packId: f.pack.id, lessonTypeId: f.type.id });
      await factory('privateCreditEntries', f.gymId, { memberId, lessonTypeId: f.type.id, credits, saleId: sale.id });
    }
    await grant(f.adult.id, f.household.id, 3);
    await grant(f.outsider.id, f.otherHousehold.id, 9);
    const payer = await list(f.app(payerPrincipal(f)));
    expect(payer.body).toMatchObject({ householdId: f.household.id, data: { memberId: f.payer.id, credits: [],
      packs: [{ id: f.pack.id, name: 'Five privates', lessons: 5, amountCents: 35000, totalCents: 35000, currency: 'USD', expiryDays: 90, lessonTypeName: 'One-to-one' }] } });
    expect(payer.body?.data.packs).toHaveLength(1);
    expect((await list(f.app(payerPrincipal(f)), f.adult.id)).body?.data.credits).toMatchObject([{ balance: 3 }]);
    const adult = f.app(adultPrincipal(f));
    expect((await list(adult)).body?.data).toMatchObject({ memberId: f.adult.id, credits: [{ balance: 3 }] });
    expect((await list(adult, f.adult.id)).status).toBe(200);
    // An adult member reads only themself; nobody reads another household's member.
    expect((await list(adult, f.child.id)).status).toBe(404);
    expect((await list(f.app(payerPrincipal(f)), f.outsider.id)).status).toBe(404);
    expect((await list(f.app(otherPayerPrincipal(f)), f.adult.id)).status).toBe(404);
    expect((await list(f.app(otherPayerPrincipal(f)))).body?.data).toMatchObject({ memberId: f.outsider.id, credits: [{ balance: 9 }] });
  });

  it('refuses a member login, another household\'s member, another gym\'s pack and outside callers, issuing nothing', async () => {
    const f = await fixture(), other = await fixture(), server = f.app(payerPrincipal(f));
    // Portal authorization answers a capability the login's role lacks with 404, as on every payer-only portal route.
    expect((await buy(f.app(adultPrincipal(f)), f.pack.id, f.adult.id)).status).toBe(404);
    expect((await buy(server, f.pack.id, f.outsider.id)).status).toBe(404);
    expect((await buy(f.app(otherPayerPrincipal(f)), f.pack.id, f.child.id)).status).toBe(404);
    expect((await buy(server, other.pack.id, f.payer.id)).status).toBe(404);
    expect((await buy(server, f.pack.id, other.payer.id)).status).toBe(404);
    for (const principal of outsidePrincipals(f)) {
      const outside = f.app(principal);
      expect([401, 403, 404], JSON.stringify(principal)).toContain((await buy(outside, f.pack.id, f.payer.id)).status);
      expect([401, 403, 404], JSON.stringify(principal)).toContain((await list(outside)).status);
    }
    expect(await f.stored()).toMatchObject({ invoices: [], sales: [], links: [] });
    expect((await other.stored()).invoices).toEqual([]);
  });

  it('answers 409 billing_not_live while billing is off, refuses a pack a card can\'t pay, and 404 while private lessons are off', async () => {
    const off = await fixture({ billingEnabled: false });
    const refused = await buy(off.app(payerPrincipal(off)), off.pack.id, off.payer.id);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { details: { reason: ['billing_not_live'] } } });
    expect((await off.stored()).invoices).toEqual([]);
    const f = await fixture(), server = f.app(payerPrincipal(f));
    await db.forGym(f.gymId, tx => tx.update(privateLessonPacks).set({ amountCents: 0 }).where(eq(privateLessonPacks.id, f.pack.id)));
    const free = await buy(server, f.pack.id, f.payer.id);
    expect(free.status).toBe(409);
    expect(await free.json()).toMatchObject({ error: { details: { reason: ['below_minimum'] } } });
    await db.forGym(f.gymId, tx => tx.update(privateLessonPacks).set({ amountCents: 35000, active: false }).where(eq(privateLessonPacks.id, f.pack.id)));
    expect(await (await buy(server, f.pack.id, f.payer.id)).json()).toMatchObject({ error: { details: { reason: ['pack_inactive'] } } });
    expect((await f.stored()).invoices).toEqual([]);
    const closed = f.app(payerPrincipal(f), new Set());
    expect((await list(closed)).status).toBe(404);
    expect((await buy(closed, f.pack.id, f.payer.id)).status).toBe(404);
  });

  it('issues nothing for a member moved to another household between the check and the sale, and a retry answers the same', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f)), requestId = uuidv7();
    const move = (memberId: string, householdId: string) => db.forGym(f.gymId, tx => tx.update(members).set({ householdId }).where(eq(members.id, memberId)));
    f.hooks.beforeSale = () => move(f.child.id, f.otherHousehold.id);
    expect((await buy(server, f.pack.id, f.child.id, requestId)).status).toBe(404);
    expect(await f.stored()).toMatchObject({ invoices: [], sales: [], links: [], audits: [] });
    f.hooks.beforeSale = async () => {};
    expect((await buy(server, f.pack.id, f.child.id, requestId)).status).toBe(404);
    expect(await f.stored()).toMatchObject({ invoices: [], sales: [], links: [], audits: [] });
    // A request ID the gym already used for the member in the other household replays nothing to this household.
    const staff = { gymId: f.gymId, actor: { kind: 'system' as const } }, input = { memberId: f.child.id, dueOn: '2027-03-01' };
    const sold = await f.sales.sell(staff, f.pack.id, input, { requestId });
    expect(sold.householdId).toBe(f.otherHousehold.id);
    await move(f.child.id, f.household.id);
    await expect(f.sales.sell(staff, f.pack.id, input, { requestId, householdId: f.household.id })).rejects.toMatchObject({ code: 'not_found' });
    expect((await f.sales.sell(staff, f.pack.id, input, { requestId, householdId: f.otherHousehold.id })).id).toBe(sold.id);
    expect((await f.stored()).invoices.map(row => row.id)).toEqual([sold.id]);
  });

  it('refuses a pack linking an inactive tax rate and, before commit, a taxed total a card can\'t pay; staff still sell it', async () => {
    const f = await fixture({ currency: 'ISK' }), server = f.app(payerPrincipal(f));
    const rate = await factory('taxRates', f.gymId, { name: 'VAT', rateMillionths: 70_000 });
    await factory('privateLessonPackTaxRates', f.gymId, { packId: f.pack.id, taxRateId: rate.id });
    const price = (amountCents: number) => db.forGym(f.gymId, tx => tx.update(privateLessonPacks).set({ amountCents }).where(eq(privateLessonPacks.id, f.pack.id)));
    await price(1500);
    await db.forGym(f.gymId, tx => tx.update(taxRates).set({ active: false }).where(eq(taxRates.id, rate.id)));
    const inactive = await buy(server, f.pack.id, f.payer.id);
    expect(inactive.status).toBe(409);
    expect(await inactive.json()).toMatchObject({ error: { details: { reason: ['tax_rate_inactive'] } } });
    expect(await f.stored()).toMatchObject({ invoices: [], sales: [], links: [], audits: [] });
    await db.forGym(f.gymId, tx => tx.update(taxRates).set({ active: true }).where(eq(taxRates.id, rate.id)));
    // The sale's own check, with the pack locked: a stored price off ISK's step (the catalog refuses one) taxes to 1550 + 7%
    // = 1659, which a card can't pay. The household's sale refuses it and writes nothing.
    await price(1550);
    const household = { gymId: f.gymId, actor: { kind: 'system' as const } }, input = { memberId: f.payer.id, dueOn: '2027-03-01' };
    await expect(f.sales.sell(household, f.pack.id, input, { requestId: uuidv7(), householdId: f.household.id }))
      .rejects.toMatchObject({ code: 'conflict', details: { reason: ['off_step'] } });
    expect(await f.stored()).toMatchObject({ invoices: [], sales: [], links: [], audits: [] });
    // The desk sells the same pack, taxed, for payment by other means.
    expect(await f.sales.sell(household, f.pack.id, input)).toMatchObject({ householdId: f.household.id, amountCents: 1659, status: 'open' });
    // Tax lands on the step, so an on-step price stays card-payable once taxed: 1500 + 7% is 1600, and the portal sells it.
    await price(1500);
    const started = await bought(await buy(server, f.pack.id, f.payer.id));
    expect((await f.stored()).invoices.find(row => row.id === started.data.invoiceId)).toMatchObject({ amountCents: 1600, currency: 'ISK', status: 'open' });
  });

  it('refuses a cancelled member, and one cancelled between the check and the sale, issuing nothing', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    const cancel = (memberId: string) => db.forGym(f.gymId, tx => tx.update(members).set({ status: 'cancelled' }).where(eq(members.id, memberId)));
    await cancel(f.adult.id);
    expect((await buy(server, f.pack.id, f.adult.id)).status).toBe(404);
    f.hooks.beforeSale = () => cancel(f.child.id);
    expect((await buy(server, f.pack.id, f.child.id)).status).toBe(404);
    expect(await f.stored()).toMatchObject({ invoices: [], sales: [], links: [], audits: [] });
    f.hooks.beforeSale = async () => {};
    // A member still active buys as before.
    const started = await bought(await buy(server, f.pack.id, f.payer.id));
    expect((await f.stored()).invoices).toMatchObject([{ id: started.data.invoiceId, householdId: f.household.id, status: 'open', amountCents: 35000 }]);
  });

  it('offers a cancelled member no packs and still shows their credits', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    const invoice = await factory('invoices', f.gymId, { householdId: f.household.id, number: 1, status: 'paid', amountCents: 35000, dueOn: '2027-02-01', paidAt: new Date('2027-02-01T12:00:00Z') });
    const sale = await factory('privateLessonPackSales', f.gymId, { invoiceId: invoice.id, householdId: f.household.id, memberId: f.payer.id, packId: f.pack.id, lessonTypeId: f.type.id });
    await factory('privateCreditEntries', f.gymId, { memberId: f.payer.id, lessonTypeId: f.type.id, credits: 4, saleId: sale.id });
    const cancel = (memberId: string) => db.forGym(f.gymId, tx => tx.update(members).set({ status: 'cancelled' }).where(eq(members.id, memberId)));
    // Staff cancel the payer's own member record and the child's: their pages keep the credits and offer nothing to buy.
    await cancel(f.payer.id);
    await cancel(f.child.id);
    expect((await list(server)).body?.data).toEqual({ memberId: f.payer.id, packs: [],
      credits: [{ lessonTypeId: f.type.id, lessonTypeName: 'One-to-one', balance: 4, soonestExpiry: null }] });
    expect((await list(server, f.child.id)).body?.data).toEqual({ memberId: f.child.id, packs: [], credits: [] });
    expect((await buy(server, f.pack.id, f.payer.id)).status).toBe(404);
    // A member still active is offered the packs as before.
    expect((await list(server, f.adult.id)).body?.data.packs).toMatchObject([{ id: f.pack.id }]);
  });

  it('continues a purchase left at Checkout with its own invoice, returns a cancel to the packs page, and sells anew once paid', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f)), create = vi.spyOn(f.fake, 'createCheckout');
    const sessionOf = (response: Response) =>
      receipts.open(/plaingym_link_checkout=([^;]+)/.exec(response.headers.get('set-cookie') ?? '')?.[1], f.clock.now(), { gymId: f.gymId })!.sessionId;
    const firstResponse = await buy(server, f.pack.id, f.child.id), abandoned = sessionOf(firstResponse);
    const first = await bought(firstResponse);
    expect(create.mock.calls[0]![0]).toMatchObject({ successUrl: origin + '/l/return', cancelUrl: origin + '/portal/privates/packs' });
    // The payer cancels at Checkout and buys the same pack for the same member again, with a new request ID.
    const againResponse = await buy(server, f.pack.id, f.child.id), resumed = sessionOf(againResponse);
    const again = await bought(againResponse);
    expect(again.data.invoiceId).toBe(first.data.invoiceId);
    expect(resumed).not.toBe(abandoned);
    // The abandoned Checkout is expired before the new one starts, so only one session can take the payment.
    expect(await f.fake.readPaymentObject({ kind: 'checkout', id: abandoned })).toMatchObject({ status: 'found', value: { object: { status: 'expired' } } });
    let rows = await f.stored();
    expect(rows.invoices).toMatchObject([{ id: first.data.invoiceId, status: 'open', amountCents: 35000 }]);
    expect(rows.sales).toHaveLength(1);
    expect(rows.audits.filter(row => row.action === 'billing.invoice.issued')).toHaveLength(1);
    expect(rows.links.filter(link => link.purpose === 'pay_invoice' && !link.revokedAt)).toHaveLength(1);
    // Another member, or another pack, is its own purchase.
    const other = await factory('privateLessonPacks', f.gymId, { lessonTypeId: f.type.id, name: 'Ten privates', lessons: 10, amountCents: 60000 });
    const payer = await bought(await buy(server, f.pack.id, f.payer.id));
    const ten = await bought(await buy(server, other.id, f.child.id));
    expect(new Set([first.data.invoiceId, payer.data.invoiceId, ten.data.invoiceId]).size).toBe(3);
    // Once that invoice is paid, the next purchase issues a new sale and invoice.
    await f.webhook(f.fake.completeCheckout(resumed));
    expect((await f.stored()).invoices.find(row => row.id === first.data.invoiceId)).toMatchObject({ status: 'paid' });
    const next = await bought(await buy(server, f.pack.id, f.child.id));
    expect(next.data.invoiceId).not.toBe(first.data.invoiceId);
    // While a payment of the open sale's invoice is processing, a purchase is refused and writes nothing.
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ status: 'processing' }).where(eq(invoices.id, next.data.invoiceId)));
    rows = await f.stored();
    const processing = await buy(server, f.pack.id, f.child.id);
    expect(processing.status).toBe(409);
    expect(await processing.json()).toMatchObject({ error: { details: { reason: ['payment_processing'] } } });
    const after = await f.stored();
    expect([after.invoices.length, after.sales.length, after.links.length]).toEqual([rows.invoices.length, rows.sales.length, rows.links.length]);
    // Another household's open sale of the same pack is never continued by this one.
    const customer = 'cus_' + uuidv7();
    await db.forGym(f.gymId, tx => tx.update(households).set({ email: 'other@example.test', stripeCustomerId: customer }).where(eq(households.id, f.otherHousehold.id)));
    f.fake.seedCustomer({ id: customer, email: 'other@example.test' });
    const outsider = await bought(await buy(f.app(otherPayerPrincipal(f)), f.pack.id, f.outsider.id));
    expect([first.data.invoiceId, payer.data.invoiceId, ten.data.invoiceId, next.data.invoiceId]).not.toContain(outsider.data.invoiceId);
    expect((await f.stored()).invoices.find(row => row.id === outsider.data.invoiceId)).toMatchObject({ householdId: f.otherHousehold.id });
  });

  it('refuses to continue a purchase left at Checkout once its pack is archived, and writes nothing', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    const first = await bought(await buy(server, f.pack.id, f.child.id));
    await db.forGym(f.gymId, tx => tx.update(privateLessonPacks).set({ active: false }).where(eq(privateLessonPacks.id, f.pack.id)));
    const before = await f.stored(), again = await buy(server, f.pack.id, f.child.id);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { details: { reason: ['pack_inactive'] } } });
    const after = await f.stored();
    expect([after.invoices.length, after.sales.length, after.links.length]).toEqual([before.invoices.length, before.sales.length, before.links.length]);
    expect(after.invoices).toMatchObject([{ id: first.data.invoiceId, status: 'open' }]);
  });

  it('shows the payer a continued purchase at its own invoice\'s amount after a price change, and continues that invoice', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f)), r1 = uuidv7();
    const first = await bought(await buy(server, f.pack.id, f.adult.id, r1));
    const pack = await f.catalog.get(f.gymId, f.pack.id);
    await f.catalog.update({ gymId: f.gymId, actor: { kind: 'system' } }, f.pack.id, { revision: pack.revision, amountCents: pack.amountCents + 5000 });
    const firstInvoice = (await f.stored()).invoices.find(row => row.id === first.data.invoiceId)!;
    // The payer's list shows what buying again charges; the member's own login sees the catalog's new total.
    expect((await list(server, f.adult.id)).body?.data.packs).toMatchObject([{ id: f.pack.id, amountCents: 40000, totalCents: firstInvoice.amountCents }]);
    expect((await list(f.app(adultPrincipal(f)))).body?.data.packs).toMatchObject([{ id: f.pack.id, totalCents: 40000 }]);
    // Another member of the household has no purchase to continue: the catalog total.
    expect((await list(server, f.child.id)).body?.data.packs).toMatchObject([{ id: f.pack.id, totalCents: 40000 }]);
    const again = await bought(await buy(server, f.pack.id, f.adult.id));
    expect(again.data.invoiceId).toBe(first.data.invoiceId);
    let rows = await f.stored();
    expect(rows.sales.filter(row => row.memberId === f.adult.id)).toHaveLength(1);
    expect(rows.invoices).toMatchObject([{ id: first.data.invoiceId, status: 'open', amountCents: 35000 }]);
    // The first request sent again answers as it did; its ID for another pack is refused.
    expect((await bought(await buy(server, f.pack.id, f.adult.id, r1))).data.invoiceId).toBe(first.data.invoiceId);
    const other = await factory('privateLessonPacks', f.gymId, { lessonTypeId: f.type.id, name: 'Ten privates', lessons: 10, amountCents: 60000 });
    const reused = await buy(server, other.id, f.adult.id, r1);
    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ error: { details: { reason: ['request_id_reused'] } } });
    rows = await f.stored();
    expect([rows.invoices.length, rows.sales.length]).toEqual([1, 1]);
  });

  it('refuses with a reason to continue an invoice held for review or with a charge in flight, adding nothing', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    const first = await bought(await buy(server, f.pack.id, f.child.id));
    const refusal = async (reason: string) => {
      const before = await f.stored(), response = await buy(server, f.pack.id, f.child.id);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { details: { reason: [reason] } } });
      const after = await f.stored();
      expect([after.invoices.length, after.sales.length, after.links.length]).toEqual([before.invoices.length, before.sales.length, before.links.length]);
    };
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: true }).where(eq(invoices.id, first.data.invoiceId)));
    await refusal('invoice_held');
    await db.forGym(f.gymId, tx => tx.update(invoices).set({ needsReview: false }).where(eq(invoices.id, first.data.invoiceId)));
    const attempt = await factory('paymentAttempts', f.gymId, { invoiceId: first.data.invoiceId, amountCents: 35000, currency: 'USD', status: 'pending' });
    await refusal('payment_processing');
    await db.forGym(f.gymId, tx => tx.update(paymentAttempts).set({ status: 'failed' }).where(eq(paymentAttempts.id, attempt.id)));
    // With the attempt settled the purchase continues the same invoice again.
    expect((await bought(await buy(server, f.pack.id, f.child.id))).data.invoiceId).toBe(first.data.invoiceId);
    expect((await f.stored()).invoices).toHaveLength(1);
  });

  it('leaves one unpaid sale when two purchases of a pack for a member run at once', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    let arrived = 0, release = () => {};
    const both = new Promise<void>(resolve => { release = resolve; });
    f.hooks.beforeSale = async () => { if (++arrived === 2) release(); await both; };
    const responses = await Promise.all([buy(server, f.pack.id, f.child.id, uuidv7()), buy(server, f.pack.id, f.child.id, uuidv7())]);
    f.hooks.beforeSale = async () => {};
    const rows = await f.stored();
    expect(rows.sales).toHaveLength(1);
    expect(rows.invoices).toMatchObject([{ id: rows.sales[0]!.invoiceId, status: 'open' }]);
    for (const response of responses) {
      // Both then start a Checkout for that one invoice at once; the portal billing keeps only the newest link usable, so
      // the start whose link the other revoked, or whose takeover the other overtook, answers 409 checkout_in_progress. Neither is a server error or a 404, and
      // nothing is issued twice.
      expect([200, 409], await response.clone().text()).toContain(response.status);
      if (response.status === 200) expect((await bought(response)).data.invoiceId).toBe(rows.sales[0]!.invoiceId);
    }
  });

  it('records a continuing request ID on the continued sale, so its retry finds that invoice also once it is paid', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f)), r1 = uuidv7(), r2 = uuidv7();
    const sessionOf = (response: Response) =>
      receipts.open(/plaingym_link_checkout=([^;]+)/.exec(response.headers.get('set-cookie') ?? '')?.[1], f.clock.now(), { gymId: f.gymId })!.sessionId;
    const continued = () => db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'privates.pack.continued')));
    const counts = async () => {
      const rows = await f.stored();
      return [rows.invoices.length, rows.sales.length, rows.links.length, (await continued()).length];
    };
    const first = await bought(await buy(server, f.pack.id, f.child.id, r1));
    // The payer leaves Checkout and buys again with a new request ID: it continues the first sale and records that ID on it.
    const second = await bought(await buy(server, f.pack.id, f.child.id, r2));
    expect(second.data.invoiceId).toBe(first.data.invoiceId);
    const [sale] = (await f.stored()).sales;
    expect(await continued()).toMatchObject([{ targetType: 'private_lesson_pack_sale', targetId: sale!.id,
      after: { requestId: r2, invoiceId: first.data.invoiceId } }]);
    // Sent again while that invoice is open, it answers the same invoice and records nothing more.
    const retried = await buy(server, f.pack.id, f.child.id, r2), latest = sessionOf(retried);
    expect((await bought(retried)).data.invoiceId).toBe(first.data.invoiceId);
    expect(await continued()).toHaveLength(1);
    // Its ID for another pack, or for another member of the household, is refused and writes nothing.
    const other = await factory('privateLessonPacks', f.gymId, { lessonTypeId: f.type.id, name: 'Ten privates', lessons: 10, amountCents: 60000 });
    let before = await counts();
    for (const [packId, memberId] of [[other.id, f.child.id], [f.pack.id, f.payer.id]] as const) {
      const reused = await buy(server, packId, memberId, r2);
      expect(reused.status).toBe(409);
      expect(await reused.json()).toMatchObject({ error: { details: { reason: ['request_id_reused'] } } });
    }
    expect(await counts()).toEqual(before);
    // Another household's payer sending it for its own member finds nothing of this household's: 404, writing nothing.
    const customer = 'cus_' + uuidv7();
    await db.forGym(f.gymId, tx => tx.update(households).set({ email: 'other@example.test', stripeCustomerId: customer }).where(eq(households.id, f.otherHousehold.id)));
    f.fake.seedCustomer({ id: customer, email: 'other@example.test' });
    expect((await buy(f.app(otherPayerPrincipal(f)), f.pack.id, f.outsider.id, r2)).status).toBe(404);
    expect(await counts()).toEqual(before);
    // Once the invoice is paid (another tab), both request IDs sent again answer alike and sell nothing more.
    await f.webhook(f.fake.completeCheckout(latest));
    expect((await f.stored()).invoices.find(row => row.id === first.data.invoiceId)).toMatchObject({ status: 'paid' });
    before = await counts();
    const answers = [];
    for (const requestId of [r1, r2]) {
      const response = await buy(server, f.pack.id, f.child.id, requestId);
      answers.push({ status: response.status, body: response.status === 200 ? undefined : (await response.json() as { error?: { details?: unknown } }).error?.details });
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(await counts()).toEqual(before);
    const rows = await f.stored();
    expect(rows.sales.filter(row => row.packId === f.pack.id && row.memberId === f.child.id)).toHaveLength(1);
    expect(rows.invoices).toHaveLength(1);
    // A new request then sells anew.
    const next = await bought(await buy(server, f.pack.id, f.child.id, uuidv7()));
    expect(next.data.invoiceId).not.toBe(first.data.invoiceId);
    expect((await f.stored()).sales).toHaveLength(2);
  });

  it('records one continuing request ID when two sends of it continue the same sale at once', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f)), r2 = uuidv7();
    const first = await bought(await buy(server, f.pack.id, f.child.id));
    const sold = vi.spyOn(f.sales, 'sell');
    let arrived = 0, release = () => {};
    const both = new Promise<void>(resolve => { release = resolve; });
    f.hooks.beforeSale = async () => { if (++arrived === 2) release(); await both; };
    const responses = await Promise.all([buy(server, f.pack.id, f.child.id, r2), buy(server, f.pack.id, f.child.id, r2)]);
    f.hooks.beforeSale = async () => {};
    // Both sales answer the first invoice. The two Checkout starts for it then race in the portal billing. In every order at
    // least one of them answers its Checkout; the other may answer 409 (its link revoked, or its takeover overtaken), and
    // nothing is issued twice.
    const invoices = await Promise.all(sold.mock.results.map(result => result.value as Promise<{ id: string }>));
    expect(invoices.map(invoice => invoice.id)).toEqual([first.data.invoiceId, first.data.invoiceId]);
    expect(responses.some(response => response.status === 200)).toBe(true);
    for (const response of responses) {
      expect([200, 409], await response.clone().text()).toContain(response.status);
      if (response.status === 200) expect((await bought(response)).data.invoiceId).toBe(first.data.invoiceId);
    }
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'privates.pack.continued')));
    expect(audits).toMatchObject([{ after: { requestId: r2, invoiceId: first.data.invoiceId } }]);
    expect((await f.stored()).sales).toHaveLength(1);
  });

  it('answers one of two sends when the other is storing the Checkout both got from Stripe', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f)), r2 = uuidv7();
    const first = await bought(await buy(server, f.pack.id, f.child.id));
    // Both sends expire the first Checkout. The one let through first reserves the next, and the other gets that same
    // Checkout from Stripe's idempotency key, under the first one's link.
    const gate = () => ({ reached: Promise.withResolvers<void>(), open: Promise.withResolvers<void>() });
    const expiries = [gate(), gate()], creates = [gate(), gate()];
    const pass = async (at: ReturnType<typeof gate> | undefined) => { at?.reached.resolve(); await at?.open.promise; };
    const expire = f.fake.expireCheckout.bind(f.fake), create = f.fake.createCheckout.bind(f.fake);
    let expired = 0, created = 0;
    const expireCalls = vi.spyOn(f.fake, 'expireCheckout').mockImplementation(async id => { await pass(expiries[expired++]); return expire(id); });
    const createCalls = vi.spyOn(f.fake, 'createCheckout').mockImplementation(async request => {
      const at = creates[created++], session = await create(request);
      await pass(at);
      return session;
    });
    const sends = [buy(server, f.pack.id, f.child.id, r2), buy(server, f.pack.id, f.child.id, r2)];
    // A send that answers before its gates open fails the test at once instead of leaving it waiting.
    const early = Promise.race(sends).then(async response => { throw new Error(`A send answered early: ${response.status} ${await response.clone().text()}`); });
    early.catch(() => undefined);
    const reached = (at: ReturnType<typeof gate>) => Promise.race([at.reached.promise, early]);
    const holder = openConnection(db.appUrl, 1);
    try {
      await Promise.all(expiries.map(reached));
      expiries[0]!.open.resolve();
      await reached(creates[0]!);
      expiries[1]!.open.resolve();
      await reached(creates[1]!);
      await holder.sql.begin(async tx => {
        // pg_locks is read afresh each time; pg_stat_activity would keep this transaction's first list of connections.
        const waitingFor = async (pid: number) =>
          (await tx<{ pid: number }[]>`select distinct pid from pg_locks where not granted and ${pid}::int = any(pg_blocking_pids(pid))`).map(row => row.pid);
        const [self] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        await tx`lock table signed_link_sessions in share mode`;
        // The second send holds the invoice and is about to keep the session under the first send's link.
        creates[1]!.open.resolve();
        await expect.poll(() => waitingFor(self!.pid), { timeout: 10_000 }).toHaveLength(1);
        const [second] = await waitingFor(self!.pid);
        // The first send holds its link and waits for the invoice. Then the second goes on.
        creates[0]!.open.resolve();
        await expect.poll(() => waitingFor(second!), { timeout: 10_000 }).toHaveLength(1);
      });
    } finally {
      // A failed check above still lets both sends finish before the database closes.
      for (const at of [...expiries, ...creates]) at.open.resolve();
      await Promise.allSettled(sends);
      await holder.close();
    }
    const responses = (await Promise.all(sends)).sort((a, b) => a.status - b.status);
    expect(responses.map(response => response.status)).toEqual([200, 409]);
    const cookie = /plaingym_link_checkout=([^;]+)/.exec(responses[0]!.headers.get('set-cookie') ?? '')?.[1];
    expect((await bought(responses[0]!)).data.invoiceId).toBe(first.data.invoiceId);
    expect(await responses[1]!.json()).toMatchObject({ error: { details: { reason: ['checkout_in_progress'] } } });
    // Stripe made one new Checkout: the answered send's, still open, and the one the invoice keeps.
    const sessions = await Promise.all(createCalls.mock.results.map(result => result.value as Promise<CheckoutSession>));
    const { sessionId } = receipts.open(cookie, f.clock.now(), { gymId: f.gymId })!;
    expect(sessions.map(session => session.id)).toEqual([sessionId, sessionId]);
    expect(expireCalls.mock.calls.flat()).not.toContain(sessionId);
    expect(await f.fake.readPaymentObject({ kind: 'checkout', id: sessionId })).toMatchObject({ value: { object: { status: 'open' } } });
    const rows = await f.stored();
    expect(rows.invoices).toMatchObject([{ id: first.data.invoiceId, status: 'open', checkoutSessionId: sessionId }]);
    expect(rows.sales).toHaveLength(1);
    const audits = await db.forGym(f.gymId, tx => tx.select().from(auditEvents).where(eq(auditEvents.action, 'privates.pack.continued')));
    expect(audits).toMatchObject([{ after: { requestId: r2, invoiceId: first.data.invoiceId } }]);
  });

  it('lists only packs a household can buy, each with its taxed total, which its invoice charges', async () => {
    const f = await fixture(), server = f.app(payerPrincipal(f));
    const rate = await factory('taxRates', f.gymId, { name: 'VAT', rateMillionths: 100_000 });
    await factory('privateLessonPackTaxRates', f.gymId, { packId: f.pack.id, taxRateId: rate.id });
    const off = await factory('taxRates', f.gymId, { name: 'Old tax', rateMillionths: 50_000 });
    const stale = await factory('privateLessonPacks', f.gymId, { lessonTypeId: f.type.id, name: 'Old tax pack', amountCents: 20000 });
    await factory('privateLessonPackTaxRates', f.gymId, { packId: stale.id, taxRateId: off.id });
    await db.forGym(f.gymId, tx => tx.update(taxRates).set({ active: false }).where(eq(taxRates.id, off.id)));
    const retired = await factory('privateLessonTypes', f.gymId, { name: 'Retired' });
    await factory('privateLessonPacks', f.gymId, { lessonTypeId: retired.id, name: 'Retired pack', amountCents: 20000 });
    await db.forGym(f.gymId, tx => tx.update(privateLessonTypes).set({ active: false }).where(eq(privateLessonTypes.id, retired.id)));
    expect((await list(server)).body?.data.packs).toEqual([{ id: f.pack.id, lessonTypeId: f.type.id, lessonTypeName: 'One-to-one',
      name: 'Five privates', lessons: 5, amountCents: 35000, totalCents: 38500, currency: 'USD', expiryDays: 90 }]);
    const started = await bought(await buy(server, f.pack.id, f.payer.id));
    expect((await f.stored()).invoices).toMatchObject([{ id: started.data.invoiceId, amountCents: 38500 }]);
    // A pack in another currency than the gym's is never offered.
    f.hooks.settings = { currency: 'EUR' };
    expect((await list(server)).body?.data.packs).toEqual([]);
  });
});
