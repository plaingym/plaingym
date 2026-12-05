// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, isNull } from 'drizzle-orm';
import { forGym, householdUsers, households, members, staffProfiles, staffRoles } from '@plaingym/db';
import { canMember, staffRoles as validRoles } from '@plaingym/shared';
import { carryOwnLanguage } from '../../core/language.js';
import type { MemberHouseholdContext, PortalIdentity, PortalContext } from '../../core/interfaces/member-household.js';
import type { Principal } from '../../core/context.js';
import { notFound } from '../../core/interfaces/common.js';

/** Authorization snapshots only. Resource readers must still use forHousehold. */
export function createMemberHouseholdContext(scope = forGym): MemberHouseholdContext {
  const resolve = (identity: PortalIdentity): Promise<PortalContext> => scope(identity.gymId, async tx => {
    const [login] = await tx.select().from(householdUsers).where(and(
      eq(householdUsers.userId, identity.userId), eq(householdUsers.householdId, identity.householdId),
    ));
    if (!login || (login.scope !== 'payer' && login.scope !== 'member') || (login.scope === 'member' && !login.memberId)) notFound();
    const visible = await tx.select({ id: members.id }).from(members).where(and(
      isNull(members.anonymizedAt),
      eq(members.householdId, login.householdId), login.scope === 'member' ? eq(members.id, login.memberId!) : undefined,
    )).orderBy(asc(members.id));
    const base = { ...identity, visibleMemberIds: visible.map(row => row.id) };
    return login.scope === 'payer' ? { ...base, role: 'payer', ...(login.memberId ? { memberId: login.memberId } : {}) }
      : { ...base, role: 'member', memberId: login.memberId! };
  });
  return {
    resolve,
    async requireMember(identity, memberId, permission) {
      const context = await resolve(identity);
      if (!canMember(context.role, permission) || !context.visibleMemberIds.includes(memberId)) notFound();
      return context;
    },
    async requirePayer(identity, permission) {
      const context = await resolve(identity);
      if (context.role !== 'payer' || !canMember(context.role, permission)) notFound();
      return context;
    },
  };
}

/** What the leaderboard's adulthood rule needs for members without a recorded birth date. */
export interface HouseholdAdultFacts {
  /** Members a payer login of the household is linked to. */
  readonly payerMemberIds: ReadonlySet<string>;
  /** The household's members that aren't erased. */
  readonly memberIds: ReadonlySet<string>;
}
/** Authorization snapshot only: the household's payer-linked members and its current members, for the adulthood rule. */
export function createHouseholdAdultFacts(scope = forGym) {
  return (gymId: string, householdId: string): Promise<HouseholdAdultFacts> => scope(gymId, async tx => {
    const payers = await tx.select({ memberId: householdUsers.memberId }).from(householdUsers)
      .where(and(eq(householdUsers.householdId, householdId), eq(householdUsers.scope, 'payer')));
    const current = await tx.select({ id: members.id }).from(members).where(and(eq(members.householdId, householdId), isNull(members.anonymizedAt)));
    return { payerMemberIds: new Set(payers.flatMap(row => row.memberId ? [row.memberId] : [])), memberIds: new Set(current.map(row => row.id)) };
  });
}

type Login = typeof householdUsers.$inferSelect;
const usable = (login: Login) => login.scope === 'payer' || (login.scope === 'member' && Boolean(login.memberId));
function memberPrincipal(gymId: string, userId: string, login: Login): Principal {
  return login.scope === 'payer'
    ? { kind: 'member', userId, scope: { gymId, householdId: login.householdId, role: 'payer', ...(login.memberId ? { memberId: login.memberId } : {}) } }
    : { kind: 'member', userId, scope: { gymId, householdId: login.householdId, role: 'member', memberId: login.memberId! } };
}
/** The session's chosen household, rechecked against the user's current links; one link needs no choice. */
function chosenLogin(logins: readonly Login[], session?: PortalSessionChoice) {
  const valid = logins.filter(usable);
  return valid.find(login => login.householdId === session?.householdId) ?? (valid.length === 1 ? valid[0] : undefined);
}
/** Only the household chosen for this session, as stored server-side by the session store. */
export interface PortalSessionChoice { readonly householdId?: string | null }

/**
 * Called only with a gym-bound session's user ID. Never takes a role or household from request input. The principal
 * carries its own saved language (`carryOwnLanguage`), read in the same transaction: a staff user's from their profile,
 * a member login's from its member; the request's language needs no read of its own.
 */
export function createPortalPrincipalLoader(scope = forGym) {
  return (gymId: string, userId: string, session?: PortalSessionChoice): Promise<Principal> => scope(gymId, async tx => {
    const roles = await tx.select({ role: staffRoles.role, language: staffProfiles.language }).from(staffRoles)
      .leftJoin(staffProfiles, and(eq(staffProfiles.gymId, staffRoles.gymId), eq(staffProfiles.userId, staffRoles.userId)))
      .where(eq(staffRoles.userId, userId));
    // Staff identities retain their staff principal, even if they also pay for a household.
    if (roles.length) return carryOwnLanguage({ kind: 'staff', gymId, userId,
      roles: roles.flatMap(row => validRoles.filter(role => role === row.role)) }, gymId, roles[0]!.language);
    const logins = await tx.select({ login: householdUsers, language: members.language }).from(householdUsers)
      .leftJoin(members, and(eq(members.gymId, householdUsers.gymId), eq(members.id, householdUsers.memberId)))
      .where(eq(householdUsers.userId, userId)).orderBy(asc(householdUsers.createdAt), asc(householdUsers.id));
    const login = chosenLogin(logins.map(row => row.login), session);
    if (login) return carryOwnLanguage(memberPrincipal(gymId, userId, login), gymId, logins.find(row => row.login === login)?.language);
    // A signed-in user without a role or a usable household link, or with several links and no current
    // choice, keeps a session with no access: the admin explains it, and the portal offers its picker.
    const [profile] = await tx.select({ language: staffProfiles.language }).from(staffProfiles).where(eq(staffProfiles.userId, userId)).limit(1);
    return carryOwnLanguage({ kind: 'staff', gymId, userId, roles: [] }, gymId, profile?.language);
  });
}

/** The households this signed-in user may choose between in the portal. Staff identities have none. */
export function createPortalHouseholdChoices(scope = forGym) {
  return {
    async list(gymId: string, userId: string) {
      return scope(gymId, async tx => {
        if ((await tx.select({ id: staffRoles.id }).from(staffRoles).where(eq(staffRoles.userId, userId)).limit(1)).length) return [];
        const rows = await tx.select({ login: householdUsers, name: households.name }).from(householdUsers)
          .innerJoin(households, eq(households.id, householdUsers.householdId)).where(eq(householdUsers.userId, userId))
          .orderBy(asc(households.name), asc(households.id));
        return rows.filter(row => usable(row.login)).map(row => ({ householdId: row.login.householdId, name: row.name, role: row.login.scope as 'payer' | 'member' }));
      });
    },
  };
}
