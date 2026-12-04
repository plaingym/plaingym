// SPDX-License-Identifier: AGPL-3.0-only
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { forSystem, gymDomains } from '@plaingym/db';
import type { RequestEnvironment } from '../../core/context.js';
import { normalizeHostname } from '../../core/tenancy.js';

/** Where an install serves a hostname's check token while the operator verifies the hostname. */
export const hostnameCheckPath = '/.well-known/plaingym-hostname';

/**
 * For the gym app, before tenant resolution: answers `GET` or `HEAD` at `hostnameCheckPath` with the check token of the
 * unverified hostname the request's Host names, as plain text, else 404; both `no-store`. Every other request passes on.
 * It names no gym and nothing else: a verified hostname, an unknown one, or one with no check pending answers 404.
 */
export function createHostnameCheck(options: { system?: typeof forSystem } = {}): MiddlewareHandler<RequestEnvironment> {
  const system = options.system ?? forSystem;
  return async (context, next) => {
    if (context.req.path !== hostnameCheckPath) return next();
    const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' };
    if (context.req.method !== 'GET' && context.req.method !== 'HEAD') {
      return context.body('Method not allowed', 405, { ...headers, Allow: 'GET, HEAD' });
    }
    const hostname = normalizeHostname(context.req.header('host') ?? new URL(context.req.url).host);
    const [row] = hostname ? await system((tx) => tx.select({ token: gymDomains.verificationToken }).from(gymDomains)
      .where(and(eq(gymDomains.hostname, hostname), isNull(gymDomains.verifiedAt), isNotNull(gymDomains.verificationToken))).limit(1)) : [];
    if (!row?.token) return context.body('Not found', 404, headers);
    return context.body(row.token, 200, headers);
  };
}
