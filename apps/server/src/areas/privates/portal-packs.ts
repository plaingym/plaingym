// SPDX-License-Identifier: AGPL-3.0-only
import { forHousehold } from '@plaingym/db';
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
import { paymentConflict } from '../billing/payments.errors.js';
import { householdReader } from '../portal/household.js';
import type { PortalBillingService } from '../portal/billing.js';
import { createPrivatePackCatalogService, type PrivatePackCatalogService } from './packs.js';
import type { PrivatePackSalesService } from './packs.sales.js';
import messages from '../../../../../locales/en/privates/portal-packs.json' with { type: 'json' };

const t = createTranslator({ 'privates/portal-packs': messages });
/** The catalog's largest page; the portal lists every pack it offers. */
const pageLimit = 100;

export interface PortalPrivatePacksOptions {
  households?: MemberHouseholdContext; householdScope?: typeof forHousehold; clock?: Clock;
  catalog?: PrivatePackCatalogService; settings?: Pick<GymSettingsAccessor, 'get'>;
  /** The pack sale service: the runtime's, with its publishing transitions. */
  sales: () => PrivatePackSalesService;
  /** The portal billing service whose `pay` starts the invoice's Checkout. */
  billing: () => Pick<PortalBillingService, 'pay'>;
}

/**
 * The portal's private lesson packs. A login reads its own member's credits, or with `bookings.household` another member
 * of its household's; only the household's payer buys, and only for a member of that household. A buy is the staff sale
 * (one sale and invoice per request ID), then the portal billing's Checkout for that invoice. Credits come from the sale's
 * grant once the invoice is paid.
 */
export function createPortalPrivatePacksService(options: PortalPrivatePacksOptions) {
  const households = options.households ?? createMemberHouseholdContext(), read = householdReader(options.householdScope ?? forHousehold);
  const clock = options.clock ?? defaultClock, catalog = options.catalog ?? createPrivatePackCatalogService();
  const settings = options.settings ?? gymSettingsAccessor;
  /** 404 unless the member is one this login may act for with the permission, and is still in the household. */
  async function member(identity: PortalIdentity, memberId: string, permission: MemberPermission) {
    await households.requireMember(identity, memberId, permission);
    return read(identity, async queries => (await queries.member(memberId))[0] ?? notFound());
  }
  /** Active packs a card can pay, in the catalog's order. A free or too-cheap pack is sold only at the desk. */
  async function offered(gymId: string) {
    const packs: c.PrivatePack[] = [];
    for (let offset = 0; ; offset += pageLimit) {
      const page = await catalog.list(gymId, { active: 'true', limit: String(pageLimit), offset: String(offset) });
      packs.push(...page.data);
      if (!page.data.length || offset + pageLimit >= page.pagination.total) break;
    }
    return packs.filter(pack => !cardChargeIssue(pack.amountCents, pack.currency));
  }
  return {
    async list(identity: PortalIdentity, input: unknown): Promise<c.PortalPrivatePacks> {
      const query = c.portalPrivatePacksQuerySchema.parse(input), resolved = await households.resolve(identity);
      const id = query.memberId ?? resolved.memberId;
      if (!id) notFound();
      const row = await member(identity, id, id === resolved.memberId ? 'bookings.self' : 'bookings.household');
      const credits = await read(identity, queries => queries.privateCreditLots(id, clock.now()));
      // A cancelled member keeps their credits but is offered no packs: `buy` answers 404 for them.
      const packs = row.status === 'cancelled' ? [] : await offered(identity.gymId);
      return c.portalPrivatePacksResponseSchema.shape.data.parse({ memberId: id,
        packs: packs.map(pack => ({ id: pack.id, lessonTypeId: pack.lessonTypeId, lessonTypeName: pack.lessonTypeName, name: pack.name,
          lessons: pack.lessons, amountCents: pack.amountCents, currency: pack.currency, expiryDays: pack.expiryDays })),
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
      // The sale rechecks, with the member locked, that they are still this household's and not cancelled, and that the
      // taxed total is card-payable; it refuses otherwise before anything commits.
      const invoice = await options.sales().sell({ gymId: identity.gymId, actor: { kind: 'user', userId: identity.userId } }, id,
        { memberId: request.memberId, dueOn: localDate(clock.now(), timezone) }, { requestId: request.requestId, householdId: identity.householdId });
      return { started: await options.billing().pay(identity, invoice.id), invoiceId: invoice.id };
    },
  };
}
export type PortalPrivatePacksService = ReturnType<typeof createPortalPrivatePacksService>;
