// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { and, eq, isNull } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- An unlink upsert keeps each household's own generation with `excluded.generation_id`, on the gym-scoped creation table only.
import { sql } from 'drizzle-orm';
import { forGym, households, stripeCustomerCreations, uuidv7, writeAudit, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import type { EnsureCaughtUp } from '../../core/audit-catchup.js';
import { clock as defaultClock } from '../../core/clock.js';
import { CustomerCreationInProgress, CustomerDeleted, type Payments } from '../../infra/payments/index.js';
import { stripeSwitch, stripeSwitchSnapshot, stripeWriteCurrent } from './stripe-writes.js';
import { customerAdoptedAction, recordCustomerAdoption, recordCustomerLink } from './customer-adoption.js';
import { endErasedCustomerLinks } from '../members/erasure-redaction.query.js';

export type CustomerUnavailableReason = 'stripe_not_configured' | 'missing_details' | 'creation_expired' | 'details_changed' | 'customer_unreadable';
export class CustomerUnavailable extends AppError {
  constructor(readonly reason: CustomerUnavailableReason, cause?: unknown) {
    super('unavailable', 'Customer creation needs gym assistance');
    this.cause = cause;
  }
}

export interface CustomersOptions {
  scope?: typeof forGym;
  clock?: Clock;
  paymentsFor(gymId: string): Promise<Payments>;
  sleep?: (milliseconds: number) => Promise<void>;
  /**
   * Run before a creation, so it uses the generation and reservation an earlier release only audited. The signed-link
   * Checkout passes the app's. It has no default here: the catch-up steps import this module.
   */
  caughtUp?: EnsureCaughtUp;
}

/** The provider request for a household, in the customer generation after `unlinked`. */
function customerRequest(household: Pick<typeof households.$inferSelect, 'id' | 'email' | 'name'>, unlinked: string | null) {
  return { email: household.email, name: household.name, householdId: household.id,
    idempotencyKey: `household:${household.id}:customer` + (unlinked ? ':after:' + unlinked : '') };
}

/** Hash the exact reserved provider request, including its customer generation, without storing PII. */
export function customerRequestHash(household: Pick<typeof households.$inferSelect, 'id' | 'email' | 'name'>, unlinked: string | null = null) {
  return createHash('sha256').update(JSON.stringify(customerRequest(household, unlinked))).digest('hex');
}

/** An unresolved creation must never be repeated after the provider can forget its key. */
export function createCustomersService(options: CustomersOptions) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const sleep = options.sleep ?? pause;
  function details(household: typeof households.$inferSelect, unlinked: string | null = null) {
    if (!household.email?.trim() || !household.name.trim()) throw new CustomerUnavailable('missing_details');
    return { ...customerRequest(household, unlinked), email: household.email };
  }
  const audit = (tx: Transaction, gymId: string, householdId: string, action: string, after: unknown) => writeAudit(tx, {
    gymId, actorKind: 'system', action, targetType: 'household', targetId: householdId,
    before: null, after, occurredAt: clock.now(),
  });

  const lastSwitch = stripeSwitchSnapshot;

  async function ensureCustomer(gymId: string, householdId: string, retried = false): Promise<string> {
    // Before the switch snapshot is read: a catch-up that moved it afterwards would look like a switch.
    if (!retried) await options.caughtUp?.(gymId);
    // Resolve local configuration before reserving an operation that might reach Stripe.
    // Existing/imported IDs never depend on provider configuration or payer details.
    const { existing, switched } = await scope(gymId, async tx => {
      const [household] = await tx.select().from(households).where(eq(households.id, householdId));
      if (!household) throw new AppError('not_found', 'Household not found');
      if (!household.stripeCustomerId) details(household);
      return { existing: household.stripeCustomerId, switched: await lastSwitch(tx, gymId) };
    });
    if (existing) return existing;
    let provider: Payments;
    try { provider = await options.paymentsFor(gymId); }
    catch (error) { throw new CustomerUnavailable('stripe_not_configured', error); }
    const prepared = await scope(gymId, async tx => {
      const [household] = await tx.select().from(households).where(eq(households.id, householdId)).for('update');
      if (!household) throw new AppError('not_found', 'Household not found');
      if (household.stripeCustomerId) return { kind: 'linked' as const, customerId: household.stripeCustomerId };
      const { reservation, unlinked } = await currentReservation(tx, householdId);
      const request = details(household, unlinked);
      // Keep PII out of the audit log. If details change after an uncertain call, refuse
      // rather than send different parameters with the same key or create another customer.
      const requestHash = customerRequestHash(household, unlinked);
      if (reservation) {
        if (reservation.requestHash !== requestHash) throw new CustomerUnavailable('details_changed');
        if (clock.now().getTime() >= reservation.reservedAt.getTime() + 23 * 60 * 60 * 1000)
          throw new CustomerUnavailable('creation_expired');
        // A replay renews the reservation's lease, so campaign matching doesn't act while this attempt may still create.
        const retry = await audit(tx, gymId, householdId, creationRetriedAction, { reservation: reservation.id });
        await tx.update(stripeCustomerCreations).set({ attemptId: retry.id, attemptAt: retry.occurredAt })
          .where(eq(stripeCustomerCreations.householdId, householdId));
        return { kind: 'create' as const, request, unlinked, reservedUntil: reservation.reservedAt.getTime() + 23 * 60 * 60 * 1000 };
      }
      const stored = await audit(tx, gymId, householdId, reservationAction, { requestHash, ...(unlinked ? { unlinked } : {}) });
      // The reservation is the generation's first attempt. An ambiguity hold naming no reservation ends with it.
      const reserved = { reservationId: stored.id, requestHash, reservedAt: stored.occurredAt, attemptId: stored.id,
        attemptAt: stored.occurredAt, releasedAttemptId: null, heldReservationId: null, lastReservedAt: stored.occurredAt };
      await tx.insert(stripeCustomerCreations).values({ id: uuidv7(), gymId, householdId, generationId: unlinked, ...reserved })
        .onConflictDoUpdate({ target: [stripeCustomerCreations.gymId, stripeCustomerCreations.householdId], set: reserved });
      return { kind: 'create' as const, request, unlinked, reservedUntil: stored.occurredAt.getTime() + 23 * 60 * 60 * 1000 };
    });
    if (prepared.kind === 'linked') return prepared.customerId;
    const retryUntil = clock.now().getTime() + 2500;
    const delays = [100, 250, 500];
    let customer: Awaited<ReturnType<Payments['createCustomer']>>;
    for (let attempt = 0; ; attempt++) {
      if (clock.now().getTime() >= prepared.reservedUntil) throw new CustomerUnavailable('creation_expired');
      try { customer = await provider.createCustomer(prepared.request); break; }
      catch (error) {
        const delay = delays[attempt];
        if (!(error instanceof CustomerCreationInProgress) || delay === undefined
          || clock.now().getTime() + delay >= retryUntil) throw error;
        if (clock.now().getTime() + delay >= prepared.reservedUntil) throw new CustomerUnavailable('creation_expired', error);
        await sleep(delay);
        if (clock.now().getTime() >= retryUntil) throw error;
      }
    }
    const linked = await scope(gymId, async tx => {
      // A switch from test to live holds the gym row for its whole save: a link waits for it, so the switch either
      // sees this household's customer (and clears it) or has committed before the checks below.
      const current = await stripeWriteCurrent(tx, gymId, switched);
      const [household] = await tx.select().from(households).where(eq(households.id, householdId)).for('update');
      if (!household) throw new AppError('not_found', 'Household not found');
      // An import or another opener may have linked the household while Stripe was called.
      if (household.stripeCustomerId) return household.stripeCustomerId;
      // A switch from test to live unlinked the household while Stripe was called: the customer is the old mode's.
      if ((await currentReservation(tx, householdId)).unlinked !== prepared.unlinked) return null;
      // A switch committed after the provider was resolved, without seeing this creation (reserved after it looked):
      // the customer was made with the old key. Abandon the creation as the switch does, in a new generation.
      if (!current) {
        // Why the snapshot moved: test data cleared, the key removed (a disconnect or setup's skip), or its mode changed.
        const latest = await stripeSwitch(tx, gymId);
        const abandoned = await audit(tx, gymId, householdId, customerUnlinkedAction, {
          customerId: null, reason: latest?.reason ?? 'stripe_mode_changed',
        });
        await endErasedCustomerLinks(tx, gymId, [householdId], clock.now());
        await recordCustomerUnlinks(tx, gymId, [{ householdId, generationId: abandoned.id }]);
        return null;
      }
      // The ID is system-owned and hidden from staff, so linking leaves the staff edit revision unchanged.
      const [saved] = await tx.update(households).set({ stripeCustomerId: customer.id })
        .where(and(eq(households.id, householdId), isNull(households.stripeCustomerId))).returning();
      if (!saved) throw new AppError('conflict', 'Household changed');
      await audit(tx, gymId, householdId, 'billing.customer.linked', { customerId: customer.id });
      await recordCustomerLink(tx, gymId, householdId, customer.id, 'created', clock.now());
      return saved.stripeCustomerId!;
    });
    if (linked) return linked;
    // Once, with the provider resolved again: the new generation creates the customer in the gym's current account.
    if (retried) throw new AppError('conflict', 'Household changed');
    return ensureCustomer(gymId, householdId, true);
  }

  /**
   * The household's stored customer, checked with the gym's Stripe account (and tagged for the gym, as a charge does)
   * before a Checkout uses it. A customer the account can't read (404: an imported ID from another account, or a typo) is
   * cleared with an audit and replaced by a new one, as is one the account has deleted (`CustomerDeleted`); any other failure is
   * raised. Every stored customer is read, including one this service created and linked or a link campaign matched: the
   * gym can delete it in the Stripe dashboard, and a Checkout for a deleted customer fails at Stripe. One read per Checkout
   * (a customer already tagged for the gym needs no write).
   * With a test key the ID is kept and the Checkout refused instead: a live customer of the gym's own account (one
   * imported, say) looks missing to a test key, and replacing it would lose the member's live customer. A deleted customer is kept
   * the same way: a test key reads only test mode, and the deleted customer may be the live one the gym later restores.
   */
  async function readableCustomer(gymId: string, householdId: string, customerId: string, provider: Payments): Promise<string> {
    let reason = 'unreadable';
    let result: { adopted: boolean } | undefined;
    try { result = await provider.adoptCustomer(customerId); }
    catch (error) {
      if (error instanceof CustomerDeleted) reason = 'deleted';
      else if (!unreadable(error)) throw error;
      if (provider.keyMode === 'test') throw new CustomerUnavailable('customer_unreadable', error);
    }
    if (result) {
      if (result.adopted) await recordCustomerAdoption(scope, gymId, householdId, customerId,
        tx => audit(tx, gymId, householdId, customerAdoptedAction, { customerId, source: 'checkout' }));
      return customerId;
    }
    await scope(gymId, async tx => {
      const [cleared] = await tx.update(households).set({ stripeCustomerId: null })
        .where(and(eq(households.id, householdId), eq(households.stripeCustomerId, customerId))).returning({ id: households.id });
      if (!cleared) return;
      const unlinked = await writeAudit(tx, { gymId, actorKind: 'system', action: customerUnlinkedAction, targetType: 'household',
        targetId: householdId, before: { customerId }, after: { customerId: null, reason }, occurredAt: clock.now() });
      await endErasedCustomerLinks(tx, gymId, [householdId], clock.now());
      await recordCustomerUnlinks(tx, gymId, [{ householdId, generationId: unlinked.id }]);
    });
    return ensureCustomer(gymId, householdId);
  }
  return { ensureCustomer, readableCustomer };
}

