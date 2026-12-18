// SPDX-License-Identifier: AGPL-3.0-only
// One batch read of every holder's standing per credential type on a day: the record that decides it and its state.
import { and, asc, eq, inArray, isNotNull, isNull, lte, or, type SQL } from 'drizzle-orm';
import { credentialRecords, credentialTypes, members, staffProfiles, staffRoles, type Transaction } from '@plaingym/db';
import type { CredentialState } from '@plaingym/shared/contracts';
import { bestRecord, judging, type Judging } from './state.js';

export type CredentialRecordRow = typeof credentialRecords.$inferSelect;
export type CredentialHolderKey = { readonly kind: 'member'; readonly id: string } | { readonly kind: 'staff'; readonly id: string };
export interface HolderStanding {
  readonly holder: CredentialHolderKey;
  readonly typeId: string;
  readonly state: CredentialState;
  /** The record that decides the state; null when `missing`. */
  readonly record: CredentialRecordRow | null;
}
export interface HolderQuery {
  /** The gym-zone calendar day to judge on (`credentialDay`). */
  readonly today: string;
  readonly memberIds?: readonly string[];
  readonly staffProfileIds?: readonly string[];
  /** Only these types; all of the gym's when absent. */
  readonly typeIds?: readonly string[];
  /** Restricted types count only for a reader with `credentials.restricted`; every caller says which. */
  readonly includeRestricted: boolean;
  /**
   * Judges the records as they stood on `today`, for a day that may be past (a backdated promotion): a record issued
   * after it is left out, one without an issue date counts. A revocation keeps no date, so a record revoked since is
   * still left out.
   */
  readonly asOfDay?: boolean;
}
export interface HolderStandings {
  /** Every requested holder and type with at least one record. */
  readonly entries: readonly HolderStanding[];
  /** One holder's standing for one type: `missing` without a record. */
  get(holder: CredentialHolderKey, typeId: string): HolderStanding;
}
/** The rows a holder's records sit on: a member and the staff profiles linked to it are one holder. */
export interface HolderIdentity { readonly memberId: string | null; readonly staffProfileIds: readonly string[] }

const chunk = 1000;
const key = (holder: CredentialHolderKey, typeId: string) => `${holder.kind}:${holder.id}:${typeId}`;
function pieces<T>(values: Iterable<T>): T[][] {
  const all = [...new Set(values)], out: T[][] = [];
  for (let start = 0; start < all.length; start += chunk) out.push(all.slice(start, start + chunk));
  return out;
}

/**
 * A member with the profiles linked to it, and a profile with the member it is linked to and every profile linked to that
 * member, read in batches: a linked profile reads what its member reads.
 */
async function identities(tx: Transaction, memberIds: readonly string[], profileIds: readonly string[]) {
  const out: { holder: CredentialHolderKey; identity: HolderIdentity }[] = [];
  const profilesOf = new Map<string, string[]>(), memberOf = new Map<string, string | null>();
  const linkedTo = async (ids: Iterable<string>) => {
    for (const piece of pieces(ids)) for (const row of await tx.select({ id: staffProfiles.id, memberId: staffProfiles.memberId })
      .from(staffProfiles).where(inArray(staffProfiles.memberId, piece))) profilesOf.set(row.memberId!, [...profilesOf.get(row.memberId!) ?? [], row.id]);
  };
  await linkedTo(memberIds);
  for (const ids of pieces(profileIds)) for (const row of await tx.select({ id: staffProfiles.id, memberId: staffProfiles.memberId })
    .from(staffProfiles).where(inArray(staffProfiles.id, ids))) memberOf.set(row.id, row.memberId);
  const known = new Set(memberIds);
  await linkedTo([...memberOf.values()].filter((id): id is string => id !== null && !known.has(id)));
  for (const id of new Set(memberIds)) out.push({ holder: { kind: 'member', id }, identity: { memberId: id, staffProfileIds: profilesOf.get(id) ?? [] } });
  for (const id of new Set(profileIds)) if (memberOf.has(id)) {
    const memberId = memberOf.get(id) ?? null;
    out.push({ holder: { kind: 'staff', id }, identity: { memberId, staffProfileIds: memberId ? withProfile(profilesOf.get(memberId) ?? [], id) : [id] } });
  }
  return out;
}
const withProfile = (linked: readonly string[], id: string) => linked.includes(id) ? [...linked] : [...linked, id];

/**
 * The rows one holder reads as theirs: an unlinked profile's own, or the member's and every profile linked to it, for a
 * member or a profile linked to one. `staffProfileId` is the profile asking, kept even when its link changed meanwhile.
 */
