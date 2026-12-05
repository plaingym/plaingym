// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'drizzle-orm';
import { bigint, boolean, check, integer, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '../id.js';
import { systemAccess } from './access.js';
export const gyms = pgTable('gyms', {
  id: uuid('id').primaryKey().$defaultFn(uuidv7),
  name: text('name').notNull(), slug: text('slug').notNull(),
  status: text('status').notNull().default('active'), timezone: text('timezone').notNull().default('UTC'),
  address: jsonb('address').notNull().default({}), branding: jsonb('branding').notNull().default({}),
  websiteEnabled: boolean('website_enabled').notNull().default(false), existingSiteUrl: text('existing_site_url'),
  stripeConfig: text('stripe_config_encrypted'), smtpConfig: text('smtp_config_encrypted'),
  s3Config: text('s3_config_encrypted'), qrKey: text('qr_key_encrypted'),
  backupDestination: jsonb('backup_destination'), backupPublicKey: text('backup_public_key'),
  backupBlobKey: text('backup_blob_key_encrypted'),
  /** The gym's own Google OAuth client (single-gym installs only), stored encrypted; the install's GOOGLE_* variables win. */
  googleConfig: text('google_config_encrypted'),
  backupRetentionBytes: bigint('backup_retention_bytes', { mode: 'bigint' }),
  currency: text('currency').notNull().default('USD'),
  billingEnabled: boolean('billing_enabled').notNull().default(false),
  bankDebitsEnabled: boolean('bank_debits_enabled').notNull().default(false),
  retryDays: integer('retry_days').array().notNull().default([3, 7]),
  memberEmailsEnabled: boolean('member_emails_enabled').notNull().default(false),
  smsConfig: text('sms_config_encrypted'),
  memberSmsEnabled: boolean('member_sms_enabled').notNull().default(false),
  smsDailyCap: integer('sms_daily_cap').notNull().default(1000),
  bookingWindowDays: integer('booking_window_days').notNull().default(14),
  cancellationCutoffMinutes: integer('cancellation_cutoff_minutes').notNull().default(60),
  openMatCountsAsClass: boolean('open_mat_counts_as_class').notNull().default(false),
  /**
   * The charge type whose current price the public drop-in page shows; null shows no price. Its composite foreign key
   * to one of the gym's own charge types, `gyms_drop_in_charge_type_fk` on (id, drop_in_charge_type_id), is declared in
   * migration 0032's reviewed SQL, because declaring it here would make this module and billing.ts import each other.
   * Settings also checks the charge type under the gym's row-level security, and the reader matches it on gym_id.
   */
  dropInChargeTypeId: uuid('drop_in_charge_type_id'),
  /** Private lessons: off until the gym turns them on. A booking keeps the payment, cutoff and late-cancel rules it was made under. */
  privateLessonsEnabled: boolean('private_lessons_enabled').notNull().default(false),
  privateBookingAudience: text('private_booking_audience').notNull().default('anyone'),
  privatePaymentMode: text('private_payment_mode').notNull().default('online'),
  privateWaiversRequired: boolean('private_waivers_required').notNull().default(true),
  privateLateCancelKeeps: boolean('private_late_cancel_keeps').notNull().default(true),
  privateBookingWindowDays: integer('private_booking_window_days').notNull().default(30),
  privateMinNoticeHours: integer('private_min_notice_hours').notNull().default(12),
  privateCancelCutoffHours: integer('private_cancel_cutoff_hours').notNull().default(24),
  privateStartStepMinutes: integer('private_start_step_minutes').notNull().default(30),
  /**
   * The gym's language: a listed language pack's tag. The app checks it against `locales/languages.json`, not a database
   * constraint, so a new pack needs no migration.
   */
  language: text('language').notNull().default('en'),
  /** The gym's country (ISO 3166 alpha-2) for date, number and money formats; null keeps the English formats. */
  region: text('region'),
  /** Whether visitors and members may choose another language than the gym's. */
  languageSwitcher: boolean('language_switcher').notNull().default(true),
  settings: jsonb('settings').notNull().default({}), revision: integer('revision').notNull().default(1),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique('gyms_slug_key').on(t.slug),
  unique('gyms_id_currency_key').on(t.id, t.currency),
  check('gyms_currency_check', sql`${t.currency} ~ '^[A-Z]{3}$'`),
  check('gyms_region_check', sql`${t.region} ~ '^[A-Z]{2}$'`),
  check('gyms_revision_check', sql`${t.revision} > 0`),
  check('gyms_sms_daily_cap_check', sql`${t.smsDailyCap} > 0`),
  check('gyms_retry_days_check', sql`cardinality(${t.retryDays}) = 0 or (
    array_ndims(${t.retryDays}) = 1 and array_lower(${t.retryDays}, 1) = 1
    and cardinality(${t.retryDays}) between 1 and 4 and array_position(${t.retryDays}, null) is null
    and 1 <= all(${t.retryDays}) and 28 >= all(${t.retryDays})
    and (cardinality(${t.retryDays}) < 2 or ${t.retryDays}[1] < ${t.retryDays}[2])
    and (cardinality(${t.retryDays}) < 3 or ${t.retryDays}[2] < ${t.retryDays}[3])
    and (cardinality(${t.retryDays}) < 4 or ${t.retryDays}[3] < ${t.retryDays}[4]))`),
  // `suspended`: the operator paused the gym (its data is kept); `deleting`: a deletion is under way or failed partway and
  // is retried. Only an `active` gym resolves or runs jobs.
  check('gyms_status_check', sql`${t.status} in ('active', 'suspended', 'deleting')`),
  ...systemAccess('gyms', 'gym-config', t.id),
  check('gyms_limits_check', sql`${t.bookingWindowDays} >= 0 and ${t.cancellationCutoffMinutes} >= 0 and (${t.backupRetentionBytes} is null or ${t.backupRetentionBytes} >= 0)`),
  check('gyms_private_lessons_check', sql`${t.privateBookingAudience} in ('anyone', 'members')
    and ${t.privatePaymentMode} in ('online', 'online_or_gym', 'gym')
    and ${t.privateBookingWindowDays} between 1 and 365 and ${t.privateMinNoticeHours} between 0 and 168
    and ${t.privateCancelCutoffHours} between 0 and 168 and ${t.privateStartStepMinutes} in (15, 30, 60)`),
]).enableRLS();
export const gymDomains = pgTable('gym_domains', {
  id: uuid('id').primaryKey().$defaultFn(uuidv7),
  gymId: uuid('gym_id').notNull().references(() => gyms.id, { onDelete: 'cascade' }),
  hostname: text('hostname').notNull(), kind: text('kind').notNull().default('custom'),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  /** The one-time token a hostname check serves through the hostname and reads back; null when no check is pending. */
  verificationToken: text('verification_token'),
}, (t) => [
  unique('gym_domains_hostname_key').on(t.hostname),
  unique('gym_domains_gym_id_id_key').on(t.gymId, t.id),
  check('gym_domains_kind_check', sql`${t.kind} in ('default', 'custom')`),
  check('gym_domains_hostname_check', sql`${t.hostname} = lower(${t.hostname}) and ${t.hostname} <> ''`),
  ...systemAccess('gym_domains', 'gym', t.gymId),
]).enableRLS();
