// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, isNull, notExists } from 'drizzle-orm';
import { members, publicRequests } from '@plaingym/db';
import type { AuditCatchupStep } from '../../core/audit-catchup.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * The public pages' request records (`public_requests`) that a release left only in its intake audit rows, so a repeated
 * request finds the member its first submission made. Only a member that exists, isn't erased and has no record gets
 * one, under the audit row's own ID and time.
 */
export const publicRequestsCatchup: AuditCatchupStep = {
  key: 'public_requests',
  actions: ['public.trial.received', 'public.drop_in.admitted', 'public.privates.received'],
  async apply(tx, gymId, rows) {
    // An intake makes its member, so a member has one such row; should it have more, the latest one counts.
    const intakes = new Map<string, typeof publicRequests.$inferInsert>();
    for (const row of [...rows].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())) {
      const requestId = (row.after as { requestId?: unknown } | null)?.requestId;
      if (row.targetType === 'member' && typeof requestId === 'string' && uuid.test(requestId))
        intakes.set(row.targetId, { id: row.id, gymId, createdAt: row.occurredAt, action: row.action, requestId, memberId: row.targetId });
    }
    if (!intakes.size) return;
    // An erasure locks its member before it deletes the record, so it either comes after this insert or is seen here.
    const live = await tx.select({ id: members.id }).from(members).where(and(eq(members.gymId, gymId), inArray(members.id, [...intakes.keys()]),
      isNull(members.anonymizedAt), notExists(tx.select({ id: publicRequests.id }).from(publicRequests)
        .where(and(eq(publicRequests.gymId, gymId), eq(publicRequests.memberId, members.id))))))
      .orderBy(asc(members.id)).for('share');
    if (live.length) await tx.insert(publicRequests).values(live.map(member => intakes.get(member.id)!)).onConflictDoNothing();
  },
};
