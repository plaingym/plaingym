// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../../core/audit-catchup.js';

/** Invoices' retry schedules and stops, and payment attempts' reservations. Reads no audit rows yet. */
export const dunningCatchup: AuditCatchupStep = { key: 'dunning', actions: [], async apply() {} };
