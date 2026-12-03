// SPDX-License-Identifier: AGPL-3.0-only
import type { OpenAPIHono } from '@hono/zod-openapi';
import { AppError } from '@plaingym/shared';
import { installContracts } from '@plaingym/shared/contracts';
import type { Context, MiddlewareHandler } from 'hono';
import type { RequestEnvironment } from './context.js';
import { cspReportBytes } from './body-limit.js';
import { logInfo } from './log.js';
import { RateBuckets, rateLimit, type RateBucket, type RateLimitOptions } from './rate-limit.js';
import { route, type PermissionMiddleware } from './registry.js';
import { normalizeHostname, tenancyMode, type TenancyMode } from './tenancy.js';

/** Report requests a minute: each client, each gym, and in all. */
const clientBudget = 30, gymBudget = 300, installCeiling = 3_000, windowMs = 60_000;
/** Reports logged from one request (the budgets count requests); the rest of a batch is dropped. */
const maxReportsPerRequest = 5;
const maxPathSegments = 8;
/** The fixed words of the app's own routes (SPA and public pages). Any other path segment is a name, ID or token. */
const routeWords = new Set(['admin', 'portal', 'kiosk', 'setup', 'login', 'demo', 'join', 'trial', 'drop-in', 'staff-invitation',
  'billing', 'invoices', 'plans', 'campaigns', 'checkin', 'claim', 'health', 'household', 'imports', 'members', 'outbox', 'progress',
  'ranks', 'schedule', 'settings', 'staff', 'waivers', 'received', 'checkout', 'return', 'cancelled', 'sign-in', 'portal-login',
  'signatures', 'public', 'pages']);

const directives = new Set(['default-src', 'script-src', 'script-src-elem', 'script-src-attr', 'style-src', 'style-src-elem',
  'style-src-attr', 'img-src', 'font-src', 'connect-src', 'media-src', 'object-src', 'frame-src', 'child-src', 'worker-src',
  'manifest-src', 'prefetch-src', 'base-uri', 'form-action', 'frame-ancestors', 'navigate-to', 'sandbox', 'trusted-types',
  'require-trusted-types-for']);
const keywords = new Set(['inline', 'eval', 'wasm-eval', 'self', 'data', 'blob', 'about', 'filesystem', 'trusted-types-policy', 'trusted-types-sink']);
const webSchemes = new Set(['http:', 'https:', 'ws:', 'wss:']);

/** The violated directive's name, or `other`; anything a page can make up stays out of the log. */
export function reportedDirective(...candidates: unknown[]): string {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const name = candidate.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? '';
    if (name) return directives.has(name) ? name : 'other';
  }
  return 'unknown';
}

/**
 * A reported URL (the blocked resource or the source file) as its origin (web URLs), its scheme (`data:`, `blob:`) or one
 * of the CSP keywords. Never a path or query.
 */
export function reportedResource(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return 'unknown';
  const text = value.trim().slice(0, 2048);
  if (keywords.has(text)) return text;
  let url: URL;
  try { url = new URL(text); } catch { return 'other'; }
  if (webSchemes.has(url.protocol)) return url.origin.length <= 255 ? url.origin : 'other';
  return /^[a-z][a-z0-9+.-]{0,31}:$/.test(url.protocol) ? url.protocol : 'other';
}

/**
 * The document's path with everything that identifies a person or a resource replaced: a signed link's token
 * (`/l/:token`), a display link's (`/display/[link]`, whatever follows it) and every segment that is not one of the
 * app's own route words (UUIDs, numbers, tokens, names). No origin, query or fragment; at most eight segments.
 */
