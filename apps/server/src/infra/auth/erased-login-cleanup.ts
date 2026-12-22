// SPDX-License-Identifier: AGPL-3.0-only
import { and, desc, eq, ilike, inArray, like, lte, or } from 'drizzle-orm';
import { authAccount, authSession, authUser, authVerification, databaseCode, householdUsers, staffProfiles, staffRoles, type Transaction } from '@plaingym/db';
import { scopedDatabase, systemDatabase } from '@plaingym/db/client';
import type { Clock } from '@plaingym/shared';
import { idSchema, instantSchema } from '@plaingym/shared/contracts';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { z } from 'zod';
import { logWarn } from '../../core/log.js';
import { visitOtherGyms, type GymScopes } from '../../core/tenancy-scan.js';
import { escapeLike } from '../../lib/escape-like.js';
import type { PostgresJobs } from '../jobs/postgres.js';
import { erasedLogin, isErasedAddress, loginCheckIdentifier } from './erased-login.js';
import { erasedInvitees, revokeErasedInvitations } from './portal-invitations.js';

/** What one erasure or deletion of a member leaves for the sign-in tables. */
export interface ErasedMemberLogins {
  readonly gymId: string;
  readonly householdId: string;
  readonly memberId: string;
  /** The household's last member: its invitations and onboarding claim holds go too. */
  readonly household: boolean;
  readonly erasedAt: Date;
  /** The logins to check: those whose household links the erasure removed, or that an earlier run left for this one. */
  readonly userIds: readonly string[];
}
/** The run that must follow: the same erasure with these logins, at once or at `runAt`. */
export interface NextLoginCleanup { readonly userIds: readonly string[]; readonly runAt?: Date }
export type ErasedLoginCleanup = (input: ErasedMemberLogins, clock: Clock) => Promise<NextLoginCleanup | null>;

/** A sign-in that read the login just before it was blanked has finished by then; its session or account goes in a last run. */
const lateSignInMs = 15 * 60_000;
/** Other processes' clocks may be behind: an invitation is checked this long after it expires. */
const expiryMarginMs = 60_000;
/** A crashed run's check row goes with the expired rows' sweep. */
const checkLifetimeMs = 24 * 60 * 60_000;
/** Runs through a login whose use changed during its scan, before the job's own retry. */
const rounds = 3;

/**
 * Which of the logins the gym in scope uses: a staff role, a household link, or a staff profile that names it (staff can
 * give that person a role again). One statement, so a link that turns into a role is seen as one of them.
 */
async function usedHere(tx: Transaction, userIds: readonly string[]): Promise<string[]> {
  const ids = [...userIds];
  const rows = await tx.select({ userId: staffProfiles.userId }).from(staffProfiles).where(inArray(staffProfiles.userId, ids))
    .union(tx.select({ userId: householdUsers.userId }).from(householdUsers).where(inArray(householdUsers.userId, ids)))
    .union(tx.select({ userId: staffRoles.userId }).from(staffRoles).where(inArray(staffRoles.userId, ids)));
  return rows.flatMap(row => row.userId ? [row.userId] : []);
}

/** Login links sent to the address, and the login's own pending email change and stale staff invitations. */
const codesOf = (user: { id: string; email: string }) => or(
  ilike(authVerification.value, '%"email":' + escapeLike(JSON.stringify(user.email)) + '%'),
  like(authVerification.value, `{"userId":"${user.id}",%`));
async function clearSignIn(tx: Transaction, user: { id: string; email: string }) {
  await tx.delete(authSession).where(eq(authSession.userId, user.id));
  await tx.delete(authAccount).where(eq(authAccount.userId, user.id));
  await tx.delete(authVerification).where(codesOf(user));
}
const lockLogin = async (tx: Transaction, userId: string) => (await tx.select({ id: authUser.id, email: authUser.email, updatedAt: authUser.updatedAt })
  .from(authUser).where(eq(authUser.id, userId)).for('update'))[0];

/** `settled`: removed, or kept for a use in this gym. `until`: look again then. `check`: the check row to scan the other gyms under. */
type First = { readonly kind: 'settled' } | { readonly kind: 'until'; readonly at: Date } | { readonly kind: 'check'; readonly id: string };
/**
 * Removes a login that nothing references, under its row's lock: a new link, role, invitation or claim hold takes a key
 * share on it, so each either committed before or waits and then finds the login gone. A login that something references
 * gets a check row, and the lock ends with this transaction, so sign-ins don't wait for the scan of the other gyms.
 */
