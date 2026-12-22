// SPDX-License-Identifier: AGPL-3.0-only
import { AppError } from '@plaingym/shared';
import { kioskContracts } from '@plaingym/shared/contracts';
import type { MiddlewareHandler } from 'hono';
import type { RequestEnvironment } from '../../core/context.js';
import { logError } from '../../core/log.js';
import { clientIp, clientKey, RateBuckets, type ClientIpOptions } from '../../core/rate-limit.js';
import { createKioskDeviceService } from './devices.js';
import type { KioskPinCheck } from './pin-check.js';
import { createPinLimitAudit, type PinBudget, type PinLimitReached } from './pin-limit.js';

const checkins = [kioskContracts.lookup, kioskContracts.checkinNamePin, kioskContracts.checkinQr];
const pinPaths = new Set<string>([kioskContracts.lookup.path, kioskContracts.checkinNamePin.path]);
const pinAttempts = new WeakMap<Request, { check?: KioskPinCheck }>();
/** A refused guess (a wrong PIN, or a search that compared none) stays reported: a later report in the same request never clears it. */
export function markKioskPinChecked(request: Request, check: KioskPinCheck): void {
  const attempt = pinAttempts.get(request);
  if (attempt && (attempt.check === undefined || attempt.check === 'verified')) attempt.check = check;
}
export interface KioskAuthOptions extends ClientIpOptions {
  readonly service?: ReturnType<typeof createKioskDeviceService>;
  /** Wrap the existing session middleware: it must not overwrite a kiosk principal. */
  readonly session?: MiddlewareHandler<RequestEnvironment>;
  /** Refused guesses a device may make per window; also the limit of an address while its gym has one kiosk. */
  readonly pinLimit?: number;
  /** What each further registered kiosk of the gym adds to its limit at one address, up to five times `pinLimit`. */
  readonly extraKioskPinLimit?: number;
  readonly windowMs?: number;
  readonly maxBuckets?: number;
  /** Records a device or client address using up its PIN budget, once per budget and window (an audit event by default). */
  readonly pinLimitReached?: (event: PinLimitReached) => Promise<void>;
}

