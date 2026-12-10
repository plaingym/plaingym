// SPDX-License-Identifier: AGPL-3.0-only
import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { RequestEnvironment } from '../core/context.js';
import { AppError, englishLanguage, languagePacks, listedLanguage, type Translator } from '@plaingym/shared';
import { readAppCookie, setAppCookie } from '../core/cookies.js';
import { languageCookie, personLocale, withLocale } from '../core/language.js';
import { route, type RouteRegistration } from '../core/registry.js';
import { clientIp, rateLimit, type ClientIpOptions } from '../core/rate-limit.js';
import { csrf } from '../core/csrf.js';
import { setPolicy } from '../core/csp.js';
import { createTenantResolver, type TenancyMode } from '../core/tenancy.js';
import { demoContracts, demoTestCard, leaderboardStyleSchema } from '@plaingym/shared/contracts';
import { demoFlavours } from './seed/flavours/index.js';
import { storedFlavour } from './config.js';
import { styledPath } from '../areas/displays/leaderboard.page.js';
import { createOutboxQuery } from './outbox.js';
import { demoScreenPath, demoScreens } from './screens.js';
import type { DemoService } from './service.js';
import type { DemoPool } from './pool.js';
import { demoLoginRateLimit, demoLoginRedirect, joinedMembers } from './identities.js';
import type { forGym } from '@plaingym/db';
import { clock as defaultClock, type Clock } from '../core/clock.js';
import { defaultSourceUrl } from '../core/source-link.js';
import { readPublicStylesheet } from '../public/pages/pages.routes.js';
import { createLandingAssets, type readLandingAsset } from './landing.assets.js';
import { demoLandingDirectives, demoLandingPage, menuScriptSource, productScreenFiles, productScreens } from './landing.page.js';

const landingAssets = createLandingAssets();
/** The start page's leaderboard picture in each theme and pixel density. */
export const leaderboardPictureVariants = ['light-1x', 'light-2x', 'dark-1x', 'dark-2x'] as const;
/** The languages that picture can be asked for in. */
const pictureLanguages = languagePacks.filter(pack => pack.maintained).map(pack => pack.tag);

/** A captured email's own policy: inline styles and data: images only, no script (sandbox), framed only by the app. */
export const outboxPreviewDirectives = ["default-src 'none'", "style-src 'unsafe-inline'", 'img-src data:', "base-uri 'none'",
  "form-action 'none'", 'sandbox', "frame-ancestors 'self'"];

/** The entry host has no gym or account: a listed tag in `?lang=`, which is kept in the language cookie, else the cookie. */
function visitorLanguage(c: Context): string | undefined {
  const chosen = listedLanguage(c.req.query('lang'));
  if (chosen) setAppCookie(c, languageCookie, chosen, { path: '/', sameSite: 'Lax', httpOnly: true, maxAge: 365 * 24 * 60 * 60 });
  return chosen ?? listedLanguage(readAppCookie(c, languageCookie));
}
/** The showcase is on another host, which the cookie doesn't reach: its link names the language. */
function inLanguage(href: string | undefined, language: string): string | undefined {
  if (!href) return undefined;
  const url = new URL(href);
  url.searchParams.set('lang', language);
  return url.href;
}

