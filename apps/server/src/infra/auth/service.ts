// SPDX-License-Identifier: AGPL-3.0-only
import { betterAuth, type BetterAuthPlugin } from 'better-auth';
import { magicLink } from 'better-auth/plugins';
import { APIError } from 'better-auth/api';
import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import { and, eq } from 'drizzle-orm';
import { jsx } from 'hono/jsx/jsx-runtime';
import type { Translator } from '@plaingym/shared';
import { reportedPolicy, reportingEndpoints } from '../../core/csp.js';
import { createContextTranslator, currentLanguage } from '../../core/language.js';
import { scopedDatabase, systemDatabase, validateUuid, type Database } from '@plaingym/db/client';
import { authUser, authSession, authAccount, authVerification, authRateLimit, householdUsers, staffRoles } from '@plaingym/db';
import { assertNoTransaction } from '@plaingym/shared/transaction';
import { portalClaimCodeSchema } from '@plaingym/shared/contracts';
import type { Auth, Session } from './index.js';
import { passwordLogin, type AuthConfig } from './config.js';
import { passwordAdapter } from './password.js';
import { settleUnverifiedLogin } from './accounts.js';
import { isErasedAddress } from './erased-login.js';
import type { PasswordNoticeQueue } from './password-notices.js';
import { withJobTransaction } from '../jobs/index.js';
import { emailRecipientRefusal, emailServiceFailure, refusalFacts } from '../email/failure.js';
import { logError, logWarn } from '../../core/log.js';
import { accountLimitedPaths, reserveAccountAttempt, releaseAccountAttempt, gymAddressStorage, signInLimits, loginLinkCeiling, reserveLoginLinkCeiling,
  type AccountReservation, type SignInRule } from './account-limit.js';
import { authLibraryLogger } from './library-log.js';

export interface ResolvedAuthGym {
  readonly gymId: string;
  /** Canonical origin from trusted tenant configuration, never forwarded headers or login input. */
  readonly origin: string;
  /** Socket address or an address validated by the trusted-proxy integration. */
  readonly clientIp: string;
  /** Whether this gym can send email (its own SMTP or the install's). Omitted: the install's setting. */
  readonly smtpConfigured?: boolean;
}
export interface GoogleAuthExtension {
  /** Plugins for one gym's auth instance, such as the hook that writes that gym into the OAuth state. */
  plugins?(gym: ResolvedAuthGym): BetterAuthPlugin[];
  /**
   * The OAuth client this gym signs in with now, or null when Google sign-in is off for it. Looked up on each Google
   * request, outside any transaction, so a client saved or removed while the server runs applies to the next sign-in.
   */
  credentials(gymId: string): Promise<{ clientId: string; clientSecret: string } | null>;
  /** Must bind and verify OAuth state to the resolved gym before dispatch. */
  beforeRequest(request: Request, gym: ResolvedAuthGym): Promise<boolean>;
}
/** Google sign-in stores no provider tokens: login needs none, and a backup then holds no Google credentials of a user. */
const oauthTokenFields = ['accessToken', 'refreshToken', 'idToken'] as const;
function withoutOAuthTokens<T extends Record<string, unknown>>(account: T, always: boolean): T {
  const result: Record<string, unknown> = { ...account };
  for (const field of oauthTokenFields) if (always || result[field] != null) result[field] = null;
  return result as T;
}
/** One password sign-in, and the stored hash its password matched. */
const passwordSignIn = new AsyncLocalStorage<{ hash: string | null }>();
/** The app's password hashing, noting for `withStandingPassword` which stored hash a sign-in was checked against. */
const signInPasswords = {
  hash: (password: string) => passwordAdapter.hash(password),
  async verify(input: { hash: string; password: string }) {
    const matches = await passwordAdapter.verify(input), signIn = passwordSignIn.getStore();
    if (matches && signIn) signIn.hash = input.hash;
    return matches;
  },
};
/** Better Auth's own answer to a wrong password, so a sign-in refused later says no more than that. */
const wrongPassword = { code: 'INVALID_EMAIL_OR_PASSWORD', message: 'Invalid email or password' };
export interface AuthServiceOptions {
  readonly config: AuthConfig;
  readonly database?: () => Database;
  readonly sendMagicLink?: (data: { email: string; url: string; gymId: string }) => Promise<void>;
  /** Tells an address, once, what its first login link did to its login's password: removed it, or proved the address and kept it. */
  readonly passwordNotices?: PasswordNoticeQueue;
  readonly magicLinkTtl?: number;
  readonly google?: GoogleAuthExtension;
  /** Each sign-in endpoint's limit per client address (default `signInLimits.address`). */
  readonly rateLimit?: SignInRule;
  /** Password and login-link sign-in's limit per account (default `signInLimits.account`). */
  readonly accountRateLimit?: SignInRule;
  /** Login links a gym sends to addresses with no staff role or household login there, per window (default `loginLinkCeiling`). */
  readonly loginLinkCeiling?: SignInRule;
  /** Epoch milliseconds for the per-account windows and the remembered send failure (default `Date.now`). */
  readonly now?: () => number;
  /** Waits before a login link the ceiling dropped answers, so it takes about as long as a sent one (default `setTimeout` from `node:timers/promises`). */
  readonly pause?: (milliseconds: number) => Promise<void>;
  /** A monotonic millisecond reading that times the gym's real login-link sends (default `performance.now`). */
  readonly elapsed?: () => number;
}
/** The longest a login link the ceiling dropped waits before it answers. */
export const loginLinkAnswerWaitMs = 2000;
/** How long after a gym's latest real login-link send failed a dropped one still answers with the same failure. */
export const loginLinkFailureMemoryMs = 5 * 60_000;
/** Per gym, the epoch millisecond its logged login-link ceiling window ends, so a full window logs once per process. */
const ceilingLogged = new Map<string, number>();
/** The only post-login destination besides the admin: completing a portal claim the user proved by email. */
export const portalClaimCallbackPath = '/portal/claim';
/**
 * A sign-in link request answers 503 with this code when the gym's sending service failed (`emailServiceFailure`).
 * The web sign-in page (`apps/web/src/routes/login.tsx`) and the setup wizard (`apps/web/src/features/setup/wizard.tsx`,
 * through `features/setup/api.ts`) compare this exact literal, so change them together.
 */