async function removeUnreferenced(tx: Transaction, userId: string, clock: Clock, inGym: boolean): Promise<First> {
  const now = clock.now(), settled = { kind: 'settled' } as const;
  // An expired invitation or hold keeps nothing. Verification rows first, then the login, as everywhere.
  await tx.delete(authVerification).where(and(eq(authVerification.userId, userId), lte(authVerification.expiresAt, now)));
  const user = await lockLogin(tx, userId);
  if (!user) return settled;
  if (isErasedAddress(user.email)) {
    await clearSignIn(tx, user);
    const last = new Date(user.updatedAt.getTime() + lateSignInMs);
    return last > now ? { kind: 'until', at: last } : settled;
  }
  if (inGym && (await usedHere(tx, [user.id])).length) return settled;
  const [pending] = await tx.select({ expiresAt: authVerification.expiresAt }).from(authVerification).where(eq(authVerification.userId, user.id))
    .orderBy(desc(authVerification.expiresAt)).limit(1);
  if (pending) return { kind: 'until', at: new Date(pending.expiresAt.getTime() + expiryMarginMs) };
  try {
    // Sessions and accounts go with the row. The login goes before its codes: a role in another gym refuses it here, so this
    // never waits for that gym's staff invitation while someone accepting it waits for the login.
    await tx.transaction(async savepoint => {
      await savepoint.delete(authUser).where(eq(authUser.id, user.id));
      await savepoint.delete(authVerification).where(codesOf(user));
    });
    return settled;
  } catch (error) {
    if (databaseCode(error) !== '23503') throw error;
  }
  // Foreign keys see every gym, but don't say whether a reference is history or a login in use.
  const [check] = await tx.insert(authVerification).values({ identifier: loginCheckIdentifier(user.id), value: user.id,
    expiresAt: new Date(now.getTime() + checkLifetimeMs), createdAt: now, updatedAt: now }).returning({ id: authVerification.id });
  return { kind: 'check', id: check!.id };
}

/**
 * Blanks a login that only history references, unless the scan found it in use. Returns when to look again, `null` for
 * never, or `undefined` when its check row is gone: a use began during the scan (`assertLoginKept`), so the scan says nothing.
 */
async function eraseUnused(tx: Transaction, userId: string, checkId: string, used: boolean, clock: Clock): Promise<Date | null | undefined> {
  const user = await lockLogin(tx, userId);
  const standing = await tx.delete(authVerification).where(eq(authVerification.id, checkId)).returning({ id: authVerification.id });
  if (!user || used) return null;
  if (!standing.length) return undefined;
  await clearSignIn(tx, user);
  if (!isErasedAddress(user.email)) await tx.update(authUser).set({ ...erasedLogin(user.id), updatedAt: clock.now() }).where(eq(authUser.id, user.id));
  return new Date(clock.now().getTime() + lateSignInMs);
}

/**
 * The job's work after a member is erased or deleted: revokes their pending portal invitations, then removes each login the
 * erasure unlinked, or whose invitation it revoked, that nothing in any gym uses. Returns the run that must follow, if any:
 * - at once, when there are invitations to revoke whose logins the input doesn't name. Nothing is revoked before the
 *   queued run names them, since a run that failed after revoking would no longer find them;
 * - once the invitation or claim hold that alone keeps a login has expired;
 * - a little after a login was blanked, for a session or account that a sign-in under way still added to its row. Such a
 *   sign-in is refused and removes its own (`service.ts`); this run covers one whose process stopped in between.
 *
 * Running again, or late, does nothing more: a login linked or invited since is kept, and an invitation issued to the
 * household since stays. Nothing is audited beyond the erasure itself, since a missing row would tell the gym that the
 * login is used at another one.
 */
