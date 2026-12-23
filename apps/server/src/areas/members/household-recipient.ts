// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, inArray, isNotNull, or, type SQL } from 'drizzle-orm';
import { householdUsers, households, leads, members, type Transaction } from '@plaingym/db';
import { clock } from '../../core/clock.js';
import type { LoginIdentity } from '../../infra/auth/login-identities.js';
import { readGymTimezone } from '../settings/settings.js';
import { needsGuardian } from '../waivers/snapshot.js';

export interface HouseholdRecipient {
  /** The household's trimmed billing address. */
  readonly email: string;
  /** A member at that address (or the named member) opted out of email or is undeliverable. */
  readonly suppressed: boolean;
  /**
   * The reader's own language: the named member's, else the choice among the members whose own address is the
   * household's (`addressLanguage`). Null follows the gym's; give it to `personLocale` and render the message under
   * `withLocale`.
   */
  readonly language: string | null;
}

/** A member as the language choice reads them. */
export interface LanguageReader {
  /** Their own language, else the one their lead chose on a public form; null follows the gym's. */
  readonly language: string | null;
  /** Whether a payer login of their household is linked to them. */
  readonly payer: boolean;
}

/**
 * The language of a message to one address (or phone) that several members may share, the one rule every household
 * notice follows. The household's payer decides when at that address: their language, else the gym's. When no payer is
 * there, a language is used only when every member at the address has it, else the gym's. Null is the gym's; so is an
 * address no member is at. Several payers at one address decide together, by the same agreement.
 */
export function addressLanguage(readers: readonly LanguageReader[]): string | null {
  const payers = readers.filter(reader => reader.payer);
  const deciding = payers.length ? payers : readers;
  const first = deciding[0]?.language;
  return first && deciding.every(reader => reader.language === first) ? first : null;
}

/**
 * Members matching `where` in the gym, with what the language choice reads (their household's billing address among
 * it): one row each, oldest first (a stable order, so a retried message reads the same). Erased members are included,
 * since they still count for suppression; callers leave them out of the language choice. It is one query, and a second
 * for the gym's timezone when an age matters, unless the caller passes `gymTimezone`. Called inside forGym.
 */
export async function readLanguageReaders(tx: Transaction, gymId: string, where: SQL | undefined, gymTimezone?: string) {
  // A household whose payer logins are all linked to no member (`/join` and onboarding create them so) has no linked
  // payer to find; its payer at the household's address is the one adult there (`familyAddressLanguage`).
  // (Inside each subquery `household_users` is its own table, not the join below.)
  const payerLogins = (...more: (SQL | undefined)[]) => tx.$count(householdUsers, and(eq(householdUsers.gymId, members.gymId),
    eq(householdUsers.householdId, members.householdId), eq(householdUsers.scope, 'payer'), ...more));
  const rows = await tx.select({ id: members.id, householdId: members.householdId, email: members.email,
    anyPayerLogin: payerLogins(), linkedPayerLogin: payerLogins(isNotNull(householdUsers.memberId)),
    emailAddress: members.emailAddress, firstName: members.firstName, lastName: members.lastName, optOut: members.emailOptOut, deliverable: members.emailDeliverable, anonymizedAt: members.anonymizedAt,
    dateOfBirth: members.dateOfBirth, own: members.language, lead: leads.language, payerLogin: householdUsers.id,
    billing: households.email }).from(members)
    .innerJoin(households, and(eq(households.gymId, members.gymId), eq(households.id, members.householdId)))
    .leftJoin(leads, and(eq(leads.gymId, members.gymId), eq(leads.memberId, members.id)))
    // At most one login per member; only a payer's counts.
    .leftJoin(householdUsers, and(eq(householdUsers.gymId, members.gymId), eq(householdUsers.householdId, members.householdId),
      eq(householdUsers.memberId, members.id), eq(householdUsers.scope, 'payer')))
    .where(and(eq(members.gymId, gymId), where))
    .orderBy(asc(members.createdAt), asc(members.id));
  // The gym's timezone is read only for a member of such a household whose age matters.
  const unlinked = (row: { anyPayerLogin: number; linkedPayerLogin: number }) => row.anyPayerLogin > 0 && row.linkedPayerLogin === 0;
  const timezone = gymTimezone
    ?? (rows.some(row => unlinked(row) && row.dateOfBirth && !row.anonymizedAt) ? await readGymTimezone(tx, gymId) : 'UTC');
  const now = clock.now();
  return rows.map(({ own, lead, payerLogin, dateOfBirth, anyPayerLogin, linkedPayerLogin, ...row }) => ({ ...row, language: own ?? lead,
    payer: payerLogin !== null, unlinkedPayer: unlinked({ anyPayerLogin, linkedPayerLogin }),
    // An unknown birth date counts as an adult here, unlike the waiver's guardian check.
    adult: !dateOfBirth || !needsGuardian(dateOfBirth, now, timezone) }));
}

