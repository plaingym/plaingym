// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { OpenAPIHono } from '@hono/zod-openapi';
import { AppError } from '@plaingym/shared';
import { demoContracts, portalSignedLinkContracts, ranksContracts, setupContracts, timerContracts, timerScreenContracts } from '@plaingym/shared/contracts';
import type { Context, MiddlewareHandler } from 'hono';
import { clock as systemClock, type Clock } from './clock.js';
import type { GymContext, RequestContext, RequestEnvironment } from './context.js';
import { languageOptions } from './language.js';
import { inAuthLanguage, isAuthPath } from '../infra/auth/middleware.js';
import { createServerRegistry, type PermissionMiddleware, type ServerContributions } from './registry.js';
import { errorHandler, normalizeError, respondError } from './errors.js';
import { csrf, type CanonicalOrigin } from './csrf.js';
import { clientIp, contractRequest, rateLimit, type RateLimitOptions } from './rate-limit.js';
import { requestBodyLimit, type BodyLimits } from './body-limit.js';
import { mountHealthz } from './healthz.js';
import { mountSourceLink, sourceUrl } from './source-link.js';
import { mountOpenApi } from './openapi.js';
import { staticAssets } from './static.js';
import { contentSecurityPolicy, imageOrigins, issuedNonce, reportingEndpoints, type ContentSecurityOptions } from './csp.js';
import { mountCspReports } from './csp-report.js';
import { normalizeHostname, tenancyMode, type TenancyMode } from './tenancy.js';
import { requireSetupToken } from '../areas/setup/setup.token.js';
import { inWizardLanguage, inWizardRefusal, wizardLanguageHeader, type WizardRefusal } from '../areas/setup/setup.language.js';
import { timerListLimit } from '../areas/timers/routes.js';
import { timerScreenHeaders, timerStateLimit } from '../areas/timers/screen.routes.js';

export interface AppOptions {
  readonly resolveGym: MiddlewareHandler<RequestEnvironment>;
  /** Tenant policy after flood protection, before sessions and tenant routes. */
  readonly demoGuard?: MiddlewareHandler<RequestEnvironment>;
  readonly session: MiddlewareHandler<RequestEnvironment>;
  /**
   * The request's language (`createLanguageMiddleware`), after the session, whose signed-in person it reads. When set,
   * the auth paths the session answers itself (`isAuthPath`) get theirs before the session, under this middleware's
   * options, for an anonymous visitor (the switcher's choice, else the gym's) and keeping no cookie of a `?lang=`; a
   * login link opened by a signed-in browser then follows that person's own (`infra/auth/middleware.ts`).
   */
  readonly language?: MiddlewareHandler<RequestEnvironment>;
  readonly authorize: PermissionMiddleware;
  readonly contributions?: ServerContributions;
  readonly clock?: Clock;
  readonly origin?: CanonicalOrigin;
  readonly rateLimit?: RateLimitOptions;
  readonly bodyLimits?: BodyLimits;
  readonly sourceUrl?: string;
  readonly publicDirectory?: string;
  /** Install-local gate, before any tenant database access. */
  readonly restoreGate?: MiddlewareHandler<RequestEnvironment>;
  /**
   * The operator API of a multi-gym install: answers `/api/operator/` itself and passes every other request on, after
   * the restore gate and before static assets, the flood limit, gym resolution and sessions.
   */
  readonly operatorApi?: MiddlewareHandler<RequestEnvironment>;
  /**
   * In a multi-gym install: serves a hostname's check token (`areas/operator`, `createHostnameCheck`), where
   * `operatorApi` mounts, so before gym resolution: the hostname it answers for doesn't resolve yet.
   */
  readonly hostnameCheck?: MiddlewareHandler<RequestEnvironment>;
  /**
   * In a multi-gym install: a suspended gym's notice for page navigations (`areas/operator`, `createSuspendedNotice`),
   * after the restore gate and before static assets, which would otherwise answer the admin and portal pages.
   */
  readonly suspendedNotice?: MiddlewareHandler<RequestEnvironment>;
  /** First-boot requests have no resolved gym from which to derive an origin. */
  readonly installOrigin?: string;
  readonly setupToken?: string;
  readonly skipSetup?: boolean;
  readonly contentSecurity?: ContentSecurityOptions;
  /** The install's tenancy mode, for routes that need it before tenant resolution. Defaults to `TENANCY`. */
  readonly tenancy?: TenancyMode;
  /** A live hostname-to-gym map its owner refreshes in place, outside report requests: CSP reports only read it. */
  readonly cspReportHostnames?: ReadonlyMap<string, string>;
  /**
   * For production only: send HSTS on responses for the canonical host when its origin is `https:` (a resolved
   * gym's default hostname in multi mode, else the static `origin` or `installOrigin`). Development leaves it off, so a browser never pins
   * a local hostname to HTTPS.
   */
  readonly strictTransportSecurity?: boolean;
}
/** One year, for this hostname only: a gym's hostname is often a subdomain of a domain used for other services. */
const strictTransportSecurity = 'max-age=31536000';

