// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, desc, eq, exists, gt, inArray, isNotNull, isNull, not, notExists } from 'drizzle-orm';
import { auditEvents, databaseCode, forGym, householdUsers, households, members, staffRoles, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, canStaff, type Clock, type StaffRole } from '@plaingym/shared';
import { createHouseholdUserRequestSchema, householdUserSchema, type CreateHouseholdUserRequest, type Pagination } from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import { notFound, type MutationContext } from '../../core/interfaces/common.js';
import { createPortalInvitationStore } from '../../infra/auth/portal-invitations.js';
import { withJobTransaction, type Jobs, type JobTransaction } from '../../infra/jobs/index.js';
import { PostgresJobs } from '../../infra/jobs/postgres.js';
import { needsGuardian } from '../waivers/snapshot.js';
import { queueErasedLogins } from './members.js';
import { loginsHidingStaffNotes } from './staff-notes.js';

export async function assertPortalLoginTarget(tx: Transaction, householdId: string, memberId: string | null, scope: 'payer' | 'member', clock: Clock,
  timezone = 'UTC', { includeRefusalReason = false } = {}) {
  if (!(await tx.select({ id: households.id }).from(households).where(eq(households.id, householdId)).for('update'))[0]) notFound();
  if (scope === 'payer' && !(await tx.select({ id: households.id }).from(households).where(and(eq(households.id, householdId),
    exists(tx.select({ id: members.id }).from(members).where(and(eq(members.householdId, households.id), isNull(members.anonymizedAt)))))))[0]) notFound();
  if (memberId) {
    // The lock the login's own reference to the member takes: a birth date being changed meanwhile is read after it commits.
    const [member] = await tx.select({ dateOfBirth: members.dateOfBirth }).from(members).where(and(eq(members.id, memberId), eq(members.householdId, householdId), isNull(members.anonymizedAt))).for('key share');
    if (!member) notFound();
    if (scope === 'member' && needsGuardian(member.dateOfBirth, clock.now(), timezone)) {
      throw new AppError('invalid_request', 'An adult date of birth is required for a member login',
        includeRefusalReason ? { reason: ['adult_birth_date_required'] } : undefined);
    }
    // Naming a member without a birth date as a payer says they are an adult; a recorded child can't be one.
    if (scope === 'payer' && member.dateOfBirth && needsGuardian(member.dateOfBirth, clock.now(), timezone)) {
      throw new AppError('invalid_request', 'A payer login belongs to an adult', includeRefusalReason ? { reason: ['recorded_child'] } : undefined);
    }
  }
}
/** Only an owner or admin says whose login a payer login is: it decides whose staff notes the login's user can't open. */
export async function assertMayNamePayer(tx: Transaction, userId: string) {
  const roles = await tx.select({ role: staffRoles.role }).from(staffRoles).where(eq(staffRoles.userId, userId));
  if (!canStaff(roles.map(row => row.role as StaffRole), 'staff.manage'))
    throw new AppError('forbidden', 'An owner or admin says whose login this is', { reason: ['names_payer'] });
}

export const confirmationRequested = 'household_user.confirmation_requested';
/** The household (in the outer query) has a confirmation request in this gym. */
const requested = (tx: Transaction, gymId: string) => exists(tx.select({ id: auditEvents.id }).from(auditEvents)
  .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.action, confirmationRequested), eq(auditEvents.targetType, 'household'),
    eq(auditEvents.targetId, households.id))));
/** The household (in the outer query) has a payer login. */
const payerLinked = (tx: Transaction) => exists(tx.select({ id: householdUsers.id }).from(householdUsers)
  .where(and(eq(householdUsers.householdId, households.id), eq(householdUsers.scope, 'payer'))));

