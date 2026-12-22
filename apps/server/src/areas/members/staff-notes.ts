// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { householdUsers, members, staffProfiles, staffRoles, type Transaction } from '@plaingym/db';
import { AppError, type StaffRole } from '@plaingym/shared';
import type { MutationContext } from '../../core/interfaces/common.js';
import { readGymTimezone } from '../settings/settings.js';
import { needsGuardian } from '../waivers/snapshot.js';

/** Who reads or changes a member's staff notes: a signed-in staff user, or the app itself (the demo seed). */
export type StaffNotesReader = 'system' | { readonly userId: string; readonly roles: readonly StaffRole[] };
/** Owners and admins open every member's notes, their own included. */
const manages = (roles: readonly string[]) => roles.includes('owner') || roles.includes('admin');

/** The rule needs the login's sign-in address, which gym data access can't read: see `withLoginAddress`. */
class LoginAddressNeeded extends Error {
  constructor(readonly userId: string) { super('The login address is needed'); }
}
/** A login's sign-in address: null when it has none in this gym, undefined while nobody has read it. */
export type LoginAddress = string | null | undefined;
/**
 * Runs `run`, and runs it again with the login's address in the rare case the rule needs it (a payer login that names
 * nobody, beside a recorded child). The address is read between the two, outside any transaction, so `run` has to do all
 * its work in one transaction, which the first run then rolls back.
 */
export async function withLoginAddress<T>(gymId: string, read: (gymId: string, userId: string) => Promise<string | null>,
  run: (address: LoginAddress) => Promise<T>): Promise<T> {
  let userId: string;
  try { return await run(undefined); }
  catch (error) {
    if (!(error instanceof LoginAddressNeeded)) throw error;
    userId = error.userId;
  }
  return run(await read(gymId, userId));
}

interface Person { readonly id: string; readonly email: string | null; readonly dateOfBirth: string | null }
/** What ties a user to one household: their portal login there, and the member of it their staff profile names. */
interface Ties { readonly userId: string; readonly login: { readonly memberId: string | null } | undefined; readonly profileMemberId: string | undefined }
const plainAddress = (value: string) => value.trim().toLowerCase();
/**
 * Whether the member is, or may be, the user. The member their login or staff profile names is. When neither names anyone
 * in the household, a payer login's user may be any member of it but a recorded child, since they may be the child's
 * parent. The child is refused too when their own email is the login's address, or nobody else is in the household.
 */
function mayBe(person: Person, ties: Ties, facts: { child(person: Person): boolean; only: boolean; address: LoginAddress }): boolean {
  if (ties.login?.memberId === person.id || ties.profileMemberId === person.id) return true;
  if (!ties.login || ties.login.memberId || ties.profileMemberId) return false;
  if (!facts.child(person) || facts.only) return true;
  if (!person.email) return false;
  if (facts.address === undefined) throw new LoginAddressNeeded(ties.userId);
  return facts.address !== null && plainAddress(person.email) === plainAddress(facts.address);
}
const childOn = (now: Date, timezone: string) => (person: Person) => person.dateOfBirth !== null && needsGuardian(person.dateOfBirth, now, timezone);
const personFields = { id: members.id, email: members.email, dateOfBirth: members.dateOfBirth };
const liveIn = (householdId: string) => and(eq(members.householdId, householdId), isNull(members.anonymizedAt));

async function mayBeMember(tx: Transaction, gymId: string, memberId: string, userId: string, now: Date, address: LoginAddress) {
  const [person] = await tx.select({ ...personFields, householdId: members.householdId }).from(members).where(eq(members.id, memberId));
  if (!person) throw new AppError('not_found', 'Resource not found');
  // At most one of each: a user has one login per household and one staff profile. A login names only a member of its household.
  const [login] = await tx.select({ memberId: householdUsers.memberId }).from(householdUsers)
    .where(and(eq(householdUsers.householdId, person.householdId), eq(householdUsers.userId, userId)));
  const [profile] = await tx.select({ memberId: members.id }).from(staffProfiles).innerJoin(members, eq(members.id, staffProfiles.memberId))
    .where(and(eq(staffProfiles.userId, userId), eq(members.householdId, person.householdId)));
  if (!login && !profile) return false;
  return mayBe(person, { userId, login, profileMemberId: profile?.memberId }, {
    child: childOn(now, await readGymTimezone(tx, gymId)), only: await tx.$count(members, liveIn(person.householdId)) === 1, address });
}
/** The notes are kept from the person they are about, unless that person is an owner or admin. */
export async function refuseOwnStaffNotes(tx: Transaction, gymId: string, memberId: string, reader: StaffNotesReader, now: Date, address: LoginAddress) {
  if (reader === 'system' || manages(reader.roles)) return;
  if (await mayBeMember(tx, gymId, memberId, reader.userId, now, address))
    throw new AppError('forbidden', 'Staff notes are hidden from the person they are about', { reason: ['own_staff_notes'] });
}
/** Whether the staff notes on the member are kept from the user making this change. */
export async function notesHiddenFromActor(tx: Transaction, context: MutationContext, memberId: string, now: Date, address: LoginAddress) {
  if (context.actor.kind !== 'user') return false;
  const roles = (await tx.select({ role: staffRoles.role }).from(staffRoles).where(eq(staffRoles.userId, context.actor.userId))).map(row => row.role);
  return roles.length > 0 && !manages(roles) && mayBeMember(tx, context.gymId, memberId, context.actor.userId, now, address);
}
/**
 * Refuses a coach's or front desk user's change of their own sign-in address that would open staff notes that may be about
 * them: those on a recorded child whose email is the address they leave, while neither a login nor a staff profile names them.
 */
