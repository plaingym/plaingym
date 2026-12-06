// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../../core/audit-catchup.js';

/** Refunds' provenance and once-only markers, and payments' acceptance. Reads no audit rows yet. */
export const refundsCatchup: AuditCatchupStep = { key: 'refunds', actions: [], async apply() {} };