/** Password mode has no mail to prove an address: the household's address awaits portal confirmation by staff
 * with `portal_access.manage`, who check the person and then issue the printed invitation. Identifiers only.
 * A household that already awaits confirmation (a request and no payer login) gets no second request: its earlier
 * one stands, so a sign-in retry after staff invited it doesn't list it again. The exception is a join's own sign-in
 * invitation (a system-actor invitation audit) strictly later than the latest request and than any staff invitation since
 * it: a new request is written, so that invitation, perhaps never sent, doesn't hide the household. A staff invitation never
 * does this, and one after the join's keeps the earlier request standing. Returns whether it wrote a request. */
export async function requestPortalConfirmation(tx: Transaction, gymId: string, householdId: string, clock: Clock): Promise<boolean> {
  const [awaiting] = await tx.select({ id: households.id }).from(households)
    .where(and(eq(households.id, householdId), eq(households.gymId, gymId), requested(tx, gymId), not(payerLinked(tx))));
  if (awaiting) {
    const onHousehold = and(eq(auditEvents.gymId, gymId), eq(auditEvents.targetType, 'household'), eq(auditEvents.targetId, householdId));
    const [latest] = await tx.select({ occurredAt: auditEvents.occurredAt }).from(auditEvents)
      .where(and(onHousehold, eq(auditEvents.action, confirmationRequested))).orderBy(desc(auditEvents.occurredAt)).limit(1);
    if (!latest) return false;
    // The latest invitation since that request decides; at the same instant a staff one wins.
    const [lastInvited] = await tx.select({ actorKind: auditEvents.actorKind }).from(auditEvents).where(and(onHousehold, eq(auditEvents.action, 'household_user.invited'),
      gt(auditEvents.occurredAt, latest.occurredAt))).orderBy(desc(auditEvents.occurredAt), desc(auditEvents.actorKind)).limit(1);
    if (lastInvited?.actorKind !== 'system') return false;
  }
  await writeAudit(tx, { gymId, actorKind: 'system', action: confirmationRequested, targetType: 'household', targetId: householdId, occurredAt: clock.now() });
  return true;
}

/** The one rule for a household awaiting portal confirmation: an address, a confirmation request, and no payer login yet.
 * The household tab and the dashboard widget both apply it. */
export function awaitingConfirmationCondition(tx: Transaction, gymId: string) {
  return and(eq(households.gymId, gymId), isNotNull(households.email), requested(tx, gymId), not(payerLinked(tx)));
}

