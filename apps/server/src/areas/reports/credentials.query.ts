// SPDX-License-Identifier: AGPL-3.0-only
// The credentials report's reads: the gym's live types, its active or frozen members and current staff profiles, and their standings through
// the credentials area's holders query. Reads inside the caller's `forGym` transaction.
import { and, asc, eq, gte, inArray, isNull, lt, lte, type SQL } from 'drizzle-orm';
import { credentialRecords, credentialTypes, members, staffProfiles, staffRoles, type Transaction } from '@plaingym/db';
import type { CredentialState } from '@plaingym/shared/contracts';
import { addDays } from '@plaingym/shared/time';
import { formerFromRows, readHolderStandings, type CredentialRecordRow } from '../credentials/holders.query.js';
import { expiringWindow, recordState } from '../credentials/state.js';

export interface CredentialStandingQuery {
  readonly gymId: string;
  /** The gym-zone day to judge on. */
  readonly today: string;
  /** Restricted types count only for a reader with `credentials.restricted`. */
  readonly includeRestricted: boolean;
  readonly typeId?: string | undefined;
  readonly holder?: 'members' | 'staff' | undefined;
  readonly state?: CredentialState | undefined;
  /** Replaces each type's own expiring window. */
  readonly withinDays?: number | undefined;
}
export interface CredentialStandingType {
  readonly id: string; readonly name: string; readonly holders: 'members' | 'staff' | 'both'; readonly restricted: boolean;
  readonly window: number;
  /** False once the type doesn't expire: its records' kept dates are neither judged, shown nor matched by the date filters. */
  readonly expires: boolean;
  /** False once the type takes no number: its records' kept numbers aren't shown. */
  readonly hasNumber: boolean;
}
export interface CredentialStandingRow {
  readonly holder: { readonly kind: 'member' | 'staff'; readonly id: string; readonly name: string };
  readonly type: CredentialStandingType;
  readonly state: CredentialState;
  readonly record: CredentialRecordRow | null;
}

const forMembers = (type: CredentialStandingType) => type.holders !== 'staff';
const forStaff = (type: CredentialStandingType) => type.holders !== 'members';

/**
 * Every active or frozen member (for member types) and current staff profile (for staff types) with their standing for each live type the
 * reader may see, or only `typeId`'s; null when `typeId` names no such type. `types` is every live type the reader may
 * see, whatever the filter. A type for both lists a staff profile linked to a listed member once, as the member: they
 * share their records. Expiring and expired filters first narrow the holders through the records' expiry index.
 */
