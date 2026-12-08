// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, inArray, isNull } from 'drizzle-orm';
// eslint-disable-next-line database/system-tables -- Upserts fill each row's own empty fields with its `excluded` values, on the gym-scoped customer table only.
import { sql } from 'drizzle-orm';
import { auditEvents, households, householdStripeCustomers, paymentMethodImports, paymentMethods, stripeCustomerCreations, uuidv7,
  type Transaction } from '@plaingym/db';
import type { AuditCatchupStep, CatchupAuditRow } from '../../core/audit-catchup.js';
import { ambiguousMatchAction, matchHeldAction } from '../links/campaigns.customers.js';
import { customerAdoptedAction } from './customer-adoption.js';
import { creationReleasedAction, creationRetriedAction, customerUnlinkedAction, newGeneration, reservationAction, type CustomerCreation }
  from './customers.js';

const linkedAction = 'billing.customer.linked', matchedAction = 'link_campaign.customer_matched', importedAction = 'payment_method.created';

/** A text value an audit row recorded under `name`, or null. */
function recorded(after: unknown, name: string): string | null {
  const value = after && typeof after === 'object' ? (after as Record<string, unknown>)[name] : undefined;
  return typeof value === 'string' ? value : null;
}
/** Those of `ids` that still exist, locked in ID order so two runs take them in the same order. */
async function lockHouseholds(tx: Transaction, gymId: string, ids: readonly string[]): Promise<string[]> {
  if (!ids.length) return [];
  return (await tx.select({ id: households.id }).from(households)
    .where(and(eq(households.gymId, gymId), inArray(households.id, [...new Set(ids)]))).orderBy(households.id).for('update')).map(row => row.id);
}

interface CustomerPair { householdId: string; customerId: string; link?: CatchupAuditRow; adoption?: CatchupAuditRow }

/**
 * The household and customer pairs the rows name, with the earliest link and adoption of each. A row without a customer
 * ID never named a link.
 */
function customerPairs(rows: readonly CatchupAuditRow[]): CustomerPair[] {
  const pairs = new Map<string, CustomerPair>();
  const earlier = (row: CatchupAuditRow, seen: CatchupAuditRow | undefined) => !seen || row.occurredAt < seen.occurredAt
    || row.occurredAt.getTime() === seen.occurredAt.getTime() && row.id < seen.id;
  for (const row of rows) {
    const customerId = recorded(row.after, 'customerId');
    if (row.targetType !== 'household' || !customerId) continue;
    const key = row.targetId + ' ' + customerId, pair = pairs.get(key) ?? { householdId: row.targetId, customerId };
    const kind = row.action === customerAdoptedAction ? 'adoption' : 'link';
    if (earlier(row, pair[kind])) pair[kind] = row;
    pairs.set(key, pair);
  }
  return [...pairs.values()];
}

async function catchUpCustomers(tx: Transaction, gymId: string, rows: readonly CatchupAuditRow[]) {
  const pairs = customerPairs(rows);
  if (!pairs.length) return;
  const known = new Map((await tx.select().from(householdStripeCustomers).where(and(eq(householdStripeCustomers.gymId, gymId),
    inArray(householdStripeCustomers.householdId, [...new Set(pairs.map(pair => pair.householdId))]))))
    .map(row => [row.householdId + ' ' + row.customerId, row]));
  const missing = pairs.filter(pair => {
    const row = known.get(pair.householdId + ' ' + pair.customerId);
    return pair.link && !row?.linkSource || pair.adoption && !row?.adoptedAt;
  });
  // Every writer of these rows holds the household, so it is locked before them here too.
  const held = new Set(await lockHouseholds(tx, gymId, missing.map(pair => pair.householdId)));
  const target = [householdStripeCustomers.gymId, householdStripeCustomers.householdId, householdStripeCustomers.customerId];
  const named = (pair: CustomerPair) => ({ id: uuidv7(), gymId, householdId: pair.householdId, customerId: pair.customerId });
  const links = missing.flatMap(pair => pair.link && held.has(pair.householdId) ? [{ ...named(pair), linkedAt: pair.link.occurredAt,
    linkSource: pair.link.action === linkedAction ? 'created' : 'matched' }] : []);
  if (links.length) await tx.insert(householdStripeCustomers).values(links).onConflictDoUpdate({ target,
    set: { linkedAt: sql`excluded.linked_at`, linkSource: sql`excluded.link_source` }, setWhere: isNull(householdStripeCustomers.linkSource) });
  const adoptions = missing.flatMap(pair => pair.adoption && held.has(pair.householdId)
    ? [{ ...named(pair), adoptedAt: pair.adoption.occurredAt }] : []);
  if (adoptions.length) await tx.insert(householdStripeCustomers).values(adoptions).onConflictDoUpdate({ target,
    set: { adoptedAt: sql`excluded.adopted_at` }, setWhere: isNull(householdStripeCustomers.adoptedAt) });
}

