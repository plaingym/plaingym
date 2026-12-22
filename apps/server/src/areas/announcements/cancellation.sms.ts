// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, isNotNull, isNull, like, ne, or } from 'drizzle-orm';
import { classSessions, databaseCode, households, members, smsDeliveries, type Transaction } from '@plaingym/db';
import { AppError } from '@plaingym/shared';
import { createSmsDeliveries, DeliveryError, onceResolver, type MemberSmsOptions, type Sms } from '../../infra/sms/index.js';
import { smsInFlightMs } from '../../infra/sms/deliveries.js';
import { holdGymSettings, readGymSettings } from '../settings/settings.js';
import { memberNoticePhones } from '../members/sms-recipients.js';
import { noticeCapSettings, noticeSender, readNoticePhones, shareNoticeRecipients, type ClassNoticeDeliveryOptions } from '../bookings/bookings.sms.js';
import { createContextTranslator, withLocale, type GymLocale, type Locale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import { readReaderLocale } from '../members/reader-language.js';
import { classWhen } from '../../emails/announcements/when.js';
import messages from '../../../../../locales/en/announcements/cancellation.json' with { type: 'json' };

interface Cancellation { sessionId: string; memberIds: string[]; round?: number | undefined }
export const cancellationSmsKeyPrefix = 'schedule-cancel-sms:';
/**
 * A session's notices are keyed by its ID until it is restored. After its Nth restore, the next cancellation's
 * notices use `<session ID>.<N>`, so they never collide with an earlier cancellation's deliveries.
 */
export const noticeScope = (sessionId: string, round?: number) => round ? `${sessionId}.${round}` : sessionId;
/**
 * A member's own consented phone covering only them isn't told their own name. A household billing
 * phone is marked by its consent household, and always lists who it covers.
 */
export function selfNotice(group: {
  memberIds: readonly string[]; consentMemberIds: readonly string[]; consentHouseholdIds: readonly string[];
}): boolean {
  return group.memberIds.length === 1 && !group.consentHouseholdIds.length
    && group.consentMemberIds.length === 1 && group.consentMemberIds[0] === group.memberIds[0];
}

interface Consent { readonly consentMemberIds: readonly string[]; readonly consentHouseholdIds: readonly string[] }
/** The locale of a class notice text: that of whoever consented for the phone, a member or a household's reader. */
export function readPhoneLocale(tx: Transaction, gymId: string, group: Consent, gym: GymLocale): Promise<Locale> {
  return readReaderLocale(tx, gymId, { memberIds: group.consentMemberIds, householdIds: group.consentHouseholdIds }, gym);
}
/** The reread chose the language a moment ago: a text's last check reads it again only when others now consent for the phone. */
export async function lastCheckLocale(tx: Transaction, gymId: string, now: Consent,
  reread: Consent & { readonly locale: Locale }, gym: GymLocale): Promise<Locale> {
  const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every(id => b.includes(id));
  return same(now.consentMemberIds, reread.consentMemberIds) && same(now.consentHouseholdIds, reread.consentHouseholdIds)
    ? reread.locale : readPhoneLocale(tx, gymId, now, gym);
}

type NoticeRow = Pick<typeof smsDeliveries.$inferSelect, 'key' | 'state' | 'commandResult'>;
/**
 * A class notice text row's `command_result`: `memberIds` is always the reserved group. When the last check narrowed
 * the text, `namedIds` holds the members it named. Rows written before `namedIds` existed hold the named members in
 * `memberIds` after a narrowed accepted send. `holderIds` are the members and households whose notices consent was for
 * the reserved phone, and `reservedAt` is when they were read; a row without them predates them. A retry writes both again.
 */
type NoticeResult = { memberIds: string[]; namedIds?: string[]; holderIds?: string[]; reservedAt?: string };
/** The members a class notice text row named: who its last check named when it narrowed, else its reserved group. */
export const coveredMembers = (row: Pick<NoticeRow, 'commandResult'>) => {
  const result = row.commandResult as NoticeResult | null;
  return result?.namedIds ?? result?.memberIds;
};
/** The member key a class notice text key belongs to, without a regrouped `.<n>` suffix. */
export const memberKey = (key: string) => key.replace(/\.\d+$/, '');
/**
 * A phone group's text is keyed by its first member. When a text under that key that may have gone out (accepted,
 * uncertain or still sending) left the member out (its last check narrowed the group), the member's own later group
 * takes `<key>.<n>`, the smallest n of 2 or more that no such text holds. `previous` must include the rows keyed `<key>.%`.
 */
export function groupKey(previous: readonly NoticeRow[], base: string, anchor: string): string {
  const passedOver = (key: string) => previous.some(row => row.key === key && row.state !== 'not_accepted'
    && coveredMembers(row)?.includes(anchor) === false);
  let key = base;
  for (let n = 2; passedOver(key); n++) key = `${base}.${n}`;
  return key;
}
/**
 * Called in the last check's transaction, which commits before the provider call, so the row holds whom the text
 * named whatever its outcome. A member it left out then gets a key of their own on a retry.
 */
export async function recordNamed(tx: Transaction, gymId: string, id: string,
  reserved: NoticeResult, named: readonly string[]): Promise<void> {
  const same = named.length === reserved.memberIds.length && named.every(memberId => reserved.memberIds.includes(memberId));
  await tx.update(smsDeliveries).set({ commandResult: same ? reserved : { ...reserved, namedIds: [...named] } })
    .where(and(eq(smsDeliveries.gymId, gymId), eq(smsDeliveries.id, id), eq(smsDeliveries.state, 'sending')));
}

/** A member or household with notices consent for its phone, and since when. */
interface Holder { id: string; at: Date }
const consented = (rows: readonly { id: string; at: Date | null }[]) => rows.filter((row): row is Holder => row.at !== null);
/**
 * Holds a phone group's members, and the members who consented for its phone, `FOR SHARE NOWAIT` before the session is
 * locked. An erasure of any of them then either comes first, and the group is read without them, or waits and clears the
 * digest this reservation writes. Other work, such as a member import, locks several members in an order of its own, so
 * waiting for one while holding another could deadlock with it: a busy member is a conflict, and the job's retry reserves.
 */
export async function holdNoticeGroup(tx: Transaction, gymId: string, group: { phoneE164: string; memberIds: readonly string[] }) {
  const atPhone = and(eq(members.phoneE164, group.phoneE164), isNotNull(members.smsNoticesConsentAt));
  const people = await tx.select({ id: members.id, at: members.smsNoticesConsentAt, phoneE164: members.phoneE164 }).from(members)
    .where(and(eq(members.gymId, gymId), isNull(members.anonymizedAt), or(inArray(members.id, [...group.memberIds]), atPhone)))
    .orderBy(members.id).for('share', { noWait: true })
    .catch((error: unknown) => { throw databaseCode(error) === '55P03' ? new AppError('conflict', 'Class text recipients are busy') : error; });
  const homes = await tx.select({ id: households.id, at: households.smsNoticesConsentAt }).from(households)
    .where(and(eq(households.gymId, gymId), eq(households.phoneE164, group.phoneE164), isNotNull(households.smsNoticesConsentAt)));
  return { present: new Set(people.map(person => person.id)),
    holders: consented([...people.filter(person => person.phoneE164 === group.phoneE164), ...homes]) };
}
/** Which of these members and households still consent for their phone. */
async function consentedAmong(tx: Transaction, gymId: string, ids: string[]): Promise<Holder[]> {
  if (!ids.length) return [];
  const people = await tx.select({ id: members.id, at: members.smsNoticesConsentAt }).from(members)
    .where(and(eq(members.gymId, gymId), inArray(members.id, ids)));
  const homes = await tx.select({ id: households.id, at: households.smsNoticesConsentAt }).from(households)
    .where(and(eq(households.gymId, gymId), inArray(households.id, ids)));
  return consented([...people, ...homes]);
}
/** How much older than a reservation a consent must be to count as given before it: longer than a change takes to commit. */
const settledMs = 60_000;
type StoredNotice = typeof smsDeliveries.$inferSelect;
/**
 * The earlier rows that decide whether a phone group may be texted: its own key's, its phone's, and those erasure left
 * without a digest that may have reached its phone.
 *
 * Changing a number always clears its consent, so whoever consented before a row was last reserved, and still does, hasn't
 * changed phone since. When one of the group's holders is such a person, the row reached this phone only if it lists
 * them. Otherwise, when someone the row lists is, its phone is still theirs, and not this one. When neither is known,
 * the row counts as having reached this phone: a phone never gets a second text.
 */
export async function matchingRows(tx: Transaction, gymId: string, previous: readonly StoredNotice[], group: {
  key: string; digest: string; memberIds: readonly string[]; holders: readonly Holder[];
  prefix: string; owned: ReadonlySet<string>; notified: readonly string[];
}): Promise<StoredNotice[]> {
  const holderIds = (row: StoredNotice) => (row.commandResult as NoticeResult | null)?.holderIds;
  const remaining = await consentedAmong(tx, gymId,
    [...new Set(previous.flatMap(row => row.commandDigest === null ? holderIds(row) ?? [] : []))]);
  return previous.filter(row => {
    if (row.key === group.key || row.commandDigest === group.digest) return true;
    if (row.commandDigest !== null) return false;
    const reached = holderIds(row), reservedAt = (row.commandResult as NoticeResult | null)?.reservedAt;
    if (!reached || !reservedAt) {
      // A row from before `holderIds`: its first member's group claims it by key, and the covered IDs stand in for the
      // phone. One without a group snapshot can only prove that a destination in the original roster was covered.
      if (group.owned.has(memberKey(row.key))) return false;
      const snapshot = row.commandResult as NoticeResult | null;
      return snapshot ? snapshot.memberIds.some(id => group.memberIds.includes(id))
        : group.notified.includes(memberKey(row.key).slice(group.prefix.length));
    }
    // Everyone here was already named, at whichever phone.
    if (group.memberIds.every(id => coveredMembers(row)!.includes(id))) return true;
    const unmoved = (holder: Holder) => holder.at.getTime() < Date.parse(reservedAt) - settledMs;
    const here = group.holders.find(unmoved);
    return here ? reached.includes(here.id) : !remaining.some(holder => reached.includes(holder.id) && unmoved(holder));
  });
}

/** A separate keyed send after email; neither channel's suppression nor outcome decides the other. */
export function createCancellationSms(options: ClassNoticeDeliveryOptions) {
  const { scope, clock, settings } = options, deliveries = createSmsDeliveries(options);
  const t = createContextTranslator({ 'announcements/cancellation': messages });
  return {
    async run(notice: Cancellation, gymId: string) {
      if (!options.sms) return;
      const snapshot = await settings.get(gymId);
      const { memberSmsEnabled, timezone } = snapshot;
      if (!memberSmsEnabled) return;
      // Every text of this run reuses one provider resolution and this settings snapshot. Each text's last check
      // still reads the locked settings, so a switch turned off mid-run stops the remaining texts.
      const run = { resolver: onceResolver(options.sms.resolver, gymId), settings: { get: async () => snapshot } };
      // The gym's language and country are read once, as its settings are.
      const gymLocale = await scope(gymId, tx => readGymLocale(tx, gymId));
      const groups = await scope(gymId, tx => readNoticePhones(tx, gymId, notice.memberIds));
      const prefix = `${cancellationSmsKeyPrefix}${noticeScope(notice.sessionId, notice.round)}:`;
      // A notice from before a restore never sends after it, even when the session is cancelled again.
      const isCurrent = <S extends { status: string; restoreCount: number }>(session?: S): session is S =>
        session?.status === 'cancelled' && session.restoreCount === (notice.round ?? 0);
      const keyFor = (memberId: string) => prefix + memberId;
      const owned = new Set(groups.map(group => keyFor(group.memberIds[0]!)));
      let failure: unknown;
      for (const group of groups) {
        try {
          const reservation = await scope(gymId, async tx => {
            // Erasure locks the member before clearing the ledger. Keep that order, even when no booking remains.
            const anchor = group.memberIds[0]!, reservedAt = clock.now().toISOString();
            const { present, holders } = await holdNoticeGroup(tx, gymId, group);
            if (!present.has(anchor)) throw new AppError('conflict', 'Cancellation text recipients changed');
            // Serializes key/destination reservations only; the provider is always outside this transaction.
            const [session] = await tx.select().from(classSessions).where(eq(classSessions.id, notice.sessionId)).for('update');
            if (!isCurrent(session)) return;
            const current = (await readNoticePhones(tx, gymId, group.memberIds)).find(row => row.phoneE164 === group.phoneE164);
            if (!current) return;
            if (current.memberIds[0] !== anchor) throw new AppError('conflict', 'Cancellation text recipients changed');
            const digest = prefix + options.sms!.phoneDigest(current.phoneE164);
            const previous = await tx.select().from(smsDeliveries).where(and(eq(smsDeliveries.gymId, gymId),
              or(eq(smsDeliveries.key, keyFor(anchor)), like(smsDeliveries.key, `${keyFor(anchor)}.%`), eq(smsDeliveries.commandDigest, digest),
                and(like(smsDeliveries.key, prefix + '%'), isNull(smsDeliveries.commandDigest), ne(smsDeliveries.state, 'not_accepted')))));
            const key = groupKey(previous, keyFor(anchor), anchor);
            const matching = await matchingRows(tx, gymId, previous,
              { key, digest, memberIds: current.memberIds, holders, prefix, owned, notified: notice.memberIds });
            if (matching.some(row => row.state === 'sending' && row.updatedAt.getTime() > clock.now().getTime() - smsInFlightMs))
              throw new AppError('conflict', 'Cancellation text is in flight');
            if (matching.some(row => row.state !== 'not_accepted')) return;
            // A definite non-send can be retried, including after the first member in an address group changes. Prefer
            // this group's own key, and never take over a key that another job-start phone group owns.
            const retry = matching.find(row => row.key === key) ?? matching.find(row => !owned.has(memberKey(row.key)));
            // An erased member's digest never comes back under their key. This group's own key takes its phone's again.
            const [updated] = retry ? await tx.update(smsDeliveries).set({ commandDigest: digest }).where(and(eq(smsDeliveries.id, retry.id),
              or(isNotNull(smsDeliveries.commandDigest), eq(smsDeliveries.key, key)))).returning({ key: smsDeliveries.key }) : [];
            const reserved = await deliveries.reserve(tx, gymId, updated?.key ?? key, digest);
            const result = { memberIds: current.memberIds, holderIds: holders.map(holder => holder.id).sort(), reservedAt };
            await deliveries.remember(tx, reserved, result);
            return { reserved, session, result, memberIds: current.memberIds };
          });
          if (!reservation) continue;
          const guarded: Sms = {
            verifyAccount: () => noticeSender(options, gymId, group, undefined, run).verifyAccount(),
            async sendSms() {
              const reread = await scope(gymId, async tx => {
                const [session] = await tx.select({ status: classSessions.status, restoreCount: classSessions.restoreCount })
                  .from(classSessions).where(eq(classSessions.id, notice.sessionId));
                const groups = isCurrent(session) ? await readNoticePhones(tx, gymId, reservation.memberIds) : [];
                const found = groups.find(row => row.phoneE164 === group.phoneE164);
                return { groups, found: found && { ...found, locale: await readPhoneLocale(tx, gymId, found, gymLocale) } };
              });
              const current = reread.found;
              // The retry regroups reserved members who moved to another consented phone since the reservation.
              if (!current && reread.groups.length) throw new DeliveryError('not_accepted', 'Cancellation text recipients moved');
              if (!current) return { status: 'suppressed', reason: 'no_consent' };
              const bodyFor = (locale: Locale, self: boolean, names: readonly string[] = current.memberNames) => withLocale(locale,
                () => t(self ? 'announcements/cancellation:sms_self' : 'announcements/cancellation:sms', {
                  name: reservation.session.name, ...classWhen(reservation.session.startsAt, timezone), names: names.join(', '),
                }));
              let moved = false;
              // Lock order matches promotion and staff cancellation texts: settings key share, session FOR SHARE,
              // then reserved members and their households FOR SHARE NOWAIT so a busy row rolls back and retries.
              const lastCheck: NonNullable<MemberSmsOptions['recheck']> = async tx => {
                moved = false;
                await holdGymSettings(tx, gymId);
                const gym = await readGymSettings(tx, gymId);
                const [session] = await tx.select({ status: classSessions.status, restoreCount: classSessions.restoreCount })
                  .from(classSessions).where(and(eq(classSessions.gymId, gymId), eq(classSessions.id, notice.sessionId))).for('share');
                if (!isCurrent(session)) return 'no_consent';
                if (!(await shareNoticeRecipients(tx, gymId, reservation.memberIds))) return 'no_consent';
                const currentGroups = await memberNoticePhones(tx, gymId, reservation.memberIds);
                const now = currentGroups.find(row => row.phoneE164 === group.phoneE164);
                // Measured against the reserved members: one now at another phone, or back at this phone after the
                // reread left them out (so this text couldn't name them), ends the attempt so the retry regroups.
                if (currentGroups.some(row => row.phoneE164 !== group.phoneE164 && row.memberIds.some(id => reservation.memberIds.includes(id)))
                  || now?.memberIds.some(id => !current.memberIds.includes(id))) {
                  moved = true;
                  return 'phone_changed';
                }
                if (!now || !now.memberIds.length) return 'no_consent';
                await recordNamed(tx, gymId, reservation.reserved.id, reservation.result, now.memberIds);
                return {
                  ...noticeCapSettings(gym),
                  memberIds: now.memberIds,
                  householdIds: now.consentHouseholdIds,
                  body: bodyFor(await lastCheckLocale(tx, gymId, now, current, gymLocale), selfNotice(now),
                    now.memberIds.map(id => current.memberNames[current.memberIds.indexOf(id)]!)),
                };
              };
              // Format all texts in the job's timezone. The last check locks the send settings and recipient.
              const result = await noticeSender(options, gymId, current, lastCheck, run)
                .sendSms({ to: current.phoneE164, body: bodyFor(current.locale, selfNotice(current)) });
              if (moved) throw new DeliveryError('not_accepted', 'Cancellation text recipients moved');
              return result;
            },
          };
          await deliveries.attempt(reservation.reserved, guarded, { to: group.phoneE164, body: '' });
        } catch (error) { failure ??= error; }
      }
      // A failed phone must not strand the rest of the roster. Unknown reservations never send again on retry.
      if (failure) throw failure;
    },
  };
}
