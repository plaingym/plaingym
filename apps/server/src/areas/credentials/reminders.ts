// SPDX-License-Identifier: AGPL-3.0-only
// Credential expiry reminders: a daily scan per gym takes each due step in the transaction that queues its email, and
// the send job rereads the record before the email goes, so a renewal recorded meanwhile cancels it.
import { and, asc, eq, gt, gte, inArray, isNull, lte } from 'drizzle-orm';
import { credentialRecords, credentialReminderSends, credentialTypes, forGym, members, staffProfiles, uuidv7, writeAudit,
  type Transaction } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import { dateSchema, idSchema } from '@plaingym/shared/contracts';
import { z } from 'zod';
import { clock as defaultClock } from '../../core/clock.js';
import type { GymSettingsAccessor } from '../../core/interfaces/gym-settings.js';
import { personLocale, withLocale, type Locale } from '../../core/language.js';
import { readGymLocale } from '../../core/tenancy-locale.js';
import type { AccountService } from '../../infra/auth/accounts.js';
import { createEmailDeliveries, type Email } from '../../infra/email/index.js';
import { withJobTransaction, type JobContext, type Jobs } from '../../infra/jobs/index.js';
import { renderCredentialReminder } from '../../emails/credentials/reminders.js';
import { readMemberNoticeEmails } from '../bookings/bookings.recipients.js';
import { householdRecipient } from '../members/household-recipient.js';
import { needsGuardian } from '../waivers/snapshot.js';
import { readHolderStandings, recordHolders, waitingMemberStatuses, type CredentialHolderKey,
  type CredentialRecordRow } from './holders.query.js';
import { dueStep, reminderHorizon, reminderSteps, takenForEarlierExpiry } from './reminders.steps.js';
import { credentialDay } from './state.js';

export const credentialReminderJob = 'credentials.reminders.send';
// Read from stored jobs: a newer release may add keys, which this one ignores after a rollback.
// `expiresOn` is the date the step was taken for; a job stored without it sends for the record's date. `sendId` is the
// step's `credential_reminder_sends` row, freed when the job is dropped for a changed date; older jobs carry none.
export const credentialReminderPayload = z.object({ recordId: idSchema, step: z.int().min(0).max(365), expiresOn: dateSchema.optional(),
  sendId: idSchema.optional() });
/**
 * The send job's idempotency key and the email's delivery key: one email per record, expiry date and step, ever. A job
 * stored without the date keeps the key it was queued under, so a retry finds an email it already sent.
 */
export const credentialReminderKey = (recordId: string, expiresOn: string | undefined, step: number) =>
  expiresOn ? `credentials.reminder:${recordId}:${expiresOn}:${step}` : `credentials.reminder:${recordId}:${step}`;
export const credentialReminderMaxAttempts = 12;
const page = 200;

/** What the runtime gives the reminders and the digest. */
export interface CredentialNoticeOptions {
  jobs: Pick<Jobs, 'enqueue'>;
  settings: GymSettingsAccessor;
  accounts: Pick<AccountService, 'staffLogins' | 'userEmail'>;
  /** The gym's SMTP transport (or the demo outbox), its origin and name; null when the gym has no email settings. */
  prepare(gymId: string): Promise<{ email: Email; origin: string; gymName?: string } | null>;
  scope?: typeof forGym;
  clock?: Clock;
}

/** The gym's types that send reminders now: neither restricted, archived nor without an expiry, with a step set. */
export async function remindingTypes(tx: Transaction) {
  const types = await tx.select().from(credentialTypes).where(and(isNull(credentialTypes.archivedAt), eq(credentialTypes.restricted, false),
    eq(credentialTypes.expires, true)));
  return types.filter(type => reminderSteps(type).length > 0);
}

const holderOf = (record: CredentialRecordRow): CredentialHolderKey =>
  record.memberId ? { kind: 'member', id: record.memberId } : { kind: 'staff', id: record.staffProfileId! };

