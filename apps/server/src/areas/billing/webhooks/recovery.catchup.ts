// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../../core/audit-catchup.js';

/** Webhook dispatch recovery: each stored event's resets and exhaustion. Reads no audit rows yet. */
export const webhookRecoveryCatchup: AuditCatchupStep = { key: 'webhook_recovery', actions: [], async apply() {} };
