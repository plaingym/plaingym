// SPDX-License-Identifier: AGPL-3.0-only
// Who a sign-in link, or another mail about a login, is for: whether the address is a staff login's, and the locale the
// mail is written in.
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';
import { authUser, householdUsers, households, members, staffProfiles, staffRoles, type Transaction } from '@plaingym/db';
import { scopedDatabase, systemDatabase, type Database } from '@plaingym/db/client';
import { personLocale, type Locale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import { addressLanguage, oneAdultChoice, readLanguageReaders } from '../../areas/members/household-recipient.js';
import { readGymTimezone } from '../../areas/settings/settings.js';
import { normalizeAddress } from '../email/index.js';

export interface SignInRecipient {
  /** Whether the address belongs to a staff login of this gym. Anyone else is a member or visitor of the portal. */
  readonly staff: boolean;
  readonly locale: Locale;
}
export type SignInRecipientReader = (gymId: string, email: string) => Promise<SignInRecipient>;

/** No row has this ID: an address without a login runs the same reads as one with a login. */
const nobody = '00000000-0000-0000-0000-000000000000';

/**
 * Reads who an address is, inside the caller's gym transaction, with the same reads for every address.
 *
 * The person's own language is a staff user's profile language, else their linked member's; for anyone else the member
 * their portal login is linked to. Without such a link, when the address is the billing address of the login's own
 * household and one adult there reads for it, that household's choice (`oneAdultChoice`); else the members with that
 * address, chosen among as for a household notice (`addressLanguage`). A member's language is their own, else the one
 * their lead chose on a public form. A person with their own language gets it, and anyone else the gym's: like every
 * message to a person, it never takes the asking request's.
 */
export async function readSignInRecipient(tx: Transaction, gymId: string, email: string): Promise<SignInRecipient> {
  const address = normalizeAddress(email);
  const gym = await readGymLocale(tx, gymId);
  // Read for every address: `readLanguageReaders` would read it only for some households, and take longer for them.
  const timezone = await readGymTimezone(tx, gymId);
  const [user] = await tx.select({ id: authUser.id }).from(authUser).where(eq(authUser.email, address)).limit(1);
  const userId = user?.id ?? nobody;
  const [role] = await tx.select({ id: staffRoles.id }).from(staffRoles)
    .where(and(eq(staffRoles.gymId, gymId), eq(staffRoles.userId, userId))).limit(1);
  const [profile] = await tx.select({ language: staffProfiles.language }).from(staffProfiles)
    .where(and(eq(staffProfiles.gymId, gymId), eq(staffProfiles.userId, userId))).limit(1);
  const [login] = await tx.select({ memberId: householdUsers.memberId }).from(householdUsers)
    .where(and(eq(householdUsers.gymId, gymId), eq(householdUsers.userId, userId), isNotNull(householdUsers.memberId)))
    .orderBy(asc(householdUsers.createdAt), asc(householdUsers.id)).limit(1);
  const [linked] = await readLanguageReaders(tx, gymId, eq(members.id, login?.memberId ?? nobody), timezone);
  const atAddress = await readLanguageReaders(tx, gymId, and(eq(members.emailAddress, address), isNull(members.anonymizedAt)), timezone);
  // The login's own households billing this address: with just one, its choice there; never another household's.
  const billed = (await tx.select({ id: households.id, email: households.email }).from(householdUsers)
    .innerJoin(households, and(eq(households.gymId, householdUsers.gymId), eq(households.id, householdUsers.householdId)))
    .where(and(eq(householdUsers.gymId, gymId), eq(householdUsers.userId, userId))))
    .filter(home => normalizeAddress(home.email ?? '') === address);
  const home = billed.length === 1 ? billed[0] : undefined;
  const family = await readLanguageReaders(tx, gymId, eq(members.householdId, home?.id ?? nobody), timezone);
  const household = home && oneAdultChoice(family, address);
  // Several members may share the address; the household notices' rule chooses among them.
  const member = linked ? linked.language : household ? household.language : addressLanguage(atAddress);
  const own = role ? profile?.language ?? linked?.language : member;
  return { staff: Boolean(role), locale: personLocale(own, gym) };
}

/** Reads the recipient of a sign-in link (`readSignInRecipient`) in one short transaction of its own. */
export function createSignInRecipientReader(database: () => Database = systemDatabase): SignInRecipientReader {
  return (gymId, email) => scopedDatabase(database()).forGym(gymId, tx => readSignInRecipient(tx, gymId, email));
}