export function createErasedLoginCleanup(database = systemDatabase, scopes?: GymScopes): ErasedLoginCleanup {
  return async (input, clock) => {
    assertNoTransaction('auth.removeErasedLogins');
    const gymId = idSchema.parse(input.gymId).toLowerCase(), erased = { ...input, gymId };
    const inGym = <T>(fn: (tx: Transaction) => Promise<T>) => scopedDatabase(database()).forGym(gymId, fn);
    const named = input.userIds.map(id => idSchema.parse(id).toLowerCase());
    const all = [...new Set([...named, ...await inGym(tx => erasedInvitees(tx, erased))])];
    if (all.length > new Set(named).size) return { userIds: all };
    await inGym(tx => revokeErasedInvitations(tx, erased));
    return removeUnusedLogins(gymId, inGym, all, clock, scopes);
  };
}
/** The same removal for logins whose erasure's gym was deleted since: every gym left is another one. */
export type OrphanedLoginCleanup = (userIds: readonly string[], clock: Clock) => Promise<NextLoginCleanup | null>;
export function createOrphanedLoginCleanup(database = systemDatabase, scopes?: GymScopes): OrphanedLoginCleanup {
  return async (userIds, clock) => {
    assertNoTransaction('auth.removeErasedLogins');
    const logins = [...new Set(userIds.map(id => idSchema.parse(id).toLowerCase()))];
    return removeUnusedLogins(null, fn => scopedDatabase(database()).forSystem(fn), logins, clock, scopes);
  };
}
/** Removes each login that nothing uses, in `inScope` transactions: those of the erasure's gym, or of the install when it is gone (`null`). */
async function removeUnusedLogins(gymId: string | null, inScope: <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>,
  userIds: readonly string[], clock: Clock, scopes?: GymScopes): Promise<NextLoginCleanup | null> {
  const later = new Map<string, Date>();
  let open = userIds;
  for (let round = 0; open.length; round++) {
    if (round === rounds) throw new Error('Logins kept changing during their cleanup');
    const checks = new Map<string, string>(), used = new Set<string>();
    for (const userId of open) {
      const first = await inScope(tx => removeUnreferenced(tx, userId, clock, gymId !== null));
      if (first.kind === 'until') later.set(userId, first.at);
      else if (first.kind === 'check') checks.set(userId, first.id);
    }
    if (checks.size) await visitOtherGyms(gymId, async tx => {
      for (const userId of await usedHere(tx, [...checks.keys()].filter(id => !used.has(id)))) used.add(userId);
      return used.size === checks.size;
    }, scopes);
    const changed: string[] = [];
    for (const [userId, checkId] of checks) {
      const at = await inScope(tx => eraseUnused(tx, userId, checkId, used.has(userId), clock));
      if (at) later.set(userId, at);
      else if (at === undefined) changed.push(userId);
    }
    open = changed;
  }
  if (!later.size) return null;
  return { userIds: [...later.keys()], runAt: new Date(Math.min(...[...later.values()].map(at => at.getTime()))) };
}

/** The payload of the erasure's own job (`members.erasure.remove_logins`): login IDs only, no address. */
export const removeLoginsPayload = z.object({ householdId: idSchema, memberId: idSchema, household: z.boolean(), erasedAt: instantSchema, userIds: z.array(idSchema) });
/** Install-level: the cleanup of a gym that was deleted before its erasures' own jobs had finished. */
export const orphanedLoginsJob = 'auth.erased_logins.remove';
const orphanedLoginsPayload = z.object({ userIds: z.array(idSchema) });
/** An erasure's unfinished cleanup, read while its gym still exists: every login it has to check, the invited ones included. */
export async function unfinishedLoginCleanups(tx: Transaction, gymId: string, payloads: readonly unknown[]): Promise<string[][]> {
  const cleanups: string[][] = [];
  for (const payload of payloads) {
    const parsed = removeLoginsPayload.safeParse(payload);
    // A payload no release can run must not keep the gym from being deleted.
    if (!parsed.success) { logWarn('auth.erased_logins_payload_invalid', { gymId }); continue; }
    const { userIds, erasedAt, ...erased } = parsed.data;
    const invited = await erasedInvitees(tx, { ...erased, gymId, erasedAt: new Date(erasedAt) });
    cleanups.push([...new Set([...userIds, ...invited].map(id => id.toLowerCase()))]);
  }
  return cleanups;
}
/** Queues those logins for the install in the `forSystem` transaction that deletes their gym, so neither commits alone. */
export async function queueOrphanedLogins(queue: Pick<PostgresJobs, 'enqueueSystem'>, tx: Transaction, cleanups: readonly (readonly string[])[]): Promise<void> {
  for (const userIds of cleanups) if (userIds.length) await queue.enqueueSystem(orphanedLoginsJob, { userIds }, { timezone: 'UTC', maxAttempts: 12 }, tx);
}
/** The runtime registers it with the queue, in every tenancy mode. It queues itself again while the cleanup names logins to look at later. */
export function registerOrphanedLoginCleanup(queue: Pick<PostgresJobs, 'handleSystem' | 'enqueueSystem'>, cleanup: OrphanedLoginCleanup = createOrphanedLoginCleanup()): void {
  queue.handleSystem(orphanedLoginsJob, async (payload, context) => {
    const next = await cleanup(orphanedLoginsPayload.parse(payload).userIds, context.clock);
    // One follow-up per run: a retry of this job finds the one it queued before.
    if (next) await queue.enqueueSystem(orphanedLoginsJob, { userIds: next.userIds }, { timezone: 'UTC', maxAttempts: 12,
      idempotencyKey: `after:${context.jobId}`, ...(next.runAt ? { runAt: next.runAt } : {}) });
  });
}