/** Mount after gym resolution. Only exact check-in POSTs accept a kiosk bearer. */
export function createKioskAuthMiddleware(options: KioskAuthOptions = {}): MiddlewareHandler<RequestEnvironment> {
  const service = options.service ?? createKioskDeviceService();
  const pinLimitReached = options.pinLimitReached ?? createPinLimitAudit();
  const limit = options.pinLimit ?? 10, windowMs = options.windowMs ?? 60_000, maxBuckets = options.maxBuckets ?? 10_000;
  for (const value of [limit, windowMs, maxBuckets])
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Kiosk rate limit settings must be positive integers');
  const extraKiosk = options.extraKioskPinLimit ?? 5;
  if (!Number.isSafeInteger(extraKiosk) || extraKiosk < 0) throw new Error('The extra kiosk PIN limit must be a whole number');
  // A gym's kiosks usually share one address, so its limit there grows with them. Without a count it is one kiosk's.
  const addressLimit = (kiosks: number) => Math.min(limit * 5, limit + extraKiosk * (Math.max(1, kiosks || 1) - 1));
  // Process-local limits are independent for device and client address; neither can bypass the other.
  // `failures` counts settled refused guesses (any of them is "a wrong PIN" below), so in-flight reservations never
  // report a used-up budget. `limit` is the budget's limit as the latest request at it read it.
  type Bucket = { count: number; resetAt: number; limit: number; failures: number; reported?: boolean };
  const buckets = new RateBuckets<Bucket>(maxBuckets, (bucket) => bucket.count >= bucket.limit);
  // The device and the shared address budget are each reported once per window, in one event when both run out together
  // and their windows end together at the same limit. Recording is best effort: it never changes the answer the kiosk gets.
  const report = async (device: { gymId: string; deviceId: string }, used: readonly { budget: PinBudget; bucket: Bucket }[], occurredAt: Date) => {
    const reached = used.filter(({ bucket }) => bucket.failures >= bucket.limit && !bucket.reported);
    for (const { bucket } of reached) bucket.reported = true;
    const event = ({ bucket }: { bucket: Bucket }) => `${bucket.resetAt}/${bucket.limit}`;
    const events = Object.values(Object.groupBy(reached, event)).map((group) => ({ gymId: device.gymId, deviceId: device.deviceId,
      limit: group![0]!.bucket.limit, budgets: group!.map(({ budget }) => budget), occurredAt, windowEndsAt: new Date(group![0]!.bucket.resetAt) }));
    await Promise.all(events.map((reachedEvent) => pinLimitReached(reachedEvent)
      .catch((error: unknown) => logError('kiosk.pin_limit.audit_failed', { gymId: device.gymId }, error))));
  };
  return async (c, next) => {
    const authorization = c.req.header('authorization');
    if (authorization === undefined) return options.session ? options.session(c, next) : next();
    if (!checkins.some((contract) => contract.method.toUpperCase() === c.req.method && contract.path === c.req.path))
      throw new AppError('not_found', 'Not found');
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization);
    if (!match) throw new AppError('not_found', 'Device not found');
    const current = c.get('context');
    const { kiosks, ...principal } = await service.authenticate(current.gym.gymId, match[1]!);
    c.set('context', { ...current, principal });
    c.header('Cache-Control', 'no-store');
    if (pinPaths.has(c.req.path)) {
      const now = current.clock.now().getTime();
      const budgets: readonly { budget: PinBudget; key: string; limit: number }[] = [
        { budget: 'device', key: JSON.stringify([principal.gymId, 'device', principal.deviceId]), limit },
        { budget: 'address', key: JSON.stringify([principal.gymId, 'address', clientKey(clientIp(c, options))]), limit: addressLimit(kiosks) }];
      const keys = budgets.map(({ key }) => key);
      const live = budgets.map(({ budget, key, limit: budgetLimit }) => {
        const bucket = buckets.get(key, now);
        if (bucket) bucket.limit = budgetLimit;
        return { budget, key, limit: budgetLimit, bucket };
      });
      const blocked = live.find(({ bucket }) => bucket && bucket.count >= bucket.limit)?.bucket;
      if (blocked) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((blocked.resetAt - now) / 1000))));
        // A removed kiosk lowers the address's limit, perhaps to no more than the wrong PINs already counted there:
        // that lockout is reported by the first guess it refuses.
        await report(principal, live.flatMap(({ budget, bucket }) => bucket ? [{ budget, bucket }] : []), current.clock.now());
        throw new AppError('rate_limited', 'Too many requests.');
      }
      const reservations = live.map(({ budget, key, limit: budgetLimit, bucket: found }) => {
        const bucket = found ?? buckets.add(key, { count: 0, resetAt: now + windowMs, limit: budgetLimit, failures: 0 }, now, keys);
        bucket.count++;
        return { budget, key, bucket };
      });
      // Reserve before verification so concurrent guesses cannot bypass the limit. A wrong PIN keeps its slots, and so
      // does a search matching no household or too many, which would otherwise tell whether a name exists, and any
      // answered request the service didn't report (fail closed). A verified check, or an invalid body or error
      // answered before any check was reported, releases only its own slots, never earlier failures.
      const attempt: { check?: KioskPinCheck } = {};
      let answered = false;
      pinAttempts.set(c.req.raw, attempt);
      try { await next(); answered = c.res.status < 400; }
      finally {
        pinAttempts.delete(c.req.raw);
        const failed = attempt.check === undefined ? answered : attempt.check !== 'verified';
        if (!failed) {
          for (const { key, bucket } of reservations) {
            if (!buckets.holds(key, bucket)) continue;
            if (--bucket.count === 0) buckets.delete(key);
          }
        } else {
          // A wrong PIN counts against the window it reserved in, even when that window ended, or its bucket was evicted or
          // replaced, before it settled: the reservation keeps the bucket, so the last wrong PIN of a used-up budget always
          // reports it, and the bucket outlives the table only while its own guesses are in flight.
          for (const { bucket } of reservations) bucket.failures++;
          await report(principal, reservations, current.clock.now());
        }
      }
      return;
    }
    await next();
  };
}
