// SPDX-License-Identifier: AGPL-3.0-only
import { eq } from 'drizzle-orm';
import { forGym, staffRoles } from '@plaingym/db';
import { AppError, staffRoles as validRoles } from '@plaingym/shared';
import type { Context, MiddlewareHandler } from 'hono';
import type { RequestEnvironment, Principal } from '../../core/context.js';
import { withPrincipalLanguage, type LanguageMiddlewareOptions } from '../../core/language.js';
import type { AuthService, BoundSession, ResolvedAuthGym } from './service.js';
import { shellContracts } from '@plaingym/shared/contracts';

// Keyed by the request object itself, so only this middleware can attach a session and it ends with the request.
const sessions = new WeakMap<Request, BoundSession>();
/** The verified, gym-bound session of this request, for session-level preferences such as the chosen portal household. */
export function requestSession(request: Request): BoundSession | undefined { return sessions.get(request); }

/** Whether the session middleware answers this path itself, through the auth library, without calling `next()`. */
export function isAuthPath(path: string): boolean {
  return path !== shellContracts.bootstrap.path && (path === '/api/auth' || path.startsWith('/api/auth/'));
}

/** Where a login link opens. A browser signed in as another login gets the switch page there, written for that login. */
const loginLinkPath = '/api/auth/magic-link/verify';
// The language middleware's options for an auth request, keyed by the request object, so they end with it.
const authLanguages = new WeakMap<Request, Required<LanguageMiddlewareOptions>>();
/**
 * Runs `next`, the session middleware, in an auth path's language: the anonymous visitor's (the switcher's choice, else
 * the gym's). The session middleware sets it again, with the same options, where the signed-in person's own applies.
 */
export function inAuthLanguage<T>(context: Context<RequestEnvironment>, next: () => Promise<T>,
  language: Required<LanguageMiddlewareOptions>): Promise<T> {
  authLanguages.set(context.req.raw, language);
  return withPrincipalLanguage(context, next, language);
}

const gymMismatch = (error: unknown) => error instanceof Error && error.message === 'session_gym_mismatch';

export function sessionMiddleware(options: {
  auth: AuthService;
  resolve(context: Context<RequestEnvironment>): ResolvedAuthGym;
  /** A member surface may supply its household-scoped principal loader; the session carries its chosen household. */
  principal?: (userId: string, context: Context<RequestEnvironment>, session: BoundSession) => Promise<Principal>;
  /** Per-gym email availability, consulted only for login endpoints (password `auto` and magic links). */
  smtpConfigured?: (gymId: string) => Promise<boolean>;
}): MiddlewareHandler<RequestEnvironment> {
  async function principalOf(context: Context<RequestEnvironment>, gymId: string, session: BoundSession): Promise<Principal> {
    if (options.principal) return options.principal(session.userId, context, session);
    const roles = await forGym(gymId, (tx) => tx.select({ role: staffRoles.role }).from(staffRoles).where(eq(staffRoles.userId, session.userId)));
    return { kind: 'staff', gymId, userId: session.userId, roles: roles.flatMap(({ role }) => validRoles.filter((value) => value === role)) };
  }
  return async (context, next) => {
    const current = context.get('context');
    if (!current?.gym) throw new AppError('not_found', 'Gym not found');
    const resolved = options.resolve(context);
    if (resolved.gymId !== current.gym.gymId) throw new AppError('forbidden', 'Authentication gym mismatch');
    if (isAuthPath(context.req.path)) {
      const smtpConfigured = options.smtpConfigured ? await options.smtpConfigured(resolved.gymId) : resolved.smtpConfigured;
      const auth = options.auth.bind({ ...resolved, ...(smtpConfigured === undefined ? {} : { smtpConfigured }) });
      const answer = () => auth.handler(context.req.raw), language = authLanguages.get(context.req.raw);
      if (!language || context.req.method !== 'GET' || context.req.path !== loginLinkPath) return answer();
      // The session is read for its person's language only, and only without a switcher choice: the handler checks it
      // again for itself, and refuses another gym's, which sets no language here.
      return withPrincipalLanguage(context, answer, { ...language, ownLanguage: async (gymId) => {
        const session = await auth.checkedSession(context.req.raw).catch((error: unknown) => { if (gymMismatch(error)) return null; throw error; });
        return session && language.ownLanguage(gymId, await principalOf(context, gymId, session));
      } });
    }
    const auth = options.auth.bind(resolved);
    let session;
    try { session = await auth.checkedSession(context.req.raw); }
    catch (error) {
      if (gymMismatch(error)) return context.json({ error: 'session_gym_mismatch' }, 403);
      throw error;
    }
    let principal: Principal = { kind: 'anonymous' };
    if (session) {
      sessions.set(context.req.raw, session);
      principal = await principalOf(context, resolved.gymId, session);
    }
    context.set('context', { ...current, principal });
    await next();
  };
}
