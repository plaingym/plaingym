// SPDX-License-Identifier: AGPL-3.0-only
import { privatesPortalPacksContracts as contracts } from '@plaingym/shared/contracts';
import type { RouteRegistration } from '../../core/registry.js';
import { rateLimit } from '../../core/rate-limit.js';
import type { checkoutReceipts } from '../../public/links/receipt.js';
import { portalRoute as route, portalIdentity } from '../portal/auth.permissions.js';
import { createConfiguredPortalBilling, setPortalCheckoutReturn } from '../portal/billing.routes.js';
import { ok } from '../portal/household.js';
import { createPrivatePackSalesService, type PrivatePackSalesService } from './packs.sales.js';
import { createPortalPrivatePacksService, type PortalPrivatePacksService } from './portal-packs.js';

let configured: PrivatePackSalesService | undefined;
/** Selects the sale service the portal's buy uses: the runtime's, with its publishing transitions. */
export function configurePortalPrivatePackSales(service: PrivatePackSalesService | undefined) { configured = service; }

/** Only while the gym has private lessons on; otherwise each answers 404. */
const gated = (registration: RouteRegistration): RouteRegistration => Object.assign(registration, { moduleId: 'privates' });

/**
 * The portal's private lesson pack routes. A buy answers the Checkout's URL and sets the same return cookie as the portal
 * billing page's Checkout, so Stripe's return comes back to the portal; cancelling Checkout returns to the packs page.
 * Every answer is `Cache-Control: no-store`.
 */
export function createPortalPrivatePackRoutes(service?: PortalPrivatePacksService, receipts?: () => ReturnType<typeof checkoutReceipts>) {
  const fallback = createPrivatePackSalesService(), billing = createConfiguredPortalBilling();
  const packs = service ?? createPortalPrivatePacksService({ sales: () => configured ?? fallback, billing: () => billing });
  const { listPortalPrivatePacks: list, buyPortalPrivatePack: buy } = contracts;
  return [
    gated(route({ ...list, request: { query: list.query }, responses: ok('Private lesson packs and the member\'s private credits', list.response) }, async c => {
      const context = c.get('context');
      c.header('Cache-Control', 'no-store');
      return c.json({ data: await packs.list(portalIdentity(context), c.req.valid('query'), context.gym.timezone) }, 200);
    })),
    gated(route({ ...buy, middleware: rateLimit({ limit: 10 }), request: { params: buy.params, body: { required: true, content: { 'application/json': { schema: buy.body } } } },
      responses: ok('Checkout for the pack\'s invoice', buy.response) }, async c => {
      const context = c.get('context');
      const { started, invoiceId } = await packs.buy(portalIdentity(context), c.req.valid('param').packId, c.req.valid('json'), context.gym.timezone);
      setPortalCheckoutReturn(c, started, receipts);
      c.header('Cache-Control', 'no-store');
      return c.json({ data: { checkoutUrl: started.session.url, expiresAt: started.expiresAt, invoiceId } }, 200);
    })),
  ];
}
export const routes: readonly RouteRegistration[] = createPortalPrivatePackRoutes();
