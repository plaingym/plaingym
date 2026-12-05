// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AppError } from '@plaingym/shared';
import type { MiddlewareHandler } from 'hono';
import type { RequestEnvironment } from '../../core/context.js';
import { clientIp, clientKey, rateLimitStore, RateBuckets, type ClientIpOptions, type SharedRateLimitStore } from '../../core/rate-limit.js';

/** The shortest `OPERATOR_API_TOKEN` a multi-gym install starts with. */
export const operatorTokenMinLength = 32;
/** Failed attempts each client address gets in a window; the next request from it, of any kind, is refused until the window ends. */
export const operatorFailureLimit = 10;
export const operatorFailureWindowMs = 60_000;
/** The shared counter's budget name; the counter rows hold no token, only the client address's key. */
export const operatorFailureBudget = 'operator.token_failures';

/**
 * Checks a configured operator token, which a multi-gym install needs to start. The error never repeats the token: boot
 * errors reach the log.
 */
export function assertOperatorToken(token: string): void {
  if (token.length < operatorTokenMinLength) throw new Error(`OPERATOR_API_TOKEN must be at least ${operatorTokenMinLength} characters`);
  // A bearer token is sent in a header: visible ASCII with no spaces, so the one configured can be sent as it is.
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('OPERATOR_API_TOKEN may hold only visible ASCII characters, with no spaces');
}

// A token is compared as the HMAC-SHA256 it keys over a value drawn once per process: equal tokens give equal 32-byte
// digests, so `timingSafeEqual` always compares the same lengths, and the token is only ever a key, never hashed data.
const challenge = randomBytes(32);
const digest = (value: string) => createHmac('sha256', value).update(challenge).digest();
/** The token of an `Authorization: Bearer <token>` header; anything else is no token. */
function bearer(header: string | undefined): string {
  return /^Bearer +([\x21-\x7e]+) *$/i.exec(header ?? '')?.[1] ?? '';
}

/**
 * Lets a request with the operator token through. A missing or wrong token answers 401 and counts as one failed attempt
 * for the client address (`clientIp`) in a fixed window. Once an address has `operatorFailureLimit` failures in a window,
 * every request from it answers 429 until the window ends, a correct token included.
 *
 * The count lives in the shared rate-limit store when it can be read there (`count`), so every app process sharing the
 * database sees the same failures; otherwise it is kept in this process. A refusal the store reported is remembered in
 * this process until its window ends, so a refused address costs no database work. The token is compared as HMAC-SHA256
 * digests it keys (`digest`) with `timingSafeEqual`, and never reaches a log, an error or the store.
 */
export function createOperatorTokenCheck(options: {
  token: string; clientIp?: ClientIpOptions; store?: SharedRateLimitStore; maxBuckets?: number;
}): MiddlewareHandler<RequestEnvironment> {
  assertOperatorToken(options.token);
  const expected = digest(options.token), limit = operatorFailureLimit, windowMs = operatorFailureWindowMs;
  // Without a shared store these count failures; with one they only remember the addresses it reported as spent.
  const local = new RateBuckets(options.maxBuckets ?? 10_000, (bucket) => bucket.count >= limit);
  const refuse = (context: Parameters<MiddlewareHandler<RequestEnvironment>>[0], resetAt: number, now: number): never => {
    context.header('Retry-After', String(Math.max(1, Math.ceil((resetAt - now) / 1000))));
    throw new AppError('rate_limited', 'Too many requests.');
  };
  return async (context, next) => {
    const { clock, clientIp: resolved } = context.get('context');
    const now = clock.now().getTime(), start = Math.floor(now / windowMs) * windowMs, resetAt = start + windowMs;
    const client = clientKey(resolved ?? clientIp(context, options.clientIp));
    const store = options.store ?? rateLimitStore();
    const shared = store?.count ? store : undefined;
    const known = local.get(client, now);
    if (known && known.count >= limit) refuse(context, known.resetAt, now);
    if (shared) {
      const failures = await shared.count!({ gymId: null, routeKey: operatorFailureBudget, clientKey: client, now, windowMs });
      if (failures >= limit) {
        // A counter that can't be read refuses this request only, as a failed counter write does (`cacheRefusals`).
        if (!Number.isFinite(failures)) refuse(context, now + 1000, now);
        local.add(client, { count: limit, resetAt }, now);
        refuse(context, resetAt, now);
      }
    }
    if (timingSafeEqual(digest(bearer(context.req.header('authorization'))), expected)) {
      await next();
      return;
    }
    if (shared) {
      const counted = await shared.consume({ gymId: null, routeKey: operatorFailureBudget, clientKey: client, now, windowMs, limit });
      // Concurrent failures may each pass the check above; the one counted past the limit is refused.
      if (!counted.allowed) refuse(context, counted.resetAt, now);
    } else (local.get(client, now) ?? local.add(client, { count: 0, resetAt }, now)).count++;
    context.header('WWW-Authenticate', 'Bearer');
    throw new AppError('unauthenticated', 'Authentication is required.');
  };
}