export async function refuseAddressOpeningNotes(tx: Transaction, change: { gymId: string; userId: string; from: string; to: string; now: Date }) {
  const { gymId, userId, now } = change;
  const roles = (await tx.select({ role: staffRoles.role }).from(staffRoles).where(eq(staffRoles.userId, userId))).map(row => row.role);
  if (!roles.length || manages(roles)) return;
  const logins = await tx.select({ householdId: householdUsers.householdId, memberId: householdUsers.memberId }).from(householdUsers)
    .where(and(eq(householdUsers.userId, userId), isNull(householdUsers.memberId)));
  if (!logins.length) return;
  const [profile] = await tx.select({ memberId: staffProfiles.memberId }).from(staffProfiles).where(eq(staffProfiles.userId, userId));
  const child = childOn(now, await readGymTimezone(tx, gymId));
  for (const login of logins) {
    const people = await tx.select(personFields).from(members).where(liveIn(login.householdId));
    const ties = { userId, login, profileMemberId: people.find(person => person.id === profile?.memberId)?.id };
    const hiddenAs = (person: Person, address: string) => mayBe(person, ties, { child, only: people.length === 1, address });
    if (people.some(person => hiddenAs(person, change.from) && !hiddenAs(person, change.to)))
      throw new AppError('forbidden', 'This change would open staff notes that may be about you', { reason: ['opens_own_notes'] });
  }
}
/** The household's member when they are the only one, whose notes adding a second member may open. */
export async function onlyMember(tx: Transaction, householdId: string): Promise<string | undefined> {
  const people = await tx.select({ id: members.id }).from(members).where(liveIn(householdId)).limit(2);
  return people.length === 1 ? people[0]!.id : undefined;
}
/**
 * The household's logins whose removal lets their user, a coach or front desk user, open staff notes the login keeps from
 * them: those on a member their staff profile doesn't name. `addresses` holds each login's sign-in address by its ID.
 */
export async function loginsHidingStaffNotes(tx: Transaction, gymId: string, householdId: string, addresses: ReadonlyMap<string, string>, now: Date): Promise<ReadonlySet<string>> {
  const roles = await tx.select({ id: householdUsers.id, userId: householdUsers.userId, memberId: householdUsers.memberId, role: staffRoles.role })
    .from(householdUsers).innerJoin(staffRoles, eq(staffRoles.userId, householdUsers.userId)).where(eq(householdUsers.householdId, householdId));
  const managers = new Set(roles.filter(row => manages([row.role])).map(row => row.id));
  const logins = [...new Map(roles.filter(row => !managers.has(row.id)).map(row => [row.id, row])).values()];
  if (!logins.length) return new Set();
  const people = await tx.select(personFields).from(members).where(liveIn(householdId));
  const profiles = new Map((await tx.select({ userId: staffProfiles.userId, memberId: staffProfiles.memberId }).from(staffProfiles)
    .where(inArray(staffProfiles.userId, logins.map(row => row.userId)))).map(row => [row.userId, row.memberId]));
  const child = childOn(now, await readGymTimezone(tx, gymId));
  return new Set(logins.filter((login) => {
    const named = profiles.get(login.userId), profileMemberId = people.find(person => person.id === named)?.id;
    const facts = { child, only: people.length === 1, address: addresses.get(login.id) ?? null };
    return people.some(person => person.id !== profileMemberId && mayBe(person, { userId: login.userId, login, profileMemberId }, facts));
  }).map(login => login.id));
}
