// SPDX-License-Identifier: AGPL-3.0-only
import * as c from '@plaingym/shared/contracts';
import { billingMutation, billingRoute } from '../catalog.routes.js';
import { createCreditLedgerService, type CreditLedgerService } from './ledger.service.js';

let configured: CreditLedgerService | undefined;
/** The runtime's ledger service, whose credit adjustments queue the notices of the waitlist places they fill. */
export function configureCreditLedger(service: CreditLedgerService | undefined) { configured = service; }
export function createCreditLedgerRoutes(service?: CreditLedgerService) {
  const fallback = createCreditLedgerService(), read = () => service ?? configured ?? fallback;
  return [
    billingRoute(c.billingContracts.adjustClassCredits, (ctx, _p, _q, body) => read().adjust(billingMutation(ctx), body)),
    billingRoute(c.billingContracts.getClassCreditLedger, (ctx, p, query) => read().read(ctx.gym.gymId, p.memberId!, query)),
  ];
}
