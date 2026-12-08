// SPDX-License-Identifier: AGPL-3.0-only
import { withStatementTimeout } from '@plaingym/db';
import { AppError, canStaff, type Translator } from '@plaingym/shared';
import messages from '../../../../../locales/en/health/status.json' with { type: 'json' };
import { healthResponseSchema, healthTileIds, healthTileSchema, type HealthTile } from '@plaingym/shared/contracts';
import type { HealthTileProvider, StaffProviderContext } from '../../core/interfaces/extensions.js';
import { logWarn } from '../../core/log.js';
import { createContextTranslator, currentLocale } from '../../core/language.js';

export const statusTranslator = createContextTranslator({ 'health/status': messages });
export const statusMessage = (key: string, values?: Parameters<Translator>[1]) => statusTranslator('health/status:' + key, values);
export function healthProvider(id: HealthTile['id'], read: (context: StaffProviderContext) => Promise<HealthTile>): HealthTileProvider<HealthTile> {
  return { id, permission: 'settings.manage', schema: healthTileSchema, async read(context) {
    if (!canStaff(context.roles, 'settings.manage')) throw new AppError('not_found', 'Health tile not found');
    return read(context);
  } };
}
export const healthReadAgeMs = 30_000;
/**
 * One failed or slow check cannot hide the remaining checks. Provider errors never reach the browser.
 * A tile that has not answered within `tileTimeoutMs` reads "still checking"; its provider keeps running and its
 * late result is discarded. Slow tiles log their ID and duration only.
 */