type Family = Awaited<ReturnType<typeof readLanguageReaders>>;
const folded = (email: string | null | undefined) => email?.trim().toLowerCase() || undefined;

/** The members of `family` who have `address` as their own; erased ones don't count. */
const membersAt = (family: Family, address: string) =>
  family.filter(member => !member.anonymizedAt && folded(member.email) === address);

/**
 * The one adult among the members at a household's address (`there`) who reads for it: not erased, 18 or older, an
 * unknown birth date counting as an adult, and either a linked payer or, when the household has payer logins and none
 * is linked to a member, its payer for being the only adult there. Undefined with no adult or several.
 */
function oneAdult(there: Family) {
  const [adult, ...others] = there.filter(member => member.adult);
  if (!adult || others.length) return undefined;
  return adult.payer || (!there.some(member => member.payer) && adult.unlinkedPayer) ? adult : undefined;
}

/**
 * The choice among one household's members (`family`) whose own address is `address` (`addressLanguage`), where its
 * one adult (`oneAdult`) counts as the payer.
 */
function familyAddressLanguage(family: Family, address: string | undefined) {
  if (!address) return null;
  const there = membersAt(family, address), adult = oneAdult(there);
  return addressLanguage(adult && !adult.payer ? there.map(member => ({ ...member, payer: member === adult })) : there);
}

/**
 * The household's own choice for an email to its billing address (`address`, trimmed and in lower case) when one adult
 * there reads for it: that of its billing notices, null the gym's. Undefined otherwise, so the caller keeps its own
 * rule. `family` is the household's members.
 */
export function oneAdultChoice(family: Family, address: string) {
  return oneAdult(membersAt(family, address)) ? { language: familyAddressLanguage(family, address) } : undefined;
}

/**
 * `oneAdultChoice` for emails members get at their own address, in the order given: `reached` are those members as
 * `readLanguageReaders` read them, and `householdIds` the households whose other members the same email is about.
 * Undefined also when it reaches several households, or a member of another household has the address. Nothing is read
 * for an address that isn't its household's billing address, and the query count doesn't grow with the number of
 * emails. Called inside forGym.
 */
export async function readOneAdultChoices(tx: Transaction, gymId: string,
  emails: readonly ({ address: string; reached: Family; householdIds: readonly string[] } | undefined)[]) {
  const billed = emails.map(email => {
    const [first] = email?.reached ?? [];
    if (!email || !first) return undefined;
    const address = folded(email.address), { householdId } = first;
    return address && folded(first.billing) === address && email.reached.every(member => member.householdId === householdId)
      && email.householdIds.every(id => id === householdId) ? { address, householdId } : undefined;
  });
  const wanted = billed.flatMap(email => email ?? []);
  if (!wanted.length) return billed.map(() => undefined);
  const byHome = new Map<string, Family>(), homesAt = new Map<string, Set<string>>();
  for (const member of await readLanguageReaders(tx, gymId, or(inArray(members.householdId, wanted.map(email => email.householdId)),
    inArray(members.emailAddress, wanted.map(email => email.address))))) {
    const own = byHome.get(member.householdId);
    if (own) own.push(member); else byHome.set(member.householdId, [member]);
    const at = member.anonymizedAt ? undefined : folded(member.email);
    if (at) homesAt.set(at, (homesAt.get(at) ?? new Set()).add(member.householdId));
  }
  return billed.map(email => {
    if (!email || [...homesAt.get(email.address) ?? []].some(id => id !== email.householdId)) return undefined;
    return oneAdultChoice(byHome.get(email.householdId) ?? [], email.address);
  });
}

/** Whether two names are the same person's: ignoring case and extra spaces. */
export const sameName = (one: string, other: string) => plainName(one) === plainName(other);
const plainName = (name: string) => name.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();

/** The users behind the payer logins of a member's household, whose identities `isPayersOwnAddress` needs. Called inside forGym. */
export async function payerLoginUsers(tx: Transaction, gymId: string, memberId: string): Promise<string[]> {
  const rows = await tx.select({ userId: householdUsers.userId }).from(householdUsers)
    .innerJoin(members, and(eq(members.gymId, householdUsers.gymId), eq(members.householdId, householdUsers.householdId)))
    .where(and(eq(householdUsers.gymId, gymId), eq(householdUsers.scope, 'payer'), eq(members.id, memberId)));
  return rows.map(row => row.userId);
}

/**
 * Whether a payer login uses `address`: it signs in with it, or its linked member is among `there`, the members who have
 * it. A login missing from `identities` was linked after they were read, and counts.
 */
export function loginUsesAddress(login: { userId: string; memberId: string | null }, address: string,
  there: readonly { id: string }[], identities: ReadonlyMap<string, LoginIdentity>): boolean {
  const identity = identities.get(login.userId);
  return !identity || folded(identity.email) === address || there.some(member => member.id === login.memberId);
}

