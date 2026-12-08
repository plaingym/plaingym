// SPDX-License-Identifier: AGPL-3.0-only
import { AsyncLocalStorage } from 'node:async_hooks';
import { eq } from 'drizzle-orm';
import { gymStripeStates, type forGym, type Transaction } from '@plaingym/db';
import { holdGymSettings } from '../settings/settings.js';

export const stripeTestClearedAction = 'integrations.stripe_test_cleared';
export const stripeRemovedAction = 'integrations.stripe_removed';
/** Audited when a Checkout page's expiry event is finished without its handler because Stripe is disconnected. */
export const expiryFinishedAction = 'billing.webhook.expiry_finished';
type StripeMode = 'test' | 'live';
export type StripeSwitchReason = 'stripe_test_cleared' | 'stripe_removed' | 'stripe_mode_changed';

/**
 * The gym's one `gym_stripe_states` row: the saved modes, the switch snapshot and the latest test-mode switch. Each is
 * written beside its audit row, in the transaction that writes it and under the gym row lock every Stripe save and the
 * switch hold, so a reader under that lock sees the last committed one. Every stored ID is that audit row's ID.
 */
async function stripeState(tx: Transaction, gymId: string) {
  const [row] = await tx.select().from(gymStripeStates).where(eq(gymStripeStates.gymId, gymId));
  return row;
}
type StripeStateChange = Partial<Omit<typeof gymStripeStates.$inferInsert, 'id' | 'gymId' | 'createdAt'>>;
async function writeStripeState(tx: Transaction, gymId: string, change: StripeStateChange) {
  await tx.insert(gymStripeStates).values({ gymId, ...change })
    .onConflictDoUpdate({ target: gymStripeStates.gymId, set: change });
}

/** The gym's latest committed test-to-live switch: its audit row's ID and time. */
export async function latestTestSwitch(tx: Transaction, gymId: string): Promise<{ id: string; occurredAt: Date } | null> {
  const row = await stripeState(tx, gymId);
  return row?.testSwitchId && row.testSwitchedAt ? { id: row.testSwitchId, occurredAt: row.testSwitchedAt } : null;
}
export const latestTestSwitchId = async (tx: Transaction, gymId: string): Promise<string | null> => (await latestTestSwitch(tx, gymId))?.id ?? null;

/**
 * The write guard's snapshot: the gym's latest test-data clear, the latest Payments change that changed the Stripe mode
 * or disconnected Stripe, or the latest setup Stripe step save that changed or removed it (each recorded in its save's
 * transaction). A key read
 * before any of them is stale even when the save had nothing to clear. Cleared test data is still identified by
 * `latestTestSwitch` alone.
 */
export async function stripeSwitchSnapshot(tx: Transaction, gymId: string): Promise<string | null> {
  return (await stripeSwitch(tx, gymId))?.id ?? null;
}
/** The write guard's snapshot with why it was taken: test data cleared, Stripe removed, or its mode changed. */
export async function stripeSwitch(tx: Transaction, gymId: string): Promise<{ id: string; reason: StripeSwitchReason } | null> {
  const row = await stripeState(tx, gymId);
  return row?.switchSnapshotId ? { id: row.switchSnapshotId, reason: row.switchSnapshotReason as StripeSwitchReason } : null;
}
/** The mode of the latest Stripe save that had one (a disconnect or setup's skip has none), or null when no save did. */
export async function lastSavedStripeMode(tx: Transaction, gymId: string): Promise<StripeMode | null> {
  return ((await stripeState(tx, gymId))?.lastSavedMode ?? null) as StripeMode | null;
}

/**
 * Records a Stripe save (the Payments save or disconnect, or setup's Stripe step) beside its audit row, in the save's
 * transaction under the gym row lock: its mode (null for a skip or a disconnect), and the switch snapshot when the save changed or removed an earlier
 * mode. A first save (no earlier mode) moves no snapshot, since the gym had no key to be stale before it.
 */
export async function recordStripeSave(tx: Transaction, gymId: string, save: { auditId: string; before: StripeMode | null;
  after: StripeMode | null; testDataCleared?: boolean }): Promise<void> {
  const switched = save.before !== null && save.before !== save.after;
  await writeStripeState(tx, gymId, { savedMode: save.after, ...(save.after ? { lastSavedMode: save.after } : {}),
    ...(switched ? { switchSnapshotId: save.auditId, switchSnapshotReason: save.testDataCleared ? 'stripe_test_cleared'
      : save.after === null ? 'stripe_removed' : 'stripe_mode_changed' } : {}) });
}
/** Records a test-to-live switch beside its audit row, in the switch's transaction under the gym row lock. */
export async function recordTestSwitch(tx: Transaction, gymId: string, audit: { id: string; occurredAt: Date }): Promise<void> {
  await writeStripeState(tx, gymId, { testSwitchId: audit.id, testSwitchedAt: audit.occurredAt, switchSnapshotId: audit.id,
    switchSnapshotReason: 'stripe_test_cleared' });
}

/** Lock before any invoice/household locks, then compare the snapshot taken before resolving Stripe. */
export async function stripeWriteCurrent(tx: Transaction, gymId: string, switched?: string | null): Promise<boolean> {
  await holdGymSettings(tx, gymId);
  return switched === undefined || await stripeSwitchSnapshot(tx, gymId) === switched;
}

const writes = new AsyncLocalStorage<{ gymId: string; switched: string | null }>();
const guardedScopes = new WeakSet<typeof forGym>();
/** The inbox finishes this event as skipped; the stale transaction has already rolled back. */
export class StripeTestModeSwitched extends Error {
  constructor() { super('Stripe test mode was cleared'); }
}
/** Carries a test provider's snapshot across separately committed handler and transition transactions, never a transaction. */
export function withStripeTestWrites<T>(gymId: string, switched: string | null, work: () => Promise<T>): Promise<T> {
  return writes.run({ gymId, switched }, work);
}
/** Runs `work` under the switch snapshot unless the provider holds a live key: a test key, or a provider with no mode. */
export function withProviderWrites<T>(provider: { readonly keyMode?: 'test' | 'live' | undefined }, gymId: string,
  switched: string | null, work: () => Promise<T>): Promise<T> {
  return provider.keyMode === 'live' ? work() : withStripeTestWrites(gymId, switched, work);
}
/**
 * Compares `switched` under the gym row lock in the caller's transaction, whatever the key mode, and throws
 * `StripeTestModeSwitched` when a switch committed since it was read. Reconciliation calls it after a provider read that
 * ended with no guarded transaction, before a provider write and before it publishes a result: a live provider isn't
 * wrapped in the guard, but still stops at the first switch it sees.
 */
export async function assertStripeSnapshot(tx: Transaction, gymId: string, switched: string | null): Promise<void> {
  if (!await stripeWriteCurrent(tx, gymId, switched)) throw new StripeTestModeSwitched();
}
/** Every guarded transaction takes the switch's gym lock before it can read or write cleared references. */
export function stripeWriteScope(scope: typeof forGym): typeof forGym {
  if (guardedScopes.has(scope)) return scope;
  const guarded: typeof forGym = (gymId, work) => scope(gymId, async tx => {
    const pending = writes.getStore();
    if (pending) {
      if (pending.gymId !== gymId) throw new Error('Stripe write gym mismatch');
      if (!await stripeWriteCurrent(tx, gymId, pending.switched)) throw new StripeTestModeSwitched();
    }
    return work(tx);
  });
  guardedScopes.add(guarded);
  return guarded;
}
