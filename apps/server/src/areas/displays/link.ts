// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import { assertRevised, displaySettings, forGym, RevisionConflictError, revisionGuard, uuidv7, writeAudit } from '@plaingym/db';
import { AppError, type Clock } from '@plaingym/shared';
import { changeDisplayLinkRequestSchema, createDisplayLinkRequestSchema, displayLinkStateSchema,
  type CreateDisplayLinkRequest, type DisplayLinkState } from '@plaingym/shared/contracts';
import type { MutationContext } from '../../core/interfaces/common.js';
import type { RequestEnvironment } from '../../core/context.js';
import { clock as defaultClock } from '../../core/clock.js';
import { clientIp, clientKey, rateLimitStore, RateBuckets, type SharedRateLimitStore } from '../../core/rate-limit.js';
import { replaceEveryTimerKey } from '../timers/service.js';

const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
type SettingsRow = typeof displaySettings.$inferSelect;
const present = (row: SettingsRow | undefined): DisplayLinkState => displayLinkStateSchema.parse({
  link: row?.linkToken && row.linkCreatedAt ? { token: row.linkToken, createdAt: row.linkCreatedAt.toISOString() } : null,
  revision: row?.revision ?? 0,
});
/** What an audit row keeps of the link: whether it is on and since when, never the token. */
const audited = (row: SettingsRow | undefined) => ({ on: Boolean(row?.linkToken), createdAt: row?.linkCreatedAt?.toISOString() ?? null });
/** Equal-length comparison whose time doesn't depend on where the two tokens differ. */
function sameToken(stored: string, presented: string): boolean {
  const a = Buffer.from(stored, 'utf8'), b = Buffer.from(presented, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The gym's one display link: a random 256-bit token, kept as written so staff can always see the link and its QR
 * code. Creating a link while one exists replaces it, so every URL of the old token is not found from then on;
 * removing it turns every display page off. Changes are audited without the token. The gym's display settings row
 * is created on its first change (revision 0 until then).
 */
export function createDisplayLinkService(options: { scope?: typeof forGym; clock?: Clock; random?: () => string;
  timerKey?: () => string } = {}) {
  const scope = options.scope ?? forGym, clock = options.clock ?? defaultClock;
  const newToken = options.random ?? (() => randomBytes(32).toString('base64url'));
  async function change(context: MutationContext, { revision, changeTimerAddresses }: CreateDisplayLinkRequest,
    token: string | null): Promise<DisplayLinkState> {
    if (token !== null && !tokenPattern.test(token)) throw new Error('A display link token must be 43 base64url characters');
    return scope(context.gymId, async (tx) => {
      const now = clock.now();
      const [before] = await tx.select().from(displaySettings).where(eq(displaySettings.gymId, context.gymId)).for('update');
      if ((before?.revision ?? 0) !== revision) throw new RevisionConflictError();
      if (token === null && !before?.linkToken) return present(before);
      const link = { linkToken: token, linkCreatedAt: token === null ? null : now };
      let after: SettingsRow;
      if (!before) {
        const [row] = await tx.insert(displaySettings).values({ id: uuidv7(now.getTime()), gymId: context.gymId, createdAt: now, ...link })
          .onConflictDoNothing().returning();
        if (!row) throw new RevisionConflictError();
        after = row;
      } else {
        const guard = revisionGuard(displaySettings.revision, revision);
        after = assertRevised(await tx.update(displaySettings).set({ ...link, revision: guard.next })
          .where(and(eq(displaySettings.gymId, context.gymId), guard.matches)).returning());
      }
      const action = token === null ? 'display.link.removed' : before?.linkToken ? 'display.link.regenerated' : 'display.link.created';
      await writeAudit(tx, { gymId: context.gymId, actorKind: context.actor.kind,
        ...(context.actor.kind === 'user' ? { actorUserId: context.actor.userId } : {}),
        action, targetType: 'display_settings', targetId: after.id, before: audited(before), after: audited(after), occurredAt: now });
      if (changeTimerAddresses) await replaceEveryTimerKey(tx, context, now, options.timerKey);
      return present(after);
    });
  }
  return {
    async read(gymId: string): Promise<DisplayLinkState> {
      return present(await scope(gymId, async (tx) => (await tx.select().from(displaySettings).where(eq(displaySettings.gymId, gymId)))[0]));
    },
    /**
     * Creates the link, or replaces the one there is (Regenerate). With `changeTimerAddresses`, every timer of the
     * gym gets a new public key in the same transaction.
     */
    async create(context: MutationContext, input: unknown) { return change(context, createDisplayLinkRequestSchema.parse(input), newToken()); },
    /** Turns the link off; with no link it changes nothing. */
    async remove(context: MutationContext, input: unknown) { return change(context, changeDisplayLinkRequestSchema.parse(input), null); },
    /** Whether `token` is the gym's current link. The gym's own token is read and compared in constant time. */
    async matches(gymId: string, token: string): Promise<boolean> {
      if (!tokenPattern.test(token)) return false;
      const [row] = await scope(gymId, (tx) => tx.select({ token: displaySettings.linkToken }).from(displaySettings)
        .where(eq(displaySettings.gymId, gymId)));
      return Boolean(row?.token) && sameToken(row!.token!, token);
    },
  };
}
export type DisplayLinkService = ReturnType<typeof createDisplayLinkService>;

/** Shared counter for wrong display link tokens, per gym and client address. */
export const displayLinkFailureKey = 'display.link.failures';
export interface DisplayMiddlewareOptions {
  readonly links?: Pick<DisplayLinkService, 'matches'>;
  /** Wrong tokens a client address may send per window before every display request answers 429; 10 by default. */
  readonly limit?: number;
  readonly windowMs?: number;
  readonly maxBuckets?: number;
  /** Counts failures across app processes; the runtime's shared rate-limit store by default. */
  readonly store?: () => SharedRateLimitStore | undefined;
}

/**
 * Guards every display page (`/display/{token}/...`), after the gym is resolved from the request's host. The path's
 * token must be the resolved gym's current link, compared in constant time; any other token (removed, replaced,
 * another gym's, malformed) is a 404 that names nothing. Wrong tokens count per gym and client address: from the
 * `limit`th in a window, every display request from that address answers 429 until the window ends, so a correct
 * token can't be told apart from a guess either. Every answer is `no-store`, `noindex` and `no-referrer`. The token
 * never reaches a log line, an audit row or an error.
 */
export function createDisplayMiddleware(options: DisplayMiddlewareOptions = {}): MiddlewareHandler<RequestEnvironment> {
  const links = options.links ?? createDisplayLinkService();
  const limit = options.limit ?? 10, windowMs = options.windowMs ?? 60_000, maxBuckets = options.maxBuckets ?? 10_000;
  for (const value of [limit, windowMs, maxBuckets])
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Display link limits must be positive integers');
  const failures = new RateBuckets(maxBuckets, (bucket) => bucket.count >= limit);
  return async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Robots-Tag', 'noindex, nofollow');
    c.header('Referrer-Policy', 'no-referrer');
    const context = c.get('context'), gymId = context.gym.gymId, now = context.clock.now().getTime();
    const client = clientKey(context.clientIp ?? clientIp(c)), key = `${gymId}:${client}`;
    const refuse = (resetAt: number): never => {
      c.header('Retry-After', String(Math.max(1, Math.ceil((resetAt - now) / 1000))));
      throw new AppError('rate_limited', 'Too many requests.');
    };
    const known = failures.get(key, now);
    if (known && known.count >= limit) refuse(known.resetAt);
    const token = c.req.param('token') ?? '';
    if (await links.matches(gymId, token)) { await next(); return; }
    // Read the bucket again: a request that ran alongside this one may have started it since.
    const bucket = failures.get(key, now) ?? failures.add(key, { count: 0, resetAt: now + windowMs }, now);
    bucket.count++;
    const store = (options.store ?? rateLimitStore)();
    if (store) {
      const shared = await store.consume({ gymId, routeKey: displayLinkFailureKey, clientKey: client, now, windowMs, limit });
      // A counter that couldn't be written spends nothing: this process's own count still limits the address.
      if (!shared.allowed && !shared.failed) { bucket.count = Math.max(bucket.count, limit); refuse(shared.resetAt); }
    }
    if (bucket.count > limit) refuse(bucket.resetAt);
    throw new AppError('not_found', 'Not found.');
  };
}

let sharedAccess: MiddlewareHandler<RequestEnvironment> | undefined;
/**
 * The one display middleware every display page mounts (`route({ ..., middleware: displayAccess() })`), so wrong
 * tokens count once per address across all of them.
 */
export function displayAccess(): MiddlewareHandler<RequestEnvironment> {
  return sharedAccess ??= createDisplayMiddleware();
}
