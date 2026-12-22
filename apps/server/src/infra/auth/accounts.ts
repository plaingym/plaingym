// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, ne } from 'drizzle-orm';
import { auditActor, authUser, authSession, authAccount, staffProfiles, staffRoles, writeAudit, uuidv7, type Transaction } from '@plaingym/db';
import { systemDatabase, scopedDatabase } from '@plaingym/db/client';
import { AppError, type Clock, type StaffRole } from '@plaingym/shared';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { passwordAdapter } from './password.js';
import { releaseAccountAttempt, reserveAccountAttempt, signInLimits } from './account-limit.js';
import type { AuthConfig } from './config.js';
import { isOtherSandboxLogin } from './demo-cleanup.js';
import { isErasedAddress } from './erased-login.js';
import type { PasswordNoticeQueue } from './password-notices.js';
import { withJobTransaction } from '../jobs/index.js';

export interface PasswordReset {
  readonly gymId: string;
  readonly userId: string;
  readonly newPassword: string;
  readonly actorUserId?: string;
  readonly clock: Clock;
  /** Runs inside the same transaction as the password, revocations and audit. */
  authorize(tx: Transaction): Promise<void>;
}
export interface OwnPasswordChange {
  readonly gymId: string;
  readonly userId: string;
  readonly currentPassword: string;
  readonly newPassword: string;
  /** The session that asked; it stays signed in. */
  readonly keepSessionId: string | null;
  readonly clock: Clock;
}
/** The one refusal for an existing address whose password doesn't prove it: wrong, missing, or a protected account. */
export const existingAccountRefusal = () => new AppError('conflict', 'Account already exists with different credentials');
/** Whether this login has a password. */
export async function hasCredential(tx: Transaction, userId: string): Promise<boolean> {
  const [credential] = await tx.select({ id: authAccount.id }).from(authAccount)
    .where(and(eq(authAccount.userId, userId), eq(authAccount.providerId, 'credential'))).limit(1);
  return Boolean(credential);
}
/**
 * Outside password mode nobody proved a login's password, so a staff role never keeps one: removes the login's password
 * and ends its sessions in the gym, in the caller's transaction. Returns whether there was a password to remove. A
 * `null` actor is the system (a scheduled cleanup), audited without an actor user.
 */
export async function removeUnprovenPassword(tx: Transaction, input: { gymId: string; userId: string; actorUserId: string | null; clock: Clock }): Promise<boolean> {
  const removed = await tx.delete(authAccount).where(and(eq(authAccount.userId, input.userId), eq(authAccount.providerId, 'credential')))
    .returning({ id: authAccount.id });
  if (removed.length === 0) return false;
  await tx.delete(authSession).where(and(eq(authSession.gymId, input.gymId), eq(authSession.userId, input.userId)));
  const actor = input.actorUserId === null ? { actorKind: 'system' } as const : { actorKind: 'user', actorUserId: input.actorUserId } as const;
  await writeAudit(tx, { gymId: input.gymId, ...actor,
    action: 'auth.password_removed', targetType: 'user', targetId: input.userId, occurredAt: input.clock.now() });
  return true;
}
/**
 * Rows one provisioning transaction wrote are stamped moments apart. A longer gap means the later row came from another
 * action. Nobody is known to accept an invitation this soon after it was made; one who did would lose the password, not
 * keep one that isn't theirs.
 */
const madeTogetherMs = 10_000;
const madeTogether = (a: Date, b: Date) => Math.abs(a.getTime() - b.getTime()) <= madeTogetherMs;
/**
 * Decides what a login whose address was never verified keeps when a login link to that address is opened. Runs before
 * Better Auth's own verify, which deletes every password, linked account and session of an unverified login, and reads
 * only what every release has stored, so logins made by an older one are judged alike.
 *
 * The password stays, and the address counts as verified, when the gym stood behind it:
 * - the login was made as this gym's owner (by setup or the CLI): its owner role was made with the login itself;
 * - the password was added after the login was made, which only accepting an invitation or a reset by the gym does.
 *
 * A password made with the login by anyone else (the join flow's portal claim) may have been set by someone who typed
 * another person's address. It is removed with an audit row, and so is all that Better Auth's verify would remove:
 * whatever else was linked, and the login's sessions in every gym.
 *
 * Either way the login becomes verified in this same transaction, so no request ever finds one whose password is gone
 * but whose sessions aren't, and Better Auth's verify, which runs after, ends no session that another link just made.
 * Needs the gym scope on the authentication connection, which also sees other gyms' sessions. Returns `removed` when it
 * removed a password, `kept` when the login keeps one that someone may have set for an address that isn't theirs (staff
 * printed or sent an invitation, or set it, and nobody proved the address until now), so the address's owner is told,
 * and `unchanged` otherwise. A login with an owner role in this gym is never `kept`: its password was set by the person
 * who installed or recovered the gym, who isn't told about their own password.
 */
