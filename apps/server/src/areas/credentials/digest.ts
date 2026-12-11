// SPDX-License-Identifier: AGPL-3.0-only
// The weekly staff digest: on Monday morning in the gym's zone, to each staff user who manages credentials, what
// expires soon, what lapsed, what waits for review and which coaches lack a credential their classes need. Restricted
// types are never in it, since front desk gets it too.
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, lte } from 'drizzle-orm';
import { classSessions, classSessionTags, credentialRecords, credentialSettings, credentialTypeClassTags, credentialTypes, forGym, members,
  staffProfiles, type Transaction } from '@plaingym/db';
import { canStaff, staffRoles } from '@plaingym/shared';
import { addDays, localDate, localMidnight, startOfWeek } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../core/clock.js';
import { personLocale, withLocale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import { createEmailDeliveries, deliveryAcceptance, recipientDigest } from '../../infra/email/index.js';
import { digestSections, renderCredentialDigest, type DigestLine, type DigestSection } from '../../emails/credentials/reminders.js';
import { readHolderStandings, type CredentialHolderKey, type CredentialRecordRow } from './holders.query.js';
import type { CredentialNoticeOptions } from './reminders.js';
import { credentialDay, isHeld } from './state.js';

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

const holderOf = (record: CredentialRecordRow): CredentialHolderKey =>
  record.memberId ? { kind: 'member', id: record.memberId } : { kind: 'staff', id: record.staffProfileId! };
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

/** The members among `records`' holders who left (cancelled or erased): the digest is about the gym's own people. */
async function formerMembers(tx: Transaction, records: readonly CredentialRecordRow[]) {
  const memberIds = [...new Set(records.flatMap(record => record.memberId ? [record.memberId] : []))];
  if (!memberIds.length) return new Set<string>();
  const rows = await tx.select({ id: members.id, status: members.status, anonymizedAt: members.anonymizedAt }).from(members)
    .where(inArray(members.id, memberIds));
  return new Set(rows.filter(row => row.anonymizedAt || row.status === 'cancelled').map(row => row.id));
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

  // Expiring and lapsed: current records whose expiry falls within the window either side of today.
  // A cancelled or erased member's records are left out of every section.
  const datedRows = expiring.length ? await tx.select().from(credentialRecords).where(and(inArray(credentialRecords.typeId, expiring),
    eq(credentialRecords.status, 'current'), gte(credentialRecords.expiresOn, addDays(today, -digestWindowDays)),
    lte(credentialRecords.expiresOn, addDays(today, digestWindowDays)))).orderBy(asc(credentialRecords.expiresOn), asc(credentialRecords.id)) : [];
  const pendingRows = await tx.select().from(credentialRecords).where(and(inArray(credentialRecords.typeId, typeIds),
    eq(credentialRecords.status, 'pending'))).orderBy(asc(credentialRecords.createdAt), asc(credentialRecords.id));
  const former = await formerMembers(tx, [...datedRows, ...pendingRows]);
  const ours = (row: CredentialRecordRow) => !row.memberId || !former.has(row.memberId);
  const dated = datedRows.filter(ours), pending = pendingRows.filter(ours);
  const standings = await readHolderStandings(tx, { today, typeIds: expiring, includeRestricted: false,
    memberIds: dated.flatMap(row => row.memberId ? [row.memberId] : []),
    staffProfileIds: dated.flatMap(row => row.staffProfileId ? [row.staffProfileId] : []) });
  const deciding = dated.filter(row => standings.get(holderOf(row), row.typeId).record?.id === row.id);

  // Coaches: each coach of a scheduled class in the next 14 days whose type requires a credential they won't hold then.
  const coaching = types.filter(type => type.requiredToCoach !== 'off');
  const coachLines: { holder: CredentialHolderKey; typeId: string; date: string; className: string; classes: number }[] = [];
  if (coaching.length) {
    const sessions = await tx.select({ id: classSessions.id, name: classSessions.name, startsAt: classSessions.startsAt, coachId: classSessions.coachId })
      .from(classSessions).where(and(eq(classSessions.status, 'scheduled'), isNotNull(classSessions.coachId),
        gte(classSessions.startsAt, now), lt(classSessions.startsAt, localMidnight(addDays(today, digestCoachDays), timezone))))
      .orderBy(asc(classSessions.startsAt), asc(classSessions.id));
    const tagged = coaching.some(type => type.requiredToCoach === 'tags') && sessions.length;
    const sessionTags = tagged ? await tx.select({ sessionId: classSessionTags.sessionId, tagId: classSessionTags.tagId }).from(classSessionTags)
      .where(inArray(classSessionTags.sessionId, sessions.map(session => session.id))) : [];
    const typeTags = tagged ? await tx.select({ typeId: credentialTypeClassTags.typeId, tagId: credentialTypeClassTags.tagId })
      .from(credentialTypeClassTags).where(inArray(credentialTypeClassTags.typeId, coaching.map(type => type.id))) : [];
    const coaches = [...new Set(sessions.map(session => session.coachId!))];
    const held = await readHolderStandings(tx, { today, typeIds: coaching.map(type => type.id), includeRestricted: false, staffProfileIds: coaches });
    for (const type of coaching) {
      const tags = new Set(typeTags.filter(row => row.typeId === type.id).map(row => row.tagId));
      const lines = new Map<string, (typeof coachLines)[number]>();
      for (const session of sessions) {
        if (type.requiredToCoach === 'tags' && !sessionTags.some(row => row.sessionId === session.id && tags.has(row.tagId))) continue;
        const holder: CredentialHolderKey = { kind: 'staff', id: session.coachId! }, day = localDate(session.startsAt, timezone);
        const standing = held.get(holder, type.id), record = standing.record;
        if (isHeld(standing.state) && (!record?.expiresOn || record.expiresOn >= day)) continue;
        const line = lines.get(holder.id);
        if (line) line.classes++;
        else lines.set(holder.id, { holder, typeId: type.id, date: day, className: session.name, classes: 1 });
      }
      coachLines.push(...lines.values());
    }
    coachLines.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  }

  const names = await holderNames(tx, [...deciding, ...pending].map(holderOf).concat(coachLines.map(line => line.holder)));
  const line = (holder: CredentialHolderKey, typeId: string, date: string): DigestLine =>
    ({ holder: names.get(nameKey(holder)) ?? '', type: typeName.get(typeId) ?? '', date });
  return {
    expiring: capped(deciding.filter(row => row.expiresOn! >= today).map(row => line(holderOf(row), row.typeId, row.expiresOn!))),
    lapsed: capped(deciding.filter(row => row.expiresOn! < today).reverse().map(row => line(holderOf(row), row.typeId, row.expiresOn!))),
    pending: capped(pending.map(row => line(holderOf(row), row.typeId, localDate(row.createdAt, timezone)))),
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
