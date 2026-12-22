// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'drizzle-orm';
import { boolean, check, date, index, integer, pgTable, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { authUser } from './auth.js';
import { base, choice, instant, ref, revision, revisionCheck, scoped } from './common.js';
import { members } from './members.js';
import { classTags } from './schedule.js';
import { staffProfiles } from './staff.js';

/**
 * A credential the gym tracks (a governing body membership, a coaching certificate, a background check), named by the
 * gym. Every rule column is off by default; a restricted type holds no number and no file and is fixed when created.
 */
export const credentialTypes = pgTable('credential_types', {
  ...base(),
  name: text('name').notNull(),
  holders: text('holders').notNull().default('members'),
  hasNumber: boolean('has_number').notNull().default(false),
  expires: boolean('expires').notNull().default(true),
  validityMonths: integer('validity_months'),
  restricted: boolean('restricted').notNull().default(false),
  allowsProof: boolean('allows_proof').notNull().default(false),
  allowsSelfSubmission: boolean('allows_self_submission').notNull().default(false),
  proofRetention: text('proof_retention').notNull().default('keep'),
  /** Days before expiry a reminder goes, largest first; empty sends none. */
  reminderDays: integer('reminder_days').array().notNull().default(sql`'{}'::integer[]`),
  remindOnDay: boolean('remind_on_day').notNull().default(false),
  warn: boolean('warn').notNull().default(false),
  requiredToCheckIn: boolean('required_to_check_in').notNull().default(false),
  checkInGraceDays: integer('check_in_grace_days').notNull().default(14),
  checkInRequiredSince: instant('check_in_required_since'),
  requiredForPromotion: boolean('required_for_promotion').notNull().default(false),
  requiredToCoach: text('required_to_coach').notNull().default('off'),
  archivedAt: instant('archived_at'),
  ...revision(),
}, (t) => [
  ...scoped('credential_types', t),
  uniqueIndex('credential_types_name_key').on(t.gymId, t.name).where(sql`${t.archivedAt} is null`),
  choice('credential_types_holders_check', t.holders, ['members', 'staff', 'both']),
  choice('credential_types_proof_retention_check', t.proofRetention, ['keep', 'delete_on_approval']),
  choice('credential_types_required_to_coach_check', t.requiredToCoach, ['off', 'all', 'tags']),
  check('credential_types_name_check', sql`char_length(${t.name}) between 1 and 100`),
  check('credential_types_validity_check', sql`${t.validityMonths} between 1 and 600`),
  check('credential_types_grace_check', sql`${t.checkInGraceDays} between 0 and 365`),
  check('credential_types_restricted_check', sql`not ${t.restricted} or (not ${t.hasNumber} and not ${t.allowsProof} and not ${t.allowsSelfSubmission})`),
  check('credential_types_reminder_days_check', sql`cardinality(${t.reminderDays}) = 0 or (
    array_ndims(${t.reminderDays}) = 1 and array_lower(${t.reminderDays}, 1) = 1
    and cardinality(${t.reminderDays}) between 1 and 5 and array_position(${t.reminderDays}, null) is null
    and 1 <= all(${t.reminderDays}) and 365 >= all(${t.reminderDays}))`),
  check('credential_types_check_in_since_check', sql`not ${t.requiredToCheckIn} or ${t.checkInRequiredSince} is not null`),
  revisionCheck('credential_types_revision_check', t.revision),
]).enableRLS();

/** The class tags a type's coaching requirement covers when it is `tags`. */
export const credentialTypeClassTags = pgTable('credential_type_class_tags', {
  ...base(), typeId: uuid('type_id').notNull(), tagId: uuid('tag_id').notNull(),
}, (t) => [
  ...scoped('credential_type_class_tags', t),
  ref('credential_type_class_tags_type_fk', t.gymId, t.typeId, credentialTypes).onDelete('cascade'),
  ref('credential_type_class_tags_tag_fk', t.gymId, t.tagId, classTags).onDelete('cascade'),
  unique('credential_type_class_tags_pair_key').on(t.gymId, t.typeId, t.tagId),
]).enableRLS();

/**
 * One credential held by exactly one member or one staff profile. A renewal is a new row, so the older ones are its
 * history. Expiring and expired are never stored: they come from `expires_on` in the gym's time zone.
 */
export const credentialRecords = pgTable('credential_records', {
  ...base(),
  typeId: uuid('type_id').notNull(),
  memberId: uuid('member_id'),
  staffProfileId: uuid('staff_profile_id'),
  number: text('number'),
  issuedOn: date('issued_on'),
  expiresOn: date('expires_on'),
  provider: text('provider'),
  reference: text('reference'),
  status: text('status').notNull(),
  proofKey: text('proof_key'),
  submittedBy: uuid('submitted_by').references(() => authUser.id),
  verifiedBy: uuid('verified_by').references(() => authUser.id),
  verifiedAt: instant('verified_at'),
  rejectionReason: text('rejection_reason'),
  /**
   * The import run that created or verified the record, so that run can tell its own records from any other. No foreign
   * key: runs are pruned and the ID stays. Never exported or sent to a client.
   */
  importRunId: uuid('import_run_id'),
  ...revision(),
}, (t) => [
  ...scoped('credential_records', t),
  ref('credential_records_type_fk', t.gymId, t.typeId, credentialTypes),
  ref('credential_records_member_fk', t.gymId, t.memberId, members),
  ref('credential_records_staff_profile_fk', t.gymId, t.staffProfileId, staffProfiles),
  check('credential_records_holder_check', sql`(${t.memberId} is null) <> (${t.staffProfileId} is null)`),
  choice('credential_records_status_check', t.status, ['pending', 'current', 'rejected', 'revoked']),
  check('credential_records_number_check', sql`char_length(${t.number}) between 1 and 100`),
  check('credential_records_provider_check', sql`char_length(${t.provider}) between 1 and 200`),
  check('credential_records_reference_check', sql`char_length(${t.reference}) between 1 and 200`),
  check('credential_records_rejection_check', sql`${t.rejectionReason} is null or (${t.status} = 'rejected' and char_length(${t.rejectionReason}) between 1 and 500)`),
  check('credential_records_dates_check', sql`${t.issuedOn} is null or ${t.expiresOn} is null or ${t.issuedOn} <= ${t.expiresOn}`),
  check('credential_records_verified_check', sql`(${t.verifiedBy} is null or ${t.verifiedAt} is not null)`),
  revisionCheck('credential_records_revision_check', t.revision),
  index('credential_records_expiry_idx').on(t.gymId, t.expiresOn),
  index('credential_records_member_idx').on(t.gymId, t.memberId, t.typeId).where(sql`${t.memberId} is not null`),
  index('credential_records_staff_profile_idx').on(t.gymId, t.staffProfileId, t.typeId).where(sql`${t.staffProfileId} is not null`),
  index('credential_records_type_idx').on(t.gymId, t.typeId),
]).enableRLS();

/** Each reminder step sent for a record (days before expiry; 0 on the day), so a step goes once. */
export const credentialReminderSends = pgTable('credential_reminder_sends', {
  ...base(), recordId: uuid('record_id').notNull(), step: integer('step').notNull(), sentAt: instant('sent_at').notNull(),
}, (t) => [
  ...scoped('credential_reminder_sends', t),
  ref('credential_reminder_sends_record_fk', t.gymId, t.recordId, credentialRecords).onDelete('cascade'),
  unique('credential_reminder_sends_step_key').on(t.gymId, t.recordId, t.step),
  check('credential_reminder_sends_step_check', sql`${t.step} between 0 and 365`),
]).enableRLS();

/** The gym's credential options, one row per gym once it saves one; no row reads as every option off. */
export const credentialSettings = pgTable('credential_settings', {
  ...base(),
  dashboardTile: boolean('dashboard_tile').notNull().default(false),
  staffDigest: boolean('staff_digest').notNull().default(false),
  ...revision(),
}, (t) => [
  ...scoped('credential_settings', t),
  unique('credential_settings_gym_key').on(t.gymId),
  revisionCheck('credential_settings_revision_check', t.revision),
]).enableRLS();