export async function settleUnverifiedLogin(tx: Transaction, input: { gymId: string; userId: string; clock: Clock }): Promise<'removed' | 'kept' | 'unchanged'> {
  // Two links opened at once take turns: the second finds a verified login and leaves it alone.
  const [user] = await tx.select({ email: authUser.email, verified: authUser.emailVerified, createdAt: authUser.createdAt }).from(authUser)
    .where(eq(authUser.id, input.userId)).for('update');
  // A cleanup that erased the login since the link was read (`erased-login-cleanup.ts`) leaves nothing to verify.
  if (!user || user.verified || isErasedAddress(user.email)) return 'unchanged';
  const linked = await tx.select({ providerId: authAccount.providerId, createdAt: authAccount.createdAt }).from(authAccount)
    .where(eq(authAccount.userId, input.userId));
  const credential = linked.find((account) => account.providerId === 'credential');
  const [owner] = await tx.select({ createdAt: staffRoles.createdAt }).from(staffRoles)
    .where(and(eq(staffRoles.gymId, input.gymId), eq(staffRoles.userId, input.userId), eq(staffRoles.role, 'owner')));
  // Another provider never links to an unverified address; should one be there alone, nobody proved it.
  let unproven = !credential && linked.length > 0;
  if (credential && madeTogether(user.createdAt, credential.createdAt)) unproven = !owner || !madeTogether(user.createdAt, owner.createdAt);
  let outcome: 'removed' | 'kept' | 'unchanged' = credential && !unproven && !owner ? 'kept' : 'unchanged';
  if (unproven) {
    if (await removeUnprovenPassword(tx, { gymId: input.gymId, userId: input.userId, actorUserId: null, clock: input.clock })) outcome = 'removed';
    await tx.delete(authAccount).where(eq(authAccount.userId, input.userId));
    await tx.delete(authSession).where(eq(authSession.userId, input.userId));
  }
  await tx.update(authUser).set({ emailVerified: true, updatedAt: input.clock.now() }).where(eq(authUser.id, input.userId));
  return outcome;
}
/**
 * Whether the address of a login that just got its first password must be told: a login link had already proved it, so its
 * owner may not be the person who accepted the invitation (a printed one proves who held the paper, not whose address it
 * names) or asked staff for a password, and no later link will say so. Read in the transaction that adds the password, with
 * the login locked, so it takes turns with a link's verify: whichever commits first decides whether the link
 * (`settleUnverifiedLogin`) or this tells the address, never both. A login with an owner role in the gym is never told, as there.
 */
