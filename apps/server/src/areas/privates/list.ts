// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, gte, isNull, lt, type SQL } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Self-join aliases of private_credit_entries (a booking's use row and its lot); no raw SQL.
import { alias } from 'drizzle-orm/pg-core';
import {
  auditActor, forGym, forHousehold, invoices, members, privateBookings, privateCreditEntries, privateInstructors, privateLessonTypes,
  RevisionConflictError, staffProfiles, writeAudit, type Transaction,
} from '@plaingym/db';
import { AppError, canMember, canStaff, type Clock, type StaffRole } from '@plaingym/shared';
import {
  householdPrivateBookingSchema, portalPrivateBookingListQuerySchema, privateAttendanceRequestSchema, privateBookingListQuerySchema,
  staffPrivateBookingSchema, type HouseholdPrivateBooking, type PortalPrivateBookingListQuery, type PrivateAttendanceRequest,
  type PortalPrivateCancelOutcome, type PrivateBookingListQuery, type StaffPrivateBooking,
} from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import { notFound } from '../../core/interfaces/common.js';
import type { MemberHouseholdContext, PortalIdentity } from '../../core/interfaces/member-household.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { householdReader, type HouseholdQueries } from '../portal/household.js';
import { privateCutoffAt, runtimeCancellation, type PrivateCancellation } from './cancel.js';

export const privateBookingMarked = 'privates.booking.marked';
/** A signed-in staff member. Without `privates.book` they reach only the bookings they teach. */
export interface PrivatesViewer { readonly gymId: string; readonly userId: string; readonly roles: readonly StaffRole[] }

const iso = (value: Date | null) => value?.toISOString() ?? null;
/**
 * Whether the pack lot of the credit a booking spent has expired: by its cancellation for a cancelled booking, by `now`
 * otherwise. A lot is unusable from its exact expiry instant, as a cancellation decides it.
 */
export const privateCreditExpired = (lotExpiresAt: Date | null, cancelledAt: Date | null, now: Date) =>
  lotExpiresAt !== null && lotExpiresAt <= (cancelledAt ?? now);
const instructorProfiles = and(eq(staffProfiles.gymId, privateInstructors.gymId), eq(staffProfiles.id, privateInstructors.staffProfileId));
const creditUse = alias(privateCreditEntries, 'private_credit_use'), creditLot = alias(privateCreditEntries, 'private_credit_lot');
function staffBookingQuery(tx: Transaction) {
  return tx.select({ booking: privateBookings, memberFirstName: members.firstName, memberLastName: members.lastName,
    instructorDisplayName: staffProfiles.displayName, lessonTypeName: privateLessonTypes.name, invoiceStatus: invoices.status,
    creditExpiresAt: creditLot.expiresAt })
    .from(privateBookings)
    .innerJoin(members, and(eq(members.gymId, privateBookings.gymId), eq(members.id, privateBookings.memberId)))
    .innerJoin(privateInstructors, and(eq(privateInstructors.gymId, privateBookings.gymId), eq(privateInstructors.id, privateBookings.instructorId)))
    .innerJoin(staffProfiles, instructorProfiles)
    .innerJoin(privateLessonTypes, and(eq(privateLessonTypes.gymId, privateBookings.gymId), eq(privateLessonTypes.id, privateBookings.lessonTypeId)))
    .leftJoin(invoices, and(eq(invoices.gymId, privateBookings.gymId), eq(invoices.id, privateBookings.invoiceId)))
    // The credit the booking spent (at most one `use` row) and the lot it came from.
    .leftJoin(creditUse, and(eq(creditUse.gymId, privateBookings.gymId), eq(creditUse.memberId, privateBookings.memberId),
      eq(creditUse.bookingId, privateBookings.id), eq(creditUse.kind, 'use')))
    .leftJoin(creditLot, and(eq(creditLot.gymId, creditUse.gymId), eq(creditLot.memberId, creditUse.memberId),
      eq(creditLot.id, creditUse.lotId), isNull(creditLot.lotId)));
}
type StaffRow = Awaited<ReturnType<ReturnType<typeof staffBookingQuery>['where']>>[number];
function staffView(row: StaffRow, now: Date): StaffPrivateBooking {
  const { booking } = row;
  return staffPrivateBookingSchema.parse({ id: booking.id, memberId: booking.memberId, memberFirstName: row.memberFirstName,
    memberLastName: row.memberLastName, instructorId: booking.instructorId, instructorDisplayName: row.instructorDisplayName,
    lessonTypeId: booking.lessonTypeId, lessonTypeName: row.lessonTypeName, startsAt: booking.startsAt.toISOString(),
    endsAt: booking.endsAt.toISOString(), status: booking.status, payment: booking.payment, amountCents: booking.amountCents,
    currency: booking.currency, invoiceId: booking.invoiceId, holdExpiresAt: iso(booking.holdExpiresAt),
    cutoffAt: privateCutoffAt(booking).toISOString(), cancelReturned: booking.cancelReturned, revision: booking.revision,
    lateCancelKeeps: booking.ruleLateCancelKeeps, invoiceStatus: row.invoiceStatus, cancelledAt: iso(booking.cancelledAt),
    cancelledByKind: booking.cancelledByKind, creditExpired: privateCreditExpired(row.creditExpiresAt, booking.cancelledAt, now) });
}
/** One booking as staff see it at `now`, inside the caller's transaction. */
export async function readStaffBooking(tx: Transaction, bookingId: string, now: Date): Promise<StaffPrivateBooking> {
  const [row] = await staffBookingQuery(tx).where(eq(privateBookings.id, bookingId));
  return staffView(row ?? notFound(), now);
}
/** The instructor row of the viewer's own staff profile, or null when they don't teach privates. */
async function ownInstructor(tx: Transaction, viewer: PrivatesViewer) {
  const [row] = await tx.select({ id: privateInstructors.id }).from(privateInstructors).innerJoin(staffProfiles, instructorProfiles)
    .where(eq(staffProfiles.userId, viewer.userId));
  return row?.id ?? null;
}
/** The bookings the viewer may reach: all with `privates.book`, otherwise only their own instructor's (none without one). */
async function reach(tx: Transaction, viewer: PrivatesViewer): Promise<SQL | undefined | false> {
  if (canStaff(viewer.roles, 'privates.book')) return undefined;
  const own = await ownInstructor(tx, viewer);
  return own ? eq(privateBookings.instructorId, own) : false;
}