export function createDemoRoutes(service: DemoService, options: {
  installOrigin: string; sourceUrl?: string; pool?: DemoPool; enabled?: boolean; tenancy?: TenancyMode; clientIp?: ClientIpOptions;
  outbox?: ReturnType<typeof createOutboxQuery>; scope?: typeof forGym; readAsset?: typeof readLandingAsset;
}) {
  const assets = options.readAsset ? createLandingAssets(options.readAsset) : landingAssets;
  // A home connection is commonly given a /56 of IPv6 addresses: creation counts it once, not once for each of its /64s.
  const limiter = rateLimit({ ...options.clientIp, sharedKey: 'demo.create', ipv6Prefix: 56, limit: 3, windowMs: 60 * 60 * 1000, reason: 'demo_copy_limit' });
  const loginLimiter = rateLimit({ ...options.clientIp, sharedKey: 'demo.login', limit: demoLoginRateLimit.max, windowMs: demoLoginRateLimit.window * 1000 });
  const hostOf = (c: Context) => c.req.header('host') ?? new URL(c.req.url).host;
  /** The flavour whose showcase this host is, if it is one. */
  const showcaseFlavour = (c: Context) => options.pool?.showcaseHostnames.get(hostOf(c));
  /** A flavour a link or request names, when the install runs it; else the install's default. */
  const chosen = (id: string | undefined) => options.pool ? (id && options.pool.flavours.includes(id) ? id : options.pool.defaultFlavour) : undefined;
  const guard = csrf(c => showcaseFlavour(c) ? `https://${hostOf(c)}` : options.installOrigin), outbox = options.outbox ?? createOutboxQuery();
  const modeGuard: MiddlewareHandler<RequestEnvironment> = async (_c, next) => { if (options.enabled === false) throw new AppError('not_found', 'Not found'); await next(); };
  const { create, progress, handoff, status, login, menu, signInLink, outbox: list, message, preview, entry, flavours: gymTypes } = demoContracts;
  // The configured install host is known before setup creates a gym and after a
  // restore changes its hostname. Multi-tenant gym hosts still require resolution.
  const mode = options.tenancy ?? (options.enabled === false ? 'single' : 'multi');
  const resolveDiscoveryGym = createTenantResolver({ mode });
  const installAuthority = options.installOrigin ? new URL(options.installOrigin).host : undefined;
  const isInstallHost = (authority: string) => authority === installAuthority;
  const discoveryHost: MiddlewareHandler<RequestEnvironment> = (c, next) => {
    if (isInstallHost(c.req.header('host') ?? new URL(c.req.url).host)) return next();
    if (mode === 'single') throw new AppError('not_found', 'Not found');
    return resolveDiscoveryGym(c, next);
  };
  const installHost: MiddlewareHandler<RequestEnvironment> = async (c, next) => {
    if (!isInstallHost(hostOf(c)) && !showcaseFlavour(c)) throw new AppError('not_found', 'Not found');
    await next();
  };
  // The entry host's discovery may name a flavour (`?flavour=`, from a link to the product page): its showcase is offered.
  const discovery = route({ ...entry, middleware: [discoveryHost], responses: { 200: { description: 'Demo discovery', content: { 'application/json': { schema: entry.response } } } } },
    async (c) => {
      c.header('cache-control', 'no-store');
      if (options.enabled === false) return c.json({ data: { mode: 'disabled' as const } }, 200);
      if (isInstallHost(hostOf(c))) {
        const flavour = chosen(c.req.query('flavour'));
        return c.json({ data: { mode: 'entry' as const, ...(options.pool ? { showcase: await options.pool.showcase(flavour), flavour } : {}) } }, 200);
      }
      return c.json({ data: { mode: showcaseFlavour(c) ? 'showcase' as const : 'sandbox' as const, ...await service.status(c.get('context').gym.gymId) } }, 200);
    });
  return [
    route({ ...create, middleware: [modeGuard, installHost, guard, limiter],
      request: { body: { required: true, content: { 'application/json': { schema: create.body } } } },
      responses: { 201: { description: 'Created or queued', content: { 'application/json': { schema: create.response } } } },
    }, async (c) => {
      c.header('cache-control', 'no-store');
      // A copy asked for on a showcase's host is of the flavour shown there unless the request names one. Without a pool a
      // flavour the seed doesn't know makes a copy of the seed's default.
      const flavour = c.req.valid('json').flavour;
      return c.json({ data: options.pool ? await options.pool.request(c.req.valid('json'), await options.pool.copyFlavourAt(hostOf(c)))
        : await service.create(flavour && demoFlavours.has(flavour) ? storedFlavour(flavour) : undefined) }, 201);
    }),
    route({ ...progress, middleware: [modeGuard, installHost], request: { params: progress.params },
      responses: { 200: { description: 'Creation progress', content: { 'application/json': { schema: progress.response } } } },
    }, async c => { c.header('cache-control', 'no-store'); c.header('referrer-policy', 'no-referrer');
      if (!options.pool) throw new AppError('not_found', 'Not found');
      return c.json({ data: await options.pool.progress(c.req.valid('param').ticket) }, 200); }),
    route({ ...handoff, middleware: [modeGuard, loginLimiter], request: { body: { required: true, content: { 'application/json': { schema: handoff.body } } } },
      responses: { 200: { description: 'Copy signed in on this host', content: { 'application/json': { schema: handoff.response } } } },
    }, async c => {
      if (!options.pool) throw new AppError('not_found', 'Not found');
      const result = await options.pool.handoff(c.get('context').gym.gymId, c.req.valid('json').token, clientIp(c, options.clientIp));
      for (const cookie of result.response.headers.getSetCookie()) c.header('set-cookie', cookie, { append: true });
      c.header('cache-control', 'no-store'); c.header('referrer-policy', 'no-referrer');
      return c.json(handoff.response.parse({ data: { redirect: result.redirect, kioskToken: result.kioskToken } }), 200);
    }),
    route({ ...status,
      responses: { 200: { description: 'Demo status', content: { 'application/json': { schema: status.response } } } },
    }, async (c) => { c.header('cache-control', 'no-store'); const { expiresAt } = await service.live(c.get('context').gym.gymId); return c.json({ data: { expiresAt } }, 200); }),
    route({ ...login, middleware: [modeGuard, loginLimiter],
      request: { body: { required: true, content: { 'application/json': { schema: login.body } } } },
      responses: { 200: { description: 'Demo session created', content: { 'application/json': { schema: login.response } } } },
    }, async (c) => {
      const target = c.req.valid('json');
      const response = await service.login(c.get('context').gym.gymId, target, clientIp(c, options.clientIp) === 'unknown' ? '0.0.0.0' : clientIp(c, options.clientIp));
      for (const cookie of response.headers.getSetCookie()) c.header('set-cookie', cookie, { append: true });
      c.header('cache-control', 'no-store');
      return c.json({ data: { redirect: demoLoginRedirect(target) } }, 200);
    }),
    // The demo menu's joined members and its website and private lesson booking links. Anyone in a sandbox may sign in as any of its logins, so naming them hides nothing.
    route({ ...menu, middleware: [modeGuard],
      responses: { 200: { description: 'Demo menu', content: { 'application/json': { schema: menu.response } } } },
    }, async (c) => {
      const { gymId, enabledModules } = c.get('context').gym; await service.live(gymId);
      c.header('cache-control', 'no-store');
      return c.json({ data: { members: await joinedMembers(gymId, options.scope), website: enabledModules.has('website'),
        privates: enabledModules.has('privates') } }, 200);
    }),
    // The visitor's own sign-in link, from the latest sign-in message to the address they entered on /login: sign-in messages
    // only, and only this sandbox's. The rest of the outbox stays with the owner and admins.
    route({ ...signInLink, middleware: [modeGuard, loginLimiter],
      request: { body: { required: true, content: { 'application/json': { schema: signInLink.body } } } },
      responses: { 200: { description: 'Sign-in link', content: { 'application/json': { schema: signInLink.response } } } },
    }, async (c) => {
      const gymId = c.get('context').gym.gymId; await service.live(gymId);
      c.header('cache-control', 'no-store'); c.header('referrer-policy', 'no-referrer');
      return c.json({ data: await outbox.signInLink(gymId, c.req.valid('json').email) }, 200);
    }),
    // The start page's and the demo menu's links to the gym's displays. The display link opens these pages for anyone who
    // holds it, and anyone in a sandbox may sign in as its owner and read it, so leading there hides nothing.
    // The leaderboard's link may name a board style: the page then shows it for that visitor, saving nothing.
    // A style it doesn't know is left out, as the page itself falls back to the gym's own.
    route({ method: 'get', path: '/api/demo/screens/{screen}', permission: { kind: 'public' }, middleware: [modeGuard],
      request: { params: z.object({ screen: z.enum(demoScreens) }),
        // The API description can't be derived from a schema with a fallback, so it is spelled out.
        query: z.object({ style: leaderboardStyleSchema.optional().catch(undefined).openapi({ type: 'string', enum: [...leaderboardStyleSchema.options] }) }) },
      responses: { 302: { description: 'The display page' } },
    }, async (c) => {
      const gymId = c.get('context').gym.gymId; await service.live(gymId);
      c.header('cache-control', 'no-store'); c.header('referrer-policy', 'no-referrer');
      const { screen } = c.req.valid('param'), { style } = c.req.valid('query'), path = await demoScreenPath(gymId, screen, options.scope);
      return c.redirect(screen === 'leaderboard' && style && path.endsWith('/leaderboard') ? styledPath(path, style) : path, 302);
    }),
    // The start page's and the Demo menu's Switch gym type: the gym's own flavour, whether it has ranks, and each flavour the
    // install runs with its showcase's address (none while that showcase is starting). The product page names them all too.
    route({ ...gymTypes, middleware: [modeGuard],
      responses: { 200: { description: 'The demo gym types', content: { 'application/json': { schema: gymTypes.response } } } },
    }, async (c) => {
      const { flavour } = await service.live(c.get('context').gym.gymId);
      c.header('cache-control', 'no-store');
      const showcases = options.pool ? await options.pool.showcases() : new Map<string, string>();
      return c.json({ data: { flavour, ranks: demoFlavours.get(flavour)?.ranks ?? true,
        flavours: (options.pool?.flavours ?? [flavour]).map(id => ({ id, showcase: showcases.get(id) ?? null })) } }, 200);
    }),
    // The start page's picture of the leaderboard: the product page's podium screenshot, served on the gym's own host.
    // `language` is part of the address, so each language's picture is cached apart; left out, the picture is English.
    // It isn't `lang`, which would also keep the language in the visitor's cookie.
    route({ method: 'get', path: '/api/demo/leaderboard-picture/{variant}', permission: { kind: 'public' }, middleware: [modeGuard],
      request: { params: z.object({ variant: z.enum(leaderboardPictureVariants) }),
        query: z.object({ language: z.enum(pictureLanguages).optional() }) },
      responses: { 200: { description: 'A picture of the leaderboard podium', content: { 'image/webp': { schema: z.string().meta({ format: 'binary' }) } } } },
    }, async (c) => {
      const gymId = c.get('context').gym.gymId; await service.live(gymId);
      const [theme, density] = c.req.valid('param').variant.split('-') as ['light' | 'dark', '1x' | '2x'];
      const shots = productScreens(c.req.valid('query').language ?? englishLanguage).displays;
      const body = await assets.asset(shots[theme][density === '1x' ? 0 : 1]!);
      if (!body) throw new AppError('not_found', 'Not found');
      // The address stays the same when a release brings a new picture, so it is kept for an hour only.
      return c.body(body, 200, { 'content-type': 'image/webp', 'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=3600' });
    }),
    route({ ...list, request: { query: list.query },
      responses: { 200: { description: 'Outbox', content: { 'application/json': { schema: list.response } } } },
    }, async (c) => { const gymId = c.get('context').gym.gymId; await service.live(gymId); c.header('cache-control', 'no-store'); return c.json(await outbox.list(gymId, c.req.valid('query')), 200); }),
    route({ ...message, request: { params: message.params },
      responses: { 200: { description: 'Message', content: { 'application/json': { schema: message.response } } } },
    }, async (c) => { const gymId = c.get('context').gym.gymId; await service.live(gymId); c.header('cache-control', 'no-store'); return c.json({ data: await outbox.get(gymId, c.req.valid('param').id) }, 200); }),
    // The outbox's preview frame loads the message from here rather than from srcdoc, which would take the admin page's
    // policy: email HTML keeps its inline styles under a policy of its own, which runs no script, loads nothing and
    // may be framed only by the app's own pages.
    route({ ...preview, request: { params: preview.params } }, async (c) => {
      const gymId = c.get('context').gym.gymId; await service.live(gymId);
      const html = await outbox.preview(gymId, c.req.valid('param').id);
      c.header('cache-control', 'no-store'); c.header('x-content-type-options', 'nosniff'); c.header('referrer-policy', 'no-referrer');
      setPolicy(c, outboxPreviewDirectives);
      return c.html(html, 200);
    }),
    { ...discovery, mount(app: Parameters<RouteRegistration['mount']>[0], authorize: Parameters<RouteRegistration['mount']>[1]) {
      // Discovery mounts before tenant resolution: the entry host has no gym.
      // Keep ordinary gym roots available to their public website routes.
      if (options.enabled !== false) {
        app.get('/demo-assets/:file', async (c, next) => {
          if (!isInstallHost(c.req.header('host') ?? new URL(c.req.url).host)) return next();
          // The stylesheet and script are content-hashed like the screenshots.
          const file = c.req.param('file');
          const css = /^landing-[a-f0-9]{16}\.css$/.test(file);
          const script = /^landing-menu-[a-f0-9]{16}\.js$/.test(file);
          if (!css && !script && !productScreenFiles.has(file)) return c.notFound();
          const loadHashed = css ? assets.stylesheet : script ? assets.menuScript : undefined;
          await authorize({ kind: 'public' })(c, async () => {
            const hashed = await loadHashed?.();
            const body = loadHashed ? (file === hashed?.file ? hashed.body : undefined) : await assets.asset(file);
            if (!body) { c.res = await c.notFound(); return; }
            c.header('content-type', css ? 'text/css; charset=utf-8' : script ? 'text/javascript; charset=utf-8' : 'image/webp');
            c.header('x-content-type-options', 'nosniff');
            c.header('cache-control', 'public, max-age=31536000, immutable');
            c.res = c.body(body);
          });
          return c.res;
        });
        app.get('/demo', async (c, next) => {
          if (!isInstallHost(c.req.header('host') ?? new URL(c.req.url).host)) return next();
          await authorize({ kind: 'public' })(c, async () => { c.res = c.redirect('/', 302); });
          return c.res;
        });
        app.get('/public/pages/styles.css', async (c, next) => {
          if (!isInstallHost(c.req.header('host') ?? new URL(c.req.url).host)) return next();
          await authorize({ kind: 'public' })(c, async () => {
            c.header('content-type', 'text/css; charset=utf-8'); c.res = c.body(await readPublicStylesheet());
          });
          return c.res;
        });
        app.get('/', async (c, next) => {
          const host = c.req.header('host') ?? new URL(c.req.url).host;
          if (!isInstallHost(host)) return next();
          await authorize({ kind: 'public' })(c, async () => {
            const [showcases, stylesheet, menuScript] = await Promise.all([options.pool?.showcases(), assets.stylesheet(), assets.menuScript()]);
            const menuScriptFile = menuScript?.file;
            c.header('cache-control', 'no-store');
            setPolicy(c, demoLandingDirectives(menuScriptFile ? menuScriptSource(host, menuScriptFile) : undefined));
            const language = visitorLanguage(c);
            const linked = (href: string | undefined) => language ? inLanguage(href, language) : href;
            // `?flavour=` names the showcase Try the demo opens; the others are offered below it when the install runs several.
            const flavour = chosen(c.req.query('flavour')), pool = options.pool;
            const others = pool && pool.flavours.length > 1
              ? pool.flavours.filter(id => id !== flavour).map(id => ({ id, href: linked(showcases?.get(id)) })) : undefined;
            c.res = c.html(withLocale(personLocale(language, {}), () => demoLandingPage(linked(flavour ? showcases?.get(flavour) : undefined),
              options.sourceUrl ?? defaultSourceUrl, { stylesheetFile: stylesheet?.file, menuScriptFile, ...(others ? { flavours: others } : {}) })));
          });
          return c.res;
        });
      }
      discovery.mount(app, authorize);
    } },
  ];
}
/** For the join page's payment steps (`joinStatusPage`'s `testCardHint`): the test card to pay with, only in a sandbox that takes joins. */
export function joinTestCardHint(service: { status(gymId: string): Promise<{ expiresAt: string; join: boolean }> }, t: Translator, clock: Clock = defaultClock) {
  const cache = new Map<string, { until: number; status: Promise<{ expiresAt: string; join: boolean }> }>();
  return async (gymId: string): Promise<string | undefined> => {
    const now = clock.now().getTime();
    let entry = cache.get(gymId);
    if (!entry || entry.until <= now) {
      for (const [id, cached] of cache) if (cached.until <= now) cache.delete(id);
      if (cache.size >= 256) cache.delete(cache.keys().next().value!);
      entry = { until: now + 5_000, status: service.status(gymId) };
      cache.set(gymId, entry);
    }
    try {
      const sandbox = await entry.status;
      return sandbox.join && Date.parse(sandbox.expiresAt) > clock.now().getTime()
        ? t('demo/demo:joinTestCard', { number: demoTestCard }) : undefined;
    } catch {
      // The note is cosmetic: a failed read evicts the entry so the next render retries, and never fails the join page.
      if (cache.get(gymId) === entry) cache.delete(gymId);
      return undefined;
    }
  };
}
let configured: ReturnType<typeof createDemoRoutes> | undefined;
export function configureDemoRoutes(service: DemoService, options: Parameters<typeof createDemoRoutes>[1]): void { configured = createDemoRoutes(service, options); }
export function disableDemoRoutes(installOrigin: string, tenancy: TenancyMode = 'single'): void { configured = createDemoRoutes(placeholder, { installOrigin, tenancy, enabled: false }); }
// Stable registrations delegate to the configured runtime; outside demo mode only discovery succeeds.
const disabled = async () => { throw new AppError('not_found', 'Not found'); };
const placeholder: DemoService = { create: disabled, reserve: disabled, recover: disabled, prepare: disabled, kioskTokenFor: () => '', status: disabled, live: disabled, login: disabled, expire: async () => 'skipped', setJoinReadiness() {}, seedRevision: undefined };
export const routes: readonly RouteRegistration[] = createDemoRoutes(placeholder, { installOrigin: '', enabled: false }).map((entry, index) => ({
  ...entry, mount(app, authorize) {
    if (configured) configured[index]!.mount(app, authorize);
    else entry.mount(app, authorize);
  },
}));
