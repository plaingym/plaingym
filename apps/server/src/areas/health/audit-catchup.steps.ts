// SPDX-License-Identifier: AGPL-3.0-only
import { forGym } from '@plaingym/db';
import { createAuditCatchup, type AuditCatchupStep } from '../../core/audit-catchup.js';
import { publicRequestsCatchup } from '../../public/pages/requests.catchup.js';
import { stripeCustomerCreationsCatchup, stripeCustomerLinksCatchup } from '../billing/customers.catchup.js';
import { dunningCatchup } from '../billing/runner/dunning.catchup.js';
import { signedLinkSessionsCatchup } from '../billing/signed-link-sessions.catchup.js';
import { transitionEffectsCatchup } from '../billing/transitions/effects.catchup.js';
import { paymentIntentsCatchup } from '../billing/transitions/intents.catchup.js';
import { refundsCatchup } from '../billing/transitions/refunds.catchup.js';
import { unsavedMethodsCatchup } from '../billing/webhooks/methods.catchup.js';
import { webhookRecoveryCatchup } from '../billing/webhooks/recovery.catchup.js';
import { erasureCatchup } from '../members/erasure.catchup.js';
import { stripeStateCatchup } from '../settings/stripe-state.catchup.js';
import { gymMarkersCatchup } from './markers.catchup.js';
import { restoresCatchup } from './restore.catchup.js';

/**
 * Every step, in the order they run: Stripe's own state first, then what billing reads, then the rest. A function, so
 * a step may import a module whose jobs call `ensureCaughtUp`. Such an import can form a cycle, so a step reads what it
 * imports only when called: `actions` that name an imported constant are a getter.
 */
export const auditCatchupSteps = (): readonly AuditCatchupStep[] => [
  stripeStateCatchup,
  stripeCustomerLinksCatchup,
  stripeCustomerCreationsCatchup,
  unsavedMethodsCatchup,
  signedLinkSessionsCatchup,
  webhookRecoveryCatchup,
  dunningCatchup,
  restoresCatchup,
  paymentIntentsCatchup,
  refundsCatchup,
  transitionEffectsCatchup,
  erasureCatchup,
  gymMarkersCatchup,
  publicRequestsCatchup,
];

/** The app's catch-up. Tests pass their database's scope. */
export function appAuditCatchup(scope: typeof forGym = forGym) { return createAuditCatchup({ steps: auditCatchupSteps, scope }); }
/**
 * Called before work that reads state an earlier release may have left only in the audit rows, outside any transaction.
 * Returns the keys of the steps that failed; most callers go on whatever it returns.
 */
export async function ensureCaughtUp(gymId: string, scope?: typeof forGym): Promise<readonly string[]> { return appAuditCatchup(scope).ensureCaughtUp(gymId); }