export interface PrivatesListOptions { scope?: typeof forGym; clock?: Clock }
export function createPrivatesListService(options: PrivatesListOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  /** A booking the viewer may reach, locked when `lock`; others are 404 whether or not they exist. */
  async function reachable(tx: Transaction, viewer: PrivatesViewer, bookingId: string, lock = false) {
    const allowed = await reach(tx, viewer);
    if (allowed === false) notFound();
    const query = tx.select().from(privateBookings).where(and(eq(privateBookings.id, bookingId), allowed));
    const [row] = lock ? await query.for('update') : await query;
    return row ?? notFound();
  }
  return {
    /** Bookings starting in [from, to), earliest first. */
    async list(viewer: PrivatesViewer, input: PrivateBookingListQuery) {
      const query = privateBookingListQuerySchema.parse(input);
      return scope(viewer.gymId, async tx => {
        const allowed = await reach(tx, viewer), page = { limit: query.limit, offset: query.offset };
        if (allowed === false) return { data: [], pagination: { ...page, total: 0 } };
        const where = and(allowed, gte(privateBookings.startsAt, new Date(query.from)), lt(privateBookings.startsAt, new Date(query.to)),
          query.instructorId ? eq(privateBookings.instructorId, query.instructorId) : undefined,
          query.status ? eq(privateBookings.status, query.status) : undefined);
        const rows = await staffBookingQuery(tx).where(where).orderBy(asc(privateBookings.startsAt), asc(privateBookings.id))
          .limit(query.limit).offset(query.offset);
        const now = clock.now();
        return { data: rows.map(row => staffView(row, now)), pagination: { ...page, total: await tx.$count(privateBookings, where) } };
      });
    },
    async get(viewer: PrivatesViewer, bookingId: string) {
      return scope(viewer.gymId, async tx => readStaffBooking(tx, (await reachable(tx, viewer, bookingId)).id, clock.now()));
    },
    /**
     * Marks a started private lesson attended or no-show, from confirmed or from the other mark. A private lesson is never
     * class attendance: no `attendances` row is written, so class counts and rank criteria don't change.
     */
    async mark(viewer: PrivatesViewer, bookingId: string, input: PrivateAttendanceRequest) {
      const request = privateAttendanceRequestSchema.parse(input);
      return scope(viewer.gymId, async tx => {
        const booking = await reachable(tx, viewer, bookingId, true), now = clock.now();
        if (!['confirmed', 'attended', 'no_show'].includes(booking.status))
          throw new AppError('conflict', 'Only a confirmed private lesson can be marked', { reason: ['not_markable'] });
        if (now < booking.startsAt) throw new AppError('conflict', 'This lesson has not started yet', { reason: ['not_started'] });
        if (booking.revision !== request.revision) throw new RevisionConflictError();
        await tx.update(privateBookings).set({ status: request.status, markedAt: now, markedBy: viewer.userId, revision: booking.revision + 1 })
          .where(eq(privateBookings.id, booking.id));
        await writeAudit(tx, { gymId: viewer.gymId, ...auditActor({ kind: 'user', userId: viewer.userId }), action: privateBookingMarked,
          targetType: 'private_booking', targetId: booking.id, before: { status: booking.status }, after: { status: request.status }, occurredAt: now });
        return readStaffBooking(tx, booking.id, now);
      });
    },
    /** The viewer's read of a booking after a change, as the routes answer it. */
    view: (gymId: string, bookingId: string) => scope(gymId, tx => readStaffBooking(tx, bookingId, clock.now())),
  };
}
export type PrivatesListService = ReturnType<typeof createPrivatesListService>;

