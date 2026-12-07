// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, pgTable, text, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { authUser } from './auth.js';
import { invoices, taxRates } from './billing.js';
import { base, choice, currencyCheck, gymCurrency, instant, ref, revision, revisionCheck, scoped } from './common.js';
import { households, members } from './members.js';
import { staffProfiles } from './staff.js';

/** A kind of private lesson the gym offers; each instructor who teaches it has a rate. */
export const privateLessonTypes = pgTable('private_lesson_types', {
  ...base(), name: text('name').notNull(), description: text('description'),
  durationMinutes: integer('duration_minutes').notNull(), currency: text('currency').notNull(),
  active: boolean('active').notNull().default(true), ...revision(),
}, (t) => [...scoped('private_lesson_types', t), gymCurrency('private_lesson_types_currency_fk', t),
  currencyCheck('private_lesson_types_currency_check', t.currency),
  check('private_lesson_types_name_check', sql`char_length(${t.name}) between 1 and 100`),
  check('private_lesson_types_description_check', sql`${t.description} is null or char_length(${t.description}) <= 2000`),
  check('private_lesson_types_duration_check', sql`${t.durationMinutes} between 15 and 240 and ${t.durationMinutes} % 15 = 0`),
  revisionCheck('private_lesson_types_revision_check', t.revision)]).enableRLS();
export const privateLessonTypeTaxRates = pgTable('private_lesson_type_tax_rates', {
  ...base(), lessonTypeId: uuid('lesson_type_id').notNull(), taxRateId: uuid('tax_rate_id').notNull(),
}, (t) => [...scoped('private_lesson_type_tax_rates', t),
  ref('private_lesson_type_tax_rates_type_fk', t.gymId, t.lessonTypeId, privateLessonTypes),
  ref('private_lesson_type_tax_rates_tax_fk', t.gymId, t.taxRateId, taxRates),
  unique('private_lesson_type_tax_rates_pair_key').on(t.gymId, t.lessonTypeId, t.taxRateId)]).enableRLS();
/** A staff profile marked as teaching privates. Every booking of the instructor locks this row first. */
export const privateInstructors = pgTable('private_instructors', {
  ...base(), staffProfileId: uuid('staff_profile_id').notNull(), active: boolean('active').notNull().default(true), ...revision(),
}, (t) => [...scoped('private_instructors', t), ref('private_instructors_staff_profile_fk', t.gymId, t.staffProfileId, staffProfiles),
  unique('private_instructors_staff_profile_key').on(t.gymId, t.staffProfileId),
  revisionCheck('private_instructors_revision_check', t.revision)]).enableRLS();
/** An instructor teaches a lesson type exactly when this row exists; the amount is in the lesson type's currency. */
export const privateInstructorRates = pgTable('private_instructor_rates', {
  ...base(), lessonTypeId: uuid('lesson_type_id').notNull(), instructorId: uuid('instructor_id').notNull(),
  amountCents: integer('amount_cents').notNull(), ...revision(),
}, (t) => [...scoped('private_instructor_rates', t),
  ref('private_instructor_rates_type_fk', t.gymId, t.lessonTypeId, privateLessonTypes),
  ref('private_instructor_rates_instructor_fk', t.gymId, t.instructorId, privateInstructors),
  unique('private_instructor_rates_pair_key').on(t.gymId, t.lessonTypeId, t.instructorId),
  check('private_instructor_rates_amount_check', sql`${t.amountCents} >= 0`),
  revisionCheck('private_instructor_rates_revision_check', t.revision)]).enableRLS();
/** A weekly window in the gym's local time: weekday 0 is Sunday; end_minute 1440 is midnight at the end of the day. */
export const privateAvailabilityWindows = pgTable('private_availability_windows', {
  ...base(), instructorId: uuid('instructor_id').notNull(), weekday: integer('weekday').notNull(),
  startMinute: integer('start_minute').notNull(), endMinute: integer('end_minute').notNull(), ...revision(),
}, (t) => [...scoped('private_availability_windows', t),
  ref('private_availability_windows_instructor_fk', t.gymId, t.instructorId, privateInstructors),
  check('private_availability_windows_weekday_check', sql`${t.weekday} between 0 and 6`),
  check('private_availability_windows_minutes_check', sql`${t.startMinute} between 0 and 1439 and ${t.endMinute} between 1 and 1440 and ${t.endMinute} > ${t.startMinute}`),
  index('private_availability_windows_instructor_idx').on(t.gymId, t.instructorId),
  revisionCheck('private_availability_windows_revision_check', t.revision)]).enableRLS();
