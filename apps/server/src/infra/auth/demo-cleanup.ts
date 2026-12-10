// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNotNull, notExists } from 'drizzle-orm';
import { authUser, authVerification, databaseCode, type Transaction } from '@plaingym/db';
import { idSchema } from '@plaingym/shared/contracts';

const seededRoles = ['owner', 'coach', 'student'] as const;
export type SeededRole = typeof seededRoles[number];
const seededAddress = /^(owner|coach|student)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})@example\.invalid$/;

/**
 * Whether `email` has the form of another sandbox's one-click login (`owner|coach|student.<gym ID>@example.invalid` with an ID
 * other than `gymId`). A demo install refuses such an address wherever a visitor names a login's address, so no gym holds a
 * role or household login on another sandbox's seeded login. Reads nothing: the address alone decides.
 */
export function isOtherSandboxLogin(gymId: string, email: string): boolean {
  const match = seededAddress.exec(email.trim().toLowerCase());
  return match !== null && match[2] !== gymId.toLowerCase();
}

/**
 * Deletes the sandbox's seeded logins, each in its own savepoint after the gym's own rows are gone, and answers the roles of
 * those it kept. A login that another gym still references (a staff role or household login, which refuse the delete, or a
 * portal invitation, whose rows would go with it) stays, so deleting the sandbox never fails or takes another gym's rows
 * because of it. Ordinary identities are never touched.
 */
export async function deleteDemoIdentities(tx: Transaction, gymId: string): Promise<SeededRole[]> {
  idSchema.parse(gymId);
  const kept: SeededRole[] = [];
  for (const role of seededRoles) {
    const email = `${role}.${gymId.toLowerCase()}@example.invalid`;
    try {
      const removed = await tx.transaction(async (savepoint) => {
        // Locked first, so an invitation another gym writes meanwhile either commits before the check below or waits for the delete.
        const [user] = await savepoint.select({ id: authUser.id }).from(authUser).where(eq(authUser.email, email)).for('update');
        if (!user) return true;
        // A new statement, so it sees what committed while the lock waited. This gym's own invitation rows are already gone.
        const deleted = await savepoint.delete(authUser).where(and(eq(authUser.id, user.id),
          notExists(savepoint.select({ id: authVerification.id }).from(authVerification)
            .where(and(eq(authVerification.userId, authUser.id), isNotNull(authVerification.gymId)))))).returning({ id: authUser.id });
        return deleted.length === 1;
      });
      if (!removed) kept.push(role);
    } catch (error) {
      // Another gym's staff role or household login references the login: the savepoint rolls back only this delete.
      if (databaseCode(error) !== '23503') throw error;
      kept.push(role);
    }
  }
  return kept;
}
