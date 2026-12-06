// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../../core/audit-catchup.js';

/** Invoices' processing, late and review payment intents. Reads no audit rows yet. */
export const paymentIntentsCatchup: AuditCatchupStep = { key: 'payment_intents', actions: [], async apply() {} };