export const privateTimeOff = pgTable('private_time_off', {
  ...base(), instructorId: uuid('instructor_id').notNull(),
  startsAt: instant('starts_at').notNull(), endsAt: instant('ends_at').notNull(), ...revision(),
}, (t) => [...scoped('private_time_off', t), ref('private_time_off_instructor_fk', t.gymId, t.instructorId, privateInstructors),
  check('private_time_off_times_check', sql`${t.endsAt} > ${t.startsAt}`),
  index('private_time_off_instructor_idx').on(t.gymId, t.instructorId, t.startsAt),
  revisionCheck('private_time_off_revision_check', t.revision)]).enableRLS();
/**
 * One booked private lesson. The member is the student; the household is the payer when it was booked. The price and the
 * rule_* columns keep the terms in force when it was booked: later settings changes never rewrite them.
 */
export const privateBookings = pgTable('private_bookings', {
  ...base(), memberId: uuid('member_id').notNull(), householdId: uuid('household_id').notNull(),
  instructorId: uuid('instructor_id').notNull(), lessonTypeId: uuid('lesson_type_id').notNull(),
  startsAt: instant('starts_at').notNull(), endsAt: instant('ends_at').notNull(),
  status: text('status').notNull(), payment: text('payment').notNull(),
  amountCents: integer('amount_cents').notNull(), currency: text('currency').notNull(),
  invoiceId: uuid('invoice_id'), holdExpiresAt: instant('hold_expires_at'), requestId: uuid('request_id').notNull(),
  bookedByKind: text('booked_by_kind').notNull(), bookedBy: uuid('booked_by').references(() => authUser.id),
  rulePaymentMode: text('rule_payment_mode').notNull(), ruleCutoffHours: integer('rule_cutoff_hours').notNull(),
  ruleLateCancelKeeps: boolean('rule_late_cancel_keeps').notNull(),
  cancelledAt: instant('cancelled_at'), cancelledByKind: text('cancelled_by_kind'), cancelReturned: boolean('cancel_returned'),
  markedAt: instant('marked_at'), markedBy: uuid('marked_by').references(() => authUser.id), ...revision(),
}, (t) => [...scoped('private_bookings', t),
  ref('private_bookings_member_fk', t.gymId, t.memberId, members),
  ref('private_bookings_household_fk', t.gymId, t.householdId, households),
  ref('private_bookings_instructor_fk', t.gymId, t.instructorId, privateInstructors),
  ref('private_bookings_type_fk', t.gymId, t.lessonTypeId, privateLessonTypes),
  foreignKey({ name: 'private_bookings_invoice_fk', columns: [t.gymId, t.householdId, t.invoiceId],
    foreignColumns: [invoices.gymId, invoices.householdId, invoices.id] }),
  gymCurrency('private_bookings_currency_fk', t), currencyCheck('private_bookings_currency_check', t.currency),
  unique('private_bookings_request_key').on(t.gymId, t.requestId),
  unique('private_bookings_member_id_key').on(t.gymId, t.memberId, t.id),
  uniqueIndex('private_bookings_invoice_key').on(t.gymId, t.invoiceId).where(sql`${t.invoiceId} is not null`),
  choice('private_bookings_status_check', t.status, ['held', 'confirmed', 'released', 'cancelled', 'attended', 'no_show']),
  choice('private_bookings_payment_check', t.payment, ['credit', 'invoice', 'checkout']),
  choice('private_bookings_booked_by_kind_check', t.bookedByKind, ['staff', 'member', 'public']),
  choice('private_bookings_rule_payment_mode_check', t.rulePaymentMode, ['online', 'online_or_gym', 'gym']),
  choice('private_bookings_cancelled_by_kind_check', t.cancelledByKind, ['booker', 'staff', 'gym']),
  check('private_bookings_amount_check', sql`${t.amountCents} >= 0`),
  check('private_bookings_rule_cutoff_check', sql`${t.ruleCutoffHours} between 0 and 168`),
  check('private_bookings_times_check', sql`${t.endsAt} > ${t.startsAt}`),
  check('private_bookings_hold_check', sql`(${t.status} = 'held') = (${t.holdExpiresAt} is not null)`),
  check('private_bookings_held_payment_check', sql`${t.status} <> 'held' or ${t.payment} = 'checkout'`),
  check('private_bookings_invoice_check', sql`(${t.payment} = 'credit') = (${t.invoiceId} is null)`),
  check('private_bookings_cancelled_check', sql`(${t.status} = 'cancelled') = (${t.cancelledAt} is not null)`),
  index('private_bookings_instructor_idx').on(t.gymId, t.instructorId, t.startsAt),
  index('private_bookings_member_idx').on(t.gymId, t.memberId, t.startsAt),
  index('private_bookings_household_idx').on(t.gymId, t.householdId, t.startsAt),
  index('private_bookings_hold_idx').on(t.gymId, t.holdExpiresAt).where(sql`${t.status} = 'held'`),
  revisionCheck('private_bookings_revision_check', t.revision)]).enableRLS();
