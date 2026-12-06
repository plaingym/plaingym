// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../core/audit-catchup.js';

/** The Checkout sessions and card setups each payment link started. Reads no audit rows yet. */
export const signedLinkSessionsCatchup: AuditCatchupStep = { key: 'signed_link_sessions', actions: [], async apply() {} };