/**
 * Audited (under the household's row lock) when a household's Stripe customer ID is cleared, or a creation in flight is
 * abandoned: a switch from test to live, or an ID the account can't read. It starts a new creation generation: a
 * reservation made before it belonged to the old customer and no longer counts. The audit's ID is the new generation
 * (`stripe_customer_creations.generation_id`, written beside it by `recordCustomerUnlinks`).
 */
export const customerUnlinkedAction = 'billing.customer.unlinked';
/**
 * Audited (under the household's row lock) before a customer creation calls Stripe; a failed call leaves it in place.
 * Its ID and time are the household's reservation and first attempt on its creation row.
 */
export const reservationAction = 'billing.customer.creation_reserved';
/** Audited when a creation replays its reservation (`after.reservation`), renewing the lease: its ID becomes the attempt. */
export const creationRetriedAction = 'billing.customer.creation_retried';
/**
 * Audited by campaign matching once a lease has run out and no Stripe customer tagged with the household was found
 * (`after.attempt`: the reservation or retry whose lease it ends). It only lets matching link a customer; a later
 * creation still replays the reservation with its own key, which renews the lease.
 */
export const creationReleasedAction = 'billing.customer.creation_released';
/** How long a creation reservation or its latest retry holds off campaign matching. */
export const creationLeaseMs = 15 * 60 * 1000;