export async function linkedIdentity(tx: Transaction, holder: { memberId: string | null; staffProfileId?: string | null }): Promise<HolderIdentity> {
  if (!holder.memberId) return { memberId: null, staffProfileIds: holder.staffProfileId ? [holder.staffProfileId] : [] };
  const linked = (await tx.select({ id: staffProfiles.id }).from(staffProfiles).where(eq(staffProfiles.memberId, holder.memberId))
    .orderBy(asc(staffProfiles.id))).map(profile => profile.id);
  return { memberId: holder.memberId, staffProfileIds: holder.staffProfileId ? withProfile(linked, holder.staffProfileId) : linked };
}

/** Reads inside the caller's `forGym` transaction, so the gym's row-level security bounds it. */
export async function readHolderStandings(tx: Transaction, query: HolderQuery): Promise<HolderStandings> {
  if (query.typeIds && !query.typeIds.length) return standings([]);
  const holders = await identities(tx, query.memberIds ?? [], query.staffProfileIds ?? []);
  const byMember = new Map<string, CredentialHolderKey[]>(), byProfile = new Map<string, CredentialHolderKey[]>();
  for (const { holder, identity } of holders) {
    if (identity.memberId) byMember.set(identity.memberId, [...byMember.get(identity.memberId) ?? [], holder]);
    for (const profile of identity.staffProfileIds) byProfile.set(profile, [...byProfile.get(profile) ?? [], holder]);
  }
  const filters: SQL[] = [];
  if (query.typeIds) filters.push(inArray(credentialRecords.typeId, [...new Set(query.typeIds)]));
  if (!query.includeRestricted) filters.push(eq(credentialTypes.restricted, false));
  if (query.asOfDay) filters.push(or(isNull(credentialRecords.issuedOn), lte(credentialRecords.issuedOn, query.today))!);
  const holderFilters = [...pieces(byMember.keys()).map(ids => inArray(credentialRecords.memberId, ids)),
    ...pieces(byProfile.keys()).map(ids => inArray(credentialRecords.staffProfileId, ids))];
  const judges = new Map<string, Judging>(), grouped = new Map<string, { holder: CredentialHolderKey; typeId: string; records: CredentialRecordRow[] }>();
  for (const holderFilter of holderFilters) {
    const rows = await tx.select({ record: credentialRecords, reminderDays: credentialTypes.reminderDays, expires: credentialTypes.expires })
      .from(credentialRecords)
      .innerJoin(credentialTypes, and(eq(credentialTypes.gymId, credentialRecords.gymId), eq(credentialTypes.id, credentialRecords.typeId)))
      .where(and(holderFilter, ...filters));
    for (const { record, reminderDays, expires } of rows) {
      judges.set(record.typeId, judging({ reminderDays, expires }));
      const targets = new Set([...record.memberId ? byMember.get(record.memberId) ?? [] : [],
        ...record.staffProfileId ? byProfile.get(record.staffProfileId) ?? [] : []]);
      for (const holder of targets) {
        const id = key(holder, record.typeId), group = grouped.get(id) ?? { holder, typeId: record.typeId, records: [] };
        if (!group.records.some(existing => existing.id === record.id)) group.records.push(record);
        grouped.set(id, group);
      }
    }
  }
  return standings([...grouped.values()].map(group => ({ holder: group.holder, typeId: group.typeId,
    ...bestRecord(group.records, query.today, judges.get(group.typeId)!) })));
}

function standings(entries: HolderStanding[]): HolderStandings {
  const index = new Map(entries.map(entry => [key(entry.holder, entry.typeId), entry]));
  return { entries, get: (holder, typeId) => index.get(key(holder, typeId)) ?? { holder, typeId, state: 'missing', record: null } };
}

/**
 * The staff profiles among `profileIds` that are former staff: their login holds no staff role in the gym any more. A
 * profile without a login counts as current, as on the Credentials report. Reads inside the caller's `forGym`.
 */
export async function formerStaffProfiles(tx: Transaction, profileIds: Iterable<string>): Promise<Set<string>> {
  const rows: StaffProfileRoleRow[] = [];
  for (const ids of pieces(profileIds)) rows.push(...await tx.select({ id: staffProfiles.id, userId: staffProfiles.userId, roleId: staffRoles.id })
    .from(staffProfiles).leftJoin(staffRoles, and(eq(staffRoles.gymId, staffProfiles.gymId), eq(staffRoles.userId, staffProfiles.userId)))
    .where(inArray(staffProfiles.id, ids)));
  return formerFromRows(rows);
}

