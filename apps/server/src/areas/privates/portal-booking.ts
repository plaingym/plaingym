// SPDX-License-Identifier: AGPL-3.0-only
import { forGym, forHousehold } from '@plaingym/db';
import { AppError, type Clock, type MemberPermission } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import { clock as defaultClock } from '../../core/clock.js';
import { notFound } from '../../core/interfaces/common.js';
import type { MemberHouseholdContext, PortalIdentity } from '../../core/interfaces/member-household.js';
import { createMemberHouseholdContext } from '../members/household-users.context.js';
import { householdReader } from '../portal/household.js';
import { readPrivateLessonRules, type PrivateLessonRules } from '../settings/private-lessons.js';
import { configuredPrivateBookings, type PrivateBookingService, type PrivateCheckoutPaths } from './booking.js';
import { listOpenTimes } from './open-times.js';

/** The portal's own return pages: a paid lesson shows in the list, a closed Checkout goes back to booking. */
export const portalPrivateCheckout: PrivateCheckoutPaths = { successPath: '/portal/privates', cancelPath: '/portal/privates/book' };

export interface PortalPrivateBookingOptions {
  /** The runtime's booking service, which every surface shares. */
  readonly bookings?: () => PrivateBookingService | undefined;
  /** Whether the gym has payment keys, as the booking service is told; without them nothing is paid online. */
  readonly paymentsConfigured?: (gymId: string) => Promise<boolean>;
  readonly households?: MemberHouseholdContext;
  readonly householdScope?: typeof forHousehold;
  readonly scope?: typeof forGym;
  readonly clock?: Clock;
}

/** The choices other than a credit a member may pay with under the gym's rule: only at the gym while billing isn't live. */
export function portalPayChoices(rules: Pick<PrivateLessonRules, 'paymentMode'>, live: boolean): c.PortalPrivatePayChoice[] {
  if (!live) return ['gym'];
  if (rules.paymentMode === 'online') return ['online'];
  if (rules.paymentMode === 'gym') return ['gym'];
  return ['online', 'gym'];
}

/**
 * Booking a private lesson in the portal. The student is resolved from the login's grant exactly as class booking does:
 * the login's own member with `bookings.self`, another member of the household only with `bookings.household`, and the
 * member must be readable through the household scope and not cancelled; anything else is 404. Booking itself is the
 * shared booking service, which checks the login's grant again with the member locked.
 */
export function createPortalPrivateBooking(options: PortalPrivateBookingOptions = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const households = options.households ?? createMemberHouseholdContext(), read = householdReader(options.householdScope ?? forHousehold);
  const bookings = () => (options.bookings ?? configuredPrivateBookings)()
    ?? (() => { throw new AppError('unavailable', 'Private lesson booking is not available'); })();

  async function target(identity: PortalIdentity, memberId?: string) {
    const resolved = await households.resolve(identity), id = memberId ?? resolved.memberId;
    if (!id) notFound();
    const permission: MemberPermission = id === resolved.memberId ? 'bookings.self' : 'bookings.household';
    const context = await households.requireMember(identity, id, permission);
    const member = await read(identity, async queries => (await queries.member(id))[0] ?? notFound());
    // The household's member list leaves cancelled members out, so one answers as for no member; any other status books.
    if (member.status === 'cancelled') notFound();
    return { memberId: id, payer: context.role === 'payer' };
  }
  /**
   * Billing on with payment keys. Without the key check, billing on counts as live: what the rule offers stays bookable,
   * since the booking service books an online request at the gym while billing isn't live.
   */
  async function live(gymId: string, rules: PrivateLessonRules) {
    return rules.billingEnabled && (options.paymentsConfigured ? await options.paymentsConfigured(gymId) : true);
  }
  /** The household sees its own invoice only as its payer, as in the portal's list. */
  const view = (booking: c.PrivateBooking, payer: boolean): c.PrivateBooking => ({ ...booking, invoiceId: payer ? booking.invoiceId : null });

  return {
    /** The active lesson types with their instructors' prices, the member's private credits of each, and how else they may pay. */
    async options(identity: PortalIdentity, memberId?: string): Promise<c.PortalPrivateBookingOptions> {
      const student = await target(identity, memberId);
      const service = bookings(), rules = await scope(identity.gymId, tx => readPrivateLessonRules(tx, identity.gymId));
      const found = await service.options(identity.gymId, student.memberId);
      return c.portalPrivateBookingOptionsSchema.parse({ memberId: found.memberId,
        lessonTypes: found.lessonTypes.filter(type => type.instructors.length > 0), pay: portalPayChoices(rules, await live(identity.gymId, rules)) });
    },
    /**
     * The open starts a member may book: inside the gym's notice and booking window, never one that has passed. They hold
     * nothing of any household (the route's grant is enough), and a time someone holds is only ever absent.
     */
    async openTimes(identity: PortalIdentity, query: c.PrivateOpenTimesQuery): Promise<c.PrivateOpenTime[]> {
      return scope(identity.gymId, async tx => {
        const rules = await readPrivateLessonRules(tx, identity.gymId), now = clock.now();
        const open = await listOpenTimes(tx, { gymId: identity.gymId, lessonTypeId: query.lessonTypeId, from: query.from, to: query.to,
          now, rules, instructorId: query.instructorId });
        return open.filter(time => time.startsAt > now).map(time => ({ startsAt: time.startsAt.toISOString(), instructors: [...time.instructors] }));
      });
    },
    /** Books for the resolved member as a `member` booker; an online payment comes back with the Checkout to send them to. */
    async book(identity: PortalIdentity, input: unknown) {
      const request = c.portalPrivateBookingRequestSchema.parse(input);
      const student = await target(identity, request.memberId);
      const result = await bookings().book({ gymId: identity.gymId, actor: { kind: 'user', userId: identity.userId } },
        { ...request, memberId: student.memberId }, { kind: 'member', checkout: portalPrivateCheckout, portal: identity });
      return { booking: view(result.booking, student.payer), replayed: result.replayed,
        ...(result.checkoutUrl ? { checkoutUrl: result.checkoutUrl } : {}) };
    },
  };
}
export type PortalPrivateBooking = ReturnType<typeof createPortalPrivateBooking>;

let configured: PortalPrivateBooking | undefined, fallback: PortalPrivateBooking | undefined;
/** The runtime's portal booking, told whether each gym has payment keys. */
export function configurePortalPrivateBooking(service: PortalPrivateBooking | undefined) { configured = service; }
/** The configured portal booking, else one on the shared booking service without the key check. */
export function configuredPortalPrivateBooking(): PortalPrivateBooking {
  return configured ?? (fallback ??= createPortalPrivateBooking());
}