/** The one "refund this booking in full" command per booking. */
export const privateBookingRefunds = pgTable('private_booking_refunds', {
  ...base(), bookingId: uuid('booking_id').notNull(), invoiceId: uuid('invoice_id').notNull(), completedAt: instant('completed_at'),
}, (t) => [...scoped('private_booking_refunds', t),
  ref('private_booking_refunds_booking_fk', t.gymId, t.bookingId, privateBookings),
  ref('private_booking_refunds_invoice_fk', t.gymId, t.invoiceId, invoices),
  unique('private_booking_refunds_booking_key').on(t.gymId, t.bookingId)]).enableRLS();
export const privateLessonPacks = pgTable('private_lesson_packs', {
  ...base(), lessonTypeId: uuid('lesson_type_id').notNull(), name: text('name').notNull(), lessons: integer('lessons').notNull(),
  amountCents: integer('amount_cents').notNull(), currency: text('currency').notNull(), expiryDays: integer('expiry_days'),
  active: boolean('active').notNull().default(true), ...revision(),
}, (t) => [...scoped('private_lesson_packs', t), ref('private_lesson_packs_type_fk', t.gymId, t.lessonTypeId, privateLessonTypes),
  gymCurrency('private_lesson_packs_currency_fk', t), currencyCheck('private_lesson_packs_currency_check', t.currency),
  check('private_lesson_packs_name_check', sql`char_length(${t.name}) between 1 and 100`),
  check('private_lesson_packs_amount_check', sql`${t.amountCents} >= 0`),
  check('private_lesson_packs_lessons_check', sql`${t.lessons} between 1 and 50`),
  check('private_lesson_packs_expiry_check', sql`${t.expiryDays} is null or ${t.expiryDays} between 1 and 3650`),
  revisionCheck('private_lesson_packs_revision_check', t.revision)]).enableRLS();
export const privateLessonPackTaxRates = pgTable('private_lesson_pack_tax_rates', {
  ...base(), packId: uuid('pack_id').notNull(), taxRateId: uuid('tax_rate_id').notNull(),
}, (t) => [...scoped('private_lesson_pack_tax_rates', t),
  ref('private_lesson_pack_tax_rates_pack_fk', t.gymId, t.packId, privateLessonPacks),
  ref('private_lesson_pack_tax_rates_tax_fk', t.gymId, t.taxRateId, taxRates),
  unique('private_lesson_pack_tax_rates_pair_key').on(t.gymId, t.packId, t.taxRateId)]).enableRLS();
/** The invoice keeps its original payer; lessons follow the member through household moves. */
export const privateLessonPackSales = pgTable('private_lesson_pack_sales', {
  ...base(), invoiceId: uuid('invoice_id').notNull(), householdId: uuid('household_id').notNull(),
  memberId: uuid('member_id').notNull(), packId: uuid('pack_id').notNull(), lessonTypeId: uuid('lesson_type_id').notNull(),
  lessons: integer('lessons').notNull(), expiryDays: integer('expiry_days'), requestId: uuid('request_id'),
}, (t) => [...scoped('private_lesson_pack_sales', t),
  foreignKey({ name: 'private_lesson_pack_sales_invoice_fk', columns: [t.gymId, t.householdId, t.invoiceId],
    foreignColumns: [invoices.gymId, invoices.householdId, invoices.id] }),
  ref('private_lesson_pack_sales_household_fk', t.gymId, t.householdId, households),
  ref('private_lesson_pack_sales_member_fk', t.gymId, t.memberId, members),
  ref('private_lesson_pack_sales_pack_fk', t.gymId, t.packId, privateLessonPacks),
  ref('private_lesson_pack_sales_type_fk', t.gymId, t.lessonTypeId, privateLessonTypes),
  unique('private_lesson_pack_sales_invoice_key').on(t.gymId, t.invoiceId),
  unique('private_lesson_pack_sales_member_id_key').on(t.gymId, t.memberId, t.id),
  uniqueIndex('private_lesson_pack_sales_request_key').on(t.gymId, t.requestId).where(sql`${t.requestId} is not null`),
  check('private_lesson_pack_sales_lessons_check', sql`${t.lessons} between 1 and 50`),
  check('private_lesson_pack_sales_expiry_check', sql`${t.expiryDays} is null or ${t.expiryDays} between 1 and 3650`),
]).enableRLS();
/**
 * The private lesson credit ledger, apart from class credits. A grant opens a lot; every other kind moves one lot.
 * Rows are never edited or deleted by app, except that a member's erasure blanks `reason`.
 */
