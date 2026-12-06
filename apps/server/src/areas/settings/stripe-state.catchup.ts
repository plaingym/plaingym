// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../core/audit-catchup.js';

/** The gym's saved Stripe mode, its switches and its dispute records. Reads no audit rows yet. */
export const stripeStateCatchup: AuditCatchupStep = { key: 'stripe_state', actions: [], async apply() {} };