const bookingKeys = Object.keys(householdPrivateBookingSchema.shape);
/** Only the fields a household sees. */
const householdFields = (value: object) => Object.fromEntries(bookingKeys.map(key => [key, (value as Record<string, unknown>)[key]]));
type HouseholdRow = Awaited<ReturnType<HouseholdQueries['privateBookingPage']>>['rows'][number];
/**
 * A household's view of a booking as `privateBookingPage` reads it at `now`: the price and payment, and whether the
 * credit's pack has expired, only for the household that paid, and the invoice, the payer's, only for a payer login of
 * that household.
 */
const householdView = (row: HouseholdRow, now: Date): HouseholdPrivateBooking => householdPrivateBookingSchema.parse(householdFields({ ...row,
  startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(), holdExpiresAt: iso(row.holdExpiresAt), cutoffAt: row.cutoffAt.toISOString(),
  creditExpired: row.paidHere ? privateCreditExpired(row.creditExpiresAt, row.cancelledAt, now) : null }));

export interface PortalPrivatesOptions {
  scope?: typeof forGym; households?: MemberHouseholdContext; householdScope?: typeof forHousehold;
  cancellation?: () => PrivateCancellation; clock?: Clock;
}
/** The portal's private lessons: read through the household scope, and only the grant's members. */
export function createPortalPrivatesService(options: PortalPrivatesOptions = {}) {
  const households = options.households ?? createMemberHouseholdContext(options.scope);
  const read = householdReader(options.householdScope ?? forHousehold);
  const cancellation = options.cancellation ?? runtimeCancellation, clock = options.clock ?? defaultClock;
  /** The members this login may see the privates of: their own, and every visible one when they may see the household's. */
  async function membersFor(identity: PortalIdentity, memberId?: string) {
    const context = await households.resolve(identity);
    const mayHousehold = canMember(context.role, 'bookings.household');
    const allowed = context.visibleMemberIds.filter(id => id === context.memberId || mayHousehold);
    if (memberId !== undefined && !allowed.includes(memberId)) notFound();
    return { context, memberIds: memberId === undefined ? allowed : [memberId] };
  }
  /** One of these members' bookings, read through the household scope by its ID; a booking outside the grant is 404. */
  async function householdBooking(identity: PortalIdentity, memberIds: readonly string[], bookingId: string) {
    return (await read(identity, queries => queries.privateBooking(bookingId, memberIds))) ?? notFound();
  }
  return {
    async list(identity: PortalIdentity, input: PortalPrivateBookingListQuery) {
      const query = portalPrivateBookingListQuerySchema.parse(input);
      const { memberIds } = await membersFor(identity, query.memberId);
      const { rows, total } = await read(identity, queries => queries.privateBookingPage({ memberIds }, query));
      const now = clock.now();
      return { data: rows.map(row => householdView(row, now)), pagination: { limit: query.limit, offset: query.offset, total } };
    },
    /**
     * The booker cancels, only before the booking's cutoff. The household scope confirms the booking first and gives the
     * answer; the grant is checked again in the cancelling transaction. A household that didn't pay for the lesson reads
     * only `cancelled`: what the cancellation did says how it was paid. So does a login of the paying household that
     * can't read invoices, for a lesson an invoice paid: `voided` or `refunded` would say whether the invoice was paid.
     */
    async cancel(identity: PortalIdentity, bookingId: string): Promise<{ booking: HouseholdPrivateBooking; outcome: PortalPrivateCancelOutcome }> {
      const { context, memberIds } = await membersFor(identity);
      const found = await householdBooking(identity, memberIds, bookingId);
      const result = await cancellation().cancel({ gymId: identity.gymId }, { bookingId: found.id, by: 'booker', actor: { kind: 'portal', identity, memberIds } });
      // What the cancellation changed, over the household's own read: its price and invoice fields stay as that read shows them.
      const { status, cancelReturned, revision, holdExpiresAt, cancelledAt } = result.booking;
      return { booking: householdView({ ...found, status, cancelReturned, revision, holdExpiresAt, cancelledAt }, clock.now()),
        outcome: found.paidHere && (found.payment === 'credit' || canMember(context.role, 'billing.manage')) ? result.outcome : 'cancelled' };
    },
  };
}
export type PortalPrivatesService = ReturnType<typeof createPortalPrivatesService>;
