// SPDX-License-Identifier: AGPL-3.0-only
import { databaseClock } from '../../lib/database-clock.js';
import { escapeLike } from '../../lib/escape-like.js';
// eslint-disable-next-line database/system-tables -- Reviewed `pinSet` expression over the imported households column, used inside forGym only.
import { and, asc, desc, eq, gt, ilike, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { forGym, members, memberRanks, memberships, households, householdUsers, memberTags, memberTagLinks, signedLinks, signedLinkSessions, waiverSignatures,
  invoices, invoiceLineItems, membershipDiscounts, paymentMethods, unsavedPaymentMethods, classBookings, classSessions, classCreditEntries, classPackSales, attendances,
  announcementRecipients, announcementOptOuts, staffProfiles, leads, leadContacts, publicRequests, privateBookings, privateCreditEntries, privateLessonPackSales, databaseCode, revisionGuard, assertRevised, RevisionConflictError, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { normalizePhone } from '@plaingym/shared/phone';
import { localDate } from '@plaingym/shared/time';
import type { MutationContext } from '../../core/interfaces/common.js';
import { forgetErasedAddressDigests, hearsAnnouncements, keepAnnouncementOptOut, optedOutOfAnnouncements } from '../announcements/erasure.js';
import { clock as defaultClock } from '../../core/clock.js';
import { hashHouseholdPin, verifyHouseholdPin, type HouseholdPinSecret } from './pin.js';
import { withJobTransaction, type Jobs, type JobTransaction } from '../../infra/jobs/index.js';
import { logError } from '../../core/log.js';
import { lockWithoutWaiting, restartWhileBusy } from './erasure-locks.js';
import { billingEmailQueuedAction, clearBillingEmailJob, eraseCreditReasons, recordBillingEmailQueued, recordErasedCustomer, redactCustomerJob, releaseErasedFilesJob } from './erasure-redaction.js';
import { billingEmailDigest, billingEmailKeyId, contactNameDigest, contactPhoneDigests } from '../../infra/payments/index.js';
import { createLoginIdentityReader, type LoginIdentity, type LoginIdentityReader } from '../../infra/auth/login-identities.js';
import { isPayersOwnAddress, loginUsesAddress, payerLoginUsers, sameName } from './household-recipient.js';
import { detachJob } from '../billing/payments.mutations.js';
import { unscheduled } from '../billing/memberships.plan-change.js';
import { endDiscount } from '../billing/discounts/apply.js';
import { forgetHouseholdCustomers } from '../billing/customer-adoption.js';
import { promoteWaitlistForMember, type PromotionNoticeOptions } from '../bookings/bookings.js';
import { portalMayBook } from '../bookings/bookings.rules.js';
import { queueErasedMemberCancellations } from '../privates/erasure.js';
import { eraseMemberCredentials, keepStaffCredentials } from '../credentials/erasure.js';
import { createPortalInvitationStore } from '../../infra/auth/portal-invitations.js';
import { notesHiddenFromActor, onlyMember, refuseOwnStaffNotes, withLoginAddress, type LoginAddressReader, type StaffNotesReader } from './staff-notes.js';
import type { PhotoSource } from './photos.js';
import { readBirthdays } from './birthdays.js';
import { needsGuardian } from '../waivers/snapshot.js';
import { lockMemberForWrite, memberWriteScope, smsState, smsPhoneChange, readPhoneCountry, withoutSmsColumns, clearedMemberSms, clearedHouseholdSms, auditSmsCleared, auditSmsConsent, type SmsSource } from './member-write.js';
import { readGymSettings, readGymTimezone } from '../settings/settings.js';
import { clearSmsOptOut, forgetUnheldSmsOptOut, readSmsOptedOut } from './sms-opt-out.js';
import { deleteAnnouncementOptOuts, readAnnouncementOptOut } from './announcement-opt-out.js';

/** The queue and gym timezone an erasure's cleanup jobs are inserted with. */
export interface ErasureQueue { jobs: Pick<Jobs, 'enqueue'>; timezone: string }
/** Where a member's own language was changed: the member page, the portal, or kept from the visitor's choice at sign-in. */
export type LanguageSource = 'staff' | 'portal' | 'sign_in';

/** Expires the Checkout a held invoice of an erased household still stores, after the erasure commits (payload `{ invoiceId, sessionId }`). */
export const releaseErasedCheckoutJob = 'members.erasure.release_checkout';

// Deliberate projections keep medical notes and credentials out of every normal roster.
const memberFields = { id: members.id, householdId: members.householdId, firstName: members.firstName,
  phoneE164: members.phoneE164, smsNoticesConsentAt: members.smsNoticesConsentAt, smsNoticesConsentSource: members.smsNoticesConsentSource,
  smsAnnouncementsConsentAt: members.smsAnnouncementsConsentAt, smsAnnouncementsConsentSource: members.smsAnnouncementsConsentSource,
  lastName: members.lastName, email: members.email, phone: members.phone, photoKey: members.photoKey,
  dateOfBirth: members.dateOfBirth, status: members.status, emergencyContacts: members.emergencyContacts,
  emailOptOut: members.emailOptOut, emailDeliverable: members.emailDeliverable, leaderboardHidden: members.leaderboardHidden,
  leaderboardPhoto: members.leaderboardPhoto, language: members.language, anonymizedAt: members.anonymizedAt, revision: members.revision, createdAt: members.createdAt };
const staffNotesFields = { id: members.id, staffNotes: members.staffNotes, revision: members.revision };
const householdFields = { id: households.id, name: households.name, email: households.email,
  phoneE164: households.phoneE164, smsNoticesConsentAt: households.smsNoticesConsentAt, smsNoticesConsentSource: households.smsNoticesConsentSource,
  phone: households.phone, address: households.address, revision: households.revision, createdAt: households.createdAt,
  // Only whether a PIN is set; the hash itself never leaves the database.
  pinSet: sql<boolean>`(${households.pinHash} is not null)` };
const billingFields = { id: households.id, billingDay: households.billingDay,
  familyDiscountBasisPoints: households.familyDiscountBasisPoints, collection: households.collection, revision: households.revision };
const tagFields = { id: memberTags.id, name: memberTags.name, color: memberTags.color, revision: memberTags.revision, createdAt: memberTags.createdAt };
const linkFields = { id: memberTagLinks.id, memberId: memberTagLinks.memberId, tagId: memberTagLinks.tagId, createdAt: memberTagLinks.createdAt };
const member = (row: Record<string, unknown>, country?: string | null) => c.memberSchema.parse({
  ...withoutSmsColumns(row), createdAt: (row.createdAt as Date).toISOString(), anonymizedAt: (row.anonymizedAt as Date | null)?.toISOString() ?? null,
  sms: smsState(row as Parameters<typeof smsState>[0], row.phone as string | null, country),
  emergencyContacts: c.emergencyContactReadSchema.array().parse(row.emergencyContacts),
});
const household = (row: Record<string, unknown>, country?: string | null) => c.householdSchema.parse({ ...withoutSmsColumns(row), createdAt: (row.createdAt as Date).toISOString(),
  sms: smsState(row as Parameters<typeof smsState>[0], row.phone as string | null, country),
  address: c.readHouseholdAddress(row.address) });
const tag = (row: Record<string, unknown>) => c.memberTagSchema.parse({ ...row, createdAt: (row.createdAt as Date).toISOString() });
const link = (row: Record<string, unknown>) => c.memberTagLinkSchema.parse({ ...row, createdAt: (row.createdAt as Date).toISOString() });
function missing<T>(row: T | undefined): T { if (!row) throw new AppError('not_found', 'Resource not found'); return row; }
function editable(row: { anonymizedAt: Date | null }) {
  if (row.anonymizedAt) throw new AppError('conflict', 'Anonymized profiles cannot be edited');
}
const search = (value: string) => '%' + escapeLike(value) + '%';

/** Returns the IDs of the profiles it unlinked, which stay locked until the transaction ends. */
async function unlinkStaffProfiles(tx: Transaction, memberId: string): Promise<string[]> {
  const profiles = await tx.select({ id: staffProfiles.id, revision: staffProfiles.revision }).from(staffProfiles)
    .where(eq(staffProfiles.memberId, memberId)).orderBy(asc(staffProfiles.id)).for('update');
  for (const profile of profiles) await tx.update(staffProfiles).set({ memberId: null, revision: profile.revision + 1 })
    .where(eq(staffProfiles.id, profile.id));
  return profiles.map(profile => profile.id);
}
type Phone = { phone: string | null; phoneE164: string | null };
type Contact = Phone & { name: string };
/**
 * Whether the household's contact name and phone are the erased member's: the name ignoring case and extra spaces, the
 * phone by its international form or, when either has none, by its digits. Joining online gives every member the
 * contact's phone, so one that a member who stays (`others`) has too is the erased member's only when the name is.
 */
function matchingContact(home: Contact, person: Contact, others: readonly Phone[], country: string | null): { name: boolean; phone: boolean } {
  const digits = (contact: Phone) => contact.phone?.replace(/\D/g, '') ?? '';
  const international = (contact: Phone) => contact.phoneE164 ?? normalizePhone(contact.phone, country);
  const isHomePhone = (contact: Phone) => {
    const [homePhone, phone] = [international(home), international(contact)];
    return homePhone && phone ? homePhone === phone : digits(home) !== '' && digits(home) === digits(contact);
  };
  const name = sameName(home.name, person.name);
  return { name, phone: isHomePhone(person) && (name || !others.some(isHomePhone)) };
}
async function queueReleasedFiles(transaction: JobTransaction, cleanup: ErasureQueue, files: string[], key: string, now: Date) {
  if (files.length) await cleanup.jobs.enqueue(releaseErasedFilesJob, { keys: files }, {
    gymId: transaction.gymId, timezone: cleanup.timezone, maxAttempts: 12,
    idempotencyKey: key, runAt: new Date(now.getTime() + 60_000),
  }, transaction);
}
/** Revokes the member's pending portal invitations and removes the sign-in of each login unlinked here that nothing else uses (`infra/auth/erased-login-cleanup.ts`). */
export const removeErasedLoginsJob = 'members.erasure.remove_logins';
export async function queueErasedLogins(transaction: JobTransaction, cleanup: ErasureQueue, key: string,
  erased: { householdId: string; memberId: string; household: boolean; erasedAt: Date; userIds: readonly string[] }) {
  await cleanup.jobs.enqueue(removeErasedLoginsJob, { ...erased, userIds: [...new Set(erased.userIds)], erasedAt: erased.erasedAt.toISOString() },
    { gymId: transaction.gymId, timezone: cleanup.timezone, maxAttempts: 12, idempotencyKey: key }, transaction);
}
/**
 * `pinSecret` resolves the gym's random key (`areas/settings/gym-keys.ts`); without it, setting a PIN fails closed.
 * `loginIdentities` reads the household's payer logins for an erasure, by default on the authentication pool.
 * `withLoginEmail` opens a transaction that can read a login's sign-in address, for the staff notes' rule (`staff-notes.ts`).
 */
export interface MembersOptions extends PromotionNoticeOptions { scope?: typeof forGym; clock?: Clock; pinSecret?: HouseholdPinSecret; billingEmailSecret?: string;
  loginIdentities?: LoginIdentityReader; withLoginEmail?: ReturnType<typeof createPortalInvitationStore>['withLoginEmail'] }
export function createMembersService(options: MembersOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock, loginIdentities = options.loginIdentities ?? createLoginIdentityReader();
  /** One transaction that asks the staff notes' rule, run instead in one that can read the login's address when the rule needs it. */
  const notesScope = <T>(gymId: string, run: (tx: Transaction, addressOf: LoginAddressReader) => Promise<T>) =>
    withLoginAddress(() => scope(gymId, tx => run(tx, undefined)), () => (options.withLoginEmail ?? createPortalInvitationStore().withLoginEmail)(gymId, run));
  const phoneCountry = (tx: Transaction, gymId: string, phones: readonly (string | null | undefined)[]) =>
    readPhoneCountry(phones, async () => (await readGymSettings(tx, gymId)).address.country);
  const audit = (tx: Transaction, context: MutationContext, action: string, targetType: string, targetId: string, before?: Record<string, string | null>, after?: Record<string, string | boolean | null>) =>
    writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
      ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
      action, targetType, targetId, occurredAt: clock.now(), ...(before ? { before } : {}), ...(after ? { after } : {}) }); // No PII or PINs in the append-only log.
  /** Each change of the leaderboard flag has its own audit row, naming where it was made. */
  const auditLeaderboardHidden = (tx: Transaction, context: MutationContext, id: string, hidden: boolean, source: SmsSource) =>
    audit(tx, context, 'member.leaderboard_hidden_changed', 'member', id, { hidden: String(!hidden) }, { hidden: String(hidden), changeSource: source });
  /** Each change of the leaderboard photo opt-in has its own audit row, naming where it was made. */
  const auditLeaderboardPhoto = (tx: Transaction, context: MutationContext, id: string, showPhoto: boolean, source: SmsSource) =>
    audit(tx, context, 'member.leaderboard_photo_changed', 'member', id, { showPhoto: String(!showPhoto) }, { showPhoto: String(showPhoto), changeSource: source });
  /** Each change of a member's own language has its own audit row: that it changed and where it was made, never the tag (erasure keeps audits). */
  const auditLanguage = (tx: Transaction, context: MutationContext, id: string, source: LanguageSource) =>
    audit(tx, context, 'member.language_changed', 'member', id, undefined, { changeSource: source });
  /** Staff may turn a member's photo opt-in off but never on: only the member, or the payer for a child, opts in. */
  const refuseOptIn = () => { throw new AppError('forbidden', 'Members opt in to showing their photo themselves'); };
  /** A sent date of birth may not be after the gym's local date. One already stored stays until it is sent again. */
  const refuseFutureBirthDate = async (tx: Transaction, gymId: string, date: string | null | undefined) => {
    if (date && date > localDate(clock.now(), await readGymTimezone(tx, gymId)))
      throw new AppError('invalid_request', 'Date of birth cannot be after today', { fields: ['dateOfBirth'] });
  };
  /**
   * Mail to an address is held back while any member there opted out or it can't be delivered to, and announcements also
   * while one opted out of those only. When one of them is erased or deleted, the household's members who stay at the
   * address take all three over, each with its own audit. Another household never changes. Called with the household
   * locked, so those rows are locked without waiting, and before the leaving member's announcement opt-out is deleted.
   */
  const keepAddressSuppressed = async (tx: Transaction, context: MutationContext, householdId: string, leavingId: string,
    leaving: { emailAddress: string | null; emailOptOut: boolean; emailDeliverable: boolean }) => {
    if (!leaving.emailAddress) return;
    const atAddress = and(eq(members.householdId, householdId), ne(members.id, leavingId), eq(members.emailAddress, leaving.emailAddress), isNull(members.anonymizedAt));
    if (await optedOutOfAnnouncements(tx, leavingId)) for (const other of await lockWithoutWaiting(tx, members, and(atAddress, hearsAnnouncements(tx)), 'update')) {
      await keepAnnouncementOptOut(tx, context.gymId, other, clock.now());
      await audit(tx, context, 'member.email_suppression_kept', 'member', other, undefined, { announcementOptOut: true });
    }
    if (!leaving.emailOptOut && leaving.emailDeliverable) return;
    const optOut = leaving.emailOptOut, undeliverable = !leaving.emailDeliverable;
    const others = await lockWithoutWaiting(tx, members, and(atAddress,
      or(optOut ? eq(members.emailOptOut, false) : undefined, undeliverable ? eq(members.emailDeliverable, true) : undefined)), 'update');
    for (const other of others) {
      await tx.update(members).set({ ...(optOut ? { emailOptOut: true } : {}), ...(undeliverable ? { emailDeliverable: false } : {}),
        revision: sql`${members.revision} + 1` }).where(eq(members.id, other));
      await audit(tx, context, 'member.email_suppression_kept', 'member', other, undefined,
        { ...(optOut ? { emailOptOut: true } : {}), ...(undeliverable ? { emailDeliverable: false } : {}) });
    }
  };
  /** Refuses a change that would let a coach or front desk user open the staff notes that may be about them. */
  const refuseOpeningNotes = () => { throw new AppError('forbidden', 'An owner or admin makes this change', { reason: ['opens_own_notes'] }); };
  /** A member-only login is an adult's: its member keeps an adult birth date until the login is revoked. */
  const keepAdultLogin = async (tx: Transaction, gymId: string, id: string, date: string | null) => {
    if (needsGuardian(date, clock.now(), await readGymTimezone(tx, gymId))
      && await tx.$count(householdUsers, and(eq(householdUsers.memberId, id), eq(householdUsers.scope, 'member'))))
      throw new AppError('invalid_request', 'A member with their own portal login needs an adult date of birth', { reason: ['member_login_birth_date'] });
  };
  const getMemberRow = async (tx: Transaction, id: string) => missing((await tx.select(memberFields).from(members).where(eq(members.id, id)))[0]);
  const getHouseholdRow = async (tx: Transaction, id: string) => missing((await tx.select(householdFields).from(households).where(eq(households.id, id)).for('update'))[0]);
  async function freeUpcomingPlaces(tx: Transaction, memberId: string, now: Date, context: MutationContext, mode: 'cancel' | 'delete' = 'cancel') {
    const sessions = await tx.selectDistinct({ id: classBookings.sessionId }).from(classBookings)
      .innerJoin(classSessions, and(eq(classSessions.gymId, classBookings.gymId), eq(classSessions.id, classBookings.sessionId)))
      .where(and(eq(classBookings.memberId, memberId), inArray(classBookings.status, ['booked', 'waitlisted']), gt(classSessions.startsAt, now)))
      .orderBy(asc(classBookings.sessionId));
    const freedSessionIds: string[] = [];
    for (const session of sessions) {
      const [upcoming] = await tx.select({ id: classSessions.id }).from(classSessions)
        .where(and(eq(classSessions.id, session.id), gt(classSessions.startsAt, now))).for('update');
      if (!upcoming) continue;
      // Deletion removes the bookings below; no cancellation event should refer to a removed booking.
      if (mode === 'delete') { freedSessionIds.push(session.id); continue; }
      const cancelled = await tx.update(classBookings).set({ status: 'cancelled', waitlistPosition: null, cancelledAt: now })
        .where(and(eq(classBookings.sessionId, session.id), eq(classBookings.memberId, memberId),
          inArray(classBookings.status, ['booked', 'waitlisted']))).returning({ id: classBookings.id });
      if (cancelled.length) freedSessionIds.push(session.id);
      for (const booking of cancelled) await audit(tx, context, 'booking.cancelled', 'class_booking', booking.id);
    }
    return freedSessionIds;
  }
  const service = {
    async listMembers(gymId: string, input: c.MemberListQuery) {
      const query = c.memberListQuerySchema.parse(input);
      return scope(gymId, async (tx) => {
        const tagged = query.tagId ? tx.select({ id: memberTagLinks.memberId }).from(memberTagLinks).where(eq(memberTagLinks.tagId, query.tagId)) : undefined;
        const where = and(query.householdId ? eq(members.householdId, query.householdId) : undefined,
          query.status ? eq(members.status, query.status) : undefined, tagged ? inArray(members.id, tagged) : undefined,
          query.checkInEligible ? isNull(members.anonymizedAt) : undefined, query.checkInEligible ? ne(members.status, 'cancelled') : undefined,
          ...((query.search?.trim().split(/\s+/).filter(Boolean) ?? []).map((word) =>
            or(ilike(members.firstName, search(word)), ilike(members.lastName, search(word)), ilike(members.email, search(word))))));
        if (query.householdId) await getHouseholdRow(tx, query.householdId);
        if (query.tagId) missing((await tx.select({ id: memberTags.id }).from(memberTags).where(eq(memberTags.id, query.tagId)))[0]);
        const total = await tx.$count(members, where);
        const rows = await tx.select(memberFields).from(members).where(where).orderBy(asc(members.lastName), asc(members.firstName), asc(members.id)).limit(query.limit).offset(query.offset);
        // Only national phone numbers need the gym's default region.
        const country = await phoneCountry(tx, gymId, rows.map(row => row.phone));
        return { data: rows.map(row => member(row, country)), pagination: { limit: query.limit, offset: query.offset, total } };
      });
    },
    async getMember(gymId: string, id: string) { return scope(gymId, async (tx) => {
      const row = await getMemberRow(tx, id), read = member(row, await phoneCountry(tx, gymId, [row.phone]));
      // The form's choice is what their notices use while they have none saved, so the gym default option names it even
      // while one is saved; an erased member keeps no language.
      const lead = row.anonymizedAt ? null
        : (await tx.select({ language: leads.language }).from(leads).where(eq(leads.memberId, id)))[0]?.language ?? null;
      // The stored number first: the opt-out writes the stored number; older records may have none.
      return { ...read, leadLanguage: lead, announcementOptOut: await readAnnouncementOptOut(tx, id), sms: { ...read.sms, optedOutAt: read.sms.phoneE164 ? await readSmsOptedOut(tx, 'member', id, row.phoneE164 ?? read.sms.phoneE164) : null } };
    }); },
    async createMember(context: MutationContext, input: c.CreateMemberRequest) {
      const data = c.createMemberRequestSchema.parse(input);
      if (data.photoKey) throw new AppError('invalid_request', 'Use the photo upload endpoint');
      return notesScope(context.gymId, async (tx, addressOf) => {
        await getHouseholdRow(tx, data.householdId);
        await refuseFutureBirthDate(tx, context.gymId, data.dateOfBirth);
        const country = await phoneCountry(tx, context.gymId, [data.phone]), now = clock.now(), only = await onlyMember(tx, data.householdId);
        const notesHidden = !!only && await notesHiddenFromActor(tx, context, only, now, addressOf);
        const row = missing((await tx.insert(members).values({ ...data, phoneE164: normalizePhone(data.phone, country), id: uuidv7(), gymId: context.gymId, createdAt: now }).returning(memberFields))[0]);
        // A second member would open the notes on a recorded child who, as the only one, may be this user.
        if (notesHidden && !await notesHiddenFromActor(tx, context, only, now, addressOf)) refuseOpeningNotes();
        await audit(tx, context, 'member.created', 'member', row.id); return member(row, country);
      });
    },
    async updateMember(context: MutationContext, id: string, input: c.UpdateMemberRequest, source: SmsSource = 'staff') {
      const { revision, ...changes } = c.updateMemberRequestSchema.parse(input);
      if (changes.photoKey) throw new AppError('invalid_request', 'Use the photo upload endpoint');
      // An update only turns the photo opt-in off; the portal turns it on through its own change.
      if (changes.leaderboardPhoto) refuseOptIn();
      const { updated, bookable } = await notesScope(context.gymId, async (tx, addressOf) => {
        const before = await lockMemberForWrite(tx, id, 'update'); editable(before);
        await refuseFutureBirthDate(tx, context.gymId, changes.dateOfBirth);
        if (changes.dateOfBirth !== undefined && changes.dateOfBirth !== before.dateOfBirth) await keepAdultLogin(tx, context.gymId, id, changes.dateOfBirth);
        const country = await phoneCountry(tx, context.gymId, [changes.phone === undefined ? before.phone : changes.phone]);
        const { changedPhone, phoneE164, changedNumber } = smsPhoneChange(before, changes.phone, country);
        const guard = revisionGuard(members.revision, revision), now = clock.now();
        const newBirthDate = !!changes.dateOfBirth && changes.dateOfBirth !== before.dateOfBirth;
        const notesHidden = (newBirthDate || (changes.email !== undefined && changes.email !== before.email)) && await notesHiddenFromActor(tx, context, id, now, addressOf);
        // The rule also counts the household's members and reads the login's address, so this takes its turn with a member
        // being added (`createMember`) and with a change of that address, then asks the rule again below.
        if (notesHidden) await getHouseholdRow(tx, before.householdId);
        const row = assertRevised(await tx.update(members).set({ ...changes, revision: guard.next,
          ...(changedPhone ? { phoneE164, ...(changedNumber ? clearedMemberSms : {}) } : {}) })
          .where(and(eq(members.id, id), guard.matches, isNull(members.anonymizedAt))).returning(memberFields));
        // A child's birth date, or another email on a recorded child, would open the staff notes that may be about this user.
        // Thrown here, it rolls the change back.
        if (notesHidden && !await notesHiddenFromActor(tx, context, id, now, addressOf)) {
          if (newBirthDate) throw new AppError('forbidden', 'An owner or admin records this birth date', { reason: ['own_birth_date'] });
          refuseOpeningNotes();
        }
        if (changedNumber) await auditSmsCleared(tx, context, 'member', id, before, source, clock.now());
        await audit(tx, context, 'member.updated', 'member', id);
        if (changes.leaderboardHidden !== undefined && changes.leaderboardHidden !== before.leaderboardHidden)
          await auditLeaderboardHidden(tx, context, id, changes.leaderboardHidden, source);
        if (changes.leaderboardPhoto !== undefined && changes.leaderboardPhoto !== before.leaderboardPhoto)
          await auditLeaderboardPhoto(tx, context, id, changes.leaderboardPhoto, source);
        if (changes.language !== undefined && changes.language !== before.language)
          await auditLanguage(tx, context, id, source === 'portal' ? 'portal' : 'staff');
        // Only a new status the portal accepts (a prospect needs a usable class credit) can let the member book again;
        // a freeze or cancellation never does.
        const bookable = changes.status !== undefined && changes.status !== before.status
          && await portalMayBook(tx, { id, status: changes.status }, clock.now());
        return { updated: member(row, country), bookable };
      });
      if (bookable) await promoteWaitlistForMember(context.gymId, id, { scope, clock, notices: options.promotionNotices });
      return updated;
    },
    /**
     * Clears the announcement opt-outs that hold the member's address back in their household (theirs, and those of the
     * household's members there), at the person's request, each with its own audit. Another household's stays, and so do the
     * email opt-out and the undeliverable mark. With none to clear it writes nothing.
     */
    async clearAnnouncementOptOut(context: MutationContext, id: string, input: c.ClearAnnouncementOptOutRequest) {
      const { revision } = c.clearAnnouncementOptOutRequestSchema.parse(input);
      return restartWhileBusy(scope, context.gymId, () => scope(context.gymId, async tx => {
        // The household first, as an erasure or deletion that passes an opt-out on takes them, so neither misses the other's rows.
        const found = missing((await tx.select({ householdId: members.householdId }).from(members).where(eq(members.id, id)))[0]);
        await getHouseholdRow(tx, found.householdId);
        await lockWithoutWaiting(tx, members, eq(members.id, id), 'update');
        const before = await getMemberRow(tx, id); editable(before);
        if (before.revision !== revision) throw new RevisionConflictError();
        const cleared = await deleteAnnouncementOptOuts(tx, id), guard = revisionGuard(members.revision, revision);
        for (const holder of cleared) await audit(tx, context, 'member.announcement_opt_out_cleared', 'member', holder, undefined, { announcementOptOut: false });
        const row = cleared.length ? assertRevised(await tx.update(members).set({ revision: guard.next })
          .where(and(eq(members.id, id), guard.matches)).returning(memberFields)) : before;
        return { ...member(row, await phoneCountry(tx, context.gymId, [row.phone])), announcementOptOut: await readAnnouncementOptOut(tx, id) };
      }));
    },
    async changeMemberSmsConsent(context: MutationContext, id: string, input: c.ChangeSmsConsentRequest, source: 'staff' | 'portal' = 'staff') {
      const { kind, consent, revision } = c.changeSmsConsentRequestSchema.parse(input);
      if (source === 'staff' && kind === 'announcements' && consent) throw new AppError('forbidden', 'Members give announcements consent');
      return scope(context.gymId, async tx => {
        const before = await lockMemberForWrite(tx, id, 'update'); editable(before);
        if (before.revision !== revision) throw new RevisionConflictError();
        const country = await phoneCountry(tx, context.gymId, [before.phone]), phoneE164 = normalizePhone(before.phone, country);
        if (consent && !phoneE164) throw new AppError('invalid_request', 'A valid phone is required for SMS consent');
        const guard = revisionGuard(members.revision, revision), now = clock.now();
        const changedNumber = phoneE164 !== before.phoneE164;
        const refreshNumber = changedNumber && (consent || before.smsNoticesConsentAt !== null || before.smsAnnouncementsConsentAt !== null);
        const storedAt = kind === 'notices' ? before.smsNoticesConsentAt : before.smsAnnouncementsConsentAt;
        const storedSource = kind === 'notices' ? before.smsNoticesConsentSource : before.smsAnnouncementsConsentSource;
        const at = changedNumber ? null : storedAt, from = changedNumber ? null : storedSource;
        const after = { at: consent ? at ?? now : null, source: consent ? from ?? source : null };
        if (!refreshNumber && storedAt === after.at && storedSource === after.source) return member(await getMemberRow(tx, id), country);
        const row = assertRevised(await tx.update(members).set({ phoneE164, revision: guard.next,
          ...(changedNumber ? clearedMemberSms : {}),
          ...(kind === 'notices' ? { smsNoticesConsentAt: after.at, smsNoticesConsentSource: after.source }
            : { smsAnnouncementsConsentAt: after.at, smsAnnouncementsConsentSource: after.source }) })
          .where(and(eq(members.id, id), guard.matches)).returning(memberFields));
        if (after.at !== null) await clearSmsOptOut(tx, phoneE164);
        if (changedNumber) await auditSmsCleared(tx, context, 'member', id, before, source, now);
        if (at !== after.at || from !== after.source) await auditSmsConsent(tx, context, 'member', id, kind, { at, source: from }, after, source, now);
        return member(row, country);
      });
    },
    /** Keeps a member off the gym's leaderboard or puts them back; an unchanged choice writes nothing. */
    async changeMemberLeaderboardHidden(context: MutationContext, id: string, input: c.ChangeLeaderboardHiddenRequest, source: SmsSource = 'staff') {
      const { hidden, revision } = c.changeLeaderboardHiddenRequestSchema.parse(input);
      return scope(context.gymId, async tx => {
        const before = await lockMemberForWrite(tx, id, 'update'); editable(before);
        if (before.revision !== revision) throw new RevisionConflictError();
        const country = await phoneCountry(tx, context.gymId, [before.phone]);
        if (before.leaderboardHidden === hidden) return member(await getMemberRow(tx, id), country);
        const guard = revisionGuard(members.revision, revision);
        const row = assertRevised(await tx.update(members).set({ leaderboardHidden: hidden, revision: guard.next })
          .where(and(eq(members.id, id), guard.matches, isNull(members.anonymizedAt))).returning(memberFields));
        await auditLeaderboardHidden(tx, context, id, hidden, source);
        return member(row, country);
      });
    },
    /**
     * Shows a member's photo on the gym's leaderboard or stops showing it; an unchanged choice writes nothing. Staff may
     * only turn it off; whoever decides for the member (checked by the caller) turns it on.
     */
    async changeMemberLeaderboardPhoto(context: MutationContext, id: string, input: c.ChangeLeaderboardPhotoRequest, source: SmsSource = 'staff') {
      const { showPhoto, revision } = c.changeLeaderboardPhotoRequestSchema.parse(input);
      if (showPhoto && source === 'staff') refuseOptIn();
      return scope(context.gymId, async tx => {
        const before = await lockMemberForWrite(tx, id, 'update'); editable(before);
        if (before.revision !== revision) throw new RevisionConflictError();
        const country = await phoneCountry(tx, context.gymId, [before.phone]);
        if (before.leaderboardPhoto === showPhoto) return member(await getMemberRow(tx, id), country);
        const guard = revisionGuard(members.revision, revision);
        const row = assertRevised(await tx.update(members).set({ leaderboardPhoto: showPhoto, revision: guard.next })
          .where(and(eq(members.id, id), guard.matches, isNull(members.anonymizedAt))).returning(memberFields));
        await auditLeaderboardPhoto(tx, context, id, showPhoto, source);
        return member(row, country);
      });
    },
    /**
     * Sets a member's own language (null follows the gym's) under the revision check; an unchanged choice writes nothing.
     * Whoever decides for the member (an adult, or the payer for a child) is checked by the caller.
     */
    async changeMemberLanguage(context: MutationContext, id: string, input: c.ChangeMemberLanguageRequest, source: LanguageSource = 'staff') {
      const { language, revision } = c.changeMemberLanguageRequestSchema.parse(input);
      return scope(context.gymId, async tx => {
        const before = await lockMemberForWrite(tx, id, 'update'); editable(before);
        if (before.revision !== revision) throw new RevisionConflictError();
        const country = await phoneCountry(tx, context.gymId, [before.phone]);
        if (before.language === language) return member(await getMemberRow(tx, id), country);
        const guard = revisionGuard(members.revision, revision);
        const row = assertRevised(await tx.update(members).set({ language, revision: guard.next })
          .where(and(eq(members.id, id), guard.matches, isNull(members.anonymizedAt))).returning(memberFields));
        await auditLanguage(tx, context, id, source);
        return member(row, country);
      });
    },
    /**
     * Keeps the language a visitor chose before signing in as the member's own, only while the member has none saved.
     * Returns whether it was saved; a member with a language, or an erased one, is left as is.
     */
    async adoptMemberLanguage(context: MutationContext, id: string, language: string) {
      const chosen = c.languageSchema.parse(language);
      return scope(context.gymId, async tx => {
        const before = await lockMemberForWrite(tx, id, 'update');
        if (before.language !== null || before.anonymizedAt !== null) return false;
        const guard = revisionGuard(members.revision, before.revision);
        assertRevised(await tx.update(members).set({ language: chosen, revision: guard.next })
          .where(and(eq(members.id, id), guard.matches)).returning({ id: members.id }));
        await auditLanguage(tx, context, id, 'sign_in');
        return true;
      });
    },
    async changeHouseholdSmsConsent(context: MutationContext, id: string, input: c.ChangeHouseholdSmsConsentRequest, source: 'staff' | 'portal' = 'staff') {
      const { consent, revision } = c.changeHouseholdSmsConsentRequestSchema.parse(input);
      return scope(context.gymId, async tx => {
        const before = await getHouseholdRow(tx, id);
        if (before.revision !== revision) throw new RevisionConflictError();
        const country = await phoneCountry(tx, context.gymId, [before.phone]), phoneE164 = normalizePhone(before.phone, country);
        if (consent && !phoneE164) throw new AppError('invalid_request', 'A valid phone is required for SMS consent');
        const now = clock.now(), guard = revisionGuard(households.revision, revision);
        const unchangedNumber = phoneE164 === before.phoneE164;
        const priorConsent = unchangedNumber
          ? { at: before.smsNoticesConsentAt, source: before.smsNoticesConsentSource }
          : { at: null, source: null };
        const after = { at: consent ? priorConsent.at ?? now : null, source: consent ? priorConsent.source ?? source : null };
        if ((!consent || unchangedNumber) && before.smsNoticesConsentAt === after.at && before.smsNoticesConsentSource === after.source) return household(before, country);
        const row = assertRevised(await tx.update(households).set({ phoneE164, revision: guard.next, smsNoticesConsentAt: after.at, smsNoticesConsentSource: after.source })
          .where(and(eq(households.id, id), guard.matches)).returning(householdFields));
        if (consent) await clearSmsOptOut(tx, phoneE164);
        if (!unchangedNumber) await auditSmsCleared(tx, context, 'household', id, before, source, now);
        if (unchangedNumber || consent) await auditSmsConsent(tx, context, 'household', id, 'notices', priorConsent, after, source, now);
        return household(row, country);
      });
    },
    async getMedicalNotes(gymId: string, id: string) {
      return scope(gymId, async (tx) => c.memberMedicalNotesSchema.parse(missing((await tx.select({ id: members.id, medicalNotes: members.medicalNotes, revision: members.revision }).from(members).where(eq(members.id, id)))[0])));
    },
    async updateMedicalNotes(context: MutationContext, id: string, input: c.UpdateMemberMedicalNotesRequest) {
      const { revision, medicalNotes } = c.updateMemberMedicalNotesRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
        editable(await getMemberRow(tx, id)); const guard = revisionGuard(members.revision, revision);
        const row = assertRevised(await tx.update(members).set({ medicalNotes, revision: guard.next }).where(and(eq(members.id, id), guard.matches, isNull(members.anonymizedAt)))
          .returning({ id: members.id, medicalNotes: members.medicalNotes, revision: members.revision }));
        await audit(tx, context, 'member.medical_notes.updated', 'member', id); return c.memberMedicalNotesSchema.parse(row);
      });
    },
    /** Active members whose birthday is `date`, a gym-local calendar date (`birthdays.ts`). */
    async birthdaysOn(gymId: string, date: string) {
      return scope(gymId, (tx) => readBirthdays(tx, date));
    },
    /**
     * Staff-only notes on a member. No roster, portal, kiosk, display or public read selects them. `reader` is who asks:
     * a coach or front desk user is refused the notes on a member who is, or may be, themselves.
     */
    async getStaffNotes(gymId: string, id: string, reader: StaffNotesReader) {
      return notesScope(gymId, async (tx, addressOf) => {
        const row = missing((await tx.select(staffNotesFields).from(members).where(eq(members.id, id)))[0]);
        await refuseOwnStaffNotes(tx, gymId, id, reader, clock.now(), addressOf);
        return c.memberStaffNotesSchema.parse(row);
      });
    },
    /** Saves the notes; blank text clears them. Refused for an erased member, and for `reader` as reading them is. */
    async updateStaffNotes(context: MutationContext, id: string, input: c.UpdateMemberStaffNotesRequest, reader: StaffNotesReader) {
      const { revision, staffNotes } = c.updateMemberStaffNotesRequestSchema.parse(input);
      return notesScope(context.gymId, async (tx, addressOf) => {
        const current = await getMemberRow(tx, id);
        await refuseOwnStaffNotes(tx, context.gymId, id, reader, clock.now(), addressOf);
        editable(current); const guard = revisionGuard(members.revision, revision);
        const row = assertRevised(await tx.update(members).set({ staffNotes: staffNotes?.trim() ? staffNotes : null, revision: guard.next })
          .where(and(eq(members.id, id), guard.matches, isNull(members.anonymizedAt))).returning(staffNotesFields));
        await audit(tx, context, 'member.staff_notes.updated', 'member', id); return c.memberStaffNotesSchema.parse(row);
      });
    },
    /**
     * Erases a member's personal data. Every cleanup outside the database (each revoked card's detach, each held invoice's
     * stored Checkout, the released files and the provider customer's redaction) is queued in the erasure's own transaction, so the queue is required: the erasure and
     * its retries commit or roll back together. Returns the released storage keys, revoked cards and erased provider customer
     * for an immediate attempt after commit. Starts over while another transaction holds rows it needs, then refuses
     * (`conflict`, reason `member_busy`) with nothing erased (`erasure-locks.ts`).
     */
    async eraseMember(context: MutationContext, id: string, input: c.AnonymizeMemberRequest, cleanup: ErasureQueue) {
      const { revision } = c.anonymizeMemberRequestSchema.parse(input);
      // The gym's transaction can't read logins' names and addresses. The erasure decides under its locks with the household's
      // payer logins as they are then, and counts one linked since this read as another payer's.
      const payers = await scope(context.gymId, tx => payerLoginUsers(tx, context.gymId, id));
      const identities = payers.length ? await loginIdentities(payers) : new Map<string, LoginIdentity>();
      return restartWhileBusy(scope, context.gymId, () => withJobTransaction(scope, context.gymId, async (transaction) => {
        const { tx } = transaction;
        const found = missing((await tx.select({ householdId: members.householdId }).from(members).where(eq(members.id, id)))[0]);
        const home = await getHouseholdRow(tx, found.householdId);
        // Links before the member, as opening or signing a waiver link locks them. The household lock keeps out new ones.
        const links = await lockWithoutWaiting(tx, signedLinks, and(eq(signedLinks.householdId, home.id), isNull(signedLinks.revokedAt)), 'no key update');
        // Match activation and assignment: household first, then read the member under its lock. A new waiver link locks
        // the member, then the household.
        await lockWithoutWaiting(tx, members, eq(members.id, id), 'update');
        const before = missing((await tx.select({ ...memberFields, emailAddress: members.emailAddress }).from(members).where(eq(members.id, id)).for('update'))[0]);
        editable(before); const guard = revisionGuard(members.revision, revision), now = clock.now();
        // Read before the erasure clears their birth date and deletes the login.
        const payersOwn = await isPayersOwnAddress(tx, context.gymId, home.id, id, identities);
        let row = assertRevised(await tx.update(members).set({ firstName: 'Anonymized', lastName: 'Member', email: null, phone: null, dateOfBirth: null,
          phoneE164: null, smsNoticesConsentAt: null, smsNoticesConsentSource: null, smsAnnouncementsConsentAt: null, smsAnnouncementsConsentSource: null,
          photoKey: null, emergencyContacts: [], medicalNotes: null, staffNotes: null, language: null, emailOptOut: true, emailDeliverable: false, status: 'cancelled',
          // By the database's clock, as each member's `household_joined_at`: `erasedSinceDebit` orders the two.
          checkinCodeHash: null, anonymizedAt: databaseClock, revision: guard.next })
          .where(and(eq(members.id, id), guard.matches, isNull(members.anonymizedAt))).returning(memberFields));
        await tx.delete(memberTagLinks).where(eq(memberTagLinks.memberId, id));
        // A repeated public request no longer finds the erased member: it makes a new one.
        await tx.delete(publicRequests).where(eq(publicRequests.memberId, id));
        await eraseCreditReasons(tx, id);
        // Keep the funnel history, but remove free text that can identify the person and the language they chose.
        await tx.update(leads).set({ lostReason: null, language: null }).where(eq(leads.memberId, id));
        await tx.delete(leadContacts).where(inArray(leadContacts.leadId,
          tx.select({ id: leads.id }).from(leads).where(eq(leads.memberId, id))));
        await tx.update(memberships).set({ switchOverrideReason: null })
          .where(and(eq(memberships.memberId, id), isNotNull(memberships.switchOverrideReason)));
        // Visits stay, without why staff checked them in past a credential requirement.
        await tx.update(attendances).set({ credentialOverrideReason: null }).where(and(eq(attendances.gymId, context.gymId),
          eq(attendances.memberId, id), isNotNull(attendances.credentialOverrideReason)));
        // Only upcoming places are freed; bookings for sessions that have started stay as history.
        const freedSessionIds = await freeUpcomingPlaces(tx, id, now, context);
        // Upcoming private lessons are cancelled after commit, each by its own job queued here so a failure is retried.
        await queueErasedMemberCancellations(transaction, id, { jobs: cleanup.jobs, timezone: cleanup.timezone,
          userId: context.actor.kind === 'user' ? context.actor.userId : undefined, now });
        const staffProfileIds = await unlinkStaffProfiles(tx, id);
        // An erased member is never billed again: their memberships end with the erasure, in the same transaction.
        const open = await tx.select({ id: memberships.id, revision: memberships.revision }).from(memberships)
          .where(and(eq(memberships.memberId, id), ne(memberships.status, 'cancelled'))).for('update');
        for (const membership of open) {
          await endDiscount(tx, context, clock, membership.id, 'removed');
          // Like a staff cancel, it drops any plan switch that hasn't applied yet.
          await tx.update(memberships).set({ status: 'cancelled', cancelledAt: now, frozenAt: null, resumesOn: null, ...unscheduled,
            revision: membership.revision + 1 })
            .where(eq(memberships.id, membership.id));
          await audit(tx, context, 'billing.membership.cancelled', 'membership', membership.id);
        }
        // Promotion history stays (ranks, dates, IDs); its free-text notes, governing-body certificate numbers and the reason
        // a credential requirement was overridden can identify the member.
        await tx.update(memberRanks).set({ notes: null, certificateNumber: null, credentialOverrideReason: null,
          revision: sql`${memberRanks.revision} + 1` }).where(and(eq(memberRanks.gymId, context.gymId), eq(memberRanks.memberId, id)));
        // Erasure on request removes signed waivers too: their snapshot, signature image and IP address.
        const waivers = await tx.delete(waiverSignatures).where(eq(waiverSignatures.memberId, id)).returning({ key: waiverSignatures.signatureImageKey });
        // And every credential record, with its proof file: numbers and dates that identify the person. Those made on a
        // linked staff profile before it was linked are still on the profile.
        const credentials = await eraseMemberCredentials(tx, context.gymId, id, staffProfileIds);
        const unlinked = await tx.delete(householdUsers).where(eq(householdUsers.memberId, id)).returning({ userId: householdUsers.userId });
        await tx.update(signedLinks).set({ revokedAt: now }).where(and(eq(signedLinks.memberId, id), isNull(signedLinks.revokedAt)));
        // No delivery record keeps a value derived from the member's address (`infra/email/README.md`).
        await forgetErasedAddressDigests(tx, context.gymId, id, before.emailAddress);
        const remaining = await tx.select({ id: members.id, phone: members.phone, phoneE164: members.phoneE164, emailAddress: members.emailAddress,
          firstName: members.firstName, lastName: members.lastName }).from(members)
          .where(and(eq(members.householdId, home.id), isNull(members.anonymizedAt)));
        const last = remaining.length === 0;
        await keepAddressSuppressed(tx, context, home.id, id, before);
        // The provider's copy of the payer is redacted after commit (erasure keeps the customer for the books).
        const [billing] = await tx.select({ customerId: households.stripeCustomerId }).from(households).where(eq(households.id, home.id));
        const homeGuard = revisionGuard(households.revision, home.revision);
        // While others remain, the household keeps its contact name and phone unless they are the erased member's. Its
        // address stays, being the others' too: the erase form asks staff to review it.
        const country = last ? null : await phoneCountry(tx, context.gymId, [home.phone, before.phone, ...remaining.map(other => other.phone)]);
        const contact = last ? { name: false, phone: false } : matchingContact(home, { name: `${before.firstName} ${before.lastName}`,
          phone: before.phone, phoneE164: before.phoneE164 }, remaining, country);
        // The erased member's address goes from the household and from the provider's customer. Joining online gives every
        // member the contact's address, so while it is the billing email, one that a member who stays has too is the erased
        // member's only when the contact name is (the phone's rule) or they hold the household's payer login and no other payer
        // uses it. An address the household no longer bills to goes from the provider's customer whoever else has it; the
        // saved methods are decided below. `email_address` is stored trimmed and lowercased; the household email is compared
        // the same way.
        const billingAddress = !!before.emailAddress && home.email?.trim().toLowerCase() === before.emailAddress;
        const keepsAddress = billingAddress && !contact.name && !payersOwn && remaining.some(other => other.emailAddress === before.emailAddress);
        const erasedBillingAddress = billingAddress && !keepsAddress;
        const billingEmailCleared = home.email !== null && (last || erasedBillingAddress);
        const noName = { name: 'Anonymized household' }, noPhone = { phone: null, phoneE164: null, ...clearedHouseholdSms };
        await tx.update(households).set({ pinHash: null, revision: homeGuard.next,
          ...(erasedBillingAddress ? { email: null } : {}), ...(contact.name ? noName : {}), ...(contact.phone ? noPhone : {}),
          ...(last ? { ...noName, ...noPhone, email: null, address: {}, stripeCustomerId: null } : {}) }).where(eq(households.id, home.id));
        // With both phones cleared, a number on the STOP list that no current record holds leaves the list.
        await forgetUnheldSmsOptOut(tx, before.phoneE164);
        if (last) await forgetUnheldSmsOptOut(tx, home.phoneE164);
        else if (contact.phone && home.phoneE164) await auditSmsCleared(tx, context, 'household', home.id, home, 'staff', now);
        const revokedCards: { id: string; processorId: string }[] = [];
        const releases: { invoiceId: string; sessionId: string }[] = [];
        if (last) {
          // The links locked above, before the invoices below, as Checkout locks them.
          await tx.update(signedLinks).set({ revokedAt: now }).where(inArray(signedLinks.id, links));
          revokedCards.push(...await tx.update(paymentMethods).set({ revokedAt: now, isDefault: false })
            .where(and(eq(paymentMethods.householdId, home.id), isNull(paymentMethods.revokedAt)))
            .returning({ id: paymentMethods.id, processorId: paymentMethods.processorId }));
          for (const card of revokedCards) await audit(tx, context, 'billing.card.revoked', 'payment_method', card.id);
          // A pay link or a bank account's removal locks the invoice, then the household held here. A processing invoice is
          // locked but not held: if its debit fails after this commits, the failure holds it (`holdErasedDebit`).
          const unpaid = await lockWithoutWaiting(tx, invoices, and(eq(invoices.householdId, home.id), inArray(invoices.status, ['open', 'past_due', 'processing'])), 'no key update');
          // `holdErasedDebit` compares the erasure's time with the debit's, which is read under the invoice lock. A debit may
          // have started while this waited for a lock above, so the time stored is one read with the invoices locked.
          row = missing((await tx.update(members).set({ anonymizedAt: databaseClock }).where(eq(members.id, id)).returning(memberFields))[0]);
          // Record erasure's hold even if the runner already held the invoice, so join cleanup keeps it.
          const held = await tx.update(invoices).set({ needsReview: true }).where(and(inArray(invoices.id, unpaid), ne(invoices.status, 'processing'))).returning({ id: invoices.id, checkoutSessionId: invoices.checkoutSessionId });
          for (const invoice of held) await audit(tx, context, 'billing.invoice.held', 'invoice', invoice.id,
            undefined, { reason: 'household_anonymized' });
          for (const invoice of held) if (invoice.checkoutSessionId) releases.push({ invoiceId: invoice.id, sessionId: invoice.checkoutSessionId });
          unlinked.push(...await tx.delete(householdUsers).where(eq(householdUsers.householdId, home.id)).returning({ userId: householdUsers.userId }));
        }
        await audit(tx, context, 'member.anonymized', 'member', id);
        if (waivers.length) await audit(tx, context, 'member.waivers.deleted', 'member', id);
        if (credentials.count) await audit(tx, context, 'member.credentials.deleted', 'member', id);
        // The cleared provider customer ID (not personal data) stays on record until its redaction is confirmed.
        const cleared = { ...(billingEmailCleared ? { billingEmailCleared: true } : {}), ...(contact.name ? { contactNameCleared: true } : {}),
          ...(contact.phone ? { contactPhoneCleared: true } : {}) };
        const erasure = await audit(tx, context, last ? 'household.anonymized' : 'household.pin.cleared', 'household', home.id,
          last && billing?.customerId ? { stripeCustomerId: billing.customerId } : undefined,
          Object.keys(cleared).length ? cleared : undefined);
        // The cleared customer is kept for its redaction at the provider, under the erasure's ID.
        if (last) await recordErasedCustomer(tx, context.gymId, { id: erasure.id, householdId: home.id, customerId: billing?.customerId ?? null, at: now });
        // Each cleared reference and its durable provider or storage cleanup commit together; the calls stay after commit.
        const queued = { gymId: context.gymId, timezone: cleanup.timezone, maxAttempts: 12 };
        if (last && billing?.customerId) await cleanup.jobs.enqueue(redactCustomerJob, { customerId: billing.customerId }, {
          ...queued, idempotencyKey: `redact:${erasure.id}`, runAt: new Date(now.getTime() + 60_000),
        }, transaction);
        const erasedAddress = before.emailAddress && !keepsAddress ? before.emailAddress : undefined;
        if (!last && billing?.customerId && (erasedAddress || contact.name || contact.phone)) {
          const secret = options.billingEmailSecret;
          if (!secret) throw new AppError('unavailable', 'Billing email erasure is not configured');
          const cards = erasedAddress ? await tx.select({ processorId: paymentMethods.processorId }).from(paymentMethods)
            .where(and(eq(paymentMethods.householdId, home.id), isNull(paymentMethods.revokedAt))).orderBy(asc(paymentMethods.id)) : [];
          // The customer's name and phone go with the household's own, by the same decision.
          // The provider may hold the phone as a national number even when every number here is international.
          const phoneRegion = contact.phone ? country ?? (await readGymSettings(tx, context.gymId)).address.country : undefined;
          const phones = contact.phone ? [...new Set([home.phone, home.phoneE164].flatMap(phone => contactPhoneDigests(phone, phoneRegion, secret)))] : [];
          // Whether an address the billing email had moved on from is the erased person's own: theirs as the payer, or by the
          // contact name where nothing says the address may be another's. A child may have a parent's name, and the parent
          // need not be a member.
          let ownAddress = false;
          if (erasedAddress && !billingAddress) {
            const byName = contact.name && !remaining.some(other => sameName(home.name, `${other.firstName} ${other.lastName}`))
              // By their birth date from before the erasure: an unknown one counts as an adult's.
              && !(before.dateOfBirth && needsGuardian(before.dateOfBirth, now, cleanup.timezone));
            // The erased member's own logins are deleted by here, so these are other people's.
            const otherLogins = byName && !payersOwn ? await tx.select({ userId: householdUsers.userId, memberId: householdUsers.memberId })
              .from(householdUsers).where(and(eq(householdUsers.gymId, context.gymId), eq(householdUsers.householdId, home.id),
                eq(householdUsers.scope, 'payer'))) : [];
            const there = remaining.filter(other => other.emailAddress === erasedAddress);
            ownAddress = payersOwn || (byName && !otherLogins.some(login => loginUsesAddress(login, erasedAddress, there, identities)));
          }
          await cleanup.jobs.enqueue(clearBillingEmailJob, { householdId: home.id, customerId: billing.customerId, erasureId: erasure.id,
            ...(erasedAddress ? { emailDigest: billingEmailDigest(erasedAddress, secret), paymentMethodIds: cards.map(card => card.processorId) } : {}),
            // Only an address that wasn't the billing email, and isn't the erased person's own, may stay on the saved
            // methods: the job can't tell either later.
            ...(erasedAddress && !billingAddress ? { addressReplaced: true } : {}), ...(ownAddress ? { erasedOwnAddress: true } : {}),
            ...(contact.name ? { nameDigest: contactNameDigest(home.name, secret) } : {}),
            ...(phones.length ? { phoneDigests: phones, ...(phoneRegion ? { country: phoneRegion } : {}) } : {}),
            keyId: billingEmailKeyId(secret) },
          { ...queued, idempotencyKey: `clear-billing-email:${erasure.id}` }, transaction);
          const marker = await audit(tx, context, billingEmailQueuedAction, 'household', home.id, undefined, { erasure: erasure.id });
          await recordBillingEmailQueued(tx, context.gymId, { id: marker.id, erasureId: erasure.id, householdId: home.id, customerId: billing.customerId, at: now });
        }
        // Each card's billing details are cleared before it is detached (a staff card removal leaves them). The job carries
        // the customer ID cleared above, so it can still adopt an untagged customer a people CSV saved the card on.
        for (const card of revokedCards) await cleanup.jobs.enqueue(detachJob, { paymentMethodId: card.id, redactBillingDetails: true,
          ...(typeof billing?.customerId === 'string' && billing.customerId ? { customerId: billing.customerId } : {}) },
          { ...queued, idempotencyKey: `detach:${card.id}`, runAt: new Date(now.getTime() + 60_000) }, transaction);
        // A held invoice's stored Checkout stays payable at Stripe until it is expired, after commit; the job reads the invoice again.
        // The payload's erasure time bounds how long a failing job waits before it uses its attempts.
        for (const release of releases) await cleanup.jobs.enqueue(releaseErasedCheckoutJob, { ...release, erasedAt: now.toISOString() },
          { ...queued, idempotencyKey: `release-checkout:${erasure.id}:${release.invoiceId}` }, transaction);
        const files = [...(before.photoKey ? [before.photoKey] : []), ...waivers.map((waiver) => waiver.key), ...credentials.files];
        await queueReleasedFiles(transaction, cleanup, files, `release:${id}`, now);
        await queueErasedLogins(transaction, cleanup, `remove-logins:${id}`,
          { householdId: home.id, memberId: id, household: last, erasedAt: now, userIds: unlinked.map(link => link.userId) });
        return { member: member(row), householdId: home.id, householdErased: last, freedSessionIds, revokedCards, erasedCustomerId: last ? billing?.customerId ?? null : null, files };
      }));
    },
    /**
     * Deletes a member added by mistake, with everything that is theirs alone, and their household with its last member.
     * A payer login that names them stays with the others, naming nobody; an erasure removes it, as the erased person's own.
     * Refused (`conflict`, reason `billing_records`) once the member has any billing record: Cancel or Erase stay for those.
     * The household, link, member and membership rows are locked first, so a charge, sale or card that starts at the same
     * moment either commits first and refuses the delete, or waits and then fails its own reference to the deleted rows.
     * Starts over while another transaction holds the member or a link, then refuses (`conflict`, reason `member_busy`)
     * with nothing deleted, as an erasure does. The released files are queued in the same transaction, like an erasure's.
     * Unlike an erasure, credential records of a type staff hold move to the oldest linked staff profile first
     * (`keepStaffCredentials`).
     */
    async deleteMember(context: MutationContext, id: string, revision: number, cleanup: ErasureQueue) {
      c.revisionSchema.parse(revision);
      try {
        return await restartWhileBusy(scope, context.gymId, () => withJobTransaction(scope, context.gymId, async (transaction) => {
          const { tx } = transaction;
          const found = missing((await tx.select({ householdId: members.householdId }).from(members).where(eq(members.id, id)))[0]);
          const home = await getHouseholdRow(tx, found.householdId);
          // Someone who isn't erased comes first, so one row says both whether anybody stays and whether anybody can use the household.
          const [other] = await tx.select({ anonymizedAt: members.anonymizedAt }).from(members).where(and(eq(members.householdId, home.id), ne(members.id, id)))
            .orderBy(desc(isNull(members.anonymizedAt))).limit(1);
          const last = !other;
          // Every link deleted below, then the member, in an erasure's order and for its reasons.
          await lockWithoutWaiting(tx, signedLinks, or(eq(signedLinks.memberId, id), last ? eq(signedLinks.householdId, home.id) : undefined), 'update');
          await lockWithoutWaiting(tx, members, eq(members.id, id), 'update');
          const before = missing((await tx.select({ householdId: members.householdId, emailAddress: members.emailAddress, emailOptOut: members.emailOptOut,
            emailDeliverable: members.emailDeliverable, phoneE164: members.phoneE164, photoKey: members.photoKey, revision: members.revision })
            .from(members).where(eq(members.id, id)).for('update'))[0]);
          if (before.householdId !== home.id) throw new AppError('conflict', 'The member changed households while waiting to delete');
          if (before.revision !== revision) throw new AppError('conflict', 'The record changed since it was read.');
          const now = clock.now();
          const owned = await tx.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, id)).orderBy(asc(memberships.id)).for('update');
          const membershipIds = owned.map((row) => row.id);
          const any = async (query: Promise<unknown[]>) => (await query).length > 0;
          const billed = await any(tx.select({ id: classPackSales.id }).from(classPackSales).where(eq(classPackSales.memberId, id)).limit(1))
            || await any(tx.select({ id: classCreditEntries.id }).from(classCreditEntries).where(eq(classCreditEntries.memberId, id)).limit(1))
            // A private lesson, private lesson pack or private credit is a billed record too, whoever paid for it.
            || await any(tx.select({ id: privateBookings.id }).from(privateBookings).where(eq(privateBookings.memberId, id)).limit(1))
            || await any(tx.select({ id: privateLessonPackSales.id }).from(privateLessonPackSales).where(eq(privateLessonPackSales.memberId, id)).limit(1))
            || await any(tx.select({ id: privateCreditEntries.id }).from(privateCreditEntries).where(eq(privateCreditEntries.memberId, id)).limit(1))
            || membershipIds.length > 0 && (await any(tx.select({ id: invoiceLineItems.id }).from(invoiceLineItems).where(inArray(invoiceLineItems.membershipId, membershipIds)).limit(1))
              || await any(tx.select({ id: membershipDiscounts.id }).from(membershipDiscounts).where(inArray(membershipDiscounts.membershipId, membershipIds)).limit(1)))
            || last && (await any(tx.select({ id: invoices.id }).from(invoices).where(eq(invoices.householdId, home.id)).limit(1))
              || await any(tx.select({ id: privateBookings.id }).from(privateBookings).where(eq(privateBookings.householdId, home.id)).limit(1))
              || await any(tx.select({ id: paymentMethods.id }).from(paymentMethods).where(eq(paymentMethods.householdId, home.id)).limit(1))
              // A bank method revoked or skipped before it was saved is billing state like a saved card.
              || await any(tx.select({ id: unsavedPaymentMethods.id }).from(unsavedPaymentMethods).where(eq(unsavedPaymentMethods.householdId, home.id)).limit(1))
              || await any(tx.select({ id: households.id }).from(households).where(and(eq(households.id, home.id), isNotNull(households.stripeCustomerId)))));
          if (billed) throw new AppError('conflict', 'Members with billing records cannot be deleted', { reason: [c.memberDeleteBlockedReason] });
          // Each upcoming place is freed under its session's lock, in session order, like any other booking change.
          const freedSessionIds = await freeUpcomingPlaces(tx, id, now, context, 'delete');
          await tx.delete(classBookings).where(eq(classBookings.memberId, id));
          await tx.delete(attendances).where(eq(attendances.memberId, id));
          await tx.delete(memberTagLinks).where(eq(memberTagLinks.memberId, id));
          await tx.delete(memberRanks).where(eq(memberRanks.memberId, id));
          const waivers = await tx.delete(waiverSignatures).where(eq(waiverSignatures.memberId, id)).returning({ key: waiverSignatures.signatureImageKey });
          // A linked coach keeps the records of types staff hold; the member's own types go with the member.
          await keepStaffCredentials(tx, context, id, now);
          const credentials = await eraseMemberCredentials(tx, context.gymId, id);
          const lead = await tx.select({ id: leads.id }).from(leads).where(eq(leads.memberId, id));
          if (lead.length) await tx.delete(leadContacts).where(inArray(leadContacts.leadId, lead.map((row) => row.id)));
          await tx.delete(leads).where(eq(leads.memberId, id));
          await unlinkStaffProfiles(tx, id);
          // Delivery records keep no value derived from the deleted member's address (`infra/email/README.md`).
          await forgetErasedAddressDigests(tx, context.gymId, id, before.emailAddress, true);
          // The household's billing email stays, so an opt-out only this member had goes on holding its mail back.
          await keepAddressSuppressed(tx, context, home.id, id, before);
          await tx.delete(announcementRecipients).where(eq(announcementRecipients.memberId, id));
          await tx.delete(announcementOptOuts).where(eq(announcementOptOuts.memberId, id));
          // A payer login is the household's: while someone stays in it, the login stays too and only stops naming this member.
          const kept = other && !other.anonymizedAt ? await tx.update(householdUsers).set({ memberId: null })
            .where(and(eq(householdUsers.memberId, id), eq(householdUsers.scope, 'payer'))).returning({ id: householdUsers.id }) : [];
          for (const login of kept) await audit(tx, context, 'household_user.member_changed', 'household_user', login.id, { memberId: id }, { memberId: null });
          const unlinked = await tx.delete(householdUsers).where(eq(householdUsers.memberId, id)).returning({ userId: householdUsers.userId });
          // A link's Checkout session rows reference it, so they go first.
          await tx.delete(signedLinkSessions).where(inArray(signedLinkSessions.linkId, tx.select({ id: signedLinks.id }).from(signedLinks).where(eq(signedLinks.memberId, id))));
          await tx.delete(signedLinks).where(eq(signedLinks.memberId, id));
          await tx.delete(memberships).where(eq(memberships.memberId, id));
          await tx.delete(members).where(eq(members.id, id));
          await forgetUnheldSmsOptOut(tx, before.phoneE164);
          await audit(tx, context, 'member.deleted', 'member', id);
          if (last) {
            unlinked.push(...await tx.delete(householdUsers).where(eq(householdUsers.householdId, home.id)).returning({ userId: householdUsers.userId }));
            await tx.delete(signedLinkSessions).where(inArray(signedLinkSessions.linkId, tx.select({ id: signedLinks.id }).from(signedLinks).where(eq(signedLinks.householdId, home.id))));
            await tx.delete(signedLinks).where(eq(signedLinks.householdId, home.id));
            await forgetHouseholdCustomers(tx, home.id);
            await tx.delete(households).where(eq(households.id, home.id));
            await forgetUnheldSmsOptOut(tx, home.phoneE164);
            await audit(tx, context, 'household.deleted', 'household', home.id);
          }
          const files = [...(before.photoKey ? [before.photoKey] : []), ...waivers.map((waiver) => waiver.key), ...credentials.files];
          await queueReleasedFiles(transaction, cleanup, files, `release-deleted:${id}`, now);
          await queueErasedLogins(transaction, cleanup, `remove-deleted-logins:${id}`,
            { householdId: home.id, memberId: id, household: last, erasedAt: now, userIds: unlinked.map(link => link.userId) });
          return { householdId: home.id, householdDeleted: last, freedSessionIds, files };
        }));
      } catch (error) {
        // A booking, sale or charge that took its own lock first and then raced the delete: the caller can look again.
        if (databaseCode(error) === '23503') logError('members.delete.foreign_key', { gymId: context.gymId, memberId: id }, error);
        if (['23503', '40P01'].includes(databaseCode(error) ?? '')) throw new AppError('conflict', 'The member changed while being deleted');
        throw error;
      }
    },
    async listHouseholds(gymId: string, input: c.HouseholdListQuery) {
      const query = c.householdListQuerySchema.parse(input);
      return scope(gymId, async (tx) => {
        const where = query.search ? or(ilike(households.name, search(query.search)), ilike(households.email, search(query.search))) : undefined;
        const total = await tx.$count(households, where);
        const rows = await tx.select(householdFields).from(households).where(where).orderBy(asc(households.name), asc(households.id)).limit(query.limit).offset(query.offset);
        const country = await phoneCountry(tx, gymId, rows.map(row => row.phone));
        return { data: rows.map(row => household(row, country)), pagination: { limit: query.limit, offset: query.offset, total } };
      });
    },
    async getHousehold(gymId: string, id: string) { return scope(gymId, async (tx) => {
      const row = await getHouseholdRow(tx, id), read = household(row, await phoneCountry(tx, gymId, [row.phone]));
      return { ...read, sms: { ...read.sms, optedOutAt: read.sms.phoneE164 ? await readSmsOptedOut(tx, 'household', id, row.phoneE164 ?? read.sms.phoneE164) : null } };
    }); },
    async createHousehold(context: MutationContext, input: c.CreateHouseholdRequest, mayChangeDiscount = true) {
      const data = c.createHouseholdRequestSchema.parse(input);
      if (!mayChangeDiscount && (data.familyDiscountBasisPoints ?? 0) > 0)
        throw new AppError('forbidden', 'Changing the family discount needs plan management', { reason: ['family_discount'] });
      return scope(context.gymId, async (tx) => {
        const country = await phoneCountry(tx, context.gymId, [data.phone]);
        const row = missing((await tx.insert(households).values({ ...data, phoneE164: normalizePhone(data.phone, country), id: uuidv7(), gymId: context.gymId, createdAt: clock.now() }).returning(householdFields))[0]);
        await audit(tx, context, 'household.created', 'household', row.id); return household(row, country);
      });
    },
    async updateHousehold(context: MutationContext, id: string, input: c.UpdateHouseholdRequest, source: SmsSource = 'staff') {
      const { revision, ...changes } = c.updateHouseholdRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
        const before = await getHouseholdRow(tx, id);
        const country = await phoneCountry(tx, context.gymId, [changes.phone === undefined ? before.phone : changes.phone]);
        const { changedPhone, phoneE164, changedNumber } = smsPhoneChange(before, changes.phone, country), guard = revisionGuard(households.revision, revision);
        const row = assertRevised(await tx.update(households).set({ ...changes, revision: guard.next,
          ...(changedPhone ? { phoneE164, ...(changedNumber ? clearedHouseholdSms : {}) } : {}) })
          .where(and(eq(households.id, id), guard.matches)).returning(householdFields));
        if (changedNumber) await auditSmsCleared(tx, context, 'household', id, before, source, clock.now());
        if (changes.email !== undefined && (changes.email ?? '').trim().toLowerCase() !== (before.email ?? '').trim().toLowerCase()) {
          await audit(tx, context, 'household.email_changed', 'household', id);
        }
        await audit(tx, context, 'household.updated', 'household', id); return household(row, country);
      });
    },
    /** Only unused households can be deleted; accounting and member references always survive. */
    async deleteHousehold(context: MutationContext, id: string, revision: number) {
      c.revisionSchema.parse(revision);
      try {
        return await scope(context.gymId, async (tx) => {
          const home = await getHouseholdRow(tx, id);
          for (const table of [members, invoices, householdUsers, signedLinks]) {
            if ((await tx.select({ id: table.id }).from(table).where(eq(table.householdId, id)).limit(1)).length)
              throw new AppError('conflict', 'Only unused households can be deleted');
          }
          const guard = revisionGuard(households.revision, revision);
          await forgetHouseholdCustomers(tx, id);
          assertRevised(await tx.delete(households).where(and(eq(households.id, id), guard.matches)).returning({ id: households.id }));
          await forgetUnheldSmsOptOut(tx, home.phoneE164);
          await audit(tx, context, 'household.deleted', 'household', id);
        });
      } catch (error) {
        if (databaseCode(error) === '23503') throw new AppError('conflict', 'Only unused households can be deleted');
        throw error;
      }
    },
    async getHouseholdBilling(gymId: string, id: string) {
      return scope(gymId, async (tx) => c.householdBillingSettingsSchema.parse(missing((await tx.select(billingFields).from(households).where(eq(households.id, id)))[0])));
    },
    /** Changing the family discount needs plan management (`mayChangeDiscount`); the billing day doesn't. */
    async updateHouseholdBilling(context: MutationContext, id: string, input: c.UpdateHouseholdBillingSettingsRequest, mayChangeDiscount = true) {
      const { revision, ...changes } = c.updateHouseholdBillingSettingsRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
        await getHouseholdRow(tx, id);
        const before = missing((await tx.select(billingFields).from(households).where(eq(households.id, id)))[0]);
        // A stale form is a conflict first, so a discount someone else changed since isn't refused as the caller's change.
        if (before.revision !== revision) throw new RevisionConflictError();
        if (!mayChangeDiscount && changes.familyDiscountBasisPoints !== before.familyDiscountBasisPoints)
          throw new AppError('forbidden', 'Changing the family discount needs plan management', { reason: ['family_discount'] });
        const guard = revisionGuard(households.revision, revision);
        const row = assertRevised(await tx.update(households).set({ ...changes, revision: guard.next }).where(and(eq(households.id, id), guard.matches)).returning(billingFields));
        await audit(tx, context, 'household.billing.updated', 'household', id,
          { billingDay: String(before.billingDay), familyDiscountBasisPoints: String(before.familyDiscountBasisPoints), collection: before.collection },
          { billingDay: String(row.billingDay), familyDiscountBasisPoints: String(row.familyDiscountBasisPoints), collection: row.collection });
        return c.householdBillingSettingsSchema.parse(row);
      });
    },
    async setHouseholdPin(context: MutationContext, id: string, input: c.SetHouseholdPinRequest): Promise<c.SetHouseholdPinResponse> {
      const { revision, pin } = c.setHouseholdPinRequestSchema.parse(input);
      // Resolve configuration before opening the transaction (the resolver may read the gym).
      await scope(context.gymId, (tx) => getHouseholdRow(tx, id));
      if (pin && !options.pinSecret) throw new AppError('unavailable', 'PIN secret resolver is not configured');
      const secret = pin ? await options.pinSecret!(context.gymId) : null;
      const pinHash = pin && secret ? hashHouseholdPin(secret, context.gymId, id, pin) : null;
      return scope(context.gymId, async (tx) => {
        await getHouseholdRow(tx, id); const guard = revisionGuard(households.revision, revision);
        // PIN hashes are per household, so a shared PIN shows only by checking it against each other household's hash.
        // The answer says only that one matches, never which; the PIN is saved either way.
        const others = pin && secret ? await tx.select({ id: households.id, pinHash: households.pinHash }).from(households)
          .where(and(ne(households.id, id), isNotNull(households.pinHash))) : [];
        const sharedPin = others.some((other) => verifyHouseholdPin(secret!, context.gymId, other.id, pin!, other.pinHash));
        const row = assertRevised(await tx.update(households).set({ pinHash, pinFailedCount: 0, pinLockedUntil: null, pinFailedAt: null, revision: guard.next })
          .where(and(eq(households.id, id), guard.matches)).returning(householdFields));
        await audit(tx, context, 'household.pin.updated', 'household', id);
        return { data: household(row, await phoneCountry(tx, context.gymId, [row.phone])), sharedPin };
      });
    },
    /** The end of the kiosk's wrong-PIN lock while it is in force; the count itself never leaves the server. */
    async getHouseholdPinLock(gymId: string, id: string): Promise<c.HouseholdPinLockResponse> {
      return scope(gymId, async (tx) => {
        const { lockedUntil } = missing((await tx.select({ lockedUntil: households.pinLockedUntil }).from(households).where(eq(households.id, id)))[0]);
        return { data: { lockedUntil: lockedUntil && lockedUntil.getTime() > clock.now().getTime() ? lockedUntil.toISOString() : null } };
      });
    },
    /** Lifts the kiosk's wrong-PIN lock and starts the count again; it succeeds when nothing was locked too. */
    async clearHouseholdPinLock(context: MutationContext, id: string, input: c.ClearHouseholdPinLockRequest): Promise<c.HouseholdResponse> {
      const { revision } = c.clearHouseholdPinLockRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
        await getHouseholdRow(tx, id); const guard = revisionGuard(households.revision, revision);
        const [stored] = await tx.select({ lockedUntil: households.pinLockedUntil }).from(households).where(eq(households.id, id));
        const row = assertRevised(await tx.update(households).set({ pinFailedCount: 0, pinLockedUntil: null, pinFailedAt: null, revision: guard.next })
          .where(and(eq(households.id, id), guard.matches)).returning(householdFields));
        await audit(tx, context, 'household.pin_lock.cleared', 'household', id, { lockedUntil: stored?.lockedUntil?.toISOString() ?? null });
        return { data: household(row, await phoneCountry(tx, context.gymId, [row.phone])) };
      });
    },
    async listTags(gymId: string, input: c.Pagination) {
      const query = c.paginationSchema.parse(input);
      return scope(gymId, async (tx) => ({ data: (await tx.select(tagFields).from(memberTags).orderBy(asc(memberTags.name), asc(memberTags.id)).limit(query.limit).offset(query.offset)).map(tag),
        pagination: { ...query, total: await tx.$count(memberTags) } }));
    },
    async createTag(context: MutationContext, input: c.CreateMemberTagRequest) {
      const data = c.createMemberTagRequestSchema.parse(input);
      return scope(context.gymId, async (tx) => {
        // Let the unique key settle concurrent creates without disclosing database details.
        const row = (await tx.insert(memberTags).values({ ...data, id: uuidv7(), gymId: context.gymId, createdAt: clock.now() }).onConflictDoNothing().returning(tagFields))[0];
        if (!row) throw new AppError('conflict', 'Tag already exists');
        await audit(tx, context, 'member_tag.created', 'member_tag', row.id); return tag(row);
      });
    },
    async updateTag(context: MutationContext, id: string, input: c.UpdateMemberTagRequest) {
      const { revision, ...changes } = c.updateMemberTagRequestSchema.parse(input);
      try { return await scope(context.gymId, async (tx) => {
        missing((await tx.select({ id: memberTags.id }).from(memberTags).where(eq(memberTags.id, id)))[0]);
        const guard = revisionGuard(memberTags.revision, revision);
        const row = assertRevised(await tx.update(memberTags).set({ ...changes, revision: guard.next }).where(and(eq(memberTags.id, id), guard.matches)).returning(tagFields));
        await audit(tx, context, 'member_tag.updated', 'member_tag', id); return tag(row);
      }); } catch (error) {
        if (databaseCode(error) === '23505') throw new AppError('conflict', 'Tag already exists');
        throw error;
      }
    },
    async deleteTag(context: MutationContext, id: string, revision: number) {
      c.revisionSchema.parse(revision);
      return scope(context.gymId, async (tx) => {
        missing((await tx.select({ id: memberTags.id }).from(memberTags).where(eq(memberTags.id, id)).for('update'))[0]);
        await tx.delete(memberTagLinks).where(eq(memberTagLinks.tagId, id));
        const guard = revisionGuard(memberTags.revision, revision);
        assertRevised(await tx.delete(memberTags).where(and(eq(memberTags.id, id), guard.matches)).returning({ id: memberTags.id }));
        await audit(tx, context, 'member_tag.deleted', 'member_tag', id);
      });
    },
    async listMemberTags(gymId: string, id: string) {
      return scope(gymId, async (tx) => {
        await getMemberRow(tx, id);
        return (await tx.select(tagFields).from(memberTags).innerJoin(memberTagLinks, eq(memberTagLinks.tagId, memberTags.id))
          .where(eq(memberTagLinks.memberId, id)).orderBy(asc(memberTags.name), asc(memberTags.id))).map(tag);
      });
    },
    async addTag(context: MutationContext, id: string, input: c.AddMemberTagRequest) {
      const { tagId } = c.addMemberTagRequestSchema.parse(input);
      return memberWriteScope(scope)(context.gymId, async (tx) => {
        // Serialize tag changes with anonymization so no association can be added afterwards.
        editable(await lockMemberForWrite(tx, id, 'update'));
        missing((await tx.select({ id: memberTags.id }).from(memberTags).where(eq(memberTags.id, tagId)).for('key share'))[0]);
        const added = (await tx.insert(memberTagLinks).values({ id: uuidv7(), gymId: context.gymId, memberId: id, tagId, createdAt: clock.now() }).onConflictDoNothing().returning(linkFields))[0];
        if (added) { await audit(tx, context, 'member.tag.added', 'member', id); return link(added); }
        return link(missing((await tx.select(linkFields).from(memberTagLinks).where(and(eq(memberTagLinks.memberId, id), eq(memberTagLinks.tagId, tagId))))[0]));
      });
    },
    async removeTag(context: MutationContext, id: string, tagId: string) {
      return scope(context.gymId, async (tx) => {
        await getMemberRow(tx, id);
        missing((await tx.select({ id: memberTags.id }).from(memberTags).where(eq(memberTags.id, tagId)))[0]);
        const removed = await tx.delete(memberTagLinks).where(and(eq(memberTagLinks.memberId, id), eq(memberTagLinks.tagId, tagId))).returning({ id: memberTagLinks.id });
        if (removed.length) await audit(tx, context, 'member.tag.removed', 'member', id);
      });
    },
    /**
     * Internal photo compare-and-set: only the photo service may supply a generated storage key; `null` removes the
     * photo. The audit row names where the change was made.
     */
    async attachPhoto(context: MutationContext, id: string, revision: number, photoKey: string | null, source: PhotoSource = 'staff') {
      if (photoKey !== null && !photoKey.startsWith(`${context.gymId}/members/${id}/`)) throw new AppError('invalid_request', 'Invalid photo key');
      return scope(context.gymId, async (tx) => {
        editable(await getMemberRow(tx, id)); const guard = revisionGuard(members.revision, c.revisionSchema.parse(revision));
        const row = assertRevised(await tx.update(members).set({ photoKey, revision: guard.next }).where(and(eq(members.id, id), guard.matches, isNull(members.anonymizedAt))).returning(memberFields));
        await audit(tx, context, photoKey === null ? 'member.photo.removed' : 'member.photo.updated', 'member', id, undefined, { changeSource: source });
        return member(row, await phoneCountry(tx, context.gymId, [row.phone]));
      });
    },
    /** Invalidates any unfinished attachment before storage retires its immutable key. */
    async retireUnusedPhoto(context: MutationContext, id: string, key: string) {
      if (!key.startsWith(`${context.gymId}/members/${id}/`)) throw new AppError('invalid_request', 'Invalid photo key');
      return scope(context.gymId, async (tx) => {
        const [row] = await tx.select({ photoKey: members.photoKey, revision: members.revision }).from(members).where(eq(members.id, id)).for('update');
        if (row?.photoKey === key) return false;
        if (row) {
          const guard = revisionGuard(members.revision, row.revision);
          assertRevised(await tx.update(members).set({ revision: guard.next }).where(and(eq(members.id, id), guard.matches)).returning({ id: members.id }));
        }
        await audit(tx, context, 'member.photo.retired', 'member', id);
        return true;
      });
    },
  };
  return service;
}
export type MembersService = ReturnType<typeof createMembersService>;
