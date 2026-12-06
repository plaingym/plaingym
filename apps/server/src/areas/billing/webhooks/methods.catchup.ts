// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../../core/audit-catchup.js';

/** Unsaved bank methods' revocations, skips and collections. Reads no audit rows yet. */
export const unsavedMethodsCatchup: AuditCatchupStep = { key: 'unsaved_payment_methods', actions: [], async apply() {} };
