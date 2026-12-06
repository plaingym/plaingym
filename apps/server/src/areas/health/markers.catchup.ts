// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditCatchupStep } from '../../core/audit-catchup.js';

/** The gym's once-only markers (`gym_markers`). Reads no audit rows yet. */
export const gymMarkersCatchup: AuditCatchupStep = { key: 'gym_markers', actions: [], async apply() {} };