export function createApp(options: AppOptions): OpenAPIHono<RequestEnvironment> {
  const firstBootContracts = Object.values(setupContracts).filter((contract) => contract.gate === 'uninitialized_install');
  const firstBootRequest = firstBootContracts.map(contractRequest);
  // Before an owner exists, core's refusal of an invalid setup body reads in the wizard's language (`X-Setup-Language`);
  // which requests are refused, and how, stays the same.
  const invalidRequest = <E>(context: Context<RequestEnvironment>, error: E): E | AppError => {
    const refusal = normalizeError(error);
    return refusal.code === 'invalid_request' && !(error instanceof AppError) && firstBootRequest.some((matches) => matches(context))
      ? inWizardRefusal(context.req.header(wizardLanguageHeader), refusal, 'invalidRequest') : error;
  };
  const app = new OpenAPIHono<RequestEnvironment>({
    defaultHook: (result, context) => {
      if (!result.success) return respondError(context, invalidRequest(context, result.error));
    },
  });
  const images = imageOrigins(options.contentSecurity?.imageOrigins);
  const mode = options.tenancy ?? tenancyMode();
  const httpsHost = (origin: string | undefined) => {
    const url = origin === undefined ? undefined : new URL(origin);
    return url?.protocol === 'https:' ? normalizeHostname(url.host) ?? undefined : undefined;
  };
  const installHost = options.strictTransportSecurity
    ? httpsHost(typeof options.origin === 'string' ? options.origin : options.installOrigin) : undefined;
  app.use('*', async (context, next) => {
    // A caller cannot choose a log-correlation ID or inject response headers with it.
    const requestId = randomUUID();
    // Gym is populated only by resolveGym; install endpoints never read it.
    // Resolved once at the proxy boundary, so every limiter buckets the actual client.
    context.set('context', { requestId, principal: { kind: 'anonymous' }, clock: options.clock ?? systemClock } as RequestContext);
    context.set('context', { ...context.get('context'), clientIp: clientIp(context, options.rateLimit) });
    context.header('X-Request-ID', requestId);
    await next();
    // No page of the app may be framed (clickjacking defense), except by the app's own pages where a route's own policy
    // says so (the demo outbox preview); a route's own CSP is kept as it is.
    const own = context.res.headers.get('Content-Security-Policy');
    context.res.headers.set('X-Frame-Options', own && /(?:^|;)\s*frame-ancestors 'self'\s*(?:;|$)/.test(own) ? 'SAMEORIGIN' : 'DENY');
    // Every response is read as the type it declares: API JSON, errors and stored images are never sniffed into a page,
    // a script or a stylesheet.
    context.res.headers.set('X-Content-Type-Options', 'nosniff');
    if (options.strictTransportSecurity) {
      const gym = context.get('context').gym;
      const pinned = mode === 'multi' && gym ? gym.defaultHostname : installHost;
      if (pinned && pinned === normalizeHostname(context.req.header('host') ?? new URL(context.req.url).host))
        context.res.headers.set('Strict-Transport-Security', strictTransportSecurity);
    }
    // Enforced, and reported to /csp-report. Routes that set their own (public pages, signed links, downloads) keep theirs.
    if (!context.res.headers.has('Content-Security-Policy')) {
      context.res.headers.set('Content-Security-Policy', contentSecurityPolicy({ nonce: issuedNonce(context), imageOrigins: images }));
      context.res.headers.set('Reporting-Endpoints', reportingEndpoints);
    }
  });
  // Before an owner exists, the refusals core raises ahead of setup's handler read in the language the wizard sends
  // (`X-Setup-Language`), as the handler's own do: a refusal `check` raises itself, before passing the request on, is
  // translated; which requests are refused, with what status, code, details and headers, stays the same.
  const inWizardRefusals = (check: MiddlewareHandler<RequestEnvironment>,
    message: WizardRefusal | ((refusal: AppError) => WizardRefusal)): MiddlewareHandler<RequestEnvironment> =>
    async (context, next) => {
      let passed = false;
      try { await check(context, async () => { passed = true; await next(); }); }
      catch (error) {
        if (passed || !(error instanceof AppError)) throw error;
        throw inWizardRefusal(context.req.header(wizardLanguageHeader), error, typeof message === 'function' ? message(error) : message);
      }
    };
  const bodyLimit = requestBodyLimit(options.bodyLimits);
  const wizardBodyLimit = inWizardRefusals(bodyLimit,
    (refusal) => refusal.message === 'Content-Length required' ? 'lengthRequired' : 'requestTooLarge');
  app.use('*', (context, next) => (firstBootRequest.some((matches) => matches(context)) ? wizardBodyLimit : bodyLimit)(context, next));
  // A body that isn't JSON is refused by the validator's own error, which reaches the error handler.
  app.onError((error, context) => errorHandler(invalidRequest(context, error), context));
  app.notFound((context) => respondError(context, new AppError('not_found', 'Not found.')));
  // These explicitly public install endpoints do not have a gym principal yet.
  const installAuthorize: PermissionMiddleware = (permission) => async (_context, next) => {
    if (permission.kind !== 'public') throw new Error('Install endpoints must be public');
    await next();
  };
  mountHealthz(app, installAuthorize);
  mountSourceLink(app, sourceUrl(options.sourceUrl), installAuthorize);
  mountCspReports(app, installAuthorize, { limits: options.rateLimit, tenancy: mode, hostnames: options.cspReportHostnames });
  const contributions = { ...options.contributions, routes: (options.contributions?.routes ?? []).filter((entry) =>
    !options.skipSetup || !Object.values(setupContracts).some((contract) => entry.id === `${contract.method.toUpperCase()} ${contract.path}`)) };
  const firstBootIds = new Set(firstBootContracts.map((contract) => `${contract.method.toUpperCase()} ${contract.path}`));
  const catalogId = `${ranksContracts.catalog.method.toUpperCase()} ${ranksContracts.catalog.path}`;
  const installRoutes = (contributions.routes ?? []).filter((entry) => firstBootIds.has(entry.id) || entry.id === catalogId);
  const installCsrf = csrf(options.installOrigin ?? (typeof options.origin === 'string' ? options.origin : undefined));
  const installLimiter = rateLimit(options.rateLimit);
  const setupToken = requireSetupToken(options.setupToken ?? process.env.SETUP_TOKEN);
  const authorizeInstall: PermissionMiddleware = (permission) => async (context, next) => {
    await installCsrf(context, async () => {
      await installLimiter(context, async () => { await installAuthorize(permission)(context, next); });
    });
  };
  // Setup handlers enforce their own first-boot guard. Only the restore coordinator
  // and its status reader run outside the activity lease that restore must drain.
  const restoreIds = new Set([setupContracts.restore, setupContracts.restoreStatus]
    .map((contract) => `${contract.method.toUpperCase()} ${contract.path}`));
  const wizardCsrf = inWizardRefusals(installCsrf, 'originNotAllowed');
  const wizardLimiter = inWizardRefusals(installLimiter, 'tooManyRequests');
  // The install limiter runs outside the setup-token check, so a request with a wrong token counts toward the budget.
  for (const entry of installRoutes.filter((entry) => firstBootIds.has(entry.id))) {
    entry.mount(app, (permission) => async (context, next) => {
      const guarded = () => wizardCsrf(context, async () => {
        await wizardLimiter(context, async () => {
          if (entry.id === 'GET /api/setup') await installAuthorize(permission)(context, next);
          else await setupToken(context, async () => { await installAuthorize(permission)(context, next); });
        });
      });
      // The restore hold's refusal reads the current language, so it runs in the wizard's too.
      return inWizardLanguage(context.req.header(wizardLanguageHeader), async () => {
        if (options.restoreGate && !restoreIds.has(entry.id)) {
          return options.restoreGate(context, async () => { await guarded(); });
        }
        return guarded();
      });
    });
  }
  if (options.restoreGate) app.use('*', options.restoreGate);
  if (options.operatorApi) app.use('*', options.operatorApi);
  if (options.hostnameCheck) app.use('*', options.hostnameCheck);
  if (options.suspendedNotice) app.use('*', options.suspendedNotice);
  const demoInstallIds = new Set([demoContracts.create, demoContracts.progress, demoContracts.entry].map((contract) => `${contract.method.toUpperCase()} ${contract.path}`));
  const demoInstallRoutes = (contributions.routes ?? []).filter((entry) => demoInstallIds.has(entry.id));
  // Demo creation checks its own configured entry/showcase origin; the install origin alone is too narrow.
  for (const entry of demoInstallRoutes) entry.mount(app, permission => async (context, next) => {
    await installLimiter(context, async () => { await installAuthorize(permission)(context, next); });
  });
  for (const entry of installRoutes.filter((entry) => entry.id === catalogId)) entry.mount(app, authorizeInstall);
  app.use('*', staticAssets(options.publicDirectory));
  // Flood protection runs before the session middleware, which answers auth requests itself. A single-gym install
  // serves its one gym for any hostname, so the limit runs before gym resolution under one install-wide key per
  // client (the same budget, and one no Host header can dodge): a refused request costs no database work. A
  // multi-gym install budgets each gym separately, so its limit runs after resolution.
  // RFC 8058 providers share source addresses, so the one-click unsubscribe POST skips this budget: it has its own
  // budget for valid tokens and, near this one, for tokens that don't resolve (public/links/links.routes.ts).
  // Round timers are read every second from behind a gym's one address: each timer screen reads its state, and each
  // open Settings → Timers screen the staff timer list. Those two reads skip it too and each has a budget of its own.
  // A state read is counted by its route (areas/timers/screen.routes.ts) and, on a single-gym install, here as well,
  // so a read over that budget is refused before gym resolution. The list's budget is counted only here, ahead of the
  // session and permission checks, so refused anonymous reads are bounded too: before gym resolution on a single-gym
  // install, per gym after it on a multi-gym one.
  const ownBudgets = [portalSignedLinkContracts.oneClickUnsubscribe, timerScreenContracts.state, timerContracts.list]
    .map(contractRequest);
  const floodLimit = rateLimit({ ...options.rateLimit, skip: (context) => ownBudgets.some((matches) => matches(context)) });
  const stateRead = contractRequest(timerScreenContracts.state), stateBudget = rateLimit({ limit: timerStateLimit });
  const stateLimit: MiddlewareHandler<RequestEnvironment> = async (context, next) => {
    if (!stateRead(context)) return next();
    // A refusal here answers with the same headers as every other timer screen answer.
    await timerScreenHeaders(context, async () => { await stateBudget(context, next); });
  };
  const listRead = contractRequest(timerContracts.list), listBudget = rateLimit({ limit: timerListLimit });
  const listLimit: MiddlewareHandler<RequestEnvironment> = async (context, next) => {
    if (!listRead(context)) return next();
    await listBudget(context, next);
  };
  for (const handler of mode === 'single' ? [floodLimit, stateLimit, listLimit, options.resolveGym]
    : [options.resolveGym, floodLimit, listLimit]) app.use('*', handler);
  if (options.demoGuard) app.use('*', options.demoGuard);
  // The session middleware answers auth requests itself, so the language middleware after it never runs for them: their
  // language is set here, before it, for the anonymous principal (the switcher's choice, else the gym's). No `?lang=`
  // cookie is kept on these paths: a header set before the auth library's own response wouldn't reliably reach it.
  const language = options.language && languageOptions(options.language);
  if (language) app.use('*', (context, next) => isAuthPath(context.req.path)
    && (context.get('context').gym as GymContext | undefined) ? inAuthLanguage(context, next, language) : next());
  app.use('*', options.session);
  if (options.language) app.use('*', options.language);
  app.use('*', csrf(options.origin));
  const registry = createServerRegistry({ ...contributions,
    routes: (contributions.routes ?? []).filter((entry) => !installRoutes.includes(entry) && !demoInstallRoutes.includes(entry)),
  });
  registry.mount(app, options.authorize, (context) => context.get('context').gym.enabledModules);
  mountOpenApi(app, options.authorize);
  return app;
}
