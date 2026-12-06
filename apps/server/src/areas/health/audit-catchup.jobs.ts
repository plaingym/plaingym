// SPDX-License-Identifier: AGPL-3.0-only
import type { JobRegistration } from '../../core/registry.js';
import { appAuditCatchup } from './audit-catchup.steps.js';

/** In the batch lane: a first run reads the gym's whole audit history. */
export function createAuditCatchupJobs(run: (gymId: string) => Promise<void> = gymId => appAuditCatchup().run(gymId)): readonly JobRegistration[] {
  return [{ id: 'health.audit_catchup', cron: '*/15 * * * *', lane: 'batch', handler: (_payload, context) => run(context.gymId) }];
}
export const jobs = createAuditCatchupJobs();
