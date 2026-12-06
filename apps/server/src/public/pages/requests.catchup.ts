// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../core/audit-catchup.js';

/** The public pages' request records. Reads no audit rows yet. */
export const publicRequestsCatchup: AuditCatchupStep = { key: 'public_requests', actions: [], async apply() {} };
