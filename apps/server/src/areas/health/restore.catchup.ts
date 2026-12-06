// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../core/audit-catchup.js';

/** The gym's restore records. Reads no audit rows yet. */
export const restoresCatchup: AuditCatchupStep = { key: 'restores', actions: [], async apply() {} };
