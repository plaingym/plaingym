// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { forGym, gymStripeStates, gyms, uuidv7, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { clock as systemClock } from '../../core/clock.js';
import { encryptSecret } from '../../core/secrets.js';
import { withJobTransaction, type JobTransaction } from '../../infra/jobs/index.js';
import { configuredWebhookInbox } from '../billing/webhooks/inbox.jobs.js';
import { lastDeliveryAt, type MissedEvents } from '../billing/webhooks/inbox-missed.js';
import { readStripeConfig, type StripeConfig } from './stripe-step.js';

const day = 24 * 60 * 60 * 1000;
/** How long Stripe keeps an event. */
export const stripeEventDays = 30;
/**
 * Stripe retries a delivery for up to three days and gives up when it finds the endpoint off, so an event up to that much
 * older than the last one received may never have arrived. The hour allows for a late delivery and clocks that differ.
 */
const retriedMs = 3 * day + 60 * 60 * 1000;
/** A read still unfinished this long after the repair may not finish by itself, or not before a dispute's deadline. */
const unfinishedMs = day;
/** How long Health names the dates that couldn't be read. */
const reportedMs = 30 * day;

/**
 * The events a gym missed while its webhook endpoint was off, kept in its encrypted Stripe settings beside the key that
 * can read them (times are ISO). Written before the endpoint is repaired, so a repair that is cut short isn't forgotten.
 */
export interface StripeMissedEvents {
  id: string;
  /** Events created from here on are listed. */
  since: string;
  /**
   * When the gap may have begun: when the last webhook arrived or the last finished read's repair was made, whichever is
   * later, else when Stripe was first connected; null when none is known. When the endpoint went off isn't known.
   */
  from: string | null;
  /** When the repair was made. */
  at: string;
  /** The last event listed so far. */
  cursor?: string;
  stored?: number;
  doneAt?: string;
  /** The dates of the gap Stripe no longer had when the repair was made, or when the read ended. It may have sent nothing then. */
  lost?: { from: string; to: string; at: string };
}
export const unfinishedRead = (config: StripeConfig | null) => config?.missed && !config.missed.doneAt ? config.missed : null;
/** The missed events a newly saved key takes over: only a key for the same account and mode can read them. */
export const keptMissed = (was: StripeConfig | null, config: StripeConfig, sameAccount: boolean): Pick<StripeConfig, 'missed'> =>
  was?.missed && was.mode === config.mode && (sameAccount || was.endpointId === config.endpointId) ? { missed: was.missed } : {};
/** Queues the read of the saved settings' missed events, in the transaction that saved them. */
export async function queueMissed(transaction: JobTransaction, config: StripeConfig | null, timezone: string): Promise<void> {
  const read = unfinishedRead(config);
  if (read) await configuredWebhookInbox()?.queueReadBack(transaction, { id: read.id, timezone });
}
/**
 * The dates staff must check in Stripe, or null: what was too old to read when the endpoint was repaired, for 30 days, and
 * the whole gap when its read hasn't finished after a day (`retry`: a saved key or the next start tries again).
 */
export function missedDates(config: StripeConfig | null, now: Date): { from: Date; to: Date; retry: boolean } | null {
  const missed = config?.missed;
  if (!missed) return null;
  const { lost } = missed;
  if (!missed.doneAt && now.getTime() - Date.parse(missed.at) >= unfinishedMs)
    return { from: new Date(lost?.from ?? missed.from ?? missed.since), to: new Date(missed.at), retry: true };
  return lost && now.getTime() - Date.parse(lost.at) < reportedMs ? { from: new Date(lost.from), to: new Date(lost.to), retry: false } : null;
}

const ordered = (times: (string | null | undefined)[]) => times.filter(time => typeof time === 'string').sort();
const earliest = (...times: (string | null | undefined)[]) => ordered(times)[0] ?? null;
const latest = (...times: (string | null | undefined)[]) => ordered(times).at(-1) ?? null;
const keptSince = (now: Date) => new Date(now.getTime() - stripeEventDays * day).toISOString();
/** The dates Stripe no longer has of a gap that began at `from`, with those an earlier repair left; else those alone. */
const lostBefore = (from: string | null, earlier: StripeMissedEvents['lost'], now: Date): StripeMissedEvents['lost'] =>
  from && from < keptSince(now) ? { from: earliest(from, earlier?.from)!, to: keptSince(now), at: now.toISOString() } : earlier;
