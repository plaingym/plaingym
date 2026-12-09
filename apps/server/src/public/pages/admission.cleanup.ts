// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray } from 'drizzle-orm';
import { auditEvents, forGym, members, writeAudit, type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { logInfo } from '../../core/log.js';
import type { Uploads } from '../../infra/storage/index.js';

type Admission = typeof auditEvents.$inferSelect;
/** What another transaction holds: the admission isn't retained, and the next run tries again. */
type AdmissionBusy = 'link_busy' | 'member_busy' | 'invoice_busy';
/**
 * Caller holds the household lock, so no member can be added meanwhile. Locks the household's members by ID without
 * waiting, or returns null when another transaction holds one: a new waiver link locks the member first and then the
 * household, so waiting here could deadlock with it.
 */
export async function lockAdmittedMembers(tx: Transaction, householdId: string) {
  const own = eq(members.householdId, householdId);
  const people = await tx.select().from(members).where(own).orderBy(asc(members.id)).for('update', { skipLocked: true });
  return people.length === (await tx.select({ id: members.id }).from(members).where(own)).length ? people : null;
}
/** Shared durable claim, storage deletion and completion markers. Eligibility and row deletion stay with each intake. */
export function createAdmissionCleanup<State>(options: {
  scope: typeof forGym; clock: Clock; uploadsFor(gymId: string): Promise<Uploads>;
  prefix: 'public.join' | 'public.drop_in'; targetType: 'household' | 'member'; excluded: readonly string[];
  lock(tx: Transaction, targetId: string): Promise<State>;
  memberIds(admission: Admission): string[];
  ready?(admission: Admission): boolean;
  /** Removes the admission's rows, or answers false to keep them for good. Answers busy only before it writes anything. */
  claim(tx: Transaction, gymId: string, targetId: string, state: State, admission: Admission): Promise<boolean | AdmissionBusy>;
}) {
  const { scope, clock, prefix } = options;
  const admitted = `${prefix}.admitted`, started = `${prefix}.cleanup.started`, cleaned = `${prefix}.cleaned`, retained = `${prefix}.retained`;
  const audit = (tx: Transaction, gymId: string, targetId: string, action: string) => writeAudit(tx,
    { gymId, actorKind: 'system', action, targetType: options.targetType, targetId, occurredAt: clock.now() });
  /**
   * Resolve storage at the first candidate, once for an entire cleanup run unless a resolution fails:
   * a failure isn't kept, so the next candidate resolves storage again.
   */
  function uploadsForRun(gymId: string) {
    let uploads: Promise<Uploads> | undefined;
    return () => uploads ??= options.uploadsFor(gymId).catch((error: unknown) => { uploads = undefined; throw error; });
  }
  async function remove(gymId: string, targetId: string, uploads = uploadsForRun(gymId)) {
    const storage = await uploads();
    const ids = await scope(gymId, async tx => {
      // Acquire the same household/member locks as staff edits before reading append-only claim markers.
      const state = await options.lock(tx, targetId);
      const records = await tx.select().from(auditEvents).where(and(eq(auditEvents.targetId, targetId),
        inArray(auditEvents.action, [admitted, started, ...options.excluded])));
      const admission = records.find(row => row.action === admitted);
      if (!admission || options.ready && !options.ready(admission) || records.some(row => options.excluded.includes(row.action))) return null;
      const memberIds = options.memberIds(admission);
      // A committed claim has already removed the eligible rows. Repeat only idempotent storage work.
      if (records.some(row => row.action === started)) return memberIds;
      const claimed = await options.claim(tx, gymId, targetId, state, admission);
      if (typeof claimed === 'string') {
        logInfo(`${prefix}.${claimed}`, { gymId, ...(options.targetType === 'member' ? { memberId: targetId } : { householdId: targetId }) });
        return null;
      }
      if (!claimed) {
        await audit(tx, gymId, targetId, retained);
        return null;
      }
      await audit(tx, gymId, targetId, started);
      return memberIds;
    });
    if (!ids) return false;
    // Never do storage I/O while holding the claim transaction's locks.
    for (const id of ids) for (const image of await storage.list(`${gymId}/waivers/${id}/signatures/`)) await storage.markDeleted(image.key);
    await scope(gymId, async tx => {
      await options.lock(tx, targetId);
      const done = await tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.targetId, targetId), eq(auditEvents.action, cleaned))).limit(1);
      if (!done.length) await audit(tx, gymId, targetId, cleaned);
    });
    return true;
  }
  return { remove, uploadsForRun };
}