const record = (row: typeof householdUsers.$inferSelect) => householdUserSchema.parse({ id: row.id, householdId: row.householdId, userId: row.userId, scope: row.scope, memberId: row.memberId, createdAt: row.createdAt.toISOString() });
export function createHouseholdUsersService(options: {
  scope?: typeof forGym;
  clock?: Clock;
  loginEmails?: ReturnType<typeof createPortalInvitationStore>['loginEmails'];
  staffEmail?: ReturnType<typeof createPortalInvitationStore>['staffEmail'];
  linkLogin?: ReturnType<typeof createPortalInvitationStore>['linkLogin'];
  /** Where a revoke queues its sign-in cleanup; the job commits with the revoke, and the erasure's handler runs it. */
  jobs?: Pick<Jobs, 'enqueue'>;
} = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const store = createPortalInvitationStore();
  const staffEmail = options.staffEmail ?? store.staffEmail, linkLogin = options.linkLogin ?? store.linkLogin;
  const jobs = options.jobs ?? new PostgresJobs({ clock });
  /**
   * An erasure can't tell whether a payer login that names nobody is the erased member's, so it leaves it, and its own
   * cleanup never looks at that login. Once staff revoke it, the same cleanup removes the sign-in that nothing else uses
   * (`infra/auth/erased-login-cleanup.ts`). Its invitations step only matches the erased member's, as their erasure did.
   */
  const queueLeftLogin = async (transaction: JobTransaction, timezone: string, login: typeof householdUsers.$inferSelect) => {
    const [erased] = await transaction.tx.select({ id: members.id, at: members.anonymizedAt }).from(members)
      .where(and(eq(members.householdId, login.householdId), isNotNull(members.anonymizedAt))).orderBy(desc(members.anonymizedAt)).limit(1);
    if (!erased) return;
    await queueErasedLogins(transaction, { jobs, timezone }, `remove-revoked-logins:${login.id}`,
      { householdId: login.householdId, memberId: erased.id, household: false, erasedAt: erased.at!, userIds: [login.userId] });
  };
  const audit = (tx: Transaction, context: MutationContext, action: string, id: string,
    change: { before?: Record<string, string | null>; after?: Record<string, string | null> } = {}) => writeAudit(tx, {
    gymId: context.gymId, actorKind: context.actor.kind, ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
    action, targetType: 'household_user', targetId: id, ...change, occurredAt: clock.now(),
  });
  return {
    async list(gymId: string, householdId: string, query: Pagination) {
      return scope(gymId, async tx => {
        if (!(await tx.select({ id: households.id }).from(households).where(eq(households.id, householdId)))[0]) notFound();
        const where = eq(householdUsers.householdId, householdId);
        const total = await tx.$count(householdUsers, where);
        const rows = await tx.select().from(householdUsers).where(where).orderBy(asc(householdUsers.id)).limit(query.limit).offset(query.offset);
        return { data: rows.map(record), pagination: { ...query, total } };
      });
    },
    /** The household's address while it awaits portal confirmation: until it has a payer login. A printed invitation
     * that expires or is never claimed leaves it awaiting, and printing again replaces the outstanding one; revoking
     * the payer login later offers confirmation again. A household without an address never awaits. */
    async awaitingConfirmation(gymId: string, householdId: string): Promise<{ email: string } | null> {
      return scope(gymId, async tx => {
        const [home] = await tx.select({ email: households.email }).from(households).where(eq(households.id, householdId));
        if (!home) notFound();
        // An erased household (or one without an address) has nothing for staff to confirm.
        if (!home.email) return null;
        const [waiting] = await tx.select({ id: households.id }).from(households).where(and(eq(households.id, householdId), awaitingConfirmationCondition(tx, gymId)));
        return waiting ? { email: home.email } : null;
      });
    },
    async inviteRefused(gymId: string, householdId: string): Promise<{ reason: 'staff_identity' } | null> {
      const email = await scope(gymId, async tx => {
        const [home] = await tx.select({ email: households.email }).from(households).where(eq(households.id, householdId));
        if (!home?.email?.trim()) return null;
        const [latest] = await tx.select({ action: auditEvents.action }).from(auditEvents)
          .where(and(eq(auditEvents.gymId, gymId), eq(auditEvents.targetType, 'household'), eq(auditEvents.targetId, householdId),
            inArray(auditEvents.action, ['household_user.invite_refused', 'household_user.invited']),
            notExists(tx.select({ id: householdUsers.id }).from(householdUsers)
              .where(and(eq(householdUsers.householdId, householdId), eq(householdUsers.scope, 'payer'))))))
          .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id)).limit(1);
        return latest?.action === 'household_user.invite_refused' ? home.email : null;
      });
      if (!email) return null;
      return await staffEmail(gymId, email) ? { reason: 'staff_identity' } : null;
    },
    loginEmails: options.loginEmails ?? store.loginEmails,
    /** Which of the household's logins keep staff notes from their user, so revoking one opens them (`staff-notes.ts`). */
    async hidingStaffNotes(gymId: string, householdId: string, emails: readonly { id: string; email: string }[]): Promise<ReadonlySet<string>> {
      return scope(gymId, tx => loginsHidingStaffNotes(tx, gymId, householdId, new Map(emails.map(row => [row.id, row.email])), clock.now()));
    },
    async create(context: MutationContext & { timezone?: string }, householdId: string, raw: CreateHouseholdUserRequest) {
      const input = createHouseholdUserRequestSchema.parse(raw);
      return linkLogin(context.gymId, input.userId, async tx => {
        await assertPortalLoginTarget(tx, householdId, input.memberId ?? null, input.scope, clock, context.timezone);
        if (input.scope === 'payer' && input.memberId && context.actor.kind === 'user') await assertMayNamePayer(tx, context.actor.userId);
        try {
          const [row] = await tx.insert(householdUsers).values({ gymId: context.gymId, householdId, userId: input.userId, scope: input.scope, memberId: input.memberId ?? null, createdAt: clock.now() }).onConflictDoNothing().returning();
          if (!row) throw new AppError('conflict', 'Portal login already linked');
          await audit(tx, context, 'household_user.created', row.id);
          return record(row);
        } catch (error) {
          if (databaseCode(error) === '23503') notFound();
          throw error;
        }
      });
    },
    /**
     * Says whose login a payer login is: an adult member of its household, or null for nobody. The login keeps the access
     * it had. A member has one login, so naming one who has another is refused.
     */
    async setMember(context: MutationContext & { timezone?: string }, householdId: string, id: string, memberId: string | null) {
      return scope(context.gymId, async tx => {
        // Locks the household, as every new login does, so two logins can't take one member at once.
        await assertPortalLoginTarget(tx, householdId, memberId, 'payer', clock, context.timezone, { includeRefusalReason: true });
        const [login] = await tx.select().from(householdUsers).where(and(eq(householdUsers.id, id), eq(householdUsers.householdId, householdId))).for('update');
        if (!login) notFound();
        if (context.actor.kind === 'user') await assertMayNamePayer(tx, context.actor.userId);
        if (login.scope !== 'payer') throw new AppError('conflict', 'A member-only login always names its member', { reason: ['not_payer_login'] });
        if (login.memberId === memberId) return record(login);
        if (memberId && await tx.$count(householdUsers, eq(householdUsers.memberId, memberId)))
          throw new AppError('conflict', 'Portal login already linked', { reason: ['member_has_login'] });
        const [row] = await tx.update(householdUsers).set({ memberId }).where(eq(householdUsers.id, login.id)).returning();
        await audit(tx, context, 'household_user.member_changed', login.id, { before: { memberId: login.memberId }, after: { memberId } });
        return record(row!);
      });
    },
    /**
     * Removes a portal login. Only an owner or admin may remove their own, whether or not it names their member: it keeps
     * the staff notes about a front desk user from them (`staff-notes.ts`). A payer login that names nobody, in a household
     * with an erased member, also has its sign-in removed once nothing uses it.
     */
    async revoke(context: MutationContext & { timezone?: string }, householdId: string, id: string) {
      return withJobTransaction(scope, context.gymId, async transaction => {
        const { tx } = transaction;
        // An erasure holds the household until it commits: one under way is waited for, so its member is seen as erased.
        await tx.select({ id: households.id }).from(households).where(eq(households.id, householdId)).for('update');
        const [row] = await tx.delete(householdUsers).where(and(eq(householdUsers.id, id), eq(householdUsers.householdId, householdId))).returning();
        if (!row) notFound();
        // The login is what hides the staff notes about its user, whether or not it names their member.
        // Thrown inside the transaction, so a refused removal is rolled back.
        if (context.actor.kind === 'user' && context.actor.userId === row.userId
          && !await tx.$count(staffRoles, and(eq(staffRoles.userId, row.userId), inArray(staffRoles.role, ['owner', 'admin']))))
          throw new AppError('forbidden', 'An owner or admin removes your own portal login', { reason: ['own_login'] });
        await audit(tx, context, 'household_user.revoked', row.id);
        if (row.scope === 'payer' && !row.memberId) await queueLeftLogin(transaction, context.timezone ?? 'UTC', row);
      });
    },
  };
}
export type HouseholdUsersService = ReturnType<typeof createHouseholdUsersService>;