export const emailUnavailableCode = 'EMAIL_UNAVAILABLE';
const validClaimCode = (code: string) => portalClaimCodeSchema.safeParse(code).success;
function portalClaimCallback(value: string | null, origin: URL): string | null {
  if (!value) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  const keys = [...url.searchParams.keys()];
  if (url.origin !== origin.origin || url.pathname !== portalClaimCallbackPath || url.hash || keys.length !== 1 || keys[0] !== 'claim') return null;
  const code = url.searchParams.get('claim')!;
  return validClaimCode(code) ? new URL(portalClaimCallbackPath + '?claim=' + code, origin).href : null;
}
/**
 * How a login link's token is stored: SHA-256, base64url without padding, the form of Better Auth's own `hashed` option,
 * so links already sent keep working. Owning it lets `handler` find a link's row without consuming it.
 */
const linkTokenHash = (token: string) => createHash('sha256').update(token).digest('base64url');
/** Where a browser signed in as another login completes a login link it chose to follow. */
export const loginSwitchPath = '/magic-link/switch';
const authText = createContextTranslator();
const switchPageStyle = 'body{margin:0;padding:1.5rem 1rem;font-family:system-ui,sans-serif;line-height:1.5}'
  + 'main{max-width:28rem;margin:0 auto}h1{font-size:1.5rem;line-height:1.25;margin:0 0 1rem}p{overflow-wrap:anywhere}'
  + '.action{display:block;box-sizing:border-box;width:100%;min-height:44px;margin-top:.75rem;padding:.625rem 1rem;border-radius:.5rem;'
  + 'font:inherit;text-align:center;overflow-wrap:anywhere;cursor:pointer}'
  // The app's primary colours (`apps/web/src/app/styles.css`), light and dark: this page has no stylesheet of its own.
  + 'button.action{border:0;background:#155e55;color:#fff}a.action{border:1px solid;color:inherit;text-decoration:none}'
  + '@media (prefers-color-scheme:dark){button.action{background:#5ec9ba;color:#06201d}}';
/**
 * The switch page's URL holds the token, so a request from it names only the origin. Not `no-referrer`: under that policy
 * a browser sends `Origin: null` with the form's POST (Fetch, "append a request Origin header"), which the origin check refuses.
 */
const switchReferrerPolicy = 'strict-origin';
/**
 * The page a browser signed in as `current` gets for a login link to `next`. It has no script; its form posts the link's
 * token to `loginSwitchPath`, and its other choice leaves the browser as it is. The renderer escapes every value.
 */