export const privateCreditEntries = pgTable('private_credit_entries', {
  ...base(), memberId: uuid('member_id').notNull(), lessonTypeId: uuid('lesson_type_id').notNull(),
  kind: text('kind').notNull(), credits: integer('credits').notNull(), lotId: uuid('lot_id'), saleId: uuid('sale_id'),
  bookingId: uuid('booking_id'), expiresAt: instant('expires_at'), createdBy: uuid('created_by').references(() => authUser.id),
  reason: text('reason'),
}, (t) => [...scoped('private_credit_entries', t),
  // Declared before the member reference, so a test fixture with no member builds the sale and takes its member.
  foreignKey({ name: 'private_credit_entries_sale_fk', columns: [t.gymId, t.memberId, t.saleId],
    foreignColumns: [privateLessonPackSales.gymId, privateLessonPackSales.memberId, privateLessonPackSales.id] }),
  ref('private_credit_entries_member_fk', t.gymId, t.memberId, members),
  ref('private_credit_entries_type_fk', t.gymId, t.lessonTypeId, privateLessonTypes),
  unique('private_credit_entries_member_id_key').on(t.gymId, t.memberId, t.id),
  foreignKey({ name: 'private_credit_entries_lot_fk', columns: [t.gymId, t.memberId, t.lotId],
    foreignColumns: [t.gymId, t.memberId, t.id] }),
  foreignKey({ name: 'private_credit_entries_booking_fk', columns: [t.gymId, t.memberId, t.bookingId],
    foreignColumns: [privateBookings.gymId, privateBookings.memberId, privateBookings.id] }),
  // `reinstate` puts back exactly what a full refund's `reverse` took when that refund later failed. `remove` is staff
  // taking unused credits off a lot for good.
  choice('private_credit_entries_kind_check', t.kind, ['grant', 'use', 'return', 'expire', 'reverse', 'reinstate', 'remove']),
  check('private_credit_entries_sign_check', sql`${t.credits} <> 0 and
    (${t.kind} <> 'grant' or ${t.credits} > 0) and (${t.kind} <> 'use' or ${t.credits} = -1) and
    (${t.kind} <> 'return' or ${t.credits} = 1) and (${t.kind} <> 'expire' or ${t.credits} < 0) and
    (${t.kind} <> 'reverse' or ${t.credits} < 0) and (${t.kind} <> 'reinstate' or ${t.credits} > 0) and
    (${t.kind} <> 'remove' or ${t.credits} < 0)`),
  check('private_credit_entries_lot_check', sql`(${t.lotId} is null) = (${t.kind} = 'grant')`),
  check('private_credit_entries_expiry_check', sql`${t.expiresAt} is null or ${t.lotId} is null`),
  // A grant opens a lot for a paid sale, or one credit for a booking the gym cancelled after its credit's lot expired.
  check('private_credit_entries_source_check', sql`
    (${t.kind} in ('grant', 'reverse', 'reinstate') and ${t.saleId} is not null and ${t.bookingId} is null) or
    (${t.kind} = 'grant' and ${t.bookingId} is not null and ${t.saleId} is null) or
    (${t.kind} in ('use', 'return') and ${t.bookingId} is not null and ${t.saleId} is null) or
    (${t.kind} in ('expire', 'remove') and ${t.saleId} is null and ${t.bookingId} is null)`),
  // Only a removal has a reason, also once erasure has blanked it.
  check('private_credit_entries_reason_check', sql`(${t.reason} is not null) = (${t.kind} = 'remove') and
    (${t.reason} is null or char_length(${t.reason}) <= 500)`),
  uniqueIndex('private_credit_entries_grant_sale_key').on(t.gymId, t.saleId).where(sql`${t.kind} = 'grant'`),
  uniqueIndex('private_credit_entries_grant_booking_key').on(t.gymId, t.bookingId).where(sql`${t.kind} = 'grant'`),
  // A sale can be reversed again after a reinstatement: it stands reversed while it has more `reverse` than `reinstate`
  // entries, counted under the invoice lock every writer takes.
  index('private_credit_entries_refund_sale_idx').on(t.gymId, t.saleId).where(sql`${t.kind} in ('reverse', 'reinstate')`),
  uniqueIndex('private_credit_entries_use_booking_key').on(t.gymId, t.bookingId).where(sql`${t.kind} = 'use'`),
  uniqueIndex('private_credit_entries_return_booking_key').on(t.gymId, t.bookingId).where(sql`${t.kind} = 'return'`),
  uniqueIndex('private_credit_entries_expire_lot_key').on(t.gymId, t.lotId).where(sql`${t.kind} = 'expire'`),
  index('private_credit_entries_member_idx').on(t.gymId, t.memberId, t.createdAt),
  index('private_credit_entries_lot_idx').on(t.gymId, t.lotId).where(sql`${t.lotId} is not null`),
  index('private_credit_entries_expiry_idx').on(t.gymId, t.expiresAt).where(sql`${t.lotId} is null`),
]).enableRLS();