/** Reads and writes the missed events in each gym's stored Stripe settings, always under the gym's row lock. */
export function createMissedEvents(options: { key: Buffer; scope?: typeof forGym | undefined; clock?: Clock | undefined }) {
  const scope = options.scope ?? forGym, clock = options.clock ?? systemClock;
  async function locked(tx: Transaction, gymId: string) {
    const [gym] = await tx.select({ config: gyms.stripeConfig, timezone: gyms.timezone }).from(gyms).where(eq(gyms.id, gymId)).for('no key update');
    return { config: readStripeConfig(options.key, gym?.config ?? null, gymId), timezone: gym?.timezone ?? 'UTC' };
  }
  const write = (tx: Transaction, gymId: string, config: StripeConfig, missed: StripeMissedEvents) => tx.update(gyms).set({
    stripeConfig: encryptSecret(options.key, { secretClass: 'stripe_config', owner: gymId }, JSON.stringify({ ...config, missed })),
    updatedAt: clock.now() }).where(eq(gyms.id, gymId));
  const events: MissedEvents = {
    async read(gymId) {
      const stored = (await scope(gymId, tx => tx.select({ config: gyms.stripeConfig }).from(gyms).where(eq(gyms.id, gymId))))[0]?.config ?? null;
      const config = readStripeConfig(options.key, stored, gymId), read = unfinishedRead(config);
      // Settings this process can't decrypt may still hold a read, so they never count as one that is gone.
      if (stored && !config) throw new AppError('unavailable', 'The stored Stripe settings cannot be read');
      return read && { id: read.id, since: new Date(read.since), ...(read.cursor === undefined ? {} : { cursor: read.cursor }) };
    },
    async advance(tx, gymId, id, { cursor, stored }) {
      const { config } = await locked(tx, gymId), read = unfinishedRead(config);
      if (!config || read?.id !== id) return null;
      const total = (read.stored ?? 0) + stored, next: StripeMissedEvents = { ...read, stored: total };
      if (cursor !== null) next.cursor = cursor;
      else {
        const now = clock.now(), late = now.getTime() - Date.parse(read.at) >= unfinishedMs;
        // Stripe goes on dropping events while a read waits, so what it no longer had at the end was missed too.
        const lost = lostBefore(read.from ?? (late ? read.since : null), read.lost, now);
        delete next.cursor;
        next.doneAt = now.toISOString();
        if (lost) next.lost = lost;
      }
      await write(tx, gymId, config, next);
      return { since: new Date(read.since), stored: total };
    },
  };
  return {
    ...events,
    /**
     * Notes that the stored endpoint `endpointId` was off, before it is repaired. An unfinished read is replaced by one
     * that starts again and covers both gaps.
     */
    async note(gymId: string, endpointId: string): Promise<void> {
      await scope(gymId, async (tx) => {
        const { config } = await locked(tx, gymId);
        if (config?.endpointId !== endpointId) return;
        const now = clock.now(), kept = keptSince(now), open = unfinishedRead(config);
        // A finished read covered everything before its repair, also when no webhook has arrived since.
        const covered = latest((await lastDeliveryAt(tx, gymId))?.toISOString(), open ? null : config.missed?.at);
        const last = covered
          ?? (await tx.select({ at: gymStripeStates.createdAt }).from(gymStripeStates).where(eq(gymStripeStates.gymId, gymId)))[0]?.at.toISOString();
        // Never later than now, whatever the clock that wrote it.
        const from = earliest(open?.from, last && earliest(last, now.toISOString()));
        // Before any event, all that Stripe keeps is read: an upgrade may have written the state row long after the first save.
        const start = earliest(open?.since, covered && from ? new Date(Date.parse(from) - retriedMs).toISOString() : kept)!;
        // Dates an earlier repair couldn't read stay named for as long as they would have been.
        const before = config.missed?.lost, still = before && now.getTime() - Date.parse(before.at) < reportedMs ? before : undefined;
        const lost = lostBefore(from, still, now);
        await write(tx, gymId, config, { id: uuidv7(), since: start < kept ? kept : start, from, at: now.toISOString(), ...(lost ? { lost } : {}) });
      });
    },
    /** Queues the gym's unfinished read, if any: after a repair, or at a start that finds one an earlier start left. */
    async queue(gymId: string): Promise<void> {
      await withJobTransaction(scope, gymId, async (transaction) => {
        const { config, timezone } = await locked(transaction.tx, gymId);
        await queueMissed(transaction, config, timezone);
      });
    },
  };
}
export type StripeMissedEventStore = ReturnType<typeof createMissedEvents>;
