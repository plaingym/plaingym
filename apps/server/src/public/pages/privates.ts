// SPDX-License-Identifier: AGPL-3.0-only
import { hkdfSync } from 'node:crypto';
import { and, asc, eq, exists, gt, inArray, lt } from 'drizzle-orm';
import {
  auditEvents, forGym, households, invoices, members, privateAvailabilityWindows, privateBookings, privateInstructorRates, privateInstructors,
  privateLessonTypes, staffProfiles, type Transaction,
} from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { localDate } from '@plaingym/shared/time';
import { clock as defaultClock } from '../../core/clock.js';
import { currentFormattingLocale } from '../../core/context-locale.js';
import { notFound } from '../../core/interfaces/common.js';
import { formatMoney } from '../../core/money.js';
import { readPrivateLessonRules, type PrivateLessonRules } from '../../areas/settings/private-lessons.js';
import { configuredPrivateBookings, presentPrivateBookings, type PrivateBookingService, type PrivateCheckoutPaths } from '../../areas/privates/booking.js';
import { cancelPrivateBooking, privateCancelTerms, type PrivateCancelInput, type PrivateCancelResult } from '../../areas/privates/cancel.js';
import type { PrivateCancelLinks } from '../../areas/privates/cancel-link.js';
import { blockingBookingStatuses, listOpenTimes } from '../../areas/privates/open-times.js';
import type { PrivateBookingRow } from '../../areas/privates/reserve.js';
import { joinContinuations } from './join.continuation.js';
import { readPublicBranding, sameApplicant, type PublicPagesService } from './service.js';

/** The visitor's own booking cookie: a signed booking reference for this gym, two hours, like `/join`'s. */
export const privatesCookie = 'plaingym_privates';
export const privatesCookieLifetimeMs = 2 * 60 * 60 * 1000;
/** Where Checkout sends the visitor back: constants of this page, never request values. */
export const privatesCheckoutPaths: PrivateCheckoutPaths = { successPath: '/privates/return', cancelPath: '/privates/released' };
/** The audit action for a visitor this page creates, on the new prospect or when an admission becomes a visitor. */
export const publicPrivatesReceived = 'public.privates.received';
const hourMs = 3_600_000, dayMs = 24 * hourMs;

export interface PublicPrivatesOptions {
  scope?: typeof forGym;
  clock?: Clock;
  /** The drop-in admission, prospect intake and waiver list the other public pages use. */
  pages: Pick<PublicPagesService, 'checkApplicant' | 'completeAdmission' | 'prospect' | 'required'>;
  /** The runtime's booking service, which the staff routes and booking jobs share. */
  bookings?: () => PrivateBookingService | undefined;
  /** The signed cancel link's signer, the one the booking confirmation signs with. */
  cancelLinks: PrivateCancelLinks;
  /** The private lesson cancellation (`cancelPrivateBooking` by default); tests supply their own. */
  cancel?: (context: { gymId: string }, input: PrivateCancelInput) => Promise<PrivateCancelResult>;
  /** Whether the gym has payment keys; with billing on as well, the page may take payment online. */
  paymentsConfigured: (gymId: string) => Promise<boolean>;
}

function refuse(reason: string, message: string): never { throw new AppError('conflict', message, { reason: [reason] }); }
/** The ways a visitor may pay: the gym's rule, and online only while billing is live (otherwise at the gym). */
export function publicPrivatePays(mode: c.PrivatePaymentMode, live: boolean): c.PublicPrivatePay[] {
  if (!live || mode === 'gym') return ['gym'];
  return mode === 'online' ? ['online'] : ['online', 'gym'];
}
/** The booking service's own payment rule, checked before any visitor record exists. */
function refusePayment(rules: PrivateLessonRules, live: boolean, pay: c.PublicPrivatePay) {
  if (pay === 'online' && rules.paymentMode === 'gym') refuse('payment_mode', 'This booking can\'t be paid online');
  if (pay === 'gym' && rules.paymentMode === 'online' && live) refuse('payment_mode', 'This booking is paid online');
}
/** Exactly the current templates, each at its current version. */
const coversTemplates = (active: readonly { id: string; version: number }[], accepted: readonly { templateId: string; templateVersion: number }[]) =>
  accepted.length === active.length && new Set(accepted.map(a => a.templateId)).size === active.length
    && active.every(t => accepted.some(a => a.templateId === t.id && a.templateVersion === t.version));

