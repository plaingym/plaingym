// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../core/audit-catchup.js';

/** The Stripe customers households were linked to, and the cards imported from Stripe. Reads no audit rows yet. */
export const stripeCustomerLinksCatchup: AuditCatchupStep = { key: 'stripe_customer_links', actions: [], async apply() {} };
/** Each household's Stripe customer creation. Reads no audit rows yet. */
export const stripeCustomerCreationsCatchup: AuditCatchupStep = { key: 'stripe_customer_creations', actions: [], async apply() {} };