/** Only the people import audits a payment method's creation; one saved through Stripe has no such row. */
async function catchUpImports(tx: Transaction, gymId: string, rows: readonly CatchupAuditRow[]) {
  const imported = new Map<string, Date>();
  for (const row of rows) {
    if (row.targetType !== 'payment_method') continue;
    const seen = imported.get(row.targetId);
    if (!seen || row.occurredAt < seen) imported.set(row.targetId, row.occurredAt);
  }
  if (!imported.size) return;
  const methods = await tx.select({ id: paymentMethods.id }).from(paymentMethods)
    .leftJoin(paymentMethodImports, and(eq(paymentMethodImports.gymId, paymentMethods.gymId), eq(paymentMethodImports.paymentMethodId, paymentMethods.id)))
    .where(and(eq(paymentMethods.gymId, gymId), inArray(paymentMethods.id, [...imported.keys()]), isNull(paymentMethodImports.id)))
    .orderBy(paymentMethods.id);
  if (methods.length) await tx.insert(paymentMethodImports).values(methods.map(method => ({ id: uuidv7(), gymId, paymentMethodId: method.id,
    importedAt: imported.get(method.id)! }))).onConflictDoNothing();
}

/**
 * The Stripe customers the app created, matched or adopted for households, and the payment methods the people import
 * wrote, that a release recorded only as audit rows. A missing row is added and an empty link or adoption filled; what is
 * already there stays.
 */
export const stripeCustomerLinksCatchup: AuditCatchupStep = {
  key: 'stripe_customer_links',
  actions: [linkedAction, matchedAction, customerAdoptedAction, importedAction],
  async apply(tx, gymId, rows) {
    await catchUpCustomers(tx, gymId, rows.filter(row => row.action !== importedAction));
    await catchUpImports(tx, gymId, rows.filter(row => row.action === importedAction));
  },
};

// Read when used, not when this module loads: its imports can form a cycle, which leaves a constant unset until then.
const creationActions = () => [customerUnlinkedAction, reservationAction, creationRetriedAction, creationReleasedAction, ambiguousMatchAction,
  matchHeldAction];
type CreationState = Omit<CustomerCreation, 'id' | 'gymId' | 'createdAt' | 'householdId'>;
/** A household's creation audit row and its place among them by `created_at`, then ID. */
interface CreationAudit { id: string; action: string; after: unknown; occurredAt: Date; createdAt: Date; place: number }

/**
 * The household's creation state after its audit rows, read as the migration that first filled the table read them: the
 * newest by `created_at`, then ID. Every change to the row has its audit row, in this release and the earlier one.
 *
 * `created_at` is when the writer's transaction began, before it waited for the household's lock, while an ID is made
 * under that lock. Two writers that waited can therefore be in the other order by `created_at`. So the row's generation,
 * reservation and attempt give way only to an audit row that is later by both. `occurredAt` isn't compared for them, as
 * other steps do: a switch to live takes it before it writes its unlinks.
 *
 * A new generation ends whatever was reserved in the old one, also a reservation this release made before it had seen
 * the unlink.
 */