/** The booking cookie's seal: `/join`'s signed reference under its own key, naming one booking of one gym. */
export function privatesContinuations(key: Uint8Array) {
  return joinContinuations(new Uint8Array(hkdfSync('sha256', key, new Uint8Array(0), 'plaingym public private lesson continuation v1', 32)));
}
/**
 * The visitor cookie: a refused or failed booking answer names the prospect this page made, for 15 minutes, so the
 * visitor's next try reuses it. Sealed like the booking cookie under a key of its own; it names only a member ID.
 */
export const privatesVisitorCookie = 'plaingym_privates_visitor';
export const privatesVisitorLifetimeMs = 15 * 60 * 1000;
export function privatesVisitors(key: Uint8Array) {
  return joinContinuations(new Uint8Array(hkdfSync('sha256', key, new Uint8Array(0), 'plaingym public private lesson visitor v1', 32)));
}

/** One visitor booking as its own pages show it: the lesson, its state and whether the invoice is paid. */
export interface PublicPrivateView {
  readonly booking: c.PrivateBooking;
  readonly timezone: string;
  readonly invoicePaid: boolean;
}

/**
 * The public page `/privates`: lesson types, open times with every free instructor, and a booking by anyone (member or
 * not) through the one booking service, as a visitor the drop-in admission or a new prospect creates. It never looks up
 * or changes a household by email, so a known email gets the same answer as a new one.
 */
