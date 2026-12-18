// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'drizzle-orm';
import { boolean, check, customType, date, foreignKey, index, integer, jsonb, pgTable, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { authUser } from './auth.js';
import { base, choice, instant, ref, revision, revisionCheck, scoped, sha256Check } from './common.js';
import { normalizedMemberAddress } from './member-address.js';
/** Query parameters use the same PostgreSQL collation and folding as the generated column. */
const foldedText = customType<{ data: string }>({ dataType: () => 'text', toDriver: value => sql`lower(${value})` });
export const households = pgTable('households', {
  ...base(), name: text('name').notNull(), email: text('email'), phone: text('phone'),
  phoneE164: text('phone_e164'), smsNoticesConsentAt: instant('sms_notices_consent_at'),
  smsNoticesConsentSource: text('sms_notices_consent_source'),
  address: jsonb('address').notNull().default({}), billingDay: integer('billing_day').notNull().default(1),
  stripeCustomerId: text('stripe_customer_id'),
  pinHash: text('pin_hash'), familyDiscountBasisPoints: integer('family_discount_basis_points').notNull().default(0),
  // `manual`: the household pays at the gym, so the billing run never charges it; staff record each payment.
  collection: text('collection').notNull().default('automatic'),
  // Kiosk wrong-PIN guesses in a row, the end of the lock they set, and the time of the latest counted guess; never
  // sent to clients.
  pinFailedCount: integer('pin_failed_count').notNull().default(0), pinLockedUntil: instant('pin_locked_until'),
  pinFailedAt: instant('pin_failed_at'),
  ...revision(),
}, (t) => [
  ...scoped('households', t), unique('households_gym_stripe_customer_key').on(t.gymId, t.stripeCustomerId),
  index('households_gym_phone_idx').on(t.gymId, t.phoneE164),
  check('households_phone_e164_check', sql`${t.phoneE164} ~ '^[+][1-9][0-9]{1,14}$'`),
  choice('households_sms_notices_source_check', t.smsNoticesConsentSource, ['join', 'portal', 'staff']),
  check('households_sms_notices_consent_check', sql`(${t.smsNoticesConsentAt} is null) = (${t.smsNoticesConsentSource} is null) and (${t.smsNoticesConsentAt} is null or ${t.phoneE164} is not null)`),
  check('households_billing_day_check', sql`${t.billingDay} between 1 and 31`),
  check('households_discount_check', sql`${t.familyDiscountBasisPoints} between 0 and 10000`),
  choice('households_collection_check', t.collection, ['automatic', 'manual']),
  check('households_pin_failed_count_check', sql`${t.pinFailedCount} >= 0`),
  revisionCheck('households_revision_check', t.revision),
]).enableRLS();
export const members = pgTable('members', {
  ...base(), householdId: uuid('household_id').notNull(),
  /**
   * When the member joined their current household, by the database's clock: every app process shares it, and the writer
   * holds the household's lock, so it orders joins against erasures (`anonymized_at`). A change of `household_id` sets it
   * again (`clock_timestamp()`) in the same update. Members from before the column have their `created_at`.
   */
  householdJoinedAt: instant('household_joined_at').notNull().default(sql`clock_timestamp()`),
  firstName: text('first_name').notNull(), lastName: text('last_name').notNull(),
  lastNameFolded: foldedText('last_name_folded').generatedAlwaysAs(sql`lower(last_name)`),
  emailFolded: foldedText('email_folded').generatedAlwaysAs(sql`lower(email)`),
  emailAddress: text('email_address').generatedAlwaysAs(normalizedMemberAddress(sql`email`)),
  email: text('email'), phone: text('phone'), photoKey: text('photo_key'), dateOfBirth: date('date_of_birth'),
  phoneE164: text('phone_e164'), smsNoticesConsentAt: instant('sms_notices_consent_at'),
  smsNoticesConsentSource: text('sms_notices_consent_source'),
  smsAnnouncementsConsentAt: instant('sms_announcements_consent_at'), smsAnnouncementsConsentSource: text('sms_announcements_consent_source'),
  status: text('status').notNull().default('prospect'),
  emergencyContacts: jsonb('emergency_contacts').notNull().default([]), medicalNotes: text('medical_notes'),
  /** Staff-only notes on the member: never in the portal, the kiosk, a display, a public page or a household's export. */
  staffNotes: text('staff_notes'),
  emailOptOut: boolean('email_opt_out').notNull().default(false), emailDeliverable: boolean('email_deliverable').notNull().default(true),
  checkinCodeVersion: integer('checkin_code_version').notNull().default(1),
  checkinCodeHash: text('checkin_code_hash'), anonymizedAt: instant('anonymized_at'),
  leaderboardHidden: boolean('leaderboard_hidden').notNull().default(false),
  leaderboardPhoto: boolean('leaderboard_photo').notNull().default(false),
  /** The member's own language (a listed language pack's tag, checked by the app); null follows the gym's. */
  language: text('language'),
  ...revision(),
}, (t) => [
  ...scoped('members', t), ref('members_household_fk', t.gymId, t.householdId, households),
  unique('members_gym_household_id_key').on(t.gymId, t.householdId, t.id),
  unique('members_gym_checkin_hash_key').on(t.gymId, t.checkinCodeHash),
  index('members_gym_status_idx').on(t.gymId, t.status),
  index('members_gym_last_name_folded_idx').on(t.gymId, t.lastNameFolded).where(sql`${t.anonymizedAt} is null`),
  index('members_gym_email_folded_idx').on(t.gymId, t.emailFolded).where(sql`${t.anonymizedAt} is null`),
  index('members_gym_address_idx').on(t.gymId, t.emailAddress),
  index('members_gym_phone_idx').on(t.gymId, t.phoneE164),
  check('members_phone_e164_check', sql`${t.phoneE164} ~ '^[+][1-9][0-9]{1,14}$'`),
  choice('members_sms_notices_source_check', t.smsNoticesConsentSource, ['join', 'portal', 'staff']),
  choice('members_sms_announcements_source_check', t.smsAnnouncementsConsentSource, ['join', 'portal']),
  check('members_sms_notices_consent_check', sql`(${t.smsNoticesConsentAt} is null) = (${t.smsNoticesConsentSource} is null) and (${t.smsNoticesConsentAt} is null or ${t.phoneE164} is not null)`),
  check('members_sms_announcements_consent_check', sql`(${t.smsAnnouncementsConsentAt} is null) = (${t.smsAnnouncementsConsentSource} is null) and (${t.smsAnnouncementsConsentAt} is null or ${t.phoneE164} is not null)`),
  choice('members_status_check', t.status, ['prospect', 'trial', 'active', 'frozen', 'cancelled', 'visitor']),
  check('members_checkin_version_check', sql`${t.checkinCodeVersion} > 0`),
  check('members_staff_notes_length_check', sql`char_length(${t.staffNotes}) <= 5000`),
  sha256Check('members_checkin_hash_check', t.checkinCodeHash),
  revisionCheck('members_revision_check', t.revision),
]).enableRLS();
export const householdUsers = pgTable('household_users', {
  ...base(), householdId: uuid('household_id').notNull(), userId: uuid('user_id').notNull().references(() => authUser.id),
  scope: text('scope').notNull(), memberId: uuid('member_id'),
}, (t) => [
  ...scoped('household_users', t), ref('household_users_household_fk', t.gymId, t.householdId, households),
  foreignKey({ name: 'household_users_member_fk', columns: [t.gymId, t.householdId, t.memberId], foreignColumns: [members.gymId, members.householdId, members.id] }),
  unique('household_users_gym_household_user_key').on(t.gymId, t.householdId, t.userId),
  // One portal account per member; a household may still have several payers.
  uniqueIndex('household_users_member_key').on(t.gymId, t.memberId).where(sql`${t.memberId} is not null`),
  index('household_users_gym_user_idx').on(t.gymId, t.userId),
  choice('household_users_scope_check', t.scope, ['payer', 'member']),
  check('household_users_member_scope_check', sql`${t.scope} <> 'member' or ${t.memberId} is not null`),
]).enableRLS();
export const memberTags = pgTable('member_tags', {
  ...base(), name: text('name').notNull(), color: text('color'), ...revision(),
}, (t) => [...scoped('member_tags', t), unique('member_tags_gym_name_key').on(t.gymId, t.name),
  revisionCheck('member_tags_revision_check', t.revision)]).enableRLS();
export const memberTagLinks = pgTable('member_tag_links', {
  ...base(), memberId: uuid('member_id').notNull(), tagId: uuid('tag_id').notNull(),
}, (t) => [
  ...scoped('member_tag_links', t), ref('member_tag_links_member_fk', t.gymId, t.memberId, members),
  ref('member_tag_links_tag_fk', t.gymId, t.tagId, memberTags), unique('member_tag_links_pair_key').on(t.gymId, t.memberId, t.tagId),
]).enableRLS();
