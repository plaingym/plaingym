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
import { erasedMemberLanguagesCatchup, erasedOverrideReasonsCatchup, erasureCatchup } from '../members/erasure.catchup.js';
import { stripeStateCatchup } from '../settings/stripe-state.catchup.js';
import { gymMarkersCatchup } from './markers.catchup.js';
import { restoresCatchup } from './restore.catchup.js';

/**
 * Every step, in the order they run: Stripe's own state first, then what billing reads, then the rest. Only startup and
 * tests import this module: the code that calls `ensureCaughtUp` takes it from `core/ensure-caught-up.ts`, so the steps may
 * import that code.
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
  erasedMemberLanguagesCatchup,
  erasedOverrideReasonsCatchup,
  gymMarkersCatchup,
  publicRequestsCatchup,
];

/** The app's catch-up, which startup gives to `configureAuditCatchup`. Tests pass their database's scope. */
export function appAuditCatchup(scope: typeof forGym = forGym) { return createAuditCatchup({ steps: auditCatchupSteps, scope }); }