/** A staff profile joined to each staff role its login holds (`roleId` null when it holds none). */
export interface StaffProfileRoleRow { readonly id: string; readonly userId: string | null; readonly roleId: string | null }
/**
 * The rule behind `formerStaffProfiles`, for a caller that already joined profiles to roles in one statement (the
 * Credentials report): a profile is former when its login holds no staff role; one without a login, or any role, is current.
 */
export function formerFromRows(rows: readonly StaffProfileRoleRow[]): Set<string> {
  const former = new Set<string>(), current = new Set<string>();
  for (const row of rows) (row.userId === null || row.roleId !== null ? current : former).add(row.id);
  for (const id of current) former.delete(id);
  return former;
}

/** The member statuses the Credentials report lists: active and frozen. */
export const reportMemberStatuses: ReadonlySet<string> = new Set(['active', 'frozen']);
/** Every member status but cancelled: the digest's waiting-for-review section lists a trial, visitor or prospect too. */
export const waitingMemberStatuses: ReadonlySet<string> = new Set(['prospect', 'trial', 'active', 'frozen', 'visitor']);

/**
 * Which holder each record is listed under, by the rule the Credentials report lists holders by. A member whose status is
 * in `memberStatuses` (active or frozen by default; never an erased one) holds a member type's records, kept on their own row or on a staff profile linked to them,
 * a former one included. A staff type's records go to a current staff profile (a login with a staff role, or none): the
 * profile they sit on, else a current profile linked to the member they sit on, so a cancelled member's records still
 * reach their current coach. A type both hold goes to the member while they are listed, else to the profile. Null when
 * nobody holds it: a member who left, or a staff-only type with no current profile. Reads inside the caller's `forGym`.
 */
export async function recordHolders(tx: Transaction, records: readonly CredentialRecordRow[],
  kinds: { readonly memberTypes: ReadonlySet<string>; readonly staffTypes: ReadonlySet<string> },
  memberStatuses: ReadonlySet<string> = reportMemberStatuses) {
  const profileIds = [...new Set(records.flatMap(record => record.staffProfileId ? [record.staffProfileId] : []))];
  const memberOfProfile = new Map<string, string>();
  for (const ids of pieces(profileIds)) for (const row of await tx.select({ id: staffProfiles.id, memberId: staffProfiles.memberId })
    .from(staffProfiles).where(and(inArray(staffProfiles.id, ids), isNotNull(staffProfiles.memberId)))) memberOfProfile.set(row.id, row.memberId!);
  const memberIds = [...new Set([...records.flatMap(record => record.memberId ? [record.memberId] : []), ...memberOfProfile.values()])];
  const listed = new Set<string>(), linked = new Map<string, string[]>();
  for (const ids of pieces(memberIds)) {
    for (const row of await tx.select({ id: members.id, status: members.status, anonymizedAt: members.anonymizedAt })
      .from(members).where(inArray(members.id, ids))) if (!row.anonymizedAt && memberStatuses.has(row.status)) listed.add(row.id);
    for (const row of await tx.select({ id: staffProfiles.id, memberId: staffProfiles.memberId }).from(staffProfiles)
      .where(inArray(staffProfiles.memberId, ids)).orderBy(asc(staffProfiles.id))) linked.set(row.memberId!, [...linked.get(row.memberId!) ?? [], row.id]);
  }
  const former = await formerStaffProfiles(tx, [...profileIds, ...[...linked.values()].flat()]);
  return (record: CredentialRecordRow): CredentialHolderKey | null => {
    const memberId = record.memberId ?? memberOfProfile.get(record.staffProfileId!) ?? null;
    if (memberId && kinds.memberTypes.has(record.typeId) && listed.has(memberId)) return { kind: 'member', id: memberId };
    if (!kinds.staffTypes.has(record.typeId)) return null;
    const own = record.staffProfileId && !former.has(record.staffProfileId) ? record.staffProfileId : undefined;
    const profileId = own ?? (memberId ? linked.get(memberId)?.find(id => !former.has(id)) : undefined);
    return profileId ? { kind: 'staff', id: profileId } : null;
  };
}

/** Every record on one holder's rows, for a full history read that matches the batch. */
export function holderRecordFilter(identity: HolderIdentity): SQL {
  const filters = [identity.memberId ? eq(credentialRecords.memberId, identity.memberId) : undefined,
    identity.staffProfileIds.length ? inArray(credentialRecords.staffProfileId, [...identity.staffProfileIds]) : undefined]
    .filter((value): value is SQL => !!value);
  if (!filters.length) throw new Error('A holder needs a member or a staff profile');
  return filters.length === 1 ? filters[0]! : or(...filters)!;
}