/** Whether the record still decides its holder's standing for its type: a renewal recorded since replaces it. */
async function stillDeciding(tx: Transaction, record: CredentialRecordRow, today: string) {
  const holder = holderOf(record);
  const standings = await readHolderStandings(tx, { today, typeIds: [record.typeId], includeRestricted: false,
    ...holder.kind === 'member' ? { memberIds: [holder.id] } : { staffProfileIds: [holder.id] } });
  return standings.get(holder, record.typeId).record?.id === record.id;
}

/**
 * Where a reminder's holder sends a renewal, with the record's type (and a member's own id, since a portal login can read
 * a household) chosen: the portal's Credentials page for a member, the account page for a staff login.
 */
export function renewalUrl(origin: string, record: Pick<CredentialRecordRow, 'typeId' | 'memberId'>, holder: 'member' | 'staff'): string {
  const url = new URL(holder === 'member' ? '/portal/credentials' : '/admin/account', origin);
  if (holder === 'member' && record.memberId) url.searchParams.set('member', record.memberId);
  url.searchParams.set('type', record.typeId);
  return url.href;
}

type Recipient = { kind: 'member'; memberId: string; to: string; name: string; locale: Locale }
  | { kind: 'staff'; userId: string; name: string; locale: Locale };
/**
 * Who a reminder reaches, read inside forGym: the holder the digest and the Credentials report list the record under
 * (`recordHolders`). A member holder is reached at their own address (else their household's), a minor through the
 * household's payers at its address, and a staff holder at that profile's login. A record on the row of a trial,
 * visitor or prospect member that nobody is listed for reaches that member, and so does one on a member's row listed
 * under a profile without a login, unless the member is cancelled or erased. Null when nobody can get it: no holder, an
 * address opted out or undeliverable, member emails off, or a profile's own record without a login.
 */
async function recipient(tx: Transaction, gymId: string, record: CredentialRecordRow, now: Date, timezone: string,
  memberEmails: boolean): Promise<Recipient | null> {
  const [type] = await tx.select({ holders: credentialTypes.holders }).from(credentialTypes).where(eq(credentialTypes.id, record.typeId));
  if (!type) return null;
  const kinds = { memberTypes: new Set(type.holders === 'staff' ? [] : [record.typeId]), staffTypes: new Set(type.holders === 'members' ? [] : [record.typeId]) };
  const holder = (await recordHolders(tx, [record], kinds))(record)
    ?? (record.memberId ? (await recordHolders(tx, [record], kinds, waitingMemberStatuses))(record) : null);
  if (!holder) return null;
  const gym = await readGymLocale(tx, gymId);
  if (holder.kind === 'staff') {
    const [profile] = await tx.select({ userId: staffProfiles.userId, name: staffProfiles.displayName, language: staffProfiles.language })
      .from(staffProfiles).where(eq(staffProfiles.id, holder.id));
    if (profile?.userId) return { kind: 'staff', userId: profile.userId, name: profile.name, locale: personLocale(profile.language, gym) };
  }
  // A coach without a login is still reached as the member the record sits on, unless their membership ended.
  const memberId = holder.kind === 'member' ? holder.id : record.memberId;
  if (!memberId || !memberEmails) return null;
  const [member] = await tx.select({ householdId: members.householdId, firstName: members.firstName, dateOfBirth: members.dateOfBirth,
    status: members.status, anonymizedAt: members.anonymizedAt }).from(members).where(eq(members.id, memberId));
  if (!member || member.anonymizedAt || member.status === 'cancelled') return null;
  // A known birth date under adult age is a minor; an unknown one counts as an adult, as other member notices do.
  if (member.dateOfBirth && needsGuardian(member.dateOfBirth, now, timezone)) {
    const home = await householdRecipient(tx, gymId, member.householdId);
    return home && !home.suppressed
      ? { kind: 'member', memberId, to: home.email, name: member.firstName, locale: personLocale(home.language, gym) } : null;
  }
  const [reader] = await readMemberNoticeEmails(tx, gymId, [memberId]);
  return reader ? { kind: 'member', memberId, to: reader.address, name: member.firstName, locale: personLocale(reader.language, gym) } : null;
}

