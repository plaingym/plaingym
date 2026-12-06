// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../core/audit-catchup.js';

/** Member erasure's Stripe cleanup. Reads no audit rows yet. */
export const erasureCatchup: AuditCatchupStep = { key: 'erasure', actions: [], async apply() {} };
