// SPDX-License-Identifier: AGPL-3.0-only
// The weekly staff digest: on Monday morning in the gym's zone, to each staff user who manages credentials, what
// expires soon, what lapsed, what waits for review and which coaches lack a credential their classes need. Restricted
// types are never in it, since front desk gets it too.
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, lte } from 'drizzle-orm';
import { classSessions, credentialRecords, credentialSettings, credentialTypes, forGym, members, staffProfiles, type Transaction } from '@plaingym/db';
import { canStaff, staffRoles } from '@plaingym/shared';
import { addDays, localDate, localMidnight, startOfWeek } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../core/clock.js';
import { personLocale, withLocale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import { createEmailDeliveries, deliveryAcceptance, recipientDigest } from '../../infra/email/index.js';
import { digestSections, renderCredentialDigest, type DigestLine, type DigestSection } from '../../emails/credentials/reminders.js';
import { formerStaffProfiles, readHolderStandings, type CredentialHolderKey, type CredentialRecordRow } from './holders.query.js';
import type { CredentialNoticeOptions } from './reminders.js';
import { unmetCoachingBySession } from './requirements.js';
import { credentialDay } from './state.js';

export const credentialDigestJob = 'credentials.digest';
/** Monday at 08:00 in the gym's zone. */
export const credentialDigestCron = '0 8 * * 1';
/** The staff roles that manage credentials, who get the digest. */
export const digestRoles = staffRoles.filter(role => canStaff([role], 'credentials.manage'));
/** Days ahead and back the expiry sections cover, and ahead for coaches' classes. */
export const digestWindowDays = 30, digestCoachDays = 14;
/** Lines shown per section; the rest are counted. */
export const digestSectionLines = 25;
/** One email per staff address and week, ever. */
export const credentialDigestKey = (week: string, address: string) => `credentials.digest:${week}:${recipientDigest(address)}`;

export type DigestSections = Record<DigestSection, { lines: DigestLine[]; more: number }>;

/** Whether the gym has the digest on; off until it saves it on. */
export async function digestOn(tx: Transaction) {
  const [row] = await tx.select({ on: credentialSettings.staffDigest }).from(credentialSettings).limit(1);
  return row?.on ?? false;
}

const nameKey = (holder: CredentialHolderKey) => `${holder.kind}:${holder.id}`;

/** Every holder's display name: a member's full name, a staff profile's display name. */
async function holderNames(tx: Transaction, holders: readonly CredentialHolderKey[]) {
  const memberIds = [...new Set(holders.filter(holder => holder.kind === 'member').map(holder => holder.id))];
  const profileIds = [...new Set(holders.filter(holder => holder.kind === 'staff').map(holder => holder.id))];
  const names = new Map<string, string>();
  if (memberIds.length) for (const row of await tx.select({ id: members.id, first: members.firstName, last: members.lastName })
    .from(members).where(inArray(members.id, memberIds))) names.set(`member:${row.id}`, `${row.first} ${row.last}`.trim());
  if (profileIds.length) for (const row of await tx.select({ id: staffProfiles.id, name: staffProfiles.displayName })
    .from(staffProfiles).where(inArray(staffProfiles.id, profileIds))) names.set(`staff:${row.id}`, row.name);
  return names;
}

/**
 * Resolves each record's digest holder, or null when the holder left the gym: a cancelled or erased member, or a former
 * staff profile (whose login lost its staff role) unless it is linked to an active or frozen non-erased member and the
 * credential's type is one members hold — in which case the line names the member, as the Credentials report does.
 */
async function digestHolders(tx: Transaction, records: readonly CredentialRecordRow[], memberTypes: ReadonlySet<string>) {
  const profileIds = [...new Set(records.flatMap(record => record.staffProfileId ? [record.staffProfileId] : []))];
  const formerStaff = await formerStaffProfiles(tx, profileIds);
  const linkedMemberOf = new Map<string, string>();
  if (formerStaff.size) for (const row of await tx.select({ id: staffProfiles.id, memberId: staffProfiles.memberId })
    .from(staffProfiles).where(and(inArray(staffProfiles.id, [...formerStaff]), isNotNull(staffProfiles.memberId))))
    linkedMemberOf.set(row.id, row.memberId!);
  const memberIds = [...new Set([...records.flatMap(record => record.memberId ? [record.memberId] : []), ...linkedMemberOf.values()])];
  const left = new Set<string>(), activeLinked = new Set<string>();
  if (memberIds.length) for (const row of await tx.select({ id: members.id, status: members.status, anonymizedAt: members.anonymizedAt })
    .from(members).where(inArray(members.id, memberIds))) {
    if (row.anonymizedAt || row.status === 'cancelled') left.add(row.id);
    if (!row.anonymizedAt && (row.status === 'active' || row.status === 'frozen')) activeLinked.add(row.id);
  }
  return (record: CredentialRecordRow): CredentialHolderKey | null => {
    if (record.memberId) return left.has(record.memberId) ? null : { kind: 'member', id: record.memberId };
    const profileId = record.staffProfileId!;
    if (!formerStaff.has(profileId)) return { kind: 'staff', id: profileId };
    const linked = linkedMemberOf.get(profileId);
    return linked && activeLinked.has(linked) && memberTypes.has(record.typeId) ? { kind: 'member', id: linked } : null;
  };
}

function capped(lines: DigestLine[]) {
  return { lines: lines.slice(0, digestSectionLines), more: Math.max(0, lines.length - digestSectionLines) };
}

/**
 * The digest's sections on `today` (the gym's calendar day), read in one transaction. Only types that are neither
 * restricted nor archived count. A record shows only while it decides its holder's standing, so a recorded renewal
 * takes it out. The coach line reads each type's coaching requirement (all classes, or classes with its tags).
 */
export async function composeDigest(tx: Transaction, today: string, now: Date, timezone: string): Promise<DigestSections> {
  const types = await tx.select().from(credentialTypes).where(and(isNull(credentialTypes.archivedAt), eq(credentialTypes.restricted, false)));
  const typeName = new Map(types.map(type => [type.id, type.name]));
  const empty = Object.fromEntries(digestSections.map(section => [section, { lines: [], more: 0 }])) as unknown as DigestSections;
  if (!types.length) return empty;
  const typeIds = types.map(type => type.id), expiring = types.filter(type => type.expires).map(type => type.id);
  const memberTypes = new Set(types.filter(type => type.holders !== 'staff').map(type => type.id));

  // Expiring and lapsed: current records whose expiry falls within the window either side of today.
  // A cancelled or erased member's records, and an unlinked former staff member's, are left out of these sections.
  const datedRows = expiring.length ? await tx.select().from(credentialRecords).where(and(inArray(credentialRecords.typeId, expiring),
    eq(credentialRecords.status, 'current'), gte(credentialRecords.expiresOn, addDays(today, -digestWindowDays)),
    lte(credentialRecords.expiresOn, addDays(today, digestWindowDays)))).orderBy(asc(credentialRecords.expiresOn), asc(credentialRecords.id)) : [];
  const pendingRows = await tx.select().from(credentialRecords).where(and(inArray(credentialRecords.typeId, typeIds),
    eq(credentialRecords.status, 'pending'))).orderBy(asc(credentialRecords.createdAt), asc(credentialRecords.id));
  const holderOf = await digestHolders(tx, [...datedRows, ...pendingRows], memberTypes);
  const keep = (rows: readonly CredentialRecordRow[]) =>
    rows.flatMap(row => { const holder = holderOf(row); return holder ? [{ row, holder }] : []; });
  const dated = keep(datedRows), pending = keep(pendingRows);
  const standings = await readHolderStandings(tx, { today, typeIds: expiring, includeRestricted: false,
    memberIds: dated.flatMap(({ holder }) => holder.kind === 'member' ? [holder.id] : []),
    staffProfileIds: dated.flatMap(({ holder }) => holder.kind === 'staff' ? [holder.id] : []) });
  const deciding = dated.filter(({ row, holder }) => standings.get(holder, row.typeId).record?.id === row.id);

  // Coaches: each coach of a scheduled class in the next 14 days who won't hold a type the class requires on its day,
  // judged by the same rule as the class's badge and the coach refusal. Restricted types are left out.
  const coachLines: { holder: CredentialHolderKey; typeId: string; date: string; className: string; classes: number }[] = [];
  if (types.some(type => type.requiredToCoach !== 'off')) {
    const sessions = await tx.select({ id: classSessions.id, name: classSessions.name, startsAt: classSessions.startsAt, coachId: classSessions.coachId })
      .from(classSessions).where(and(eq(classSessions.status, 'scheduled'), isNotNull(classSessions.coachId),
        gte(classSessions.startsAt, now), lt(classSessions.startsAt, localMidnight(addDays(today, digestCoachDays), timezone))))
      .orderBy(asc(classSessions.startsAt), asc(classSessions.id));
    const unmet = await unmetCoachingBySession(tx, sessions.map(session => ({ id: session.id, coachId: session.coachId!, startsAt: session.startsAt })),
      { timezone, restricted: false });
    // One line per coach and type: its first class, and how many of the window's classes it covers.
    const lines = new Map<string, (typeof coachLines)[number]>();
    for (const session of sessions) for (const { type } of unmet.get(session.id) ?? []) {
      const key = `${type.id}:${session.coachId!}`, line = lines.get(key);
      if (line) line.classes++;
      else lines.set(key, { holder: { kind: 'staff', id: session.coachId! }, typeId: type.id, date: localDate(session.startsAt, timezone),
        className: session.name, classes: 1 });
    }
    coachLines.push(...lines.values());
  }

  const names = await holderNames(tx, [...deciding, ...pending].map(entry => entry.holder).concat(coachLines.map(line => line.holder)));
  const line = (holder: CredentialHolderKey, typeId: string, date: string): DigestLine =>
    ({ holder: names.get(nameKey(holder)) ?? '', type: typeName.get(typeId) ?? '', date });
  return {
    expiring: capped(deciding.filter(({ row }) => row.expiresOn! >= today).map(({ row, holder }) => line(holder, row.typeId, row.expiresOn!))),
    lapsed: capped(deciding.filter(({ row }) => row.expiresOn! < today).reverse().map(({ row, holder }) => line(holder, row.typeId, row.expiresOn!))),
    pending: capped(pending.map(({ row, holder }) => line(holder, row.typeId, localDate(row.createdAt, timezone)))),
    coaches: capped(coachLines.map(entry => ({ ...line(entry.holder, entry.typeId, entry.date), className: entry.className, classes: entry.classes }))),
  };
}

export function createCredentialDigest(options: CredentialNoticeOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const deliveries = createEmailDeliveries({ scope, clock });

  /**
   * The weekly run. Off until the gym turns it on; nothing is sent when every section is empty or the gym has no email
   * settings. Each address gets one email per week (its Monday), in its own language, so a retry or a late catch-up of
   * the schedule never sends a second. A refused send is retried after the others go. Returns how many it sent.
   */
  async function send(gymId: string): Promise<number> {
    const gym = await options.settings.get(gymId), now = clock.now(), today = credentialDay(now, gym.timezone);
    const composed = await scope(gymId, async tx => await digestOn(tx) ? composeDigest(tx, today, now, gym.timezone) : null);
    if (!composed || digestSections.every(section => !composed[section].lines.length)) return 0;
    const prepared = await options.prepare(gymId);
    if (!prepared) return 0;
    const logins = await options.accounts.staffLogins(gymId, digestRoles);
    const { gymLocale, languages } = await scope(gymId, async tx => ({ gymLocale: await readGymLocale(tx, gymId),
      languages: new Map((logins.length ? await tx.select({ userId: staffProfiles.userId, language: staffProfiles.language }).from(staffProfiles)
        .where(and(inArray(staffProfiles.userId, logins.map(login => login.userId)), isNotNull(staffProfiles.language))) : [])
        .map(row => [row.userId, row.language])) }));
    const week = startOfWeek(today), url = new URL('/admin', new URL(prepared.origin)).href, seen = new Set<string>();
    let failure: unknown, sent = 0;
    for (const login of logins) {
      const address = login.email.trim(), folded = address.toLowerCase();
      if (!address || seen.has(folded)) continue;
      seen.add(folded);
      const message = await withLocale(personLocale(languages.get(login.userId), gymLocale), () => renderCredentialDigest({
        gymName: prepared.gymName, timezone: gym.timezone, week, sections: composed, url }));
      try {
        const result = await deliveries.send(gymId, credentialDigestKey(week, address), prepared.email, { to: address, ...message });
        if (result.status === 'sent') sent++;
      } catch (error) {
        // Possibly delivered: never sent again. A definite refusal is retried with the job.
        if (deliveryAcceptance(error) === 'not_accepted') failure ??= error;
      }
    }
    if (failure !== undefined) throw failure;
    return sent;
  }
  return { send };
}
export type CredentialDigest = ReturnType<typeof createCredentialDigest>;