export async function readCredentialStandings(tx: Transaction, query: CredentialStandingQuery):
Promise<{ types: CredentialStandingType[]; rows: CredentialStandingRow[] } | null> {
  const typeRows = await tx.select({ id: credentialTypes.id, name: credentialTypes.name, holders: credentialTypes.holders,
    restricted: credentialTypes.restricted, reminderDays: credentialTypes.reminderDays, expires: credentialTypes.expires,
    hasNumber: credentialTypes.hasNumber }).from(credentialTypes)
    .where(and(isNull(credentialTypes.archivedAt), query.includeRestricted ? undefined : eq(credentialTypes.restricted, false)))
    .orderBy(asc(credentialTypes.name), asc(credentialTypes.id));
  const all: CredentialStandingType[] = typeRows.map(row => ({ id: row.id, name: row.name,
    holders: row.holders as CredentialStandingType['holders'], restricted: row.restricted,
    window: query.withinDays ?? expiringWindow({ reminderDays: row.reminderDays }), expires: row.expires,
    hasNumber: row.hasNumber }));
  const types = query.typeId ? all.filter(type => type.id === query.typeId) : all;
  if (query.typeId && !types.length) return null;
  const result = (rows: CredentialStandingRow[]) => ({ types: all, rows });
  const wantMembers = query.holder !== 'staff' && types.some(forMembers);
  const wantStaff = query.holder !== 'members' && types.some(forStaff);
  if (!types.length || (!wantMembers && !wantStaff)) return result([]);

  // Only a holder with a record whose expiry date falls in range can be expiring or expired.
  let narrowed: { memberIds: Set<string>; profileIds: Set<string> } | undefined;
  if (query.state === 'expiring' || query.state === 'expired') {
    const dated = types.filter(type => type.expires);
    if (!dated.length) return result([]);
    const range: SQL = query.state === 'expired' ? lt(credentialRecords.expiresOn, query.today)
      : and(gte(credentialRecords.expiresOn, query.today),
        lte(credentialRecords.expiresOn, addDays(query.today, Math.max(...dated.map(type => type.window)))))!;
    const hits = await tx.selectDistinct({ memberId: credentialRecords.memberId, staffProfileId: credentialRecords.staffProfileId })
      .from(credentialRecords).where(and(eq(credentialRecords.gymId, query.gymId), range, eq(credentialRecords.status, 'current'),
        inArray(credentialRecords.typeId, dated.map(type => type.id))));
    narrowed = { memberIds: new Set(hits.flatMap(hit => hit.memberId ? [hit.memberId] : [])),
      profileIds: new Set(hits.flatMap(hit => hit.staffProfileId ? [hit.staffProfileId] : [])) };
    if (!narrowed.memberIds.size && !narrowed.profileIds.size) return result([]);
  }

  // Every staff profile, as a holder of staff types and as a link from a member to records kept on the profile. A profile
  // holds staff types while its login still has a staff role or it has no login; a former staff member's stays a link only.
  const profiles = wantStaff || narrowed ? await tx.select({ id: staffProfiles.id, name: staffProfiles.displayName,
    memberId: staffProfiles.memberId, userId: staffProfiles.userId, roleId: staffRoles.id })
    .from(staffProfiles).leftJoin(staffRoles, and(eq(staffRoles.gymId, staffProfiles.gymId), eq(staffRoles.userId, staffProfiles.userId)))
    .orderBy(asc(staffProfiles.id)) : [];
  const former = formerFromRows(profiles);
  const memberHits = narrowed ? new Set([...narrowed.memberIds,
    ...profiles.filter(profile => profile.memberId && narrowed.profileIds.has(profile.id)).map(profile => profile.memberId!)]) : undefined;
  // Narrowed holders are picked here rather than in SQL, so no statement carries one parameter per holder.
  const memberRows = wantMembers && (!memberHits || memberHits.size) ? (await tx.select({ id: members.id,
    firstName: members.firstName, lastName: members.lastName }).from(members)
    .where(and(inArray(members.status, ['active', 'frozen']), isNull(members.anonymizedAt))).orderBy(asc(members.id)))
    .filter(member => !memberHits || memberHits.has(member.id)) : [];
  const staffRows = wantStaff ? profiles.filter(profile => !former.has(profile.id) && (!narrowed || narrowed.profileIds.has(profile.id)
    || (profile.memberId !== null && narrowed.memberIds.has(profile.memberId)))) : [];

  const standings = await readHolderStandings(tx, { today: query.today, memberIds: memberRows.map(row => row.id),
    staffProfileIds: staffRows.map(row => row.id), typeIds: types.map(type => type.id), includeRestricted: query.includeRestricted });
  const listedMembers = new Set(memberRows.map(row => row.id));
  const rows: CredentialStandingRow[] = [];
  const add = (holder: CredentialStandingRow['holder'], type: CredentialStandingType) => {
    const standing = standings.get(holder, type.id);
    // A custom window moves a held record between current and expiring only; the deciding record stays the same.
    const state = standing.record && (standing.state === 'current' || standing.state === 'expiring')
      ? recordState(standing.record, query.today, { windowDays: type.window, expires: type.expires }) ?? standing.state : standing.state;
    if (!query.state || query.state === state) rows.push({ holder, type, state, record: standing.record });
  };
  for (const type of types) {
    if (query.holder !== 'staff' && forMembers(type)) for (const member of memberRows)
      add({ kind: 'member', id: member.id, name: `${member.firstName} ${member.lastName}`.trim() }, type);
    if (query.holder !== 'members' && forStaff(type)) for (const profile of staffRows) {
      if (forMembers(type) && query.holder !== 'staff' && profile.memberId && listedMembers.has(profile.memberId)) continue;
      add({ kind: 'staff', id: profile.id, name: profile.name }, type);
    }
  }
  return result(rows);
}
