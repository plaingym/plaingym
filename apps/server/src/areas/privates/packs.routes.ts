// SPDX-License-Identifier: AGPL-3.0-only
import * as c from '@plaingym/shared/contracts';
import type { RouteRegistration } from '../../core/registry.js';
import { billingMutation, billingRoute } from '../billing/catalog.routes.js';
import { createPrivatePackCatalogService, type PrivatePackCatalogService } from './packs.js';
import { createPrivatePackSalesService, type PrivatePackSalesService } from './packs.sales.js';
import { createPrivatePackCredits, type PrivatePackCredits } from './packs.credits.js';

let configured: PrivatePackSalesService | undefined;
/** Selects the sale service the mounted routes use: the runtime's, with its publishing transitions. */
export function configurePrivatePackSales(service: PrivatePackSalesService | undefined) { configured = service; }

/**
 * Staff routes for private lesson packs. They stay mounted while the gym has private lessons off, so staff can still see
 * the packs and a member's credits, and settle what was sold. Every response is `Cache-Control: no-store`.
 */
export function createPrivatePackRoutes(services: { catalog?: PrivatePackCatalogService; sales?: PrivatePackSalesService;
  credits?: PrivatePackCredits } = {}): readonly RouteRegistration[] {
  const catalog = services.catalog ?? createPrivatePackCatalogService(), credits = services.credits ?? createPrivatePackCredits();
  const fallback = createPrivatePackSalesService(), sales = () => services.sales ?? configured ?? fallback;
  const contracts = c.privatesPacksContracts;
  return [
    billingRoute(contracts.listPrivatePacks, async (ctx, _p, q) => catalog.list(ctx.gym.gymId, q)),
    billingRoute(contracts.getPrivatePack, async (ctx, p) => ({ data: await catalog.get(ctx.gym.gymId, p.packId!) })),
    billingRoute(contracts.createPrivatePack, async (ctx, _p, _q, b) =>
      ({ data: await catalog.create(billingMutation(ctx), c.createPrivatePackRequestSchema.parse(b)) })),
    billingRoute(contracts.updatePrivatePack, async (ctx, p, _q, b) =>
      ({ data: await catalog.update(billingMutation(ctx), p.packId!, c.updatePrivatePackRequestSchema.parse(b)) })),
    billingRoute(contracts.sellPrivatePack, async (ctx, p, _q, b) => ({ data: await sales().sell(billingMutation(ctx), p.packId!, b) })),
    billingRoute(contracts.getPrivateCredits, async (ctx, p, q) => credits.read(ctx.gym.gymId, p.memberId!, q)),
    billingRoute(contracts.removePrivateCredits, async (ctx, p, _q, b) => ({ data: await credits.remove(billingMutation(ctx), p.memberId!, b) })),
  ];
}
export const routes: readonly RouteRegistration[] = createPrivatePackRoutes();
