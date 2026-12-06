// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { households, stripeCustomerCreations, type forGym, type Transaction, uuidv7, writeAudit } from '@plaingym/db';
import type { Clock } from '@plaingym/shared';
import type { CustomerMatch, Payments } from '../../infra/payments/index.js';
import { creationLeaseMs, creationReleasedAction, customerCreation, customerRequestHash, type CustomerCreation }
  from '../billing/customers.js';
import { recordCustomerLink } from '../billing/customer-adoption.js';

/**
 * The household's creation lease from its creation row (`stripe_customer_creations`), in one read. An unlink clears the
 * row's reservation, so a reservation there is always the current generation's.
 */
export async function campaignCreationLease(tx: Transaction, household: typeof households.$inferSelect, now: Date) {
  return creationLease(await customerCreation(tx, household.id), household, now);
}

/**
 * `active` while the latest attempt (the reservation or its newest retry) is within its lease; after it, `released`
 * once matching released that attempt, else `expired`.
 */
function creationLease(row: CustomerCreation | undefined, household: typeof households.$inferSelect, now: Date) {
  if (!row?.reservationId || !row.attemptId || !row.attemptAt) return { state: 'none' as const };
  const state = now.getTime() < row.attemptAt.getTime() + creationLeaseMs ? 'active'
    : row.releasedAttemptId === row.attemptId ? 'released' : 'expired';
  return { state, reservation: row.reservationId, attempt: row.attemptId,
    matchesRequest: row.requestHash === customerRequestHash(household, row.generationId) };
}

type CreationLease = ReturnType<typeof creationLease>;
/** After the lease, a reservation for other details holds matching until staff reconcile the household. */
const matchHeld = (lease: CreationLease): lease is Exclude<CreationLease, { state: 'none' }> =>
  lease.state !== 'none' && lease.state !== 'active' && !lease.matchesRequest;

/** Audited (target: the household, `after.reservation`: the creation reservation's ID or null) when two or more customers name it. */
export const ambiguousMatchAction = 'link_campaign.customer_match_ambiguous';
/** Audited (target: the household, `after.reservation`) once per reservation whose changed-details hold matching found. */
export const matchHeldAction = 'link_campaign.customer_match_held';

/**
 * Whether an ambiguous-match hold stands: the household's creation row records one in this generation (an unlink clears
 * it) naming the current creation reservation (null with none). Linking a customer ends it, and so does a later
 * creation's new reservation.
 */
function ambiguityHolds(row: CustomerCreation | undefined, lease: CreationLease) {
  if (!row?.ambiguousAt) return false;
  return row.ambiguousReservationId === (lease.state === 'none' ? null : lease.reservation);
}

/** The household's creation lease and whether an ambiguous match holds it, from one read of its creation row. */
async function creationHolds(tx: Transaction, household: typeof households.$inferSelect, now: Date) {
  const row = await customerCreation(tx, household.id), lease = creationLease(row, household, now);
  return { row, lease, ambiguous: ambiguityHolds(row, lease) };
}

/** Two bounded reads for a recipient page; no per-household queries or provider calls. */
export async function campaignCustomerHolds(tx: Transaction, householdIds: string[], now: Date) {
  const held = new Set<string>();
  if (!householdIds.length) return held;
  const candidates = await tx.select().from(households).where(and(inArray(households.id, householdIds), isNull(households.stripeCustomerId)));
  if (!candidates.length) return held;
  const rows = new Map((await tx.select().from(stripeCustomerCreations)
    .where(inArray(stripeCustomerCreations.householdId, candidates.map(household => household.id)))).map(row => [row.householdId, row]));
  for (const household of candidates) {
    const row = rows.get(household.id), lease = creationLease(row, household, now);
    if (matchHeld(lease) || ambiguityHolds(row, lease)) held.add(household.id);
  }
  return held;
}

async function recordMatchHold(tx: Transaction, household: typeof households.$inferSelect, row: CustomerCreation | undefined,
  lease: CreationLease, now: Date) {
  if (!matchHeld(lease)) return false;
  // The caller holds the household lock, so concurrent passes cannot write this twice.
  if (row?.heldReservationId !== lease.reservation) {
    await writeAudit(tx, { gymId: household.gymId, actorKind: 'system', action: matchHeldAction,
      targetType: 'household', targetId: household.id, after: { reservation: lease.reservation }, occurredAt: now });
    await tx.update(stripeCustomerCreations).set({ heldReservationId: lease.reservation })
      .where(eq(stripeCustomerCreations.householdId, household.id));
  }
  return true;
}

