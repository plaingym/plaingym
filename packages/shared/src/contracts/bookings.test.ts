// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { classBookings } from '../../../db/src/schema/index.js';
import { canMember, canStaff, isRoutePermission } from '../permissions.js';
import {
  bookingListQuerySchema, bookingListResponseSchema, bookingRosterEntrySchema, bookingsContracts,
  classBookingSchema, createBookingRequestSchema, memberBookingSchema, memberCreateBookingRequestSchema,
  memberBookingListQuerySchema, type ClassBooking,
} from '@plaingym/shared/contracts';

const id = '019a08bf-1234-7000-8000-000000000001';
const otherId = '019a08bf-1234-7000-8000-000000000002';
const createdAt = '2026-10-21T12:00:00Z';
const booking = {
  id, memberId: id, sessionId: id, createdAt, bookedBy: otherId, bookedByKind: 'staff',
  status: 'booked', waitlistPosition: null, queueRank: null, cancelledAt: null,
};
const waitlisted = { ...booking, status: 'waitlisted', waitlistPosition: 9, queueRank: 2 };

describe('booking and waitlist contracts', () => {
  it('keeps allocation position distinct from current queue rank after earlier entries leave', () => {
    expect(classBookingSchema.parse(waitlisted)).toMatchObject({ waitlistPosition: 9, queueRank: 2 });
    expect(classBookingSchema.parse({ ...waitlisted, waitlistPosition: 42, queueRank: 1 }).queueRank).toBe(1);
  });
  it.each([
    { waitlistPosition: null }, { waitlistPosition: 0 }, { waitlistPosition: 1.5 },
    { queueRank: null }, { queueRank: 0 }, { queueRank: 1.5 }, { queueRank: 10 },
  ])('rejects inconsistent waitlist shape %j', (change) => {
    expect(classBookingSchema.safeParse({ ...waitlisted, ...change }).success).toBe(false);
  });
  it('does not retain a waitlist position or rank after booking or cancellation', () => {
    expect(classBookingSchema.parse(booking).status).toBe('booked');
    const cancelled = { ...booking, status: 'cancelled', cancelledAt: createdAt };
    expect(classBookingSchema.parse(cancelled).status).toBe('cancelled');
    expect(classBookingSchema.safeParse({ ...cancelled, cancelledAt: null }).success).toBe(false);
    for (const active of [booking, cancelled]) {
      expect(classBookingSchema.safeParse({ ...active, waitlistPosition: 9 }).success).toBe(false);
      expect(classBookingSchema.safeParse({ ...active, queueRank: 2 }).success).toBe(false);
    }
    expect(classBookingSchema.safeParse({ ...booking, status: 'confirmed' }).success).toBe(false);
    expect(classBookingSchema.safeParse({ ...booking, bookedByKind: 'device' }).success).toBe(false);
  });
  it('uses automatic waitlisting unless the caller explicitly declines it', () => {
    expect(createBookingRequestSchema.parse({ memberId: id, sessionId: id }).allowWaitlist).toBe(true);
    expect(createBookingRequestSchema.parse({ memberId: id, sessionId: id, allowWaitlist: false }).allowWaitlist).toBe(false);
    expect(createBookingRequestSchema.safeParse({ memberId: id, sessionId: id, allowWaitlist: 'false' }).success).toBe(false);
    for (const extra of [{ bookedBy: otherId }, { status: 'booked' }, { waitlistPosition: 1 }, { gymId: otherId }]) {
      expect(createBookingRequestSchema.safeParse({ memberId: id, sessionId: id, ...extra }).success).toBe(false);
    }
  });
  it('derives self from the principal and household members from authorized path parameters', () => {
    expect(memberCreateBookingRequestSchema.parse({ sessionId: id }).allowWaitlist).toBe(true);
    for (const extra of [{ memberId: otherId }, { householdId: otherId }, { gymId: otherId }, { bookedBy: otherId }]) {
      expect(memberCreateBookingRequestSchema.safeParse({ sessionId: id, ...extra }).success).toBe(false);
      expect(memberBookingListQuerySchema.safeParse(extra).success).toBe(false);
    }
    const { bookedBy, bookedByKind, ...safeProjection } = booking;
    expect(bookedBy).toBe(otherId);
    expect(bookedByKind).toBe('staff');
    expect(memberBookingSchema.parse(safeProjection)).toEqual(safeProjection);
    expect(memberBookingSchema.safeParse(booking).success).toBe(false);
    expect(memberBookingSchema.safeParse({ ...safeProjection, medicalNotes: 'private' }).success).toBe(false);
  });
  it('gives only the staff cancellation an optional notice body', () => {
    const schema = bookingsContracts.cancel.body;
    expect(schema.parse({})).toEqual({});
    expect(schema.parse({ notify: false })).toEqual({ notify: false });
    expect(schema.parse({ notify: true })).toEqual({ notify: true });
    for (const channels of [['email'], ['sms'], ['email', 'sms'], ['sms', 'email']])
      expect(schema.parse({ notify: true, channels, note: 'See you next week' })).toMatchObject({ notify: true, channels });
    for (const channels of [[], ['email', 'email'], ['fax'], ['email', 'sms', 'email'], 'email', null])
      expect(schema.safeParse({ notify: true, channels }).success).toBe(false);
    for (const body of [{ channels: ['email'] }, { notify: false, channels: ['sms'] }, { notify: 'true' },
      { notify: true, note: 'x'.repeat(1_001) }, { notify: true, memberId: id }])
      expect(schema.safeParse(body).success).toBe(false);
    expect(schema.parse({ notify: true, note: 'x'.repeat(1_000) }).note).toHaveLength(1_000);
    for (const name of ['cancelSelf', 'cancelHouseholdMember'] as const) expect('body' in bookingsContracts[name]).toBe(false);
  });
  it('ties checked-in roster entries to the same member and session as the booking', () => {
    const attendance = { id: otherId, memberId: id, sessionId: id, programId: null, occurredAt: createdAt, createdAt, source: 'coach' };
    expect(bookingRosterEntrySchema.parse({ displayName: 'River Lee', birthday: false, booking, attendance }).attendance?.id).toBe(otherId);
    expect(bookingRosterEntrySchema.parse({ displayName: 'River Lee', birthday: true, booking, attendance: null })).toMatchObject({ birthday: true, attendance: null });
    expect(bookingRosterEntrySchema.parse({ displayName: 'River Lee', birthday: false, booking: null, attendance }).booking).toBeNull();
    expect(bookingRosterEntrySchema.safeParse({ displayName: 'River Lee', booking, attendance }).success).toBe(false);
    expect(bookingRosterEntrySchema.safeParse({ displayName: 'River Lee', birthday: false, booking: null, attendance: null }).success).toBe(false);
    expect(bookingRosterEntrySchema.safeParse({ displayName: 'River Lee', birthday: false, booking: null, attendance: { ...attendance, sessionId: null } }).success).toBe(false);
    for (const change of [{ memberId: otherId }, { sessionId: otherId }, { sessionId: null }]) {
      expect(bookingRosterEntrySchema.safeParse({ displayName: 'River Lee', birthday: false, booking, attendance: { ...attendance, ...change } }).success).toBe(false);
    }
  });
  it('pages the roster with an optional check-in eligible flag that parses twice', () => {
    expect(bookingsContracts.roster.query.parse({})).toEqual({ limit: 50, offset: 0 });
    for (const [value, parsed] of [['true', true], ['false', false], [true, true], [false, false]] as const) {
      const query = bookingsContracts.roster.query.parse({ checkInEligible: value, limit: '1' });
      expect(query).toEqual({ checkInEligible: parsed, limit: 1, offset: 0 }); expect(bookingsContracts.roster.query.parse(query)).toEqual(query);
    }
    for (const value of ['yes', '1', 'TRUE', '', 0]) expect(bookingsContracts.roster.query.safeParse({ checkInEligible: value }).success).toBe(false);
    expect(bookingsContracts.roster.query.safeParse({ status: 'waitlisted' }).success).toBe(false);
  });
  it('carries whole-session counts beside the roster page, and requires them', () => {
    const page = { data: [], pagination: { limit: 50, offset: 0, total: 0 } }, counts = { booked: 4, waitlisted: 2, checkedIn: 3 };
    expect(bookingsContracts.roster.response.parse({ ...page, counts }).counts).toEqual(counts);
    expect(bookingsContracts.roster.response.safeParse(page).success).toBe(false);
    for (const bad of [{ booked: -1 }, { waitlisted: 1.5 }, { checkedIn: '3' }, { cancelled: 1 }]) {
      expect(bookingsContracts.roster.response.safeParse({ ...page, counts: { ...counts, ...bad } }).success).toBe(false);
    }
    expect(bookingsContracts.roster.response.safeParse({ ...page, counts: { booked: 1, waitlisted: 0 } }).success).toBe(false);
  });
  it('uses the shared list envelope and rejects invalid filters and metadata', () => {
    expect(bookingListQuerySchema.parse({ sessionId: id, status: 'waitlisted' })).toMatchObject({ limit: 50, offset: 0 });
    expect(bookingListQuerySchema.safeParse({ status: 'pending' }).success).toBe(false);
    const response = { data: [waitlisted], pagination: { limit: 50, offset: 0, total: 1 } };
    expect(bookingListResponseSchema.parse(response)).toEqual(response);
    expect(bookingListResponseSchema.safeParse({ data: response.data }).success).toBe(false);
    expect(bookingListResponseSchema.safeParse({ ...response, pagination: { ...response.pagination, total: -1 } }).success).toBe(false);
  });
  it('keeps persisted booking fields aligned with the schema and rank as a computed aggregate', () => {
    expectTypeOf<Omit<ClassBooking, 'createdAt' | 'cancelledAt' | 'queueRank'>>()
      .toExtend<Omit<typeof classBookings.$inferSelect, 'gymId' | 'createdAt' | 'cancelledAt' | 'sessionCancelStatus' | 'sessionCancelPosition'>>();
  });
  it('declares staff, self, and payer-only household access separately', () => {
    for (const endpoint of Object.values(bookingsContracts)) {
      expect(isRoutePermission(endpoint.permission)).toBe(true);
      const permission = endpoint.permission;
      if (permission.kind === 'staff') {
        for (const role of ['owner', 'admin', 'coach', 'front_desk'] as const) expect(canStaff([role], permission.capability)).toBe(true);
        expect(canStaff([], permission.capability)).toBe(false);
      } else {
        expect(canMember('payer', permission.capability)).toBe(true);
        expect(canMember('member', permission.capability)).toBe(!endpoint.path.includes('/members/'));
      }
    }
  });
});
