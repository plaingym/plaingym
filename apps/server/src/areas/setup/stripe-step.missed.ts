// SPDX-License-Identifier: AGPL-3.0-only
import { desc, eq, isNotNull } from 'drizzle-orm';
import { forGym, gymStripeStates, gyms, paymentAttempts, stripeDisconnects, uuidv7, type Transaction } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { clock as systemClock } from '../../core/clock.js';
import { logError } from '../../core/log.js';
import { encryptSecret } from '../../core/secrets.js';
import { withJobTransaction, type JobTransaction } from '../../infra/jobs/index.js';
import { isProviderOutage } from '../../infra/payments/index.js';
import { configuredWebhookInbox } from '../billing/webhooks/inbox.jobs.js';
import { lastDeliveryAt, type MissedEvents } from '../billing/webhooks/inbox-missed.js';
import { stripeReference } from '../settings/integrations.query.js';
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
 * The events a gym missed while its webhook endpoint was off or Stripe was disconnected, kept in its encrypted Stripe
 * settings beside the key that can read them (times are ISO). Written before the endpoint is repaired, so a repair that is
 * cut short isn't forgotten, or by the save that connects the account again.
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
  /** When the repair was made, or the account connected again. */
  at: string;
  /** The last event listed so far. */
  cursor?: string;
  stored?: number;
  doneAt?: string;
  /** The dates of the gap Stripe no longer had when the repair was made, or when the read ended. It may have sent nothing then. */
  lost?: { from: string; to: string; at: string };
  /** The times of the first and last event passed over because Stripe refuses to show their objects, and when that was. */
  refused?: { from: string; to: string; at: string };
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
/** Dates Health still names: for 30 days from when they were noted. */
const reported = <T extends { at: string }>(dates: T | undefined, now: Date) =>
  dates && now.getTime() - Date.parse(dates.at) < reportedMs ? dates : undefined;
export interface MissedDates { gap: { from: Date; to: Date; retry: boolean } | null; refused: { from: Date; to: Date } | null }
/**
 * The dates staff must check in Stripe, or null. `gap`: what was too old to read when the endpoint was repaired, for 30
 * days, and the whole gap when its read hasn't finished after a day (`retry`: a saved key or the next start tries again).
 * `refused`: those of the events Stripe refuses to show, for 30 days.
 */
export function missedDates(config: StripeConfig | null, now: Date): MissedDates | null {
  const missed = config?.missed;
  if (!missed) return null;
  const lost = reported(missed.lost, now), refused = reported(missed.refused, now);
  const gap = !missed.doneAt && now.getTime() - Date.parse(missed.at) >= unfinishedMs
    ? { from: new Date(missed.lost?.from ?? missed.from ?? missed.since), to: new Date(missed.at), retry: true }
    : lost ? { from: new Date(lost.from), to: new Date(lost.to), retry: false } : null;
  return gap || refused ? { gap, refused: refused ? { from: new Date(refused.from), to: new Date(refused.to) } : null } : null;
}

const ordered = (times: (string | null | undefined)[]) => times.filter(time => typeof time === 'string').sort();
const earliest = (...times: (string | null | undefined)[]) => ordered(times)[0] ?? null;
const latest = (...times: (string | null | undefined)[]) => ordered(times).at(-1) ?? null;
const keptSince = (now: Date) => new Date(now.getTime() - stripeEventDays * day).toISOString();
/** The dates Stripe no longer has of a gap that began at `from`, with those an earlier repair left; else those alone. */
const lostBefore = (from: string | null, earlier: StripeMissedEvents['lost'], now: Date): StripeMissedEvents['lost'] =>
  from && from < keptSince(now) ? { from: earliest(from, earlier?.from)!, to: keptSince(now), at: now.toISOString() } : earlier;
/**
 * A new read of what was missed until now. `covered` is until when nothing is known to be missing, `open` the gap an
 * unfinished read leaves, and `connected` when Stripe was first connected.
 */
function newRead(now: Date, { covered, open, connected, before }: { covered: string | null; open: Pick<StripeMissedEvents, 'since' | 'from'> | null;
  connected: Date | undefined; before?: StripeMissedEvents | undefined }): StripeMissedEvents {
  const kept = keptSince(now), last = covered ?? connected?.toISOString();
  // Never later than now, whatever the clock that wrote it.
  const from = earliest(open?.from, last && earliest(last, now.toISOString()));
  // Before any event, all that Stripe keeps is read: an upgrade may have written the state row long after the first save.
  const start = earliest(open?.since, covered && from ? new Date(Date.parse(from) - retriedMs).toISOString() : kept)!;
  // Dates an earlier repair couldn't read stay named for as long as they would have been.
  const lost = lostBefore(from, reported(before?.lost, now), now), refused = reported(before?.refused, now);
  return { id: uuidv7(), since: start < kept ? kept : start, from, at: now.toISOString(), ...(lost ? { lost } : {}), ...(refused ? { refused } : {}) };
}
/** Until when the gym has missed nothing it knows of: a finished read covered everything before its repair, also when no webhook has arrived since. */
const coveredUntil = async (tx: Transaction, gymId: string, missed: StripeMissedEvents | undefined) =>
  latest((await lastDeliveryAt(tx, gymId))?.toISOString(), missed?.doneAt ? missed.at : null);