function caughtUpCreation(row: CustomerCreation | undefined, audits: readonly CreationAudit[]): CreationState {
  const of = (action: string) => audits.filter(audit => audit.action === action);
  const naming = (action: string, name: string, id: string | null) => of(action).filter(audit => recorded(audit.after, name) === id);
  const newer = (candidates: readonly CreationAudit[], current: string | null | undefined) => {
    const place = audits.find(audit => audit.id === current)?.place ?? -1;
    return candidates.filter(audit => !current || audit.id > current && audit.place > place).at(-1);
  };

  // A new generation's ID goes into Stripe's idempotency key and the request hash: the unlink audit row's own.
  const unlink = newer(of(customerUnlinkedAction), row?.generationId);
  const state: CreationState = {
    generationId: unlink?.id ?? row?.generationId ?? null,
    ...(row && !unlink ? { reservationId: row.reservationId, requestHash: row.requestHash, reservedAt: row.reservedAt,
      attemptId: row.attemptId, attemptAt: row.attemptAt, releasedAttemptId: row.releasedAttemptId, ambiguousAt: row.ambiguousAt,
      ambiguousReservationId: row.ambiguousReservationId, heldReservationId: row.heldReservationId } : newGeneration),
    lastReservedAt: row?.lastReservedAt ?? null,
  };

  // Only a reservation made in this generation counts: an earlier one belonged to the old customer.
  const reservation = newer(naming(reservationAction, 'unlinked', state.generationId), state.reservationId);
  if (reservation) Object.assign(state, { reservationId: reservation.id, requestHash: recorded(reservation.after, 'requestHash'),
    reservedAt: reservation.occurredAt, attemptId: reservation.id, attemptAt: reservation.occurredAt, releasedAttemptId: null,
    heldReservationId: null } satisfies Partial<CreationState>);
  if (state.reservationId) {
    // A retry always follows the reservation it names, so only another retry is compared with it.
    const retry = newer(naming(creationRetriedAction, 'reservation', state.reservationId),
      state.attemptId === state.reservationId ? null : state.attemptId);
    if (retry) { state.attemptId = retry.id; state.attemptAt = retry.occurredAt; }
    if (state.attemptId && naming(creationReleasedAction, 'attempt', state.attemptId).length) state.releasedAttemptId = state.attemptId;
    if (naming(matchHeldAction, 'reservation', state.reservationId).length) state.heldReservationId = state.reservationId;
  }

  // An ambiguous match from before the generation's unlink ended with it.
  const generation = state.generationId, started = audits.find(audit => audit.id === generation)?.createdAt;
  const ambiguous = of(ambiguousMatchAction)
    .filter(audit => !generation || audit.id > generation && (!started || audit.createdAt >= started)).at(-1);
  if (ambiguous && (!state.ambiguousAt || ambiguous.occurredAt > state.ambiguousAt)) {
    state.ambiguousAt = ambiguous.occurredAt;
    state.ambiguousReservationId = recorded(ambiguous.after, 'reservation');
  }
  const reserved = of(reservationAction).at(-1);
  if (reserved && (!state.lastReservedAt || reserved.occurredAt > state.lastReservedAt)) state.lastReservedAt = reserved.occurredAt;
  return state;
}

/** The households whose creation row differs from what their audit rows say, with the state it should have. */
async function staleCreations(tx: Transaction, gymId: string, householdIds: readonly string[]) {
  if (!householdIds.length) return [];
  const audits = new Map<string, CreationAudit[]>(householdIds.map(id => [id, []]));
  for (const audit of await tx.select({ id: auditEvents.id, householdId: auditEvents.targetId, action: auditEvents.action,
    after: auditEvents.after, occurredAt: auditEvents.occurredAt, createdAt: auditEvents.createdAt }).from(auditEvents)
    .where(and(eq(auditEvents.gymId, gymId), inArray(auditEvents.action, creationActions()), eq(auditEvents.targetType, 'household'),
      inArray(auditEvents.targetId, [...householdIds]))).orderBy(auditEvents.createdAt, auditEvents.id)) {
    const own = audits.get(audit.householdId)!;
    own.push({ ...audit, place: own.length });
  }
  const rows = new Map((await tx.select().from(stripeCustomerCreations).where(and(eq(stripeCustomerCreations.gymId, gymId),
    inArray(stripeCustomerCreations.householdId, [...householdIds])))).map(row => [row.householdId, row]));
  return householdIds.flatMap(householdId => {
    const row = rows.get(householdId), state = caughtUpCreation(row, audits.get(householdId)!);
    const same = row && (Object.keys(state) as (keyof CreationState)[]).every(name => row[name]?.valueOf() === state[name]?.valueOf());
    return same ? [] : [{ householdId, state }];
  });
}

/**
 * Each household's Stripe customer creation, brought up to date with the audit rows that name it. Usually every row
 * already agrees and nothing is locked. A household whose row differs is locked, as every writer of the row does, and
 * read again before its row is written. A deleted household can't be locked and gets no row.
 */
export const stripeCustomerCreationsCatchup: AuditCatchupStep = {
  key: 'stripe_customer_creations',
  get actions() { return creationActions(); },
  async apply(tx, gymId, rows) {
    const named = [...new Set(rows.filter(row => row.targetType === 'household').map(row => row.targetId))];
    const held = await lockHouseholds(tx, gymId, (await staleCreations(tx, gymId, named)).map(row => row.householdId));
    for (const { householdId, state } of await staleCreations(tx, gymId, held))
      await tx.insert(stripeCustomerCreations).values({ id: uuidv7(), gymId, householdId, ...state })
        .onConflictDoUpdate({ target: [stripeCustomerCreations.gymId, stripeCustomerCreations.householdId], set: state });
  },
};