export function reportedDocumentPath(value: unknown): string {
  if (typeof value !== 'string') return 'unknown';
  let url: URL;
  try { url = new URL(value.trim().slice(0, 4096)); } catch { return 'unknown'; }
  if (!['http:', 'https:'].includes(url.protocol)) return 'unknown';
  const segments = url.pathname.split('/').filter(Boolean);
  if (segments[0] === 'l') return segments.length > 1 ? '/l/:token' : '/l';
  if (segments[0] === 'display') return segments.length > 1 ? '/display/[link]' : '/display';
  const kept = segments.slice(0, maxPathSegments).map((segment) => routeWords.has(segment) ? segment : ':id');
  return '/' + kept.join('/') + (segments.length > maxPathSegments ? '/*' : '');
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

interface Violation { readonly directive: string; readonly blocked: string; readonly source: string; readonly path: string }

/** `application/csp-report`: `{ "csp-report": { "document-uri", "blocked-uri", "effective-directive", "source-file", ... } }`. */
function legacyViolations(body: unknown): Violation[] {
  const report = isRecord(body) ? body['csp-report'] : undefined;
  if (!isRecord(report)) return [];
  return [{ directive: reportedDirective(report['effective-directive'], report['violated-directive']),
    blocked: reportedResource(report['blocked-uri']), source: reportedResource(report['source-file']),
    path: reportedDocumentPath(report['document-uri']) }];
}

/** `application/reports+json`: an array of `{ type, url, body: { documentURL, blockedURL, effectiveDirective, sourceFile, ... } }`. */
function reportingViolations(body: unknown): Violation[] {
  return (Array.isArray(body) ? body : [body]).filter((entry) => isRecord(entry) && entry.type === 'csp-violation' && isRecord(entry.body))
    .map((entry) => (entry as { body: Record<string, unknown> }).body)
    .map((report) => ({ directive: reportedDirective(report.effectiveDirective, report.violatedDirective),
      blocked: reportedResource(report.blockedURL), source: reportedResource(report.sourceFile),
      path: reportedDocumentPath(report.documentURL) }));
}

const formats = {
  'application/csp-report': { name: 'csp-report', read: legacyViolations },
  'application/reports+json': { name: 'reports+json', read: reportingViolations },
} as const;

export interface CspReportOptions {
  readonly limits?: RateLimitOptions | undefined;
  /** The install's tenancy mode, which decides what a gym budget is keyed by. Defaults to `TENANCY`. */
  readonly tenancy?: TenancyMode | undefined;
  /** Normalized hostname to gym ID, read live: its owner refreshes this map in place, outside report requests. */
  readonly hostnames?: ReadonlyMap<string, string> | undefined;
}

/** A gym's (or the ceiling's) window, with the limit it was opened with. */
interface Budget extends RateBucket { readonly limit: number }
/** Gym budgets are keyed `install` or `gym:<id>`, so no gym can name the ceiling's entry. */
const ceilingKey = 'ceiling';

/**
 * Known hostnames share their gym's budget. Unknown hostnames (or a missing snapshot) share the install budget.
 * Reading the in-memory map never performs tenant resolution or takes a restore-gate lease.
 */
function gymBudgetKey(context: Context<RequestEnvironment>, mode: TenancyMode, hostnames: CspReportOptions['hostnames']): string {
  if (mode === 'single') return 'install';
  const hostname = normalizeHostname(context.req.header('host') ?? new URL(context.req.url).host);
  const gymId = hostname ? hostnames?.get(hostname) : undefined;
  return gymId ? `gym:${gymId}` : 'install';
}

/**
 * Each client may send 30 requests a minute; each gym admits 300 a minute, so no gym's
 * reports use another's budget; and an install ceiling of 3,000 a minute, checked before a gym's budget is spent and
 * spent only with it, bounds the log however many gyms there are. Every count is in memory: a report costs no database
 * read and no restore-gate lease, whether it is admitted or dropped. Every limiter answers 204 like every other
 * outcome: a browser retries failed reports, and a flood gets nothing to react to. Reports over budget are dropped
 * unlogged.
 */
function reportBudget(options: CspReportOptions): MiddlewareHandler<RequestEnvironment> {
  const mode = options.tenancy ?? tenancyMode();
  // The report route runs before tenancy, so the client limiter keys by the install and the client's address.
  const perClient = rateLimit({ ...options.limits, perGym: false, limit: clientBudget, windowMs });
  // The gym budgets and the ceiling share one table; every addition keeps the ceiling's entry, so a full table can
  // evict gym budgets but never reset the ceiling.
  const budgets = new RateBuckets<Budget>(options.limits?.maxBuckets ?? 10_000, (bucket) => bucket.count >= bucket.limit);
  const open = (key: string, limit: number, now: number) =>
    budgets.get(key, now) ?? budgets.add(key, { count: 0, resetAt: now + windowMs, limit }, now, [ceilingKey]);
  const admitted = async (context: Context<RequestEnvironment>) => {
    let within = false;
    try { await perClient(context, async () => { within = true; }); }
    catch (error) { if (!(error instanceof AppError && error.code === 'rate_limited')) throw error; }
    context.header('Retry-After', undefined);
    return within;
  };
  return async (context, next) => {
    if (!await admitted(context)) return context.body(null, 204);
    const now = context.get('context').clock.now().getTime();
    const ceiling = open(ceilingKey, installCeiling, now);
    if (ceiling.count >= ceiling.limit) return context.body(null, 204);
    const gym = open(gymBudgetKey(context, mode, options.hostnames), gymBudget, now);
    if (gym.count >= gym.limit) return context.body(null, 204);
    gym.count++; ceiling.count++;
    await next();
  };
}

/**
 * The violation report endpoint for the app's Content-Security-Policy, mounted before tenancy like the other install
 * routes: it resolves no gym, and uses a hostname snapshot instead (`reportBudget`). It is public and stateless: it
 * stores nothing, never echoes a body, and logs one `csp.violation` line per report holding only the directive, the
 * blocked resource's origin or keyword, the source's origin, scheme or keyword and the document's sanitized path.
 * Whatever the body holds, a request within the body cap and the limits answers 204.
 */
export function mountCspReports(app: OpenAPIHono<RequestEnvironment>, authorize: PermissionMiddleware, options: CspReportOptions = {}): void {
  route({ ...installContracts.cspReport, middleware: reportBudget(options) }, async (context) => {
    const type = (context.req.header('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
    const format = Object.hasOwn(formats, type) ? formats[type as keyof typeof formats] : undefined;
    if (format) {
      // Reading is outside the try: a body over the cap fails the request as everywhere else.
      const text = await context.req.text();
      let violations: Violation[] = [];
      // The install's body limits normally refuse more; an app built with its own limits still parses no larger report.
      if (Buffer.byteLength(text) <= cspReportBytes)
        try { violations = format.read(JSON.parse(text)); } catch { /* A malformed body is dropped. */ }
      for (const violation of violations.slice(0, maxReportsPerRequest))
        logInfo('csp.violation', { format: format.name, directive: violation.directive, blocked: violation.blocked,
          source: violation.source, path: violation.path });
    }
    return context.body(null, 204);
  }).mount(app, authorize);
}
