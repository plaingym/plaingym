// SPDX-License-Identifier: AGPL-3.0-only
import { runAuditCatchup } from '../../core/ensure-caught-up.js';
import type { JobRegistration } from '../../core/registry.js';

/** In the batch lane: a first run reads the gym's whole audit history. */
export function createAuditCatchupJobs(run: (gymId: string) => Promise<void> = runAuditCatchup): readonly JobRegistration[] {
  return [{ id: 'health.audit_catchup', cron: '*/15 * * * *', lane: 'batch', handler: (_payload, context) => run(context.gymId) }];
}
export const jobs = createAuditCatchupJobs();
