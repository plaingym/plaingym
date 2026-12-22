// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq } from 'drizzle-orm';
import { auditActor, forGym, forSystem, gyms, setGymMarkerLatest, writeAudit, revisionGuard, assertRevised, RevisionConflictError } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { deleteDemoIdentities } from '../../infra/auth/demo-cleanup.js';
import { queueOrphanedLogins, unfinishedLoginCleanups } from '../../infra/auth/erased-login-cleanup.js';
import { removeGymInvitees } from '../../infra/auth/portal-invitations.js';
import { earliestLiveGymJobLease, PostgresJobs, unfinishedGymJobs, waitForGymJobs } from '../../infra/jobs/postgres.js';
import { removeErasedLoginsJob } from '../members/members.js';
import { sandboxSettings } from '../../demo/config.js';
import { forgetGym } from '../../core/audit-catchup.js';
import { logInfo } from '../../core/log.js';

export function createGymDeleteService(options: {
  clock: Clock; removeUploads(gymId: string): Promise<void>; scope?: typeof forGym; system?: typeof forSystem;
}) {
  const scope = options.scope ?? forGym, system = options.system ?? forSystem;
  return {
  /**
   * Deletes the gym at `revision`: marks it `deleting` (with a `gym.deletion_started` audit row and gym marker), waits for its jobs,
   * removes its uploads, then deletes its rows. `removal.actor: 'operator'` records the install's operator as the actor
   * instead of `actorUserId` or the system, and `removal.retry` takes a gym already `deleting` at `revision` on from the
   * drain, without marking or auditing it again; without it, every call marks the gym afresh.
   */
  async remove(gymId: string, revision: number, actorUserId?: string,
    removal?: { drain?: boolean; actor?: 'operator'; retry?: boolean }): Promise<'removed' | 'deferred'> {
    assertNoTransaction('gym.delete');
    // Marking the gym `deleting` closes tenant resolution and its jobs before any external storage work. A failed or
    // deferred cleanup leaves a `deleting`, retryable gym; never an active gym missing files.
    const deletingRevision = await scope(gymId, async (tx) => {
      const [gym] = await tx.select().from(gyms).where(eq(gyms.id, gymId)).for('update');
      if (!gym) throw new AppError('not_found', 'Gym not found');
      if (gym.revision !== revision) throw new RevisionConflictError();
      const sandbox = sandboxSettings(gym.settings) !== null ||
        /^demo-reservation\.[0-9a-f-]{36}@example[.]invalid$/.test(String((gym.settings as { bootstrapOwnerEmail?: string }).bootstrapOwnerEmail ?? ''));
      if (removal?.retry && gym.status === 'deleting') return { revision: gym.revision, sandbox };
      // One time for the mark, its audit row and its marker.
      const guard = revisionGuard(gyms.revision, revision), now = options.clock.now();
      const updated = assertRevised(await tx.update(gyms).set({ status: 'deleting', revision: guard.next, updatedAt: now })
        .where(and(eq(gyms.id, gymId), guard.matches)).returning({ revision: gyms.revision }));
      const actor = removal?.actor === 'operator' ? auditActor({ kind: 'operator' })
        : auditActor(actorUserId ? { kind: 'user', userId: actorUserId } : { kind: 'system' });
      await writeAudit(tx, { gymId, ...actor, action: 'gym.deletion_started', targetType: 'gym', targetId: gymId, occurredAt: now });
      // The operator's resume refuses a gym whose latest deletion start is at or after its latest suspend.
      await setGymMarkerLatest(tx, { gymId, key: 'gym.deletion_started', subjectId: gymId, at: now });
      return { revision: updated.revision, sandbox };
    });
    if (removal?.drain === false) {
      // The `deleting` mark already stops new claims from running. If a job still holds a lease, leave the
      // `deleting` gym for the next cleanup run instead of holding the install-job lane in a drain.
      if (await earliestLiveGymJobLease(gymId, options.clock.now(), scope)) return 'deferred';
    } else await waitForGymJobs(gymId, { clock: options.clock, scope });
    await options.removeUploads(gymId);
    const keptLogins = await system(async (tx) => {
      // The gym's erasures may still have logins to remove, and the cascade takes their jobs: the install's own job takes them
      // over. Read before the invitations go, since those name some of the logins.
      const unfinished = await unfinishedGymJobs(tx, gymId, removeErasedLoginsJob), known = new Set(unfinished.map(job => job.id));
      const cleanups = await unfinishedLoginCleanups(tx, gymId, unfinished.map(job => job.payload));
      // Before the gym row, whose cascade would take its invitation rows without removing the identities they provisioned.
      await removeGymInvitees(tx, gymId);
      // An erasure still under way commits its job before this lock or can't commit it at all, so none is missed.
      await tx.select({ id: gyms.id }).from(gyms).where(eq(gyms.id, gymId)).for('update');
      const since = (await unfinishedGymJobs(tx, gymId, removeErasedLoginsJob)).filter(job => !known.has(job.id));
      cleanups.push(...await unfinishedLoginCleanups(tx, gymId, since.map(job => job.payload)));
      await queueOrphanedLogins(new PostgresJobs({ clock: options.clock }), tx, cleanups);
      const removed = await tx.delete(gyms).where(and(eq(gyms.id, gymId), eq(gyms.revision, deletingRevision.revision), eq(gyms.status, 'deleting'))).returning({ id: gyms.id });
      if (removed.length !== 1) throw new RevisionConflictError();
      if (!deletingRevision.sandbox) return null;
      const liveGyms = new Set((await tx.select({ id: gyms.id }).from(gyms)).map((row) => row.id.toLowerCase()));
      // After the gym's rows, each seeded login in its own savepoint: one another gym still references stays, and the gym still goes.
      return deleteDemoIdentities(tx, gymId, liveGyms);
    });
    forgetGym(gymId);
    if (keptLogins) logInfo('demo.sandbox_deleted', { gymId, keptLogins: keptLogins.join(',') });
    return 'removed';
  } };
}
export type GymDeleteService = ReturnType<typeof createGymDeleteService>;