export async function firstPasswordNeedsNotice(tx: Transaction, input: { gymId: string; userId: string }): Promise<boolean> {
  const [user] = await tx.select({ verified: authUser.emailVerified }).from(authUser).where(eq(authUser.id, input.userId));
  if (!user?.verified) return false;
  const [owner] = await tx.select({ id: staffRoles.id }).from(staffRoles)
    .where(and(eq(staffRoles.gymId, input.gymId), eq(staffRoles.userId, input.userId), eq(staffRoles.role, 'owner')));
  return !owner;
}
/** Runs with the identity write in its gym-scoped transaction. No delivery here. */
export type ProvisionAccount = (tx: Transaction, userId: string) => Promise<void>;
/** Who provisions a login without a signed-in user: the system, or the install's operator (creating a gym). */
export type ProvisionActor = { kind: 'system' } | { kind: 'operator' };
/** `notices` queues the notice of a first password that staff set (`password-notices.ts`); without it, as in the CLI, nobody is told. */
export function createAccountService(config: AuthConfig, database = systemDatabase, notices?: PasswordNoticeQueue) {
  const forGym = <T>(gymId: string, fn: (tx: Transaction) => Promise<T>) => scopedDatabase(database()).forGym(gymId, fn);
  return {
    /** The gym's transaction on the authentication connection, the one gym scope that also sees logins' passwords. */
    forGym,
    async findUserByEmail(email: string) {
      assertNoTransaction('auth.findUserByEmail');
      const [user] = await database().select({ id: authUser.id }).from(authUser).where(eq(authUser.email, email.trim().toLowerCase()));
      return user ?? null;
    },
    /**
     * Whether the gym refuses `email` as a login's address: in demo mode, an address in another sandbox's seeded form. A form
     * checks it with its other field rules, so the visitor sees its usual invalid-address error; `provisionUser` refuses it too.
     */
    refusesAddress(gymId: string, email: string): boolean {
      return config.demo === true && isOtherSandboxLogin(gymId, email);
    },
    /** `actor` names who created a new login in its `auth.user_created` audit row: the system unless an operator did. */
    async provisionUser(gymId: string, email: string, name: string, clock: Clock, provision?: ProvisionAccount, actor: ProvisionActor = { kind: 'system' }) {
      // The schema's own refusal of an invalid address, before anything is written.
      if (config.demo === true && isOtherSandboxLogin(gymId, email)) throw new AppError('invalid_request', 'The request is invalid.');
      return forGym(gymId, async (tx) => {
        const normalized = email.trim().toLowerCase();
        const [created] = await tx.insert(authUser).values({ email: normalized, name, createdAt: clock.now(), updatedAt: clock.now() }).onConflictDoNothing({ target: authUser.email }).returning({ id: authUser.id });
        const user = created ?? (await tx.select({ id: authUser.id }).from(authUser).where(eq(authUser.email, normalized)))[0];
        if (!user) throw new AppError('unavailable', 'Account provisioning failed');
        if (created) await writeAudit(tx, { gymId, ...auditActor(actor), action: 'auth.user_created', targetType: 'user', targetId: user.id, occurredAt: clock.now() });
        await provision?.(tx, user.id);
        return user;
      });
    },
    async createPasswordUser(gymId: string, email: string, name: string, password: string, clock: Clock, provision?: ProvisionAccount) {
      if (!config.passwordEnabled || config.tenancy !== 'single') throw new AppError('forbidden', 'Password login is disabled');
      if (password.length < 12 || password.length > 128) throw new AppError('invalid_request', 'Password must contain 12 to 128 characters');
      const hash = await passwordAdapter.hash(password);
      const result = await forGym(gymId, async (tx) => {
        // One instant for the login and its password: `settleUnverifiedLogin` tells this password from one added later by it.
        const id = uuidv7(), at = clock.now();
        const [created] = await tx.insert(authUser).values({ id, email: email.trim().toLowerCase(), name, createdAt: at, updatedAt: at })
          .onConflictDoNothing({ target: authUser.email }).returning({ id: authUser.id });
        if (!created) {
          const [user] = await tx.select({ id: authUser.id }).from(authUser).where(eq(authUser.email, email.trim().toLowerCase()));
          const [credential] = user ? await tx.select({ password: authAccount.password }).from(authAccount)
            .where(and(eq(authAccount.userId, user.id), eq(authAccount.providerId, 'credential'))) : [];
          return { userId: user?.id, password: credential?.password, created: false };
        }
        await tx.insert(authAccount).values({ userId: id, accountId: id, providerId: 'credential', password: hash, createdAt: at, updatedAt: at });
        await writeAudit(tx, { gymId, actorKind: 'system', action: 'auth.user_created', targetType: 'user', targetId: id, occurredAt: at });
        await provision?.(tx, id);
        return { userId: id, password: hash, created: true };
      });
      const userId = result.userId;
      if (result.created && userId) return { userId };
      // An existing login's password is checked against the password sign-in account budget, as sign-in checks it.
      // Single mode only, so no gym scope: the owner CLI's recovery clears this window too.
      const attempt = await reserveAccountAttempt(database(), '/sign-in/email', email, signInLimits.account, clock.now().getTime());
      if (!attempt.reservation) throw new AppError('rate_limited', 'Too many attempts. Try again later.');
      // A login with no password is still checked, against the hash just made, so its refusal takes as long.
      const matches = await passwordAdapter.verify({ hash: result.password ?? hash, password }) && Boolean(userId && result.password);
      if (!matches || !userId) throw existingAccountRefusal();
      if (provision) await forGym(gymId, (tx) => provision(tx, userId));
      // Only a right password whose claim went through gives its slot back; a refused claim stays counted.
      await releaseAccountAttempt(database(), attempt.reservation).catch(() => undefined);
      return { userId };
    },
    async resetPassword(input: PasswordReset) {
      assertNoTransaction('auth.resetPassword');
      if (!config.passwordEnabled || config.tenancy !== 'single') throw new AppError('forbidden', 'Password reset is disabled');
      if (input.newPassword.length < 12 || input.newPassword.length > 128) throw new AppError('invalid_request', 'Password must contain 12 to 128 characters');
      const hash = await passwordAdapter.hash(input.newPassword);
      await withJobTransaction(forGym, input.gymId, async (transaction) => {
        const { tx } = transaction;
        // Lock identity first so concurrent resets serialize. Business authorization is reloaded below.
        const [user] = await tx.select({ id: authUser.id }).from(authUser).where(eq(authUser.id, input.userId)).for('update');
        if (!user) throw new AppError('not_found', 'Account not found');
        await input.authorize(tx);
        const [before] = await tx.select({ password: authAccount.password }).from(authAccount)
          .where(and(eq(authAccount.userId, user.id), eq(authAccount.providerId, 'credential')));
        await tx.insert(authAccount).values({ userId: user.id, accountId: user.id, providerId: 'credential', password: hash, createdAt: input.clock.now(), updatedAt: input.clock.now() })
          .onConflictDoUpdate({ target: [authAccount.providerId, authAccount.accountId], set: { password: hash, updatedAt: input.clock.now() } });
        await tx.delete(authSession).where(and(eq(authSession.gymId, input.gymId), eq(authSession.userId, user.id)));
        await writeAudit(tx, { gymId: input.gymId, actorKind: input.actorUserId ? 'user' : 'system', actorUserId: input.actorUserId,
          action: 'auth.password_reset', targetType: 'user', targetId: user.id, occurredAt: input.clock.now() });
        // A reset by staff only: whoever recovers the owner on the server isn't told about it.
        if (notices && input.actorUserId && !before?.password && await firstPasswordNeedsNotice(tx, { gymId: input.gymId, userId: user.id }))
          await notices(transaction, { userId: user.id, outcome: 'set_by_staff' });
      });
    },
    /**
     * The signed-in login changes its own password with the current one. Wrong guesses spend the password sign-in
     * account budget; the update applies only while the stored hash is still the one verified. The asking session stays;
     * the login's other sessions in this gym end in the same transaction.
     */
    async changeOwnPassword(input: OwnPasswordChange) {
      assertNoTransaction('auth.changeOwnPassword');
      if (!config.passwordEnabled || config.tenancy !== 'single') throw new AppError('forbidden', 'Password login is disabled');
      if (input.newPassword.length < 12 || input.newPassword.length > 128)
        throw new AppError('invalid_request', 'Password must contain 12 to 128 characters', { newPassword: ['length'] });
      const found = await forGym(input.gymId, async (tx) => {
        const [user] = await tx.select({ email: authUser.email }).from(authUser).where(eq(authUser.id, input.userId));
        if (!user) return null;
        const [credential] = await tx.select({ password: authAccount.password }).from(authAccount)
          .where(and(eq(authAccount.userId, input.userId), eq(authAccount.providerId, 'credential')));
        return { email: user.email, hash: credential?.password ?? null };
      });
      if (!found) throw new AppError('unauthenticated', 'Sign in again');
      const verified = found.hash;
      if (!verified) throw new AppError('invalid_request', 'This login has no password', { currentPassword: ['no_password'] });
      // Single mode only, so no gym scope: the owner CLI's recovery clears this window too.
      const attempt = await reserveAccountAttempt(database(), '/sign-in/email', found.email, signInLimits.account, input.clock.now().getTime());
      if (!attempt.reservation) throw new AppError('rate_limited', 'Too many attempts. Try again later.');
      if (!await passwordAdapter.verify({ hash: verified, password: input.currentPassword }))
        throw new AppError('invalid_request', 'The current password is wrong', { currentPassword: ['wrong_password'] });
      try {
        const hash = await passwordAdapter.hash(input.newPassword);
        await forGym(input.gymId, async (tx) => {
          const [user] = await tx.select({ id: authUser.id }).from(authUser).where(eq(authUser.id, input.userId)).for('update');
          if (!user) throw new AppError('unauthenticated', 'Sign in again');
          const updated = await tx.update(authAccount).set({ password: hash, updatedAt: input.clock.now() })
            .where(and(eq(authAccount.userId, user.id), eq(authAccount.providerId, 'credential'), eq(authAccount.password, verified)))
            .returning({ id: authAccount.id });
          if (updated.length === 0) throw new AppError('conflict', 'The password changed meanwhile. Try again.');
          await tx.delete(authSession).where(and(eq(authSession.gymId, input.gymId), eq(authSession.userId, user.id),
            ...input.keepSessionId ? [ne(authSession.id, input.keepSessionId)] : []));
          await writeAudit(tx, { gymId: input.gymId, actorKind: 'user', actorUserId: user.id,
            action: 'auth.password_changed', targetType: 'user', targetId: user.id, occurredAt: input.clock.now() });
        });
      } finally {
        // The current password was right, so its slot goes back whatever happens next, as after a password sign-in.
        // Best effort: a failed release only leaves it counted like a wrong guess.
        await releaseAccountAttempt(database(), attempt.reservation).catch(() => undefined);
      }
    },
    async revokeAllSessions(gymId: string, userId: string, clock: Clock) {
      await forGym(gymId, async (tx) => {
        await tx.delete(authSession).where(and(eq(authSession.gymId, gymId), eq(authSession.userId, userId)));
        await writeAudit(tx, { gymId, actorKind: 'system', action: 'auth.sessions_revoked', targetType: 'user', targetId: userId, occurredAt: clock.now() });
      });
    },
    /** Login emails of the gym's staff holding one of these roles, e.g. for owner/admin notices. */
    async staffEmails(gymId: string, roles: readonly StaffRole[]) {
      assertNoTransaction('auth.staffEmails');
      const rows = await forGym(gymId, (tx) => tx.select({ email: authUser.email }).from(staffRoles)
        .innerJoin(authUser, eq(authUser.id, staffRoles.userId)).where(inArray(staffRoles.role, [...roles])).orderBy(asc(authUser.email)));
      return rows.map((row) => row.email);
    },
    /** As `staffEmails`, with whose each address is, so a caller needn't look the logins up one at a time. */
    async staffLogins(gymId: string, roles: readonly StaffRole[]) {
      assertNoTransaction('auth.staffLogins');
      return forGym(gymId, (tx) => tx.select({ userId: staffRoles.userId, email: authUser.email }).from(staffRoles)
        .innerJoin(authUser, eq(authUser.id, staffRoles.userId)).where(inArray(staffRoles.role, [...roles])).orderBy(asc(authUser.email)));
    },
    /** As `staffEmails`, with each one's own language (null follows the gym's), for notices written to each. */
    async staffRecipients(gymId: string, roles: readonly StaffRole[]) {
      assertNoTransaction('auth.staffRecipients');
      return forGym(gymId, (tx) => tx.select({ email: authUser.email, language: staffProfiles.language }).from(staffRoles)
        .innerJoin(authUser, eq(authUser.id, staffRoles.userId)).leftJoin(staffProfiles, eq(staffProfiles.userId, staffRoles.userId))
        .where(inArray(staffRoles.role, [...roles])).orderBy(asc(authUser.email)));
    },
    /** Login email of one staff user of the gym, or null when the user holds no role there. */
    async userEmail(gymId: string, userId: string) {
      assertNoTransaction('auth.userEmail');
      const [row] = await forGym(gymId, (tx) => tx.select({ email: authUser.email }).from(staffRoles)
        .innerJoin(authUser, eq(authUser.id, staffRoles.userId)).where(eq(staffRoles.userId, userId)).limit(1));
      return row?.email ?? null;
    },
    async hasPassword(userId: string) {
      const [account] = await database().select({ id: authAccount.id }).from(authAccount).where(and(eq(authAccount.userId, userId), eq(authAccount.providerId, 'credential')));
      return Boolean(account);
    },
  };
}
export type AccountService = ReturnType<typeof createAccountService>;
