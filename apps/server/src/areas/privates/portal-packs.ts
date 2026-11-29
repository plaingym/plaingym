// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, inArray, isNotNull } from 'drizzle-orm';
import { forGym, forHousehold, invoices, privateLessonPackSales, privateLessonPacks, privateLessonTypes, taxRates } from '@plaingym/db';
import { createTranslator, type Clock, type MemberPermission } from '@plaingym/shared';
import { cardChargeIssue } from '@plaingym/shared/money';
import { localDate } from '@plaingym/shared/time';
import * as c from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import { notFound } from '../../core/interfaces/common.js';
import type { MemberHouseholdContext, PortalIdentity } from '../../core/interfaces/member-household.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { gymSettingsAccessor } from '../settings/settings.js';
import { calculateOneOffInvoice } from '../billing/invoicing/index.js';
import { paymentConflict } from '../billing/payments.errors.js';
import type { CheckoutReturn } from '../billing/signed-link-checkout.js';
import { householdReader } from '../portal/household.js';
import type { PortalBillingService } from '../portal/billing.js';
import { createPrivatePackCatalogService, packTaxIds, type PrivatePackCatalogService } from './packs.js';
import type { PrivatePackSalesService } from './packs.sales.js';
import messages from '../../../../../locales/en/privates/portal-packs.json' with { type: 'json' };

const t = createTranslator({ 'privates/portal-packs': messages });
/**
 * A pack's Checkout: a payment returns through `/l/return` as the billing page's does, and cancelling it comes back to the
 * packs page. The window is the billing page's own.
 */
export const portalPackCheckout: CheckoutReturn = { successPath: '/l/return', cancelPath: '/portal/privates/packs', lifetimeMs: 23 * 60 * 60 * 1000 };
/** An invoice in one of these states is still to be paid, so its sale is the one a repeated purchase continues. */
const unpaid = ['open', 'past_due', 'processing'];

export interface PortalPrivatePacksOptions {
  households?: MemberHouseholdContext; householdScope?: typeof forHousehold; scope?: typeof forGym; clock?: Clock;
  catalog?: PrivatePackCatalogService; settings?: Pick<GymSettingsAccessor, 'get'>;
  /** The pack sale service: the runtime's, with its publishing transitions. */
  sales: () => PrivatePackSalesService;
  /** The portal billing service whose `pay` starts the invoice's Checkout. */
  billing: () => Pick<PortalBillingService, 'pay'>;
}

/**
 * The portal's private lesson packs. A login reads its own member's credits, or with `bookings.household` another member
 * of its household's; only the household's payer buys, and only for a member of that household. A buy is the staff sale
 * (one sale and invoice per request ID), then the portal billing's Checkout for that invoice; while an earlier portal sale
 * of the same pack to the same member is unpaid, a buy continues that sale instead. Credits come from the sale's grant once
 * the invoice is paid.
 */
