// SPDX-License-Identifier: AGPL-3.0-only
import type { MiddlewareHandler } from 'hono';
import type { forGym } from '@plaingym/db';
import type { Clock, Translator } from '@plaingym/shared';
import { timerScreenContracts } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { setPolicy } from '../../core/csp.js';
import { createContextTranslator, personLocale, withLocale } from '../../core/language.js';
import { rateLimit } from '../../core/rate-limit.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { createSettingsService } from '../settings/settings.js';
import { brandScheme } from '../../public/pages/theme.js';
import { cachedLinkAsset } from '../../public/links/assets.js';
import { createTimerScreens, type TimerScreens } from './screen.js';
import { timerScreenScriptPath, timerScreenDirectives, timerScreenPage } from './screen.page.js';
import messages from '../../../../../locales/en/timers/screen.json' with { type: 'json' };

/** The built screen script (`screen.build.mjs`), read from the server's working directory once per process. */
export const timerScreenScriptFile = './public/timer-screen.js';
const builtScript = cachedLinkAsset(timerScreenScriptFile);

export const timerScreenTranslator = createContextTranslator({ 'timers/screen': messages });
/** The public timer page's path for a key. */
export const timerScreenPath = (key: string) => '/timer/' + encodeURIComponent(key);
/** The state a timer screen reads each second, for a key. */
export const timerStatePath = (key: string) => timerScreenContracts.state.path.replace('{key}', encodeURIComponent(key));
/**
 * State reads one client address may make each minute. One screen reads once a second (60) and a gym's screens
 * behind one address share the budget: room for ten of them and some slack. These reads don't count toward the app's
 * flood limit (`core/app.ts`).
 */
export const timerStateLimit = 720;

/**
 * Every timer screen answer: never cached, never indexed, never sending a Referer (the page's address is its only
 * key), and its type as declared.
 */
export const timerScreenHeaders: MiddlewareHandler<RequestEnvironment> = async (c, next) => {
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Content-Type-Options', 'nosniff');
  await next();
};

export interface TimerScreenRouteOptions {
  readonly scope?: typeof forGym;
  readonly clock?: Clock;
  readonly screens?: TimerScreens;
  readonly t?: Translator;
  /** The per-address limit on state reads; `timerStateLimit` a minute by default. */
  readonly stateLimit?: MiddlewareHandler<RequestEnvironment>;
  /** Reads the page's script; the built `timerScreenScriptFile` by default. */
  readonly script?: () => Promise<string>;
}

/**
 * The public timer screen, with no sign-in: `GET /timer/{key}` (the page, no controls), `GET /timer/{key}/state`
 * (settings, run and the server's time) and the page's script. A malformed, unknown or other gym's key is a 404.
 */
export function createTimerScreenRoutes(options: TimerScreenRouteOptions = {}): readonly RouteRegistration[] {
  const screens = options.screens ?? createTimerScreens({ ...(options.scope ? { scope: options.scope } : {}), ...(options.clock ? { clock: options.clock } : {}) });
  const settings = createSettingsService(options.scope ? { scope: options.scope } : {});
  const t = options.t ?? timerScreenTranslator;
  const { state } = timerScreenContracts;
  return [
    route({ method: 'get', path: timerScreenScriptPath, permission: { kind: 'public' }, middleware: timerScreenHeaders,
      responses: { 200: { description: 'Timer screen script' } } }, async (c) => {
      c.header('Content-Type', 'text/javascript; charset=utf-8');
      return c.body(await (options.script ?? builtScript)());
    }),
    route({ method: 'get', path: '/timer/{key}', permission: { kind: 'public' }, middleware: timerScreenHeaders,
      request: { params: state.params }, responses: { 200: { description: 'Timer screen' }, 404: { description: 'No such timer' } } }, async (c) => {
      const gymId = c.get('context').gym.gymId, { key } = c.req.valid('param');
      const [current, gym] = await Promise.all([screens.state(gymId, key), settings.get(gymId)]);
      setPolicy(c, timerScreenDirectives);
      // A shared screen shows the gym's language, whoever opened it.
      return c.html(withLocale(personLocale(null, c.get('context').gym),
        () => timerScreenPage({ gymName: gym.name, scheme: brandScheme(gym.branding, 'display'), state: current, statePath: timerStatePath(key), t })), 200);
    }),
    route({ ...state, middleware: [timerScreenHeaders, options.stateLimit ?? rateLimit({ limit: timerStateLimit })], request: { params: state.params },
      responses: { 200: { description: "The timer's settings, run and the server's time", content: { 'application/json': { schema: state.response } } },
        404: { description: 'No such timer' }, 429: { description: 'Too many reads from this address' } } },
    async (c) => c.json({ data: await screens.state(c.get('context').gym.gymId, c.req.valid('param').key) }, 200)),
  ];
}
export const routes: readonly RouteRegistration[] = createTimerScreenRoutes();
