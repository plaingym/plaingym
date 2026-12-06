// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../../core/audit-catchup.js';

/** Billing's follow-up work and its recovery. Reads no audit rows yet. */
export const transitionEffectsCatchup: AuditCatchupStep = { key: 'transition_effects', actions: [], async apply() {} };
