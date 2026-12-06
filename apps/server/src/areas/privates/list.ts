// SPDX-License-Identifier: AGPL-3.0-only
import { and, asc, eq, gte, inArray, isNull, lt, type SQL } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Self-join aliases of private_credit_entries (a booking's use row and its lot); no raw SQL.
import { alias } from 'drizzle-orm/pg-core';
import {
  auditActor, auditEvents, forGym, forHousehold, invoices, members, privateBookings, privateCreditEntries, privateInstructors, privateLessonPackSales, privateLessonTypes,
  RevisionConflictError, staffProfiles, writeAudit, type Transaction,
} from '@plaingym/db';
import { AppError, canMember, canStaff, type Clock, type StaffRole } from '@plaingym/shared';
import {
  householdPrivateBookingSchema, portalPrivateBookingListQuerySchema, privateAttendanceRequestSchema, privateBookingListQuerySchema,
  staffPrivateBookingSchema, type HouseholdPrivateBooking, type PortalPrivateBookingListQuery, type PrivateAttendanceRequest,
  type PortalPrivateCancelOutcome, type PrivateBookingListQuery, type PrivateCancelledByKind, type StaffPrivateBooking,
} from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import { notFound } from '../../core/interfaces/common.js';
import type { MemberHouseholdContext, PortalIdentity } from '../../core/interfaces/member-household.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { householdReader, type HouseholdQueries } from '../portal/household.js';
import { privateCancelTerms, privateCutoffAt, runtimeCancellation, type PrivateCancellation } from './cancel.js';
import { privateCreditReturnWithheld } from './credits.js';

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
    creditExpiresAt: creditLot.expiresAt, creditSaleId: creditLot.saleId })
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
/**
 * What the rows' spent credits can't show alone: the cancelled bookings whose credit was withheld because the lot's sale
 * stood refunded (`privates.credits.return_withheld`), and the lot sales that stand refunded now (more `reverse` than
 * `reinstate` entries, as `saleReversal` reads one, or an invoice refunded in full), so cancelling keeps the credit.
 */
async function creditFacts(tx: Transaction, rows: readonly StaffRow[]) {
  // A lot a gym cancellation granted has no sale, so it never stands refunded.
  const spent = rows.filter(row => row.booking.payment === 'credit' && row.creditSaleId !== null);
  const kept = spent.filter(row => row.booking.status === 'cancelled' && row.booking.cancelReturned === false).map(row => row.booking.id);
  const sales = [...new Set(spent.filter(row => row.booking.status !== 'cancelled').map(row => row.creditSaleId!))];
  const withheld = new Set(kept.length ? (await tx.select({ bookingId: auditEvents.targetId }).from(auditEvents)
    .where(and(eq(auditEvents.action, privateCreditReturnWithheld), inArray(auditEvents.targetId, kept)))).map(row => row.bookingId) : []);
  const balance = new Map<string, number>();
  if (sales.length) for (const entry of await tx.select({ saleId: privateCreditEntries.saleId, kind: privateCreditEntries.kind })
    .from(privateCreditEntries).where(and(inArray(privateCreditEntries.saleId, sales), inArray(privateCreditEntries.kind, ['reverse', 'reinstate']))))
    balance.set(entry.saleId!, (balance.get(entry.saleId!) ?? 0) + (entry.kind === 'reverse' ? 1 : -1));
  // A sale whose invoice is refunded in full withholds the credit too, as returnPrivateCredit checks: a reversal that
  // found nothing left wrote no entry.
  const refundedSales = new Set(sales.length ? (await tx.select({ saleId: privateLessonPackSales.id }).from(privateLessonPackSales)
    .innerJoin(invoices, and(eq(invoices.gymId, privateLessonPackSales.gymId), eq(invoices.id, privateLessonPackSales.invoiceId)))
    .where(and(inArray(privateLessonPackSales.id, sales), eq(invoices.status, 'refunded')))).map(row => row.saleId) : []);
  return { withheld: (bookingId: string) => withheld.has(bookingId),
    refunded: (saleId: string | null) => saleId !== null && ((balance.get(saleId) ?? 0) > 0 || refundedSales.has(saleId)) };
}
type CreditFacts = Awaited<ReturnType<typeof creditFacts>>;
/**
 * The plain facts a booking's credit fields come from: the booking's own columns, the expiry of the lot its credit came
 * from, whether a cancellation withheld that credit (`withheld`), and whether the lot's sale stands refunded now
 * (`saleRefunded`, for a booking not cancelled).
 */
interface CreditInput {
  readonly payment: string | null; readonly status: string; readonly cancelReturned: boolean | null;
  readonly cancelledAt: Date | null; readonly cancelledByKind: string | null;
  readonly startsAt: Date; readonly endsAt: Date; readonly ruleCutoffHours: number; readonly ruleLateCancelKeeps: boolean;
  readonly lotExpiresAt: Date | null; readonly withheld: boolean; readonly saleRefunded: boolean;
}
const staffCreditInput = (row: StaffRow, facts: CreditFacts): CreditInput => ({ ...row.booking, lotExpiresAt: row.creditExpiresAt,
  withheld: facts.withheld(row.booking.id), saleRefunded: facts.refunded(row.creditSaleId) });
/**
 * Whether a cancelled booking's credit stayed spent because its lot had expired: its cancellation would have given it
 * back (before the cutoff, or by the gym), the lot's sale didn't stand refunded then, and the lot had expired by then.
 * A credit kept by a late cancellation or a refunded pack isn't expired, whatever its lot's expiry.
 */
