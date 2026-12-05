// SPDX-License-Identifier: AGPL-3.0-only
// Who a sign-in link is for: whether the address is a staff login's, and the locale its email is written in.
import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';
import { authUser, householdUsers, members, staffProfiles, staffRoles } from '@plaingym/db';
import { scopedDatabase, systemDatabase, type Database } from '@plaingym/db/client';
import { personLocale, type Locale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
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
 * Reads the recipient of a sign-in link in one short transaction, with the same reads for every address.
 *
 * The person's own language is a staff user's profile language, else their linked member's; for anyone else the member
 * their portal login is linked to, or without such a link the member with that address. A person with their own
 * language gets it, and anyone else the gym's: like every message to a person, it never takes the asking request's.
 */
export function createSignInRecipientReader(database: () => Database = systemDatabase): SignInRecipientReader {
  return async (gymId, email) => {
    const address = normalizeAddress(email);
    const found = await scopedDatabase(database()).forGym(gymId, async tx => {
      const gym = await readGymLocale(tx, gymId);
      const [user] = await tx.select({ id: authUser.id }).from(authUser).where(eq(authUser.email, address)).limit(1);
      const userId = user?.id ?? nobody;
      const [role] = await tx.select({ id: staffRoles.id }).from(staffRoles)
        .where(and(eq(staffRoles.gymId, gymId), eq(staffRoles.userId, userId))).limit(1);
      const [profile] = await tx.select({ language: staffProfiles.language }).from(staffProfiles)
        .where(and(eq(staffProfiles.gymId, gymId), eq(staffProfiles.userId, userId))).limit(1);
      const [linked] = await tx.select({ language: members.language }).from(householdUsers)
        .innerJoin(members, and(eq(members.gymId, householdUsers.gymId), eq(members.id, householdUsers.memberId)))
        .where(and(eq(householdUsers.gymId, gymId), eq(householdUsers.userId, userId)))
        .orderBy(asc(householdUsers.createdAt), asc(householdUsers.id)).limit(1);
      const [atAddress] = await tx.select({ language: members.language }).from(members)
        .where(and(eq(members.gymId, gymId), eq(members.emailAddress, address), isNull(members.anonymizedAt), isNotNull(members.language)))
        .orderBy(asc(members.createdAt), asc(members.id)).limit(1);
      return { gym, staff: Boolean(role), profile, linked, atAddress };
    });
    const own = found.staff ? found.profile?.language ?? found.linked?.language : (found.linked ?? found.atAddress)?.language;
    return { staff: found.staff, locale: personLocale(own, found.gym) };
  };
}