/** A household's customer creation state (`stripe_customer_creations`), or undefined before it has any. */
export type CustomerCreation = typeof stripeCustomerCreations.$inferSelect;

/** The household's creation state row. Its writers hold the household's row lock, so it never changes under a caller holding it. */
export async function customerCreation(tx: Transaction, householdId: string): Promise<CustomerCreation | undefined> {
  const [row] = await tx.select().from(stripeCustomerCreations).where(eq(stripeCustomerCreations.householdId, householdId));
  return row;
}

/**
 * The household's creation generation: `unlinked` is the ID of its latest `customerUnlinkedAction` audit (null before
 * any), and `reservation` the creation reserved in that generation. A creation reserved before an unlink made the old
 * customer, in another mode or account, and must neither block nor replay a new one: an unlink clears it.
 * Unlinks and reservations are written under the household's row lock, so they never interleave.
 */
export async function currentReservation(tx: Transaction, householdId: string) {
  const row = await customerCreation(tx, householdId);
  const reservation = row?.reservationId && row.reservedAt
    ? { id: row.reservationId, requestHash: row.requestHash, reservedAt: row.reservedAt } : undefined;
  return { reservation, unlinked: row?.generationId ?? null };
}

/** What an unlink leaves of a household's creation: a new generation, with no reservation, attempt or hold in it. */
export const newGeneration = {
  reservationId: null, requestHash: null, reservedAt: null, attemptId: null, attemptAt: null, releasedAttemptId: null,
  ambiguousAt: null, ambiguousReservationId: null, heldReservationId: null,
} as const;

/**
 * Records, beside each household's `customerUnlinkedAction` audit and under its row lock, that the audit starts a new
 * creation generation: its ID goes into the next creation's idempotency key and request hash. `last_reserved_at` stays,
 * so a later switch still sees that the household once reserved a creation.
 */
export async function recordCustomerUnlinks(tx: Transaction, gymId: string, unlinks: { householdId: string; generationId: string }[]) {
  if (!unlinks.length) return;
  await tx.insert(stripeCustomerCreations)
    .values(unlinks.map(row => ({ id: uuidv7(), gymId, householdId: row.householdId, generationId: row.generationId, ...newGeneration })))
    .onConflictDoUpdate({ target: [stripeCustomerCreations.gymId, stripeCustomerCreations.householdId],
      set: { generationId: sql`excluded.generation_id`, ...newGeneration } });
}
/** Stripe's answer for an object this account doesn't have (`resource_missing`, 404 or 400), as the payments module raises it. */
function unreadable(error: unknown): boolean {
  const value = error as { code?: unknown; statusCode?: unknown } | null;
  return !!value && value.code === 'resource_missing' && (value.statusCode === 404 || value.statusCode === 400);
}