const firstConnected = async (tx: Transaction, gymId: string) =>
  (await tx.select({ at: gymStripeStates.createdAt }).from(gymStripeStates).where(eq(gymStripeStates.gymId, gymId)))[0]?.at;

/**
 * What a disconnect keeps of the settings it deletes (`stripe_disconnects`), called in its transaction with those settings,
 * or null when they can't be read, and the mode of the gym's last saved key, which stands in for theirs then. A gap that
 * unreadable settings held isn't known, so a reconnect reads from the last event on. The account is known by
 * a payment of the gym's: Stripe tells a restricted key nothing about its account, and a payment's ID stays in the books
 * when a member is erased, which a customer's doesn't.
 * Dates Health still names count as unread, so they are read again after a reconnect, and named again if they still can't be.
 */
export async function disconnectedGap(tx: Transaction, gymId: string, config: StripeConfig | null, savedMode: 'test' | 'live' | null, now: Date) {
  const reference = await stripeReference(tx, gymId);
  const paid = reference?.own ? reference.paths.find(path => /^\/v1\/(payment_intents|charges)\//.test(path)) : undefined;
  // One only attempted may be paid by now, when Stripe refused the key and the owner disconnected all the same.
  const [attempt] = paid ? [] : await tx.select({ intentId: paymentAttempts.paymentIntentId }).from(paymentAttempts)
    .where(isNotNull(paymentAttempts.paymentIntentId)).orderBy(desc(paymentAttempts.id)).limit(1);
  const missed = config?.missed, covered = await coveredUntil(tx, gymId, missed), open = unfinishedRead(config);
  const unread = earliest(open && (open.from ?? open.since), reported(missed?.lost, now)?.from, reported(missed?.refused, now)?.from);
  return { accountReference: paid ?? (attempt ? '/v1/payment_intents/' + attempt.intentId : null), mode: config?.mode ?? savedMode,
    lastEventAt: covered === null ? null : new Date(covered), unreadSince: unread === null ? null : new Date(unread) };
}
const latestDisconnect = async (tx: Transaction, gymId: string) => (await tx.select().from(stripeDisconnects)
  .where(eq(stripeDisconnects.gymId, gymId)).orderBy(desc(stripeDisconnects.disconnectedAt), desc(stripeDisconnects.id)).limit(1))[0];
/**
 * The gym's latest disconnect when a new key is for the account and mode it left, else null: `reads` asks Stripe, with that
 * key, for the payment the disconnect noted. An outage is raised; a refusal of that one payment is logged and proves
 * nothing, so it doesn't keep the account from being connected. Call it outside any transaction, for a gym without stored
 * settings.
 */
export async function returningDisconnect(scope: typeof forGym, gymId: string, mode: 'test' | 'live',
  reads: (path: string) => Promise<boolean>): Promise<string | null> {
  const left = await scope(gymId, tx => latestDisconnect(tx, gymId));
  if (!left?.accountReference || left.mode !== mode) return null;
  try { return await reads(left.accountReference) ? left.id : null; }
  catch (error) {
    if (isProviderOutage(error)) throw error;
    logError('payments.disconnect_reference_unreadable', { gymId }, error);
    return null;
  }
}
/** What the gym missed since that disconnect, for the settings the caller saves in its transaction. Nothing when another came after it. */
export async function missedSinceDisconnect(tx: Transaction, gymId: string, disconnectId: string | null, now: Date): Promise<Pick<StripeConfig, 'missed'>> {
  const left = disconnectId === null ? undefined : await latestDisconnect(tx, gymId);
  if (!left || left.id !== disconnectId) return {};
  const unread = left.unreadSince;
  return { missed: newRead(now, { covered: left.lastEventAt?.toISOString() ?? null, connected: await firstConnected(tx, gymId),
    open: unread && { since: new Date(unread.getTime() - retriedMs).toISOString(), from: unread.toISOString() } }) };
}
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
    async advance(tx, gymId, id, { cursor, stored, refused = [] }) {
      const { config } = await locked(tx, gymId), read = unfinishedRead(config);
      if (!config || read?.id !== id) return null;
      const total = (read.stored ?? 0) + stored, next: StripeMissedEvents = { ...read, stored: total };
      if (refused.length) {
        const times = refused.map(time => time.toISOString());
        next.refused = { from: earliest(read.refused?.from, ...times)!, to: latest(read.refused?.to, ...times)!, at: clock.now().toISOString() };
      }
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
        await write(tx, gymId, config, newRead(clock.now(), { covered: await coveredUntil(tx, gymId, config.missed), open: unfinishedRead(config),
          connected: await firstConnected(tx, gymId), before: config.missed }));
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