/**
 * Email is only a candidate lookup: the one customer it finds whose metadata names this household (made by a customer
 * creation whose reply was lost) is linked. A customer naming no household is never linked by email, whatever its email:
 * a household's address may be one nobody proved, and such a customer can be another person's, cards and all. Ambiguous
 * matches and customers already linked elsewhere are left alone, and a customer naming another household is never a
 * candidate. Staff link an existing customer by its ID through the people import.
 *
 * When two or more customers name the household, nothing is linked or released: one `link_campaign.customer_match_ambiguous`
 * audit is written per creation reservation (or one with none), and while it stands no lookup runs and staff see the
 * recipient's hold. Linking a customer, or a later creation's new reservation, ends it.
 *
 * A customer creation in progress holds off matching for its lease. After the lease, the lookup above is the check for the
 * customer the creation may have made: if none names the household, the reservation is released (audited, unless a
 * changed-details hold is in force) and nothing is linked; a later creation still replays the reservation's own key.
 */
export async function matchCampaignCustomer(options: {
  scope: typeof forGym; clock: Clock; paymentsFor(gymId: string): Promise<Payments>;
}, gymId: string, householdId: string) {
  const { scope, clock } = options;
  const before = await scope(gymId, async tx => {
    const [household] = await tx.select().from(households).where(eq(households.id, householdId)).for('update');
    if (!household || household.stripeCustomerId) return undefined;
    const { row, lease, ambiguous } = await creationHolds(tx, household, clock.now());
    await recordMatchHold(tx, household, row, lease, clock.now());
    if (!household.email?.trim() || ambiguous) return undefined;
    return { email: household.email, lease };
  });
  if (!before || before.lease.state === 'active') return;
  const email = before.email.trim().toLowerCase();
  const matches = (await (await options.paymentsFor(gymId)).findCustomerByEmail(before.email.trim()))
    .filter(match => match.email.trim().toLowerCase() === email);
  const own = matches.filter(match => match.householdId === householdId);
  const match: CustomerMatch | undefined = own.length === 1 ? own[0] : undefined;
  try {
    await scope(gymId, async tx => {
      const [current] = await tx.select().from(households).where(eq(households.id, householdId)).for('update');
      if (!current || current.stripeCustomerId) return;
      // Customer creation reserves and retries under this same household lock. Never race a creation that may still create.
      const { row, lease, ambiguous } = await creationHolds(tx, current, clock.now());
      const held = await recordMatchHold(tx, current, row, lease, clock.now());
      if (current.email !== before.email || lease.state === 'active') return;
      if (own.length > 1) {
        // Under the household lock, so concurrent passes write one audit per reservation. Identifiers only.
        if (!ambiguous) {
          const reservation = lease.state === 'none' ? null : lease.reservation;
          const audit = await writeAudit(tx, { gymId, actorKind: 'system', action: ambiguousMatchAction,
            targetType: 'household', targetId: householdId, after: { reservation }, occurredAt: clock.now() });
          const hold = { ambiguousAt: audit.occurredAt, ambiguousReservationId: reservation };
          await tx.insert(stripeCustomerCreations).values({ id: uuidv7(), gymId, householdId, ...hold })
            .onConflictDoUpdate({ target: [stripeCustomerCreations.gymId, stripeCustomerCreations.householdId], set: hold });
        }
        return;
      }
      // A hold keeps the reservation in place: only a customer naming this household is linked through it.
      if (held && !match) return;
      if (lease.state === 'expired' && !own.length) {
        await writeAudit(tx, { gymId, actorKind: 'system', action: creationReleasedAction, targetType: 'household',
          targetId: householdId, after: { reservation: lease.reservation, attempt: lease.attempt }, occurredAt: clock.now() });
        await tx.update(stripeCustomerCreations).set({ releasedAttemptId: lease.attempt })
          .where(eq(stripeCustomerCreations.householdId, householdId));
      }
      if (!match) return;
      const [claimed] = await tx.select({ id: households.id }).from(households).where(eq(households.stripeCustomerId, match.id));
      if (claimed) return;
      await tx.update(households).set({ stripeCustomerId: match.id }).where(and(eq(households.id, householdId), isNull(households.stripeCustomerId)));
      await writeAudit(tx, { gymId, actorKind: 'system', action: 'link_campaign.customer_matched',
        targetType: 'household', targetId: householdId, after: { matched: true, customerId: match.id,
          tagged: true }, occurredAt: clock.now() });
      await recordCustomerLink(tx, gymId, householdId, match.id, 'matched', clock.now());
    });
  } catch (error) {
    // Another household can win the existing gym/customer unique constraint during the lookup.
    const cause = error instanceof Error ? error.cause : error;
    if (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === '23505'
      && 'constraint_name' in cause && cause.constraint_name === 'households_gym_stripe_customer_key') return;
    throw error;
  }
}