export function createHealthService(providers: readonly HealthTileProvider<HealthTile>[],
  options: { tileTimeoutMs?: number; slowTileMs?: number; maxReadAgeMs?: number; maxReplacedAgeMs?: number; maxUnsettledReads?: number; maxUnsettledAgeMs?: number; maxHungReads?: number; maxHungSpareReads?: number; statementTimeoutMs?: number; now?: () => number } = {}) {
  const { tileTimeoutMs = 5000, slowTileMs = 2000, maxReadAgeMs = healthReadAgeMs, maxReplacedAgeMs = 4 * maxReadAgeMs, maxUnsettledReads = 3, maxUnsettledAgeMs = 30 * 60_000, maxHungReads = 12, maxHungSpareReads = 4, statementTimeoutMs = 10_000, now = () => performance.now() } = options;
  const registry = new Map(providers.map((provider) => [provider.id, provider]));
  if (registry.size !== providers.length) throw new Error('Duplicate health provider');
  // At 0 no tile would ever be read.
  if (!Number.isSafeInteger(maxUnsettledReads) || maxUnsettledReads < 1) throw new Error('maxUnsettledReads must be a positive integer');
  if (maxHungReads < maxUnsettledReads) throw new Error('maxHungReads must be at least maxUnsettledReads');
  if (!Number.isSafeInteger(statementTimeoutMs) || statementTimeoutMs < Math.max(1, tileTimeoutMs)) throw new Error('statementTimeoutMs must be a positive integer of at least tileTimeoutMs');
  /** `key`: the read's gym, tile and locale. `spare`: it started past maxUnsettledReads, as its tile's spare read. */
  type Entry = { read: Promise<HealthTile>; startedAt: number; loggedSlow: boolean; key: string; spare: boolean };
  const inFlight = new Map<string, Entry>();
  const replaced = new Map<string, Entry>();
  // Reads are shared per gym, tile and locale, but counted against the caps per gym and tile, whatever the locale.
  const unsettled = new Map<string, Set<Entry>>();
  // Each tile's last started read, kept while any of the tile's reads is unsettled.
  const newest = new Map<string, Entry>();
  // Held-back requests, woken when one of their tile's reads starts (it may be in their locale) or settles.
  const waiting = new Map<string, Set<() => void>>();
  const wakeWaiting = (tileKey: string) => {
    const woken = waiting.get(tileKey);
    waiting.delete(tileKey);
    woken?.forEach((wake) => wake());
  };
  // Tiles whose wait at the maxHungReads cap is already logged.
  const hungLogged = new Set<string>();
  const unsettledSpares = (tileKey: string) => [...unsettled.get(tileKey) ?? []].filter((entry) => entry.spare).length;
  // A read stops counting toward maxUnsettledReads once it is maxUnsettledAgeMs old (it keeps running), so a tile
  // whose reads hang for good is checked again, until maxHungReads reads of any age are unsettled. Spare reads (below)
  // are limited by maxHungSpareReads instead, so they bring that cap no closer.
  // At maxUnsettledReads a tile read in several locales has one spare read, so another locale's reads can't use up
  // the one that finds the dependency answering again. It is open to a locale's timed retry, and to any request once
  // the tile's newest read has settled: the tile is answering, whatever older reads still hang. A tile read in one
  // locale never gets it: its newest read is always among those that fill the cap. An unsettled spare read counts
  // only against its own locale, so it costs the others nothing. So that it doesn't cost its own, once the tile's
  // newest read has settled that locale may start one more past it (one in flight per tile), without waiting out the
  // spare's age.
  const youngUnsettled = (tileKey: string, key: string) => {
    let count = 0, otherLocale = false;
    const spares: Entry[] = [];
    for (const entry of unsettled.get(tileKey) ?? []) {
      if (now() - entry.startedAt >= maxUnsettledAgeMs) continue;
      if (entry.spare) spares.push(entry);
      if (entry.key !== key) otherLocale = true;
      if (!entry.spare || entry.key === key) count++;
    }
    return { count, otherLocale, spares };
  };
  const newestSettled = (tileKey: string) => {
    const last = newest.get(tileKey);
    return !!last && !unsettled.get(tileKey)?.has(last);
  };
  return { async get(context: StaffProviderContext) {
    if (!canStaff(context.roles, 'settings.manage')) throw new AppError('forbidden', 'Access denied');
    const tiles = await Promise.all(healthTileIds.map(async (id): Promise<HealthTile> => {
      const provider = registry.get(id);
      if (!provider) return { id, status: 'not_configured', checkedAt: null, details: null, message: statusMessage('notSetUp') };
      const failed = (): HealthTile => ({ id, status: 'unavailable', checkedAt: context.clock.now().toISOString(), details: null, message: statusMessage('checkFailed') });
      // Never rejects: every error becomes the failed-check tile. A request that finds a read in flight for the
      // same gym, tile and locale (a tile's message is written in its reader's language) waits for it instead of
      // starting another unless it is older than maxReadAgeMs, either
      // no replaced read is still pending or the running read has reached maxReplacedAgeMs (replacing the tracked
      // replaced read with the running one), fewer than maxUnsettledReads reads younger than maxUnsettledAgeMs are
      // still unsettled for its gym and tile and fewer than maxHungReads reads of any age are, spare reads aside (or
      // the tile's spare read is open to it, see youngUnsettled); the permission is still checked per request.
      const tileKey = [context.gymId, id].join(':');
      /**
       * The read this request waits on, started if due; null while the caps hold it back and its locale has none.
       * `held`: try again when one of the tile's reads starts or settles, because there is no read to wait on or
       * another locale has the spare read (the one to wait on may then hang though the tile answers).
       */
      const join = (): { entry: Entry | null; held: boolean } => {
        const { language, formattingLocale } = currentLocale();
        const key = [tileKey, language, formattingLocale].join(':');
        if (!canStaff(context.roles, provider.permission)) return { entry: { read: Promise.resolve(failed()), startedAt: now(), loggedSlow: false, key, spare: false }, held: false };
        const running = inFlight.get(key);
        const age = running ? now() - running.startedAt : 0;
        const young = youngUnsettled(tileKey, key);
        const answering = newestSettled(tileKey);
        const oneMore = answering && young.spares.length === 1 && young.spares[0]!.key === key;
        // A newer read than this locale's spare has answered, so the spare isn't worth waiting for.
        const passedBy = oneMore && running === young.spares[0];
        if (running && !passedBy && (age <= maxReadAgeMs || (replaced.has(key) && age < maxReplacedAgeMs))) return { entry: running, held: false };
        const unsettledCount = unsettled.get(tileKey)?.size ?? 0;
        const full = young.count >= maxUnsettledReads;
        const spareOpen = young.spares.length ? oneMore : answering || (age >= maxReplacedAgeMs && young.otherLocale);
        const spares = unsettledSpares(tileKey);
        const startsSpare = full && spareOpen && spares < maxHungSpareReads;
        const hung = !startsSpare && unsettledCount - spares >= maxHungReads;
        if (hung && !hungLogged.has(tileKey)) {
          hungLogged.add(tileKey);
          logWarn('health.tile_hung', { gymId: context.gymId, tile: id, unsettled: unsettledCount });
        }
        if (hung || (full && !startsSpare)) return { entry: running ?? null, held: !running || young.spares.some((spare) => spare.key !== key) };
        if (running) {
          replaced.set(key, running);
          void running.read.finally(() => { if (replaced.get(key) === running) replaced.delete(key); });
        }
        const startedAt = now();
        const fresh: Entry = {
          read: (async (): Promise<HealthTile> => {
            try {
              // A database statement stuck past the limit is cancelled, so the read gives its pool connection back.
              const tile = healthTileSchema.parse(provider.schema.parse(await withStatementTimeout(statementTimeoutMs, () => provider.read(context))));
              if (tile.id !== id) throw new Error('Provider returned another tile');
              return tile;
            } catch {
              return failed();
            }
          })(),
          startedAt,
          loggedSlow: false,
          key,
          spare: full,
        };
        inFlight.set(key, fresh);
        newest.set(tileKey, fresh);
        const pending = unsettled.get(tileKey) ?? new Set<Entry>();
        pending.add(fresh);
        unsettled.set(tileKey, pending);
        void fresh.read.finally(() => {
          const remaining = unsettled.get(tileKey);
          remaining?.delete(fresh);
          if (remaining?.size === 0) {
            unsettled.delete(tileKey);
            newest.delete(tileKey);
          }
          if ((remaining?.size ?? 0) - unsettledSpares(tileKey) < maxHungReads) hungLogged.delete(tileKey);
          if (inFlight.get(key) === fresh) inFlight.delete(key);
          wakeWaiting(tileKey);
        });
        // A slot can also free with nothing settling (a read reaching maxUnsettledAgeMs).
        wakeWaiting(tileKey);
        return { entry: fresh, held: false };
      };
      let { entry, held } = join();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), tileTimeoutMs); });
      let tile: HealthTile | null = null;
      // Held back: within the same limit, try again as the tile's reads start or settle.
      while (held) {
        let wake!: () => void;
        const woken = new Promise<'woken'>((resolve) => { wake = () => resolve('woken'); });
        const queue = waiting.get(tileKey) ?? new Set<() => void>();
        waiting.set(tileKey, queue.add(wake));
        const result = await Promise.race([...(entry ? [entry.read] : []), woken, limit]);
        if (result !== 'woken') {
          queue.delete(wake);
          tile = result;
          break;
        }
        ({ entry, held } = join());
      }
      if (entry && !held) tile = await Promise.race([entry.read, limit]);
      clearTimeout(timer);
      if (!entry || !tile) {
        logWarn('health.tile_slow', { tile: id, ms: tileTimeoutMs, timedOut: true });
        return { id, status: 'unavailable', checkedAt: context.clock.now().toISOString(), details: null, message: statusMessage('stillChecking') };
      }
      const ms = Math.round(now() - entry.startedAt);
      if (ms > slowTileMs && !entry.loggedSlow) {
        entry.loggedSlow = true;
        logWarn('health.tile_slow', { tile: id, ms, timedOut: false });
      }
      return tile;
    }));
    return healthResponseSchema.parse({ data: { generatedAt: context.clock.now().toISOString(), tiles } });
  } };
}
