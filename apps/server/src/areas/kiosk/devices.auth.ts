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
  readonly pinLimit?: number;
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
  // Process-local limits are independent for device and client address; neither can bypass the other.
  // `failures` counts settled refused guesses (any of them is "a wrong PIN" below), so in-flight reservations never
  // report a used-up budget.
  const buckets = new RateBuckets<{ count: number; resetAt: number; failures: number; reported?: boolean }>(
    maxBuckets, (bucket) => bucket.count >= limit);
  return async (c, next) => {
    const authorization = c.req.header('authorization');
    if (authorization === undefined) return options.session ? options.session(c, next) : next();
    if (!checkins.some((contract) => contract.method.toUpperCase() === c.req.method && contract.path === c.req.path))
      throw new AppError('not_found', 'Not found');
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(authorization);
    if (!match) throw new AppError('not_found', 'Device not found');
    const current = c.get('context');
    const principal = await service.authenticate(current.gym.gymId, match[1]!);
    c.set('context', { ...current, principal });
    c.header('Cache-Control', 'no-store');
    if (pinPaths.has(c.req.path)) {
      const now = current.clock.now().getTime();
      const budgets: readonly { budget: PinBudget; key: string }[] = [
        { budget: 'device', key: JSON.stringify([principal.gymId, 'device', principal.deviceId]) },
        { budget: 'address', key: JSON.stringify([principal.gymId, 'address', clientKey(clientIp(c, options))]) }];
      const keys = budgets.map(({ key }) => key);
      const live = keys.map((key) => buckets.get(key, now));
      const blocked = live.find((bucket) => bucket && bucket.count >= limit);
      if (blocked) {
        c.header('Retry-After', String(Math.max(1, Math.ceil((blocked.resetAt - now) / 1000))));
        throw new AppError('rate_limited', 'Too many requests.');
      }
      const reservations = budgets.map(({ budget, key }, index) => {
        const bucket = live[index] ?? buckets.add(key, { count: 0, resetAt: now + windowMs, failures: 0 }, now, keys);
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
          // The device and the shared address budget are each reported once per window, in one event when both run out together
          // and their windows end together. A wrong PIN counts against the window it reserved in, even when that window ended,
          // or its bucket was evicted or replaced, before it settled: the reservation keeps the bucket, so the last wrong PIN
          // of a used-up budget always reports it, and the bucket outlives the table only while its own guesses are in flight.
          const occurredAt = current.clock.now();
          const reached = reservations.filter(({ bucket }) => ++bucket.failures >= limit && !bucket.reported);
          for (const { bucket } of reached) bucket.reported = true;
          // Recording is best effort: it never changes the answer the kiosk gets.
          await Promise.all([...new Set(reached.map(({ bucket }) => bucket.resetAt))].map((resetAt) =>
            pinLimitReached({ gymId: principal.gymId, deviceId: principal.deviceId, limit,
              budgets: reached.filter(({ bucket }) => bucket.resetAt === resetAt).map(({ budget }) => budget),
              occurredAt, windowEndsAt: new Date(resetAt) })
              .catch((error: unknown) => logError('kiosk.pin_limit.audit_failed', { gymId: principal.gymId }, error))));
        }
      }
      return;
    }
    await next();
  };
}