function cancelledCreditExpired(input: CreditInput) {
  if (input.payment !== 'credit' || input.cancelReturned !== false || !input.cancelledAt || !input.cancelledByKind) return false;
  if (input.withheld || !privateCreditExpired(input.lotExpiresAt, input.cancelledAt, input.cancelledAt)) return false;
  const terms = privateCancelTerms({ ...input, status: 'confirmed' }, input.cancelledByKind as PrivateCancelledByKind, input.cancelledAt);
  return !terms.refused && terms.returns;
}
/** A booking's credit fields at `now` (`staffPrivateBookingSchema`). */
const creditView = (input: CreditInput, now: Date): CreditFields => {
  const cancelled = input.status === 'cancelled';
  return { creditExpiresAt: input.payment === 'credit' ? iso(input.lotExpiresAt) : null,
    creditWithheld: input.payment === 'credit' && !cancelled && input.saleRefunded,
    creditExpired: input.payment !== 'credit' ? false : cancelled ? cancelledCreditExpired(input)
      : privateCreditExpired(input.lotExpiresAt, null, now) };
};
function staffView(row: StaffRow, now: Date, facts: CreditFacts): StaffPrivateBooking {
  const { booking } = row;
  return staffPrivateBookingSchema.parse({ id: booking.id, memberId: booking.memberId, memberFirstName: row.memberFirstName,
    memberLastName: row.memberLastName, instructorId: booking.instructorId, instructorDisplayName: row.instructorDisplayName,
    lessonTypeId: booking.lessonTypeId, lessonTypeName: row.lessonTypeName, startsAt: booking.startsAt.toISOString(),
    endsAt: booking.endsAt.toISOString(), status: booking.status, payment: booking.payment, amountCents: booking.amountCents,
    currency: booking.currency, invoiceId: booking.invoiceId, holdExpiresAt: iso(booking.holdExpiresAt),
    cutoffAt: privateCutoffAt(booking).toISOString(), cancelReturned: booking.cancelReturned, revision: booking.revision,
    lateCancelKeeps: booking.ruleLateCancelKeeps, invoiceStatus: row.invoiceStatus, cancelledAt: iso(booking.cancelledAt),
    cancelledByKind: booking.cancelledByKind, ...creditView(staffCreditInput(row, facts), now) });
}
/** Bookings as staff see them at `now`, inside the caller's transaction. */
async function staffViews(tx: Transaction, rows: readonly StaffRow[], now: Date) {
  const facts = await creditFacts(tx, rows);
  return rows.map(row => staffView(row, now, facts));
}
/** One booking as staff see it at `now`, inside the caller's transaction. */
export async function readStaffBooking(tx: Transaction, bookingId: string, now: Date): Promise<StaffPrivateBooking> {
  const [row] = await staffBookingQuery(tx).where(eq(privateBookings.id, bookingId));
  return (await staffViews(tx, [row ?? notFound()], now))[0]!;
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
        return { data: await staffViews(tx, rows, now), pagination: { ...page, total: await tx.$count(privateBookings, where) } };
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
type CreditFields = Pick<StaffPrivateBooking, 'creditExpired' | 'creditExpiresAt' | 'creditWithheld'>;
const noCredit: CreditFields = { creditExpired: false, creditExpiresAt: null, creditWithheld: false };
const unknownCredit = { creditExpired: null, creditExpiresAt: null, creditWithheld: null };
/**
 * The credit fields of a household row at `now`, by the rules staff read them with, from the facts the household scope
 * gives only the household that paid (`paidHere`).
 */
const householdCredit = (row: HouseholdRow, now: Date): CreditFields => creditView({ ...row, lotExpiresAt: row.creditExpiresAt,
  withheld: row.creditReturnWithheld, saleRefunded: row.creditSaleRefunded }, now);
/**
 * A household's view of a booking as `privateBookingPage` reads it: the price and payment, the credit fields (`credit`,
 * as staff read them; unknown when absent) and whether the cancellation gave it back, only for the household that paid,
 * and the invoice, the payer's, only for a payer login of that household.
 */
const householdView = (row: HouseholdRow, credit?: CreditFields): HouseholdPrivateBooking => householdPrivateBookingSchema.parse(householdFields({ ...row,
  startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(), holdExpiresAt: iso(row.holdExpiresAt), cutoffAt: row.cutoffAt.toISOString(),
  cancelReturned: row.paidHere ? row.cancelReturned : null,
  ...!row.paidHere ? unknownCredit : row.payment !== 'credit' ? noCredit : credit ?? unknownCredit }));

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
      return { data: rows.map(row => householdView(row, row.paidHere && row.payment === 'credit' ? householdCredit(row, now) : undefined)),
        pagination: { limit: query.limit, offset: query.offset, total } };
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
      // What the cancellation changed, over the household's own read: its price and invoice fields stay as that read shows
      // them, and the credit reads expired exactly when the cancellation answered so.
      const { status, cancelReturned, revision, holdExpiresAt, cancelledAt } = result.booking;
      const credit = { creditExpired: result.outcome === 'expired', creditExpiresAt: iso(found.creditExpiresAt), creditWithheld: false };
      return { booking: householdView({ ...found, status, cancelReturned, revision, holdExpiresAt, cancelledAt }, credit),
        outcome: found.paidHere && (found.payment === 'credit' || canMember(context.role, 'billing.manage')) ? result.outcome : 'cancelled' };
    },
  };
}
export type PortalPrivatesService = ReturnType<typeof createPortalPrivatesService>;