export function createPortalPrivatePacksService(options: PortalPrivatePacksOptions) {
  const households = options.households ?? createMemberHouseholdContext(), read = householdReader(options.householdScope ?? forHousehold);
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock, catalog = options.catalog ?? createPrivatePackCatalogService();
  const settings = options.settings ?? gymSettingsAccessor;
  /** 404 unless the member is one this login may act for with the permission, and is still in the household. */
  async function member(identity: PortalIdentity, memberId: string, permission: MemberPermission) {
    await households.requireMember(identity, memberId, permission);
    return read(identity, async queries => (await queries.member(memberId))[0] ?? notFound());
  }
  /**
   * The packs a household can buy, in the catalog's order, each with its taxed total: active, of an active lesson type, in
   * the gym's currency, linking only active tax rates, with a price and total a card can pay. The sale refuses the others,
   * and a free or too-cheap pack is sold only at the desk.
   */
  async function offered(gymId: string, householdId: string, dueOn: string): Promise<c.PortalPrivatePack[]> {
    const { currency } = await settings.get(gymId);
    const loaded = await scope(gymId, async tx => {
      const packs = await tx.select({ pack: privateLessonPacks, lessonTypeName: privateLessonTypes.name }).from(privateLessonPacks)
        .innerJoin(privateLessonTypes, eq(privateLessonTypes.id, privateLessonPacks.lessonTypeId))
        .where(and(eq(privateLessonPacks.active, true), eq(privateLessonTypes.active, true), eq(privateLessonPacks.currency, currency)))
        .orderBy(asc(privateLessonPacks.name), asc(privateLessonPacks.id));
      const links = await packTaxIds(tx, packs.map(row => row.pack.id));
      const ids = [...new Set(links.map(link => link.taxRateId))];
      const rates = ids.length ? await tx.select().from(taxRates).where(inArray(taxRates.id, ids)) : [];
      return { packs, links, rates };
    });
    const rates = new Map(loaded.rates.map(rate => [rate.id, rate])), linked = new Map<string, string[]>();
    for (const link of loaded.links) linked.set(link.packId, [...linked.get(link.packId) ?? [], link.taxRateId]);
    return loaded.packs.flatMap(({ pack, lessonTypeName }) => {
      // Rates in ID order, as the invoice applies them.
      const applied = (linked.get(pack.id) ?? []).map(id => rates.get(id));
      if (applied.some(rate => !rate?.active) || cardChargeIssue(pack.amountCents, pack.currency)) return [];
      const packCurrency = c.currencySchema.parse(pack.currency);
      const { amountCents: totalCents } = calculateOneOffInvoice({ householdId, currency: packCurrency, dueOn,
        charges: [{ kind: 'charge', description: pack.name, amountCents: pack.amountCents, currency: packCurrency, taxRates: applied.filter(rate => rate !== undefined) }] });
      if (cardChargeIssue(totalCents, pack.currency)) return [];
      return [{ id: pack.id, lessonTypeId: pack.lessonTypeId, lessonTypeName, name: pack.name, lessons: pack.lessons,
        amountCents: pack.amountCents, totalCents, currency: packCurrency, expiryDays: pack.expiryDays }];
    });
  }
  /**
   * The household's latest unpaid portal sale (one with a request ID; the desk's have none) of the pack to the member, which
   * a new request continues, unless the request ID was already used: that request answers as its own sale did.
   */
  async function unpaidSale(identity: PortalIdentity, memberId: string, packId: string, requestId: string) {
    return scope(identity.gymId, async tx => {
      const used = await tx.select({ id: privateLessonPackSales.id }).from(privateLessonPackSales).where(eq(privateLessonPackSales.requestId, requestId));
      if (used.length) return undefined;
      const [row] = await tx.select({ invoiceId: invoices.id, status: invoices.status }).from(privateLessonPackSales)
        .innerJoin(invoices, eq(invoices.id, privateLessonPackSales.invoiceId))
        .where(and(eq(privateLessonPackSales.householdId, identity.householdId), eq(invoices.householdId, identity.householdId),
          eq(privateLessonPackSales.memberId, memberId), eq(privateLessonPackSales.packId, packId), isNotNull(privateLessonPackSales.requestId),
          inArray(invoices.status, unpaid)))
        .orderBy(desc(privateLessonPackSales.createdAt), desc(privateLessonPackSales.id)).limit(1);
      return row;
    });
  }
  return {
    async list(identity: PortalIdentity, input: unknown, timezone: string): Promise<c.PortalPrivatePacks> {
      const query = c.portalPrivatePacksQuerySchema.parse(input), resolved = await households.resolve(identity);
      const id = query.memberId ?? resolved.memberId;
      if (!id) notFound();
      const row = await member(identity, id, id === resolved.memberId ? 'bookings.self' : 'bookings.household');
      const credits = await read(identity, queries => queries.privateCreditLots(id, clock.now()));
      // A cancelled member keeps their credits but is offered no packs: `buy` answers 404 for them.
      const packs = row.status === 'cancelled' ? [] : await offered(identity.gymId, identity.householdId, localDate(clock.now(), timezone));
      return c.portalPrivatePacksResponseSchema.shape.data.parse({ memberId: id, packs,
        credits: credits.map(row => ({ ...row, soonestExpiry: row.soonestExpiry?.toISOString() ?? null })) });
    },
    async buy(identity: PortalIdentity, packId: string, input: unknown, timezone: string) {
      const request = c.portalBuyPrivatePackRequestSchema.parse(input), id = c.idSchema.parse(packId);
      // The household's member list leaves cancelled members out, so buying for one answers as for no member.
      if ((await member(identity, request.memberId, 'billing.manage')).status === 'cancelled') notFound();
      if (!(await settings.get(identity.gymId)).billingEnabled) paymentConflict('billing_not_live', t('privates/portal-packs:billingNotLive'));
      const pack = await catalog.get(identity.gymId, id);
      const issue = cardChargeIssue(pack.amountCents, pack.currency);
      if (issue) paymentConflict(issue, t('privates/portal-packs:notOnline'));
      // A purchase left at Checkout leaves its sale's invoice open: buying again pays that one, so nothing is issued twice.
      // It is continued only while the pack is still one the portal offers; otherwise the sale below refuses the purchase
      // (an archived pack or lesson type, another currency, a turned-off tax rate) and writes nothing.
      const dueOn = localDate(clock.now(), timezone), found = await unpaidSale(identity, request.memberId, id, request.requestId);
      const earlier = found && (await offered(identity.gymId, identity.householdId, dueOn)).some(offer => offer.id === id) ? found : undefined;
      if (earlier?.status === 'processing') paymentConflict('payment_processing', t('privates/portal-packs:processing'));
      // The sale rechecks, with the member locked, that they are still this household's and not cancelled, and that the
      // taxed total is card-payable; it refuses otherwise before anything commits.
      const invoiceId = earlier?.invoiceId ?? (await options.sales().sell({ gymId: identity.gymId, actor: { kind: 'user', userId: identity.userId } }, id,
        { memberId: request.memberId, dueOn }, { requestId: request.requestId, householdId: identity.householdId })).id;
      return { started: await options.billing().pay(identity, invoiceId, portalPackCheckout), invoiceId };
    },
  };
}
export type PortalPrivatePacksService = ReturnType<typeof createPortalPrivatePacksService>;
