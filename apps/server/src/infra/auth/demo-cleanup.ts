// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNotNull, like, notExists, or, type SQL } from 'drizzle-orm';
import { authUser, authVerification, databaseCode, type Transaction } from '@plaingym/db';
import { idSchema } from '@plaingym/shared/contracts';

const seededRoles = ['owner', 'coach', 'student'] as const;
export type SeededRole = typeof seededRoles[number];
const seededAddress = /^(owner|coach|student)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})@example\.invalid$/;
const orphanSweepLimit = 50;

/**
 * Whether `email` has the form of another sandbox's one-click login (`owner|coach|student.<gym ID>@example.invalid` with an ID
 * other than `gymId`). A demo install refuses such an address wherever a visitor names a login's address, so no gym holds a
 * role or household login on another sandbox's seeded login. Reads nothing: the address alone decides.
 */
export function isOtherSandboxLogin(gymId: string, email: string): boolean {
  const match = seededAddress.exec(email.trim().toLowerCase());
  return match !== null && match[2] !== gymId.toLowerCase();
}

async function tryDeleteSeededUser(tx: Transaction, where: SQL): Promise<'deleted' | 'kept'> {
  try {
    const removed = await tx.transaction(async (savepoint) => {
      // Locked first, so an invitation another gym writes meanwhile either commits before the check below or waits for the delete.
      const [user] = await savepoint.select({ id: authUser.id }).from(authUser).where(where).for('update');
      if (!user) return true;
      // A new statement, so it sees what committed while the lock waited. This gym's own invitation rows are already gone.
      const deleted = await savepoint.delete(authUser).where(and(eq(authUser.id, user.id),
        notExists(savepoint.select({ id: authVerification.id }).from(authVerification)
          .where(and(eq(authVerification.userId, authUser.id), isNotNull(authVerification.gymId)))))).returning({ id: authUser.id });
      return deleted.length === 1;
    });
    return removed ? 'deleted' : 'kept';
  } catch (error) {
    // Another gym's staff role or household login references the login, or a concurrent deletion deadlocked: roll back only this delete.
    const code = databaseCode(error);
    if (code !== '23503' && code !== '40P01') throw error;
    return 'kept';
  }
}

/**
 * Deletes the sandbox's seeded logins, each in its own savepoint after the gym's own rows are gone, and answers the roles of
 * those it kept. When `liveGyms` is given, also sweeps up to 50 unreferenced seeded-form logins whose gym ID is no longer in
 * `liveGyms`. A login that another gym still references (or that hits a deadlock) stays, so deleting the sandbox never fails
 * or takes another gym's rows because of it. Ordinary identities are never touched.
 */
export async function deleteDemoIdentities(tx: Transaction, gymId: string, liveGyms?: ReadonlySet<string>): Promise<SeededRole[]> {
  idSchema.parse(gymId);
  const targetId = gymId.toLowerCase();
  const kept: SeededRole[] = [];
  for (const role of seededRoles) {
    const email = `${role}.${targetId}@example.invalid`;
    if (await tryDeleteSeededUser(tx, eq(authUser.email, email)) === 'kept') kept.push(role);
  }
  if (liveGyms) {
    const candidates = await tx.select({ id: authUser.id, email: authUser.email }).from(authUser).where(and(
      or(like(authUser.email, 'owner.%@example.invalid'), like(authUser.email, 'coach.%@example.invalid'),
        like(authUser.email, 'student.%@example.invalid')),
      notExists(tx.select({ id: authVerification.id }).from(authVerification)
        .where(and(eq(authVerification.userId, authUser.id), isNotNull(authVerification.gymId))))))
      // A fixed order, so two deletions sweeping at once lock the same logins in the same order.
      .orderBy(authUser.id);
    const orphans = candidates.filter((row) => {
      const match = seededAddress.exec(row.email);
      return match !== null && match[2] !== targetId && !liveGyms.has(match[2]!);
    }).slice(0, orphanSweepLimit);
    for (const orphan of orphans) await tryDeleteSeededUser(tx, eq(authUser.id, orphan.id));
  }
  return kept;
}