/**
 * Whether the member's address is theirs as the household's payer, and no other payer uses it.
 *
 * They hold a payer login linked to them. When none of the household's payer logins is linked to a member (`/join` and
 * payer invitations create them so), being the one adult at the address isn't enough: the contact who joined their
 * children online may be no member, and every child has the contact's address. So exactly one login must also have the
 * member's name; `/join` creates the login with the contact's. A login an invitation created has its address for a name,
 * and names nobody.
 *
 * Another payer uses the address when they sign in with it or their linked member has it. `identities` are read just
 * before this transaction; a login missing from them was linked since, and counts as using the address. Read before an
 * erasure changes the member or deletes the login. Called inside forGym.
 */
export async function isPayersOwnAddress(tx: Transaction, gymId: string, householdId: string, memberId: string,
  identities: ReadonlyMap<string, LoginIdentity>): Promise<boolean> {
  const logins = await tx.select({ id: householdUsers.id, userId: householdUsers.userId, memberId: householdUsers.memberId }).from(householdUsers)
    .where(and(eq(householdUsers.gymId, gymId), eq(householdUsers.householdId, householdId), eq(householdUsers.scope, 'payer')));
  if (!logins.length) return false;
  const family = await readLanguageReaders(tx, gymId, eq(members.householdId, householdId));
  const person = family.find(member => member.id === memberId), address = folded(person?.email);
  if (!person || !address) return false;
  const there = family.filter(member => !member.anonymizedAt && folded(member.email) === address);
  let own = logins.find(login => login.memberId === memberId);
  if (!own && person.unlinkedPayer) {
    const adults = there.filter(member => member.adult);
    const named = logins.filter(login => sameName(identities.get(login.userId)?.name ?? '', `${person.firstName} ${person.lastName}`));
    if (adults.length === 1 && adults[0] === person && named.length === 1) own = named[0];
  }
  if (!own) return false;
  return !logins.some(login => login !== own && loginUsesAddress(login, address, there, identities));
}

/** Called inside forGym. Null when the household has no address. `memberId` names a member who must also be
 * reachable, such as a waiver's signer. Callers decide what a missing or suppressed recipient means. */
export async function householdRecipient(tx: Transaction, gymId: string, householdId: string,
  memberId?: string): Promise<HouseholdRecipient | null> {
  return (await householdRecipients(tx, gymId, [householdId], memberId)).get(householdId) ?? null;
}

/** The same recipient rules for many households, with two queries regardless of the number of households. */
export async function householdRecipients(tx: Transaction, gymId: string, householdIds: readonly string[],
  memberId?: string): Promise<Map<string, HouseholdRecipient | null>> {
  const recipients = new Map<string, HouseholdRecipient | null>();
  const ids = [...new Set(householdIds)];
  if (!ids.length) return recipients;
  const homes = await tx.select({ id: households.id, email: households.email }).from(households)
    .where(and(eq(households.gymId, gymId), inArray(households.id, ids)));
  // Each household's own members, kept in the read's order, so the work grows with the members and not their square.
  const byHome = new Map<string, Family>();
  for (const member of await readLanguageReaders(tx, gymId, inArray(members.householdId, ids))) {
    const own = byHome.get(member.householdId);
    if (own) own.push(member); else byHome.set(member.householdId, [member]);
  }
  // Address suppression is household-local, even when several households share an address.
  for (const home of homes) {
    const email = home.email?.trim();
    if (!email) { recipients.set(home.id, null); continue; }
    const address = email.toLowerCase(), family = byHome.get(home.id) ?? [];
    const named = family.find(member => member.id === memberId);
    const suppressed = family.some(member => (member.optOut || !member.deliverable)
      && (folded(member.email) === address || member.id === memberId));
    // The named member's language wins over the address's choice, even when they have none.
    const language = named ? named.language : familyAddressLanguage(family, address);
    recipients.set(home.id, { email, suppressed, language });
  }
  return recipients;
}

/**
 * The own language of whoever reads a household's message; null follows the gym's. With `memberIds` (the members whose
 * own phone a text reaches, in the caller's order), the first of them with a language; else, and for an email, the
 * choice among the members at the household's billing address (`addressLanguage`). Reads only that household's members.
 */
export async function householdLanguage(tx: Transaction, gymId: string, householdId: string,
  memberIds: readonly string[] = []): Promise<string | null> {
  const family = await readLanguageReaders(tx, gymId, eq(members.householdId, householdId));
  const own = memberIds.map(id => family.find(member => member.id === id && !member.anonymizedAt)?.language).find(Boolean);
  if (own) return own;
  const [home] = await tx.select({ email: households.email }).from(households)
    .where(and(eq(households.gymId, gymId), eq(households.id, householdId)));
  return familyAddressLanguage(family, folded(home?.email));
}

/** A named member's own language (else their lead's), when they belong to the household; null follows the gym's. */
export async function householdMemberLanguage(tx: Transaction, gymId: string, householdId: string,
  memberId: string): Promise<string | null> {
  const [member] = await readLanguageReaders(tx, gymId, and(eq(members.householdId, householdId), eq(members.id, memberId)));
  return member && !member.anonymizedAt ? member.language : null;
}