export function loginSwitchPage(text: Translator, page: { current: string; next: string; token: string; callbackURL: string | null }) {
  const values = { current: page.current, next: page.next };
  return jsx('html', { lang: currentLanguage(), children: [
    jsx('head', { children: [jsx('meta', { charset: 'utf-8' }), jsx('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
      jsx('meta', { name: 'color-scheme', content: 'light dark' }), jsx('meta', { name: 'referrer', content: switchReferrerPolicy }),
      jsx('title', { children: text('staff/auth:switchTitle') }), jsx('style', { children: switchPageStyle })] }),
    jsx('body', { children: jsx('main', { children: [
      jsx('h1', { children: text('staff/auth:switchTitle') }), jsx('p', { children: text('staff/auth:switchDescription', values) }),
      jsx('form', { method: 'post', action: '/api/auth' + loginSwitchPath, children: [
        jsx('input', { type: 'hidden', name: 'token', value: page.token }),
        ...(page.callbackURL === null ? [] : [jsx('input', { type: 'hidden', name: 'callbackURL', value: page.callbackURL })]),
        jsx('button', { type: 'submit', class: 'action', children: text('staff/auth:switchContinue', values) }),
      ] }),
      jsx('a', { href: '/', class: 'action', children: text('staff/auth:switchStay', values) }),
    ] }) }),
  ] });
}
/** The confirmation page as a response: never cached or framed, referring by origin only, and allowed no script. */
function loginSwitchResponse(page: Parameters<typeof loginSwitchPage>[1]): Response {
  return new Response('<!doctype html>' + loginSwitchPage(authText, page).toString(), { status: 200, headers: {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': switchReferrerPolicy,
    'content-security-policy': reportedPolicy(["default-src 'none'", "style-src 'unsafe-inline'", "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'"]),
    'reporting-endpoints': reportingEndpoints,
  } });
}
/**
 * Runs Better Auth's router. With `onAPIError.throw`, an error other than an API error rejects instead of reaching
 * the router's raw `console.error`; it is logged here without its message and answered with the router's bare 500.
 * The library's own logging is skipped for an internal-error API error too, so a 500 it answers is logged here.
 */
async function routed(auth: { handler: (request: Request) => Promise<Response> }, request: Request): Promise<Response> {
  const path = new URL(request.url).pathname;
  let response: Response;
  try { response = await auth.handler(request); } catch (error) {
    logError('auth.handler_error', { path }, error);
    return new Response(null, { status: 500, statusText: 'Internal Server Error' });
  }
  if (response.status === 500) logError('auth.handler_error', { path, status: 500 });
  return response;
}
/** Every answer Better Auth gives through `handler`: never cached, and a refusal carries the standard `Retry-After` too. */
function forwardedAnswer(response: Response): Response {
  response.headers.set('cache-control', 'no-store');
  const retryAfter = response.status === 429 ? response.headers.get('x-retry-after') : null;
  if (retryAfter && /^\d+$/.test(retryAfter)) response.headers.set('retry-after', retryAfter);
  return response;
}
/** A gym-bound session with the portal household it has chosen, if any. Never request input. */
export interface BoundSession extends Session {
  readonly sessionId: string;
  readonly householdId: string | null;
  /**
   * What a gym may call the login when its own records have no name: the login's own name, or its address when the name
   * is blank or the install is `multi` (there `auth_user.name` is install-wide, whatever the first gym to provision the
   * address typed, so it may be another gym's). A gym may know the person by another name still.
   */
  readonly userName: string;
  /** The login's own sign-in address. */
  readonly userEmail: string;
}
/** Internal header naming one HTTP call's account attempt for the account-limit plugin; stripped from callers' requests. */
const accountAttemptHeader = 'x-plaingym-account-attempt';
/** Internal header naming one login-link verify's possible switch for the switch-page plugin; stripped from callers' requests. */
const loginSwitchHeader = 'x-plaingym-login-switch';
/** Body types a browser's form posts; a refused switch from one goes back to the login page instead of a JSON answer. */
const formContentTypes = ['application/x-www-form-urlencoded', 'multipart/form-data'];
/** A signed-in browser's login-link verify: the session's login, and the link the switch page would name. */
interface LoginSwitch { readonly userId: string; readonly email: string; readonly token: string; readonly callbackURL: string | null }
/** One password or login-link call's account, and the reservation the plugin made for it. */
interface AccountAttempt { readonly email: string; readonly path: string; reservation: AccountReservation | null }
/** Better Auth's cookie names start with this: `__Host-better-auth` over HTTPS (production), `better-auth` otherwise. */
export function cookiePrefix(config: Pick<AuthConfig, 'production'>): string {
  return config.production ? '__Host-better-auth' : 'better-auth';
}
export const authEndpoints = [
  'POST /sign-in/email', 'POST /sign-in/magic-link', 'GET /magic-link/verify', 'GET /get-session', 'POST /sign-out',
] as const;

export function createAuthService(options: AuthServiceOptions) {
  const { config } = options;
  if (config.smtpConfigured && !options.sendMagicLink) throw new Error('Configured SMTP requires a magic-link sender');
  const database = options.database ?? systemDatabase, now = options.now ?? Date.now;
  const addressRule = options.rateLimit ?? signInLimits.address, accountRule = options.accountRateLimit ?? signInLimits.account;
  const ceilingRule = options.loginLinkCeiling ?? loginLinkCeiling;
  const pause = options.pause ?? ((milliseconds: number) => setTimeout(milliseconds).then(() => undefined));
  const elapsed = options.elapsed ?? (() => performance.now());
  /** Per gym, its newest real login-link sends' durations and when the latest one failed with the sending service
   * (epoch milliseconds, or null after a success): durations and times only, never an address or an error's text. */
  const recentSends = new Map<string, { durations: number[]; failedAt: number | null }>();
  const recordSend = (gymId: string, duration: number, failedAt: number | null) => {
    const record = recentSends.get(gymId) ?? { durations: [], failedAt: null };
    record.durations = [...record.durations, duration].slice(-5);
    record.failedAt = failedAt;
    recentSends.set(gymId, record);
  };
  /** A refusal with the standard `Retry-After` beside Better Auth's own `X-Retry-After`. */
  const tooManyRequests = (seconds: number) => Response.json({ message: 'Too many requests. Please try again later.' }, { status: 429,
    headers: { 'retry-after': String(seconds), 'x-retry-after': String(seconds), 'cache-control': 'no-store' } });
  return {
    config,
    bind(gym: ResolvedAuthGym) {
      validateUuid(gym.gymId);
      const origin = new URL(gym.origin);
      if (origin.origin !== gym.origin || !['https:', 'http:'].includes(origin.protocol) || (config.production && origin.protocol !== 'https:')) throw new Error('Expected a canonical auth origin');
      if (!isIP(gym.clientIp)) throw new Error('Expected a trusted client IP');
      const smtpConfigured = gym.smtpConfigured ?? config.smtpConfigured;
      const passwordEnabled = gym.smtpConfigured === undefined ? config.passwordEnabled : passwordLogin(config, smtpConfigured);
      const magicLinkEnabled = Boolean(options.sendMagicLink) && (gym.smtpConfigured ?? true);
      const addressStorage = config.tenancy === 'multi' ? gymAddressStorage(database, gym.gymId) : undefined;
      // Each HTTP password or login-link call through this binding, under the random ID `handler` sends in the internal
      // attempt header. Its own entry holds its own reservation, so concurrent calls never release each other's.
      const attempts = new Map<string, AccountAttempt>();
      // Each login-link verify from a signed-in browser, under the random ID `handler` sends in the internal switch header:
      // the session's login and the link, for the switch-page plugin. Its entry ends with its call.
      const switches = new Map<string, LoginSwitch>();
      /**
       * Whether an identity with this address has a staff role or a household login in this gym. Every address runs the
       * same two queries, staff roles and then household logins, and the answer is decided only after both, so a staff,
       * a household and an unlinked address do the same work.
       */
      async function linked(email: string): Promise<boolean> {
        const address = email.toLowerCase();
        return scopedDatabase(database()).forGym(gym.gymId, async (tx) => {
          const [staff] = await tx.select({ userId: staffRoles.userId }).from(staffRoles)
            .innerJoin(authUser, eq(authUser.id, staffRoles.userId)).where(eq(authUser.email, address)).limit(1);
          const [member] = await tx.select({ userId: householdUsers.userId }).from(householdUsers)
            .innerJoin(authUser, eq(authUser.id, householdUsers.userId)).where(eq(authUser.email, address)).limit(1);
          return Boolean(staff) || Boolean(member);
        });
      }
      // Better Auth runs onRequest plugins after its atomic address check, so a reservation is made only for a call the
      // address limit admitted. A request without a known attempt ID (provisioning, sessions, Google) reserves nothing.
      const accountLimit: BetterAuthPlugin = {
        id: 'account-sign-in-limit',
        async onRequest(request) {
          const id = request.headers.get(accountAttemptHeader);
          const attempt = id === null ? undefined : attempts.get(id);
          if (!attempt) return;
          const result = await reserveAccountAttempt(database(), attempt.path, attempt.email, accountRule, now(), config.tenancy === 'multi' ? gym.gymId : undefined);
          attempt.reservation = result.reservation;
          if (result.retryAfter !== null) return { response: tooManyRequests(result.retryAfter) };
        },
      };
      // A browser signed in as another login keeps its session until it confirms; the page leaves the token unused. It runs
      // after the address check too, so showing the page counts against the verify's address limit as a sign-in does.
      const loginSwitch: BetterAuthPlugin = {
        id: 'login-switch-page',
        async onRequest(request) {
          const id = request.headers.get(loginSwitchHeader);
          const entry = id === null ? undefined : switches.get(id);
          if (!entry) return;
          const next = await linkLogin(entry.token);
          if (next && next.id !== entry.userId) return { response: loginSwitchResponse({ current: entry.email, next: next.email, token: entry.token, callbackURL: entry.callbackURL }) };
        },
      };
      // A working link proves the address of a login that was never verified. The app decides what such a login keeps, and
      // verifies it, before Better Auth's verify would delete its password and sessions; that then leaves it alone. It runs
      // last, so never for a call over the limit or one the switch page answers. The notice to the address commits with it.
      const unverifiedLogin: BetterAuthPlugin = {
        id: 'unverified-login',
        async onRequest(request) {
          const url = new URL(request.url);
          if (url.pathname !== '/api/auth/magic-link/verify') return;
          const login = await linkLogin(url.searchParams.get('token') ?? '');
          if (!login || login.verified) return;
          await withJobTransaction((gymId, fn) => scopedDatabase(database()).forGym(gymId, fn), gym.gymId, async (transaction) => {
            const outcome = await settleUnverifiedLogin(transaction.tx, { gymId: gym.gymId, userId: login.id, clock: { now: () => new Date(now()) } });
            if (outcome !== 'unchanged') await options.passwordNotices?.(transaction, { userId: login.id, outcome });
          });
        },
      };
      /**
       * A password sign-in checks the password and makes its session a moment later, so a removal, reset or change can commit
       * in between and miss that session. Each of them writes the password before it ends sessions, and this read, made once
       * the session exists, takes a share lock on the password, so it waits for one still under way: either that ends the
       * session, or this finds another password than the one checked, or none. Such a sign-in is refused as one with a wrong
       * password, and its session ends.
       */
      async function withStandingPassword(response: Response, checked: string | null): Promise<Response> {
        const { token } = await response.clone().json() as { token?: unknown };
        if (typeof token !== 'string') return response;
        const [standing] = await database().select({ password: authAccount.password }).from(authSession)
          .innerJoin(authAccount, and(eq(authAccount.userId, authSession.userId), eq(authAccount.providerId, 'credential')))
          .where(eq(authSession.token, token)).limit(1).for('share', { of: authAccount });
        if (standing && checked !== null && standing.password === checked) return response;
        await database().delete(authSession).where(eq(authSession.token, token));
        return Response.json(wrongPassword, { status: 401 });
      }
      /**
       * Refuses a session or account that a sign-in under way added to a login erased since it was looked up
       * (`erased-login-cleanup.ts`). The erasure locks the login and an insert that names it waits for that lock, so either the
       * erasure removes the new row or this read, made right after the insert, finds the erased address. A password sign-in
       * is refused as one with a wrong password; any other goes back to the login page.
       */
      async function refuseErasedLogin(userId: string, context: { path?: string | undefined; redirect(url: string): Error } | null, remove: () => Promise<unknown>) {
        const [user] = await database().select({ email: authUser.email }).from(authUser).where(eq(authUser.id, userId));
        if (user && !isErasedAddress(user.email)) return;
        await remove();
        throw !context || context.path === '/sign-in/email' ? new APIError('UNAUTHORIZED', wrongPassword)
          : context.redirect(new URL('/login?error=failed_to_create_session', origin).href);
      }
      // One instance serves every call but Google's, which builds its own with the gym's current provider.
      const build = (google: { clientId: string; clientSecret: string } | null) => betterAuth({
        secret: config.secret, baseURL: origin.origin, basePath: '/api/auth', trustedOrigins: [origin.origin],
        logger: authLibraryLogger,
        // An error other than an API error rejects out of `handler` to `routed`, which logs it without its message.
        // Otherwise the router behind Better Auth writes it raw to the console (`# SERVER_ERROR:`), and a query
        // error's message carries its bound parameters, such as the address a sign-in looked up.
        onAPIError: { throw: true },
        database: drizzleAdapter(database(), { provider: 'pg', schema: {
          user: authUser, session: authSession, account: authAccount, verification: authVerification, rateLimit: authRateLimit,
        }, transaction: true }),
        // Its cleanup deletes every expired row on each lookup, portal invitations included, before their sweep can remove the
        // identities they provisioned. Expired tokens are still refused; `createPortalInvitationStore().sweepExpired` deletes them.
        verification: { disableCleanup: true },
        emailAndPassword: { enabled: passwordEnabled, disableSignUp: true, minPasswordLength: 12, maxPasswordLength: 128, password: signInPasswords },
        session: { additionalFields: { gymId: { type: 'string', required: true, input: false }, householdId: { type: 'string', required: false, input: false } }, cookieCache: { enabled: false } },
        // A Google login joins an existing identity only when both addresses are verified: no provider is trusted to skip
        // the check on its side, and an unverified local address (a password login set up without email) never links.
        // State stays in the database, where the Google extension checks the gym it was issued for.
        account: { accountLinking: { enabled: true, trustedProviders: [], requireLocalEmailVerified: true }, storeStateStrategy: 'database',
          encryptOAuthTokens: false, updateAccountOnSignIn: false },
        // Public signup is disabled: Google signs in identities the gym provisioned, and never with a bare ID token.
        ...(google ? { socialProviders: { google: { clientId: google.clientId, clientSecret: google.clientSecret,
          disableSignUp: true, disableIdTokenSignIn: true, prompt: 'select_account' as const } } } : {}),
        advanced: {
          // PostgreSQL/Drizzle supplies UUIDv7 record defaults. Declaring UUID
          // storage also keeps Better Auth's deterministic reservation IDs valid.
          database: { generateId: 'uuid' },
          // Over HTTPS every cookie is `__Host-better-auth.<name>`: host-only, `Secure` and `Path=/`, so no other host under
          // the same parent domain can set one. `useSecureCookies` stays off so Better Auth doesn't add `__Secure-` too.
          useSecureCookies: false, cookiePrefix: cookiePrefix(config),
          crossSubDomainCookies: { enabled: false },
          defaultCookieAttributes: { httpOnly: true, secure: config.production, sameSite: 'lax', path: '/' },
          ipAddress: { ipAddressHeaders: ['x-plaingym-client-ip'] },
        },
        databaseHooks: {
          user: { create: { before: async (user) => ({ data: { ...user, email: user.email.toLowerCase() } }) }, update: { before: async (user) => ({ data: { ...user, ...(user.email ? { email: user.email.toLowerCase() } : {}) } }) } },
          session: { create: { before: async (session) => ({ data: { ...session, gymId: gym.gymId } }),
            after: (session, context) => refuseErasedLogin(session.userId, context, () => database().delete(authSession).where(eq(authSession.id, session.id))) } },
          account: { create: { before: async (account) => ({ data: withoutOAuthTokens(account, true) }),
            after: (account, context) => refuseErasedLogin(account.userId, context, () => database().delete(authAccount).where(eq(authAccount.id, account.id))) },
            update: { before: async (account) => ({ data: withoutOAuthTokens(account, false) }) } },
        },
        rateLimit: { enabled: true, storage: 'database', window: 60, max: 100,
          ...(addressStorage ? { customStorage: addressStorage } : {}),
          customRules: { '/sign-in/email': addressRule, '/sign-in/magic-link': addressRule, '/magic-link/verify': addressRule, '/sign-in/social': addressRule } },
        plugins: [magicLink({
          expiresIn: options.magicLinkTtl ?? 300, storeToken: { type: 'custom-hasher', hash: async (token: string) => linkTokenHash(token) }, disableSignUp: true,
          generateToken: () => `${gym.gymId}.${randomBytes(32).toString('base64url')}`,
          sendMagicLink: async ({ email, url }, ctx) => {
            assertNoTransaction('auth.sendMagicLink');
            if (!options.sendMagicLink) throw new Error('Magic-link delivery is not configured');
            // Only the public sign-in request counts toward the gym's ceiling, and only for an address the gym hasn't linked;
            // the links the app sends itself (`sendLoginLink`) carry no attempt ID. Over the ceiling nothing is sent, and
            // the request imitates the gym's recent real sends: it waits about their median time and answers 503 while the
            // latest one failed with the sending service, so its answer matches a linked address's. Every public request
            // runs the linked check and the same two ceiling statements, a linked address's never changing the count.
            const attemptId = (ctx?.request?.headers ?? ctx?.headers)?.get(accountAttemptHeader);
            const publicRequest = attemptId != null && attempts.get(attemptId)?.path === '/sign-in/magic-link';
            let ceiling: AccountReservation | null = null;
            if (publicRequest) {
              const isLinked = await linked(email);
              const result = await reserveLoginLinkCeiling(database(), gym.gymId, ceilingRule, now(), isLinked);
              ceiling = result.reservation;
              if (!isLinked && result.retryAfter !== null) {
                const at = now();
                if (at >= (ceilingLogged.get(gym.gymId) ?? 0)) {
                  ceilingLogged.set(gym.gymId, at + result.retryAfter * 1000);
                  logWarn('auth.login_link_ceiling', { gymId: gym.gymId, limit: ceilingRule.max });
                }
                const record = recentSends.get(gym.gymId);
                if (!record) return;
                const sorted = [...record.durations].sort((a, b) => a - b);
                const wait = Math.min(loginLinkAnswerWaitMs, sorted[Math.floor(sorted.length / 2)] ?? 0);
                const failing = record.failedAt !== null && now() - record.failedAt < loginLinkFailureMemoryMs;
                await pause(wait);
                if (failing) throw new APIError('SERVICE_UNAVAILABLE', { code: emailUnavailableCode, message: 'Email unavailable' });
                return;
              }
            }
            const started = elapsed();
            try {
              await options.sendMagicLink({ email: email.toLowerCase(), url, gymId: gym.gymId });
              recordSend(gym.gymId, elapsed() - started, null);
            } catch (error) {
              const duration = elapsed() - started;
              const failure = emailServiceFailure(error);
              // Only a send the gym's sending service failed before the message (no connection, no secure connection, a
              // refused login or sender; it provably sent nothing) gives its ceiling slot back, and only to the window it
              // came from. A refused recipient or message still opened a session the server refused; a refusal at
              // `DATA` can be about one message; a temporary (4xx) refusal can be the provider throttling the gym, so
              // more sends would prolong it; and a send whose outcome is unknown may have gone out. All of these keep it.
              // A failed connection gives it back only as the gym's first service failure: one while the gym's latest
              // service failure is still remembered can be a provider throttling by dropping or resetting connections. The
              // failure is recorded before the release is awaited, so concurrent failed connections see the first one.
              const refusal = failure === null ? null : refusalFacts(error);
              const previous = recentSends.get(gym.gymId)?.failedAt ?? null;
              const throttled = failure === 'connection' && previous !== null && now() - previous < loginLinkFailureMemoryMs;
              const release = refusal !== null && !refusal.atData && !refusal.temporary && !throttled;
              // The gym's sending service failed, whoever asked: Better Auth sends for every address, so this answer says
              // nothing about whether the address has an account, and a send the ceiling dropped above imitates it while
              // it is the gym's latest. The original error stays the (unsent) cause. A recipient or message refusal
              // proves the service worked, so it ends the remembered failure as a success does. Its duration isn't
              // recorded, so fast refusals can't shorten the dropped wait.
              if (failure === null) {
                const record = recentSends.get(gym.gymId);
                if (record && emailRecipientRefusal(error)) record.failedAt = null;
                throw error;
              }
              recordSend(gym.gymId, duration, now());
              if (ceiling && release) await releaseAccountAttempt(database(), ceiling).catch(() => undefined);
              // Better Auth logs an APIError by its message alone; name the class (never the reply or the address) here.
              logWarn('auth.magic_link_email_unavailable', { gymId: gym.gymId, failure });
              throw new APIError('SERVICE_UNAVAILABLE', { code: emailUnavailableCode, message: 'Email unavailable', cause: error });
            }
          },
        }), accountLimit, loginSwitch, unverifiedLogin, ...(google ? options.google?.plugins?.(gym) ?? [] : [])],
      });
      const auth = build(null);
      function headers(request: Request) {
        const result = new Headers(request.headers);
        // Callers never supply the client address, an attempt ID or a switch ID: each is set here or by `handler`.
        for (const key of [...result.keys()]) if (/^(?:forwarded$|x-forwarded-|x-real-ip$|cf-connecting-ip$|x-plaingym-client-ip$|x-plaingym-account-attempt$|x-plaingym-login-switch$|host$)/i.test(key)) result.delete(key);
        result.set('x-plaingym-client-ip', gym.clientIp);
        return result;
      }
      async function readSession(request: Request) {
        assertNoTransaction('auth.getSession');
        return auth.api.getSession({ headers: headers(request), query: { disableCookieCache: true, disableRefresh: true } });
      }
      /** A link token's row while it is unexpired, so the link still works; it only reads, outside any transaction. */
      async function linkRow(token: string): Promise<{ value: string } | null> {
        const [row] = await database().select({ value: authVerification.value, expiresAt: authVerification.expiresAt }).from(authVerification)
          .where(eq(authVerification.identifier, 'magic-link:' + linkTokenHash(token))).limit(1);
        // Better Auth compares expiry with the system clock too.
        return row && row.expiresAt.getTime() > Date.now() ? row : null;
      }
      /**
       * The login a link's token would sign in as, while its row is unexpired: the login with the row's address, if any.
       * It only reads, so the token stays usable once, by whichever request completes it first.
       */
      async function linkLogin(token: string): Promise<{ id: string; email: string; verified: boolean } | null> {
        const row = await linkRow(token);
        if (!row) return null;
        let email: unknown;
        try { email = (JSON.parse(row.value) as { email?: unknown } | null)?.email; } catch { return null; }
        if (typeof email !== 'string') return null;
        const [user] = await database().select({ id: authUser.id, email: authUser.email, verified: authUser.emailVerified }).from(authUser)
          .where(eq(authUser.email, email.toLowerCase())).limit(1);
        return user ?? null;
      }
      /** The verify call Better Auth runs for a login link: its token, and callbacks rebuilt from the resolved gym. */
      function verifyUrl(token: string, claim: string | null): URL {
        const result = new URL('/api/auth/magic-link/verify', origin);
        result.searchParams.set('token', token);
        for (const name of ['callbackURL', 'newUserCallbackURL', 'errorCallbackURL']) result.searchParams.set(name, name === 'errorCallbackURL' ? new URL('/login', origin).href : claim ?? new URL('/admin', origin).href);
        return result;
      }
      /**
       * Completes a login link from the confirmation page's form, as the token's own login; never one the form names.
       * A refused form post goes back to the login page with `switch_refused` (the link stays usable), and one over the verify's
       * address limit with `rate_limited` and its `Retry-After`; a form post whose verify answers any other error goes back
       * with `switch_refused` while the link's token still works, and with `failed_to_create_session` once the verify spent
       * it. Any other body is answered in JSON, or with the verify's own answer.
       */
      async function switchLogin(request: Request): Promise<Response> {
        if (!magicLinkEnabled) return new Response(null, { status: 404 });
        const contentType = (request.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
        const isForm = formContentTypes.includes(contentType);
        const toLogin = (code: string, extra: Record<string, string> = {}) => new Response(null, { status: 303,
          headers: { location: new URL(`/login?error=${code}`, origin).href, 'cache-control': 'no-store', ...extra } });
        const refuse = (error: string, status: 400 | 403) => isForm ? toLogin('switch_refused') : Response.json({ error }, { status });
        const session = await readSession(request);
        if (session && session.session.gymId !== gym.gymId) return refuse('session_gym_mismatch', 403);
        if (request.headers.get('origin') !== origin.origin || request.headers.get('sec-fetch-site') === 'cross-site') return refuse('invalid_origin', 403);
        let form: FormData;
        try { form = await request.formData(); } catch { return refuse('invalid_request', 400); }
        const token = form.get('token'), callback = form.get('callbackURL');
        if (typeof token !== 'string') return refuse('invalid_request', 400);
        if (!token.startsWith(`${gym.gymId}.`)) return refuse('invalid_token_gym', 403);
        const forwarded = headers(request);
        forwarded.delete('content-type'); forwarded.delete('content-length');
        const answer = forwardedAnswer(await routed(auth, new Request(verifyUrl(token, portalClaimCallback(typeof callback === 'string' ? callback : null, origin)), { method: 'GET', headers: forwarded })));
        // The page's own form always gets a page: for the verify's address limit, with when to retry (the verify spent
        // nothing). For any other error the page follows the token, not the status: the verify spends it before it looks
        // up the login and creates the session, so an error can come before the spend or after it. While the token's row
        // still works, `switch_refused` (the link can be opened again); once it's gone or the read fails,
        // `failed_to_create_session`.
        if (!isForm) return answer;
        if (answer.status === 429) {
          const retryAfter = answer.headers.get('retry-after');
          return toLogin('rate_limited', retryAfter ? { 'retry-after': retryAfter } : {});
        }
        if (answer.status >= 400) return toLogin(await linkRow(token).then((row) => row !== null, () => false) ? 'switch_refused' : 'failed_to_create_session');
        return answer;
      }
      const adapter: Auth = {
        async getSession(request): Promise<Session | null> {
          const session = await readSession(request);
          return session?.session.gymId === gym.gymId ? { userId: session.user.id } : null;
        },
      };
      return {
        ...adapter,
        /** Internal provisioning entry point; delivery always follows the owner commit.
         * A portal claim code makes the link return to the claim page, which completes the claim for the signed-in user. */
        async sendLoginLink(email: string, claimCode?: string): Promise<void> {
          assertNoTransaction('auth.sendLoginLink');
          if (!options.sendMagicLink) throw new Error('Magic-link delivery is not configured');
          if (claimCode !== undefined && !validClaimCode(claimCode)) throw new Error('Invalid portal claim code');
          const callbackURL = claimCode === undefined ? new URL('/login', origin).href : new URL(portalClaimCallbackPath + '?claim=' + claimCode, origin).href;
          try {
            await auth.api.signInMagicLink({
              headers: { origin: origin.origin, 'x-plaingym-client-ip': gym.clientIp },
              body: { email: email.trim().toLowerCase(), callbackURL },
            });
          } catch (error) {
            // Callers here handle the delivery error itself, as before the sign-in page's answer existed.
            throw error instanceof APIError && error.body?.code === emailUnavailableCode && error.cause !== undefined ? error.cause : error;
          }
        },
        async checkedSession(request: Request): Promise<BoundSession | null> {
          const session = await readSession(request);
          if (session && session.session.gymId !== gym.gymId) throw new Error('session_gym_mismatch');
          if (!session) return null;
          const householdId = (session.session as { householdId?: unknown }).householdId;
          return { userId: session.user.id, sessionId: session.session.id, householdId: typeof householdId === 'string' ? householdId : null,
            userName: (config.tenancy === 'multi' ? '' : session.user.name.trim()) || session.user.email, userEmail: session.user.email };
        },
        async handler(request: Request): Promise<Response> {
          assertNoTransaction('auth.handler');
          const url = new URL(request.url);
          // A TLS proxy may forward over HTTP, so match the host only; the resolved gym supplies the origin below.
          if (url.host !== origin.host || !url.pathname.startsWith('/api/auth/')) return new Response(null, { status: 404 });
          const path = url.pathname.slice('/api/auth'.length);
          const key = `${request.method} ${path}`;
          // Not an allowlisted endpoint: it completes a login link through `/magic-link/verify`, and its limits, below.
          if (key === `POST ${loginSwitchPath}`) return switchLogin(request);
          const googleEndpoint = Boolean(options.google && (key === 'POST /sign-in/social' || key === 'GET /callback/google'));
          if (!authEndpoints.some((endpoint) => endpoint === key) && !googleEndpoint) return new Response(null, { status: 404 });
          // The gym's Google client as it is now: none means the Google endpoints don't exist for this gym.
          const google = googleEndpoint ? await options.google!.credentials(gym.gymId) : null;
          if (googleEndpoint && !google) return new Response(null, { status: 404 });
          if (path === '/sign-in/email' && !passwordEnabled) return new Response(null, { status: 404 });
          if ((path === '/sign-in/magic-link' || path === '/magic-link/verify') && !magicLinkEnabled) return new Response(null, { status: 404 });
          const session = await readSession(request);
          if (session && session.session.gymId !== gym.gymId) return Response.json({ error: 'session_gym_mismatch' }, { status: 403 });
          if (request.method === 'POST') {
            if (request.headers.get('origin') !== origin.origin || request.headers.get('sec-fetch-site') === 'cross-site') return Response.json({ error: 'invalid_origin' }, { status: 403 });
          }
          if (googleEndpoint && !await options.google!.beforeRequest(request, gym)) return new Response(null, { status: 403 });
          // Reconstruct callbacks and origin from the resolved gym. Never propagate caller-supplied redirects.
          let safeUrl = new URL('/api/auth' + path, origin);
          let loginSwitchEntry: LoginSwitch | undefined;
          if (path === '/magic-link/verify') {
            const token = url.searchParams.get('token');
            if (!token?.startsWith(`${gym.gymId}.`)) return Response.json({ error: 'invalid_token_gym' }, { status: 403 });
            // A portal claim callback is the only other allowed destination, rebuilt from its validated code.
            const claim = portalClaimCallback(url.searchParams.get('callbackURL'), origin);
            // A signed-in browser's verify may answer the switch page instead: the switch-page plugin decides, after the
            // address check, from this call's own entry.
            if (session) loginSwitchEntry = { userId: session.user.id, email: session.user.email, token, callbackURL: claim };
            safeUrl = verifyUrl(token, claim);
          }
          let body: string | undefined;
          let accountEmail: string | undefined;
          if (request.method === 'POST') {
            let input: unknown;
            try { input = await request.json(); } catch { return Response.json({ error: 'invalid_request' }, { status: 400 }); }
            if (typeof input !== 'object' || input === null) return new Response(null, { status: 400 });
            const fields = input as Record<string, unknown>;
            if (accountLimitedPaths.includes(path) && typeof fields.email === 'string') accountEmail = fields.email;
            body = JSON.stringify({ ...fields, ...(typeof fields.email === 'string' ? { email: fields.email.toLowerCase() } : {}),
              callbackURL: new URL('/admin', origin).href, newUserCallbackURL: new URL('/admin', origin).href, errorCallbackURL: new URL('/login', origin).href });
          }
          if (googleEndpoint) {
            // The extension owns provider state and callback parameters after validating the gym binding.
            safeUrl.search = url.search;
          }
          // This call's own entries for the account-limit and switch-page plugins, each found by a fresh ID only this call knows.
          const forwarded = headers(request);
          const attempt: AccountAttempt | undefined = accountEmail === undefined ? undefined : { email: accountEmail, path, reservation: null };
          const attemptId = attempt ? randomUUID() : undefined;
          if (attempt && attemptId) { attempts.set(attemptId, attempt); forwarded.set(accountAttemptHeader, attemptId); }
          const switchId = loginSwitchEntry ? randomUUID() : undefined;
          if (loginSwitchEntry && switchId) { switches.set(switchId, loginSwitchEntry); forwarded.set(loginSwitchHeader, switchId); }
          let response: Response;
          const checked: { hash: string | null } = { hash: null };
          try {
            const call = () => routed(google ? build(google) : auth, new Request(safeUrl, { method: request.method, headers: forwarded, ...(body ? { body } : {}) }));
            response = await (path === '/sign-in/email' ? passwordSignIn.run(checked, call) : call());
          } finally { if (attemptId) attempts.delete(attemptId); if (switchId) switches.delete(switchId); }
          if (path === '/sign-in/email' && response.status === 200) response = await withStandingPassword(response, checked.hash);
          // Best effort: the session already exists, so a failed release only leaves this success counted like a failure.
          if (path === '/sign-in/email' && response.status === 200 && attempt?.reservation) await releaseAccountAttempt(database(), attempt.reservation).catch(() => undefined);
          forwardedAnswer(response);
          if (response.headers.get('content-type')?.includes('application/json') && response.ok) {
            const value: unknown = await response.json();
            if (value && typeof value === 'object') {
              const output = value as Record<string, unknown>;
              delete output.token;
              if (output.session && typeof output.session === 'object') delete (output.session as Record<string, unknown>).token;
            }
            return Response.json(value, { status: response.status, headers: response.headers });
          }
          return response;
        },
      };
    },
  };
}
export type AuthService = ReturnType<typeof createAuthService>;
