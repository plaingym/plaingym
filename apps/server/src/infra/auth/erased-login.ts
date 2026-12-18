// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, notLike } from 'drizzle-orm';
import { authUser, authVerification, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';

/** `.invalid` is reserved, so nobody can own or receive mail at an erased login's address. */
const domain = '@erased-login.invalid';
/** What replaces an erased login's email and name when history still references its row. */
export const erasedLogin = (userId: string) => ({ name: 'Erased login', email: userId.toLowerCase() + domain, emailVerified: false, image: null });
export const isErasedAddress = (email: string) => email.endsWith(domain);
/** A login that still is someone's. An erased one counts as gone everywhere a login is linked or invited. */
export const keptLogin = notLike(authUser.email, '%' + domain);
/**
 * The `auth_verification` identifier of the rows a cleanup keeps while it looks for other uses of a login without a lock
 * (`erased-login-cleanup.ts`). A use that begins meanwhile deletes them, which tells the cleanup to look again.
 */
export const loginCheckIdentifier = (userId: string) => `login-check:${userId.toLowerCase()}`;

/**
 * Throws when the login was deleted or erased (`erased-login-cleanup.ts`) after the caller looked it up by address. Runs in
 * the transaction that links or invites the login, which must have system context, after any verification rows are locked
 * and before the link is written: a link to a deleted login fails on its foreign key instead, which the caller would have
 * to map. The lock keeps a cleanup out until the link commits, and a cleanup already looking for other uses finds its
 * check gone.
 */
export async function assertLoginKept(tx: Transaction, userId: string): Promise<void> {
  const [user] = await tx.select({ id: authUser.id }).from(authUser).where(and(eq(authUser.id, userId), keptLogin)).for('key share');
  if (!user) throw new AppError('conflict', 'Account changed, try again');
  await tx.delete(authVerification).where(eq(authVerification.identifier, loginCheckIdentifier(userId)));
}
