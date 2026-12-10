// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { jsx as h } from 'hono/jsx';
import type { MiddlewareHandler } from 'hono';
import { forSystem } from '@plaingym/db';
import { listedLanguage, type Translator } from '@plaingym/shared';
import type { RequestEnvironment } from '../../core/context.js';
import { setPolicy } from '../../core/csp.js';
import { readAppCookie } from '../../core/cookies.js';
import { currentLanguage, withLocale } from '../../core/context-locale.js';
import { createContextTranslator, languageCookie, personLocale } from '../../core/language.js';
import { gymForHostname, normalizeHostname, tenancyMode, type TenancyMode } from '../../core/tenancy.js';

const translator = createContextTranslator();

/** The notice's only style, allowed by its hash: the page loads nothing else, as its gym's assets aren't served. */
const style = ':root{color-scheme:light dark;background:Canvas;color:CanvasText}body{margin:0;font-family:system-ui,sans-serif;line-height:1.5}'
  + 'main{max-width:40rem;margin:0 auto;padding:2.5rem 1rem}h1{font-size:1.5rem;overflow-wrap:anywhere}'
  + 'a{display:inline-flex;min-height:2.75rem;align-items:center}';
const styleHash = createHash('sha256').update(style).digest('base64');
const noticeDirectives = ["default-src 'none'", `style-src 'sha256-${styleHash}'`, "base-uri 'none'", "form-action 'none'",
  "frame-ancestors 'none'"];

/**
 * A browser opening a page: a GET or HEAD that accepts HTML, outside the JSON API and the webhooks, whose last path
 * segment has no file extension. Every other request goes on to tenant resolution, which refuses a suspended gym.
 * The last segment is read by position, not by a pattern over the whole path, so any path costs one linear scan.
 */
export function isPageNavigation(request: Request): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const path = new URL(request.url).pathname;
  if (/^\/(?:api|webhooks)(?:\/|$)/.test(path) || path.slice(path.lastIndexOf('/') + 1).includes('.')) return false;
  return (request.headers.get('accept') ?? '').toLowerCase().includes('text/html');
}

/** The notice a suspended gym's page navigations get, naming the gym. */
export function suspendedNoticePage(gymName: string, t: Translator = translator): string {
  const text = (key: string, values?: Record<string, string>) => t('public/suspended:' + key, values);
  return '<!doctype html>' + h('html', { lang: currentLanguage() },
    h('head', null, h('meta', { charset: 'utf-8' }), h('meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }),
      h('meta', { name: 'robots', content: 'noindex, nofollow' }), h('title', null, text('title') + ' · ' + gymName),
      h('style', null, style)),
    h('body', null, h('main', null,
      h('h1', null, text('heading', { gym: gymName })), h('p', null, text('body')), h('p', null, text('contact')),
      h('footer', null, h('a', { href: '/source', rel: 'noreferrer' }, text('source')))))).toString();
}

/**
 * For the gym app of a multi-gym install: a page navigation at a `suspended` gym's hostname gets a notice naming the
 * gym (503, `no-store`) instead of the 404 tenant resolution gives it. It changes nothing for an active or `deleting`
 * gym, an unknown hostname, any other request (the API, sign-in and the Stripe webhook still answer 404), or a
 * single-gym install, where it passes every request on. Mount it before static assets, which would otherwise answer
 * the admin and portal pages.
 */
export function createSuspendedNotice(options: { mode?: TenancyMode; system?: typeof forSystem; t?: Translator } = {}):
MiddlewareHandler<RequestEnvironment> {
  const mode = options.mode ?? tenancyMode(), system = options.system ?? forSystem, t = options.t ?? translator;
  return async (context, next) => {
    if (mode !== 'multi' || !isPageNavigation(context.req.raw)) return next();
    const hostname = normalizeHostname(context.req.header('host') ?? new URL(context.req.url).host);
    const gym = hostname ? await gymForHostname(hostname, { mode, system }) : undefined;
    if (gym?.status !== 'suspended') return next();
    setPolicy(context, noticeDirectives);
    context.header('Cache-Control', 'no-store');
    context.header('Referrer-Policy', 'no-referrer');
    // This runs before the gym is resolved for the request: the visitor's kept choice, else the gym's language.
    const chosen = gym.languageSwitcher ? listedLanguage(context.req.query('lang')) ?? listedLanguage(readAppCookie(context, languageCookie)) : undefined;
    return withLocale(personLocale(chosen, gym), () => context.html(suspendedNoticePage(gym.name, t), 503));
  };
}