export function createCredentialReminders(options: CredentialNoticeOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const deliveries = createEmailDeliveries({ scope, clock });

  /**
   * Takes one step of one record and queues its email, in one transaction: the step's row and the job commit together,
   * so a retried or restarted scan finds the step taken. A step is never taken twice for one expiry date, and an earlier
   * (larger) step is never taken after a later one. Staff can move a record's expiry in place: the steps taken for an
   * earlier date are cleared then, so the new date's steps go once each.
   */
  async function take(gymId: string, timezone: string, record: CredentialRecordRow, step: number, memberEmails: boolean) {
    return withJobTransaction(scope, gymId, async transaction => {
      const { tx } = transaction, now = clock.now();
      const [locked] = await tx.select().from(credentialRecords).where(eq(credentialRecords.id, record.id)).for('update');
      if (!locked?.expiresOn || locked.status !== 'current' || locked.expiresOn !== record.expiresOn) return false;
      const expiresOn = locked.expiresOn;
      const taken = await tx.select({ id: credentialReminderSends.id, step: credentialReminderSends.step, sentAt: credentialReminderSends.sentAt })
        .from(credentialReminderSends).where(eq(credentialReminderSends.recordId, record.id));
      const earlier = taken.filter(row => takenForEarlierExpiry(row.step, credentialDay(row.sentAt, timezone), expiresOn));
      if (taken.some(row => row.step <= step && !earlier.includes(row))) return false;
      // Nobody to reach today leaves the step open: an address added later still gets it while it is due.
      if (!await recipient(tx, gymId, locked, now, timezone, memberEmails)) return false;
      if (earlier.length) await tx.delete(credentialReminderSends).where(inArray(credentialReminderSends.id, earlier.map(row => row.id)));
      const [inserted] = await tx.insert(credentialReminderSends).values({ id: uuidv7(now.getTime()), gymId, recordId: record.id, step,
        sentAt: now, createdAt: now }).onConflictDoNothing().returning({ id: credentialReminderSends.id });
      if (!inserted) return false;
      await writeAudit(tx, { gymId, actorKind: 'system', action: 'credential.reminder.queued', targetType: 'credential_record',
        targetId: record.id, before: null, after: { typeId: record.typeId, step, expiresOn }, occurredAt: now, createdAt: now });
      await options.jobs.enqueue(credentialReminderJob, { recordId: record.id, step, expiresOn, sendId: inserted.id } satisfies z.infer<typeof credentialReminderPayload>,
        { gymId, timezone, idempotencyKey: credentialReminderKey(record.id, expiresOn, step), maxAttempts: credentialReminderMaxAttempts },
        transaction);
      return true;
    });
  }

  /**
   * The daily scan, on the gym's calendar day: each current record of a reminding type that still decides its holder's
   * standing and has reached a step gets that step once. Nothing happens while no type sends reminders, or while the
   * gym has no email settings (no step is taken that could not be sent). Returns how many steps it took, for tests.
   */
  async function remind(gymId: string): Promise<number> {
    const types = await scope(gymId, tx => remindingTypes(tx));
    if (!types.length || !await options.prepare(gymId)) return 0;
    const gym = await options.settings.get(gymId), today = credentialDay(clock.now(), gym.timezone);
    let taken = 0;
    for (const type of types) {
      const steps = reminderSteps(type), horizon = reminderHorizon(steps, today);
      if (!horizon) continue;
      let cursor: string | undefined;
      for (;;) {
        const due = await scope(gymId, async tx => {
          const rows = await tx.select().from(credentialRecords).where(and(eq(credentialRecords.typeId, type.id),
            eq(credentialRecords.status, 'current'), gte(credentialRecords.expiresOn, today), lte(credentialRecords.expiresOn, horizon),
            cursor ? gt(credentialRecords.id, cursor) : undefined)).orderBy(asc(credentialRecords.id)).limit(page);
          const standings = await readHolderStandings(tx, { today, typeIds: [type.id], includeRestricted: false,
            memberIds: rows.flatMap(row => row.memberId ? [row.memberId] : []),
            staffProfileIds: rows.flatMap(row => row.staffProfileId ? [row.staffProfileId] : []) });
          return { last: rows.at(-1)?.id, count: rows.length, records: rows.flatMap(row => {
            const step = dueStep(steps, row.expiresOn!, today);
            return step !== null && standings.get(holderOf(row), type.id).record?.id === row.id ? [{ row, step }] : [];
          }) };
        });
        for (const { row, step } of due.records) if (await take(gymId, gym.timezone, row, step, gym.memberEmailsEnabled)) taken++;
        if (due.count < page) break;
        cursor = due.last;
      }
    }
    return taken;
  }

  /**
   * Frees a step whose send was dropped because staff changed the record's expiry date, so the next scan can take it
   * for the new date: only the row this job was queued from (a step taken again since has a row of its own), and only
   * while no attempt under the old date's key may have reached the holder. Locks the record as `take` does.
   */
  async function freeStep(tx: Transaction, gymId: string, sent: { recordId: string; step: number; takenFor: string; sendId: string }) {
    const delivery = await deliveries.state(tx, gymId, credentialReminderKey(sent.recordId, sent.takenFor, sent.step));
    if (delivery && delivery !== 'not_accepted') return;
    await tx.select({ id: credentialRecords.id }).from(credentialRecords).where(eq(credentialRecords.id, sent.recordId)).for('update');
    await tx.delete(credentialReminderSends).where(and(eq(credentialReminderSends.id, sent.sendId),
      eq(credentialReminderSends.recordId, sent.recordId), eq(credentialReminderSends.step, sent.step)));
  }

  /**
   * Sends one taken step, once: the record must still be current, unexpired, on the expiry date the step was taken for
   * (an edited date gets its own steps, and the step is freed for it) and deciding its holder's standing (a renewal
   * recorded since cancels it), and its type must still send this step. A step whose email can't go (no address now, an
   * opt-out, no email settings) is dropped, not retried.
   */
  async function send(payload: unknown, context: JobContext) {
    const { recordId, step, expiresOn: takenFor, sendId } = credentialReminderPayload.parse(payload), gymId = context.gymId;
    const gym = await options.settings.get(gymId), now = clock.now(), today = credentialDay(now, gym.timezone);
    const found = await scope(gymId, async tx => {
      const [row] = await tx.select({ record: credentialRecords, type: credentialTypes }).from(credentialRecords)
        .innerJoin(credentialTypes, and(eq(credentialTypes.gymId, credentialRecords.gymId), eq(credentialTypes.id, credentialRecords.typeId)))
        .where(eq(credentialRecords.id, recordId));
      if (row && takenFor && row.record.expiresOn !== takenFor) {
        if (sendId) await freeStep(tx, gymId, { recordId, step, takenFor, sendId });
        return null;
      }
      if (!row || row.record.status !== 'current' || !row.record.expiresOn || row.record.expiresOn < today) return null;
      if (!reminderSteps(row.type).includes(step) || !await stillDeciding(tx, row.record, today)) return null;
      const to = await recipient(tx, gymId, row.record, now, gym.timezone, gym.memberEmailsEnabled);
      return to ? { ...row, to } : null;
    });
    if (!found) return;
    const prepared = await options.prepare(gymId);
    if (!prepared) return;
    const address = found.to.kind === 'member' ? found.to.to : await options.accounts.userEmail(gymId, found.to.userId);
    if (!address?.trim()) return;
    const submitUrl = found.type.allowsSelfSubmission ? renewalUrl(prepared.origin,
      { typeId: found.record.typeId, memberId: found.to.kind === 'member' ? found.to.memberId : null }, found.to.kind) : undefined;
    const message = await withLocale(found.to.locale, () => renderCredentialReminder({ gymName: prepared.gymName, timezone: gym.timezone,
      holder: found.to.name, type: found.type.name, expiresOn: found.record.expiresOn!, onDay: step === 0, submitUrl }));
    // An accepted or possibly accepted email under this key is never sent again; a suppressed one is dropped.
    await deliveries.send(gymId, credentialReminderKey(recordId, takenFor, step), prepared.email, { to: address.trim(), ...message });
  }

  return { remind, send };
}
export type CredentialReminders = ReturnType<typeof createCredentialReminders>;

/** Whether any of the gym's types sends reminders, read without the runtime's email pieces. */
export async function anyReminders(gymId: string, scope: typeof forGym = forGym) {
  return (await scope(gymId, tx => remindingTypes(tx))).length > 0;
}