export function createPublicPrivatesService(options: PublicPrivatesOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const bookings = () => (options.bookings ?? configuredPrivateBookings)()
    ?? (() => { throw new AppError('unavailable', 'Private lesson booking is not available'); })();
  const cancel = options.cancel ?? cancelPrivateBooking;
  /** In the request's formats: the gym's country with the visitor's language. */
  const price = (amountCents: number, currency: string) => formatMoney(amountCents, currency, currentFormattingLocale());

  async function rulesOf(tx: Transaction, gymId: string) {
    const rules = await readPrivateLessonRules(tx, gymId);
    if (!rules.enabled) notFound();
    return rules;
  }
  /** Active lesson types, each with its active instructors who have a rate and at least one availability window. */
  async function lessonTypes(tx: Transaction): Promise<c.PublicPrivateOptions['lessonTypes']> {
    const types = await tx.select().from(privateLessonTypes).where(eq(privateLessonTypes.active, true))
      .orderBy(asc(privateLessonTypes.name), asc(privateLessonTypes.id));
    if (!types.length) return [];
    const rates = await tx.select({ lessonTypeId: privateInstructorRates.lessonTypeId, instructorId: privateInstructors.id,
      displayName: staffProfiles.displayName, amountCents: privateInstructorRates.amountCents }).from(privateInstructorRates)
      .innerJoin(privateInstructors, eq(privateInstructors.id, privateInstructorRates.instructorId))
      .innerJoin(staffProfiles, eq(staffProfiles.id, privateInstructors.staffProfileId))
      .where(and(eq(privateInstructors.active, true), inArray(privateInstructorRates.lessonTypeId, types.map(type => type.id)),
        exists(tx.select({ id: privateAvailabilityWindows.id }).from(privateAvailabilityWindows)
          .where(eq(privateAvailabilityWindows.instructorId, privateInstructors.id)))));
    return types.map(type => ({ id: type.id, name: type.name, description: type.description, durationMinutes: type.durationMinutes,
      instructors: rates.filter(rate => rate.lessonTypeId === type.id)
        .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.instructorId.localeCompare(b.instructorId))
        .map(rate => ({ instructorId: rate.instructorId, displayName: rate.displayName, amountCents: rate.amountCents, currency: type.currency,
          price: price(rate.amountCents, type.currency) })) }))
      .filter(type => type.instructors.length > 0);
  }
  /**
   * The start must be open now with this instructor; checked before any record is made so a stale choice leaves none.
   * The booking checks it again under the instructor's lock.
   */
  async function requireOpen(tx: Transaction, gymId: string, rules: PrivateLessonRules, request: c.PublicPrivateBookingRequest) {
    const startsAt = new Date(request.startsAt), date = localDate(startsAt, rules.timezone);
    const open = await listOpenTimes(tx, { gymId, lessonTypeId: request.lessonTypeId, from: date, to: date, now: clock.now(), rules,
      instructorId: request.instructorId });
    if (open.some(time => time.startsAt.getTime() === startsAt.getTime())) return;
    const [type] = await tx.select({ durationMinutes: privateLessonTypes.durationMinutes }).from(privateLessonTypes)
      .where(eq(privateLessonTypes.id, request.lessonTypeId));
    const endsAt = new Date(startsAt.getTime() + (type?.durationMinutes ?? 0) * 60_000);
    const [taken] = await tx.select({ id: privateBookings.id }).from(privateBookings).where(and(eq(privateBookings.instructorId, request.instructorId),
      inArray(privateBookings.status, [...blockingBookingStatuses]), lt(privateBookings.startsAt, endsAt), gt(privateBookings.endsAt, startsAt))).limit(1);
    if (taken) refuse('time_taken', 'That time was just taken');
    refuse('time_unavailable', 'This time is not available');
  }
  /** The member of an earlier booking with this request ID, only when it was this page's and for exactly these details. */
  async function replayedMember(tx: Transaction, request: c.PublicPrivateBookingRequest) {
    const [row] = await tx.select({ memberId: privateBookings.memberId, bookedByKind: privateBookings.bookedByKind }).from(privateBookings)
      .where(eq(privateBookings.requestId, request.requestId));
    if (!row) return null;
    const [person] = await tx.select({ firstName: members.firstName, lastName: members.lastName, dateOfBirth: members.dateOfBirth,
      anonymizedAt: members.anonymizedAt, name: households.name, email: households.email, phone: households.phone }).from(members)
      .innerJoin(households, eq(households.id, members.householdId)).where(eq(members.id, row.memberId));
    if (row.bookedByKind !== 'public' || !person || person.anonymizedAt || person.name !== request.contact.name
      || person.email !== request.contact.email || person.phone !== (request.contact.phone ?? null) || person.firstName !== request.member.firstName
      || person.lastName !== request.member.lastName || person.dateOfBirth !== request.member.dateOfBirth)
      refuse('request_id_reused', 'This request was already used for another booking');
    return row.memberId;
  }
  /**
   * The prospect a visitor cookie names, only while it is still a prospect this page made (its intake audit) with
   * exactly these contact and person details; otherwise null and the booking makes a new one.
   */
  async function pageVisitor(tx: Transaction, memberId: string, request: c.PublicPrivateBookingRequest) {
    const [m] = await tx.select().from(members).where(eq(members.id, memberId));
    if (!m || m.anonymizedAt || m.status !== 'prospect') return null;
    const [made] = await tx.select({ id: auditEvents.id }).from(auditEvents).where(and(eq(auditEvents.action, publicPrivatesReceived),
      eq(auditEvents.targetType, 'member'), eq(auditEvents.targetId, memberId))).limit(1);
    if (!made) return null;
    const [home] = await tx.select().from(households).where(eq(households.id, m.householdId));
    return sameApplicant(home, m, request) ? m.id : null;
  }
  /** A visitor booking of this page; anything else, another gym's included, is not there. */
  async function own(tx: Transaction, bookingId: string) {
    const [row] = await tx.select().from(privateBookings).where(eq(privateBookings.id, bookingId));
    return row?.bookedByKind === 'public' ? row : null;
  }
  async function present(tx: Transaction, row: PrivateBookingRow, timezone: string): Promise<PublicPrivateView> {
    const [booking] = await presentPrivateBookings(tx, [row]);
    const [bill] = row.invoiceId ? await tx.select({ status: invoices.status }).from(invoices).where(eq(invoices.id, row.invoiceId)) : [];
    return { booking: booking!, timezone, invoicePaid: bill?.status === 'paid' };
  }

  return {
    /** The gym's name, logo, colors and public contacts, as the other core public pages show them. */
    branding: (gymId: string) => scope(gymId, tx => readPublicBranding(tx, gymId)),
    /** What the page offers now. Only the page's own lesson types and prices; nothing about anyone's bookings. */
    async options(gymId: string): Promise<c.PublicPrivateOptions> {
      const configured = await options.paymentsConfigured(gymId);
      const offer = await scope(gymId, async tx => {
        const rules = await rulesOf(tx, gymId), now = clock.now().getTime(), timezone = rules.timezone;
        const window = { timezone, from: localDate(new Date(now + rules.minNoticeHours * hourMs), timezone),
          to: localDate(new Date(now + rules.windowDays * dayMs), timezone), waiversRequired: rules.waiversRequired };
        if (rules.audience === 'members') return { ...window, state: 'members_only' as const, lessonTypes: [], pay: [] };
        const types = await lessonTypes(tx);
        if (!types.length) return { ...window, state: 'unavailable' as const, lessonTypes: [], pay: [] };
        return { ...window, state: 'open' as const, lessonTypes: types, pay: publicPrivatePays(rules.paymentMode, rules.billingEnabled && configured) };
      });
      if (offer.state !== 'open' || !offer.waiversRequired) return c.publicPrivateOptionsSchema.parse(offer);
      // Waivers can't be asked for when the gym has none to sign, or more than one visit shows.
      try { await options.pages.required(gymId); }
      catch (error) {
        if (!(error instanceof AppError) || error.code !== 'unavailable') throw error;
        return c.publicPrivateOptionsSchema.parse({ ...offer, state: 'unavailable', lessonTypes: [], pay: [] });
      }
      return c.publicPrivateOptionsSchema.parse(offer);
    },
    /** The current waiver templates the booker signs, when the gym asks for them. */
    templates: (gymId: string) => options.pages.required(gymId),
    /** A lesson type's open starts between two local dates, inside the notice and booking window, each with every free instructor. */
    async openTimes(gymId: string, query: c.PublicPrivateOpenTimesQuery): Promise<c.PublicPrivateOpenTime[]> {
      return scope(gymId, async tx => {
        const rules = await rulesOf(tx, gymId);
        if (rules.audience === 'members') refuse('members_only', 'Sign in to the member portal to book a private lesson');
        const open = await listOpenTimes(tx, { gymId, lessonTypeId: query.lessonTypeId, from: query.from, to: query.to, now: clock.now(), rules });
        return open.map(time => ({ startsAt: time.startsAt.toISOString(), instructors: time.instructors.map(instructor => ({
          instructorId: instructor.instructorId, displayName: instructor.displayName, amountCents: instructor.amountCents,
          currency: instructor.currency, price: price(instructor.amountCents, instructor.currency) })) }));
      });
    },
    /**
     * Books one private lesson for a visitor. With waivers asked for, the request carries the drop-in admission's images:
     * every current template must be accepted (else 409 `waivers_required`, nothing held) and the admission becomes a
     * visitor. Otherwise a new prospect household, member and `private_lesson` lead, as the trial intake makes. An existing
     * household is never looked up or changed by email. The same request ID with the same details returns the first booking,
     * and requests that share one at once make one prospect. When the booking service then refuses or fails, `remember`
     * gets the prospect so the answer can carry the visitor reference; a later try that brings it back as `visitor` reuses
     * that prospect for exactly the same details (no new household, lead or intake participant), else makes a new one.
     */
    async book(gymId: string, body: unknown, request: { timezone: string; ipAddress: string; requestId?: string | undefined;
      visitor?: string | null; remember?: (memberId: string) => void; language?: string | undefined }) {
      const input = c.publicPrivateBookingRequestSchema.parse(body), { timezone } = request;
      options.pages.checkApplicant(input, timezone);
      const configured = await options.paymentsConfigured(gymId);
      const checked = await scope(gymId, async tx => {
        const rules = await rulesOf(tx, gymId);
        if (rules.audience === 'members') refuse('members_only', 'Sign in to the member portal to book a private lesson');
        refusePayment(rules, rules.billingEnabled && configured, input.pay);
        let memberId = await replayedMember(tx, input);
        if (!memberId) {
          // A request sharing this ID may have taken the time since the replay check: replay its booking then.
          try { await requireOpen(tx, gymId, rules, input); }
          catch (error) {
            // Only a refusal: after a database error the transaction is aborted, and that error must surface as it is.
            if (!(error instanceof AppError)) throw error;
            memberId = await replayedMember(tx, input);
            if (!memberId) throw error;
          }
        }
        const prospectPath = !rules.waiversRequired && !input.waivers;
        const reused = !memberId && prospectPath && request.visitor ? await pageVisitor(tx, request.visitor, input) : null;
        return { memberId, prospectPath, reused };
      });
      let memberId = checked.memberId;
      if (!memberId && !checked.prospectPath) {
        const active = await options.pages.required(gymId);
        if (!input.waivers || !coversTemplates(active, input.waivers)) refuse('waivers_required', 'Sign every current waiver before booking');
        memberId = await options.pages.completeAdmission(gymId, { contact: input.contact, member: input.member, waivers: input.waivers },
          { timezone, ipAddress: request.ipAddress, requestId: request.requestId, action: publicPrivatesReceived, notice: false,
            source: 'private_lesson' });
      } else if (!memberId) {
        memberId = checked.reused ?? await options.pages.prospect(gymId, input, timezone,
          { action: publicPrivatesReceived, source: 'private_lesson', requestId: input.requestId, language: request.language });
      }
      let result;
      try {
        result = await bookings().book({ gymId, actor: { kind: 'system' } }, { requestId: input.requestId, memberId,
          lessonTypeId: input.lessonTypeId, instructorId: input.instructorId, startsAt: input.startsAt, pay: input.pay },
        { kind: 'public', checkout: privatesCheckoutPaths });
      } catch (error) {
        if (checked.prospectPath) request.remember?.(memberId);
        throw error;
      }
      const booking = result.booking;
      return { bookingId: booking.id, replayed: result.replayed, data: c.publicPrivateBookingSchema.parse({ status: booking.status,
        payment: booking.payment, checkoutUrl: result.checkoutUrl, lessonTypeName: booking.lessonTypeName,
        instructorDisplayName: booking.instructorDisplayName, startsAt: booking.startsAt, endsAt: booking.endsAt,
        amountCents: booking.amountCents, currency: booking.currency, holdExpiresAt: booking.holdExpiresAt }) };
    },
    /** The visitor's own booking, named by their cookie, for the return and released pages. */
    async view(gymId: string, bookingId: string): Promise<PublicPrivateView | null> {
      return scope(gymId, async tx => {
        const row = await own(tx, bookingId);
        return row ? present(tx, row, (await readPrivateLessonRules(tx, gymId)).timezone) : null;
      });
    },
    /** Frees the visitor's own held time at once, by the booking service's release rules, as the hold's end would. */
    async release(gymId: string, bookingId: string) {
      const row = await scope(gymId, tx => own(tx, bookingId));
      return row ? bookings().releaseHold(gymId, bookingId) : 'ignored';
    },
    /** The booking a cancel link names, with what the booker may do now; null for a token not signed for this gym's visitor booking. */
    async cancelView(gymId: string, token: string) {
      const bookingId = options.cancelLinks.verify(gymId, token);
      if (!bookingId) return null;
      return scope(gymId, async tx => {
        const row = await own(tx, bookingId);
        if (!row) return null;
        return { ...await present(tx, row, (await readPrivateLessonRules(tx, gymId)).timezone),
          decision: privateCancelTerms(row, 'booker', clock.now()) };
      });
    },
    /** Cancels the one booking the link names, as its booker, only before its cutoff (the cancellation's own outcome); null when not there. */
    async cancel(gymId: string, token: string) {
      const bookingId = options.cancelLinks.verify(gymId, token);
      if (!bookingId || !await scope(gymId, tx => own(tx, bookingId))) return null;
      return cancel({ gymId }, { bookingId, by: 'booker', actor: { kind: 'link' } });
    },
  };
}
export type PublicPrivatesService = ReturnType<typeof createPublicPrivatesService>;
