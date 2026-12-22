// SPDX-License-Identifier: AGPL-3.0-only
import { gymRestores } from '@plaingym/db';
import type { AuditCatchupStep } from '../../core/audit-catchup.js';

/**
 * A restore an earlier release ran writes only its `restore.completed` audit row. Each one without a record gets it, with
 * the audit row's ID and time, as the migration that first copied them did. A restore the running release recorded
 * already has the record, under the same ID or, after `gyms restored`, another one with the same `restore_audit_id`, which
 * is unique in a gym: there is one record for each restore. Which restore is the latest stays decided by the records'
 * `completed_at`, then ID.
 */
export const restoresCatchup: AuditCatchupStep = {
  key: 'restores',
  actions: ['restore.completed'],
  async apply(tx, gymId, rows) {
    await tx.insert(gymRestores).values(rows.map(row => ({ id: row.id, gymId, restoreAuditId: row.id, createdAt: row.occurredAt,
      completedAt: row.occurredAt }))).onConflictDoNothing();
  },
};
