// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { AppError, errorResponse, type Translator } from '@plaingym/shared';
import { publicPrivatesContracts as contracts } from '@plaingym/shared/contracts';
import { route, type RouteRegistration } from '../../core/registry.js';
import { rateLimit } from '../../core/rate-limit.js';
import type { RequestEnvironment } from '../../core/context.js';
import { isPublicIntakeRefusal, publicIntakeRefusal } from '../../core/rate-limit-intake.js';
import { setPolicy } from '../../core/csp.js';
import { deleteAppCookie, readAppCookie, setAppCookie } from '../../core/cookies.js';
import { readJsonBody } from '../../core/errors.js';
import { contactKey, publicPageDirectives } from './page.js';
import {
  createPublicPrivatesService, privatesContinuations, privatesCookie, privatesCookieLifetimeMs, privatesVisitorCookie,
  privatesVisitorLifetimeMs, privatesVisitors, type PublicPrivatesOptions, type PublicPrivatesService, type PublicPrivateView,
} from './privates.js';
import { privatesPage, privatesStatusPage, type PrivatesStatusState } from './privates.page.js';
import { privatesBrowserScript } from './privates.browser.js';
import { namesRefusedFields } from './refused-fields.js';
import { createContextTranslator } from '../../core/language.js';
import { languageChoices, visitorLanguage } from '../language.page.js';

const translator = createContextTranslator();
interface PrivatesRouteOptions {
  service: PublicPrivatesService; continuations: ReturnType<typeof privatesContinuations>; visitors: ReturnType<typeof privatesVisitors>;
  t?: Translator;
}
let configured: PrivatesRouteOptions | undefined;
/**
 * Integration supplies the public pages service, the booking cancel links' signer (the one the confirmation signs with),
 * payment readiness and a stable key for the booking cookie.
 */
export function configurePublicPrivates(options: PublicPrivatesOptions & { key: Uint8Array; t?: Translator }) {
  const service = createPublicPrivatesService(options);
  configured = { service, continuations: privatesContinuations(options.key), visitors: privatesVisitors(options.key),
    ...(options.t ? { t: options.t } : {}) };
  return service;
}
const html = { 200: { description: 'Private lesson page' }, 303: { description: 'The next private lesson page' },
  404: { description: 'Not found' }, 409: { description: 'The lesson can no longer be changed here' } };
const json = <T extends z.ZodType>(schema: T, status: 200 | 201 = 200) =>
  ({ [status]: { description: 'Private lesson response', content: { 'application/json': { schema } } } });

/**
 * `/privates` and its API, return, released and cancel pages: each exists only while the gym has private lessons on.
 * Responses are never cached. The booking cookie (HttpOnly, SameSite=Lax, two hours) names only the visitor's own booking.
 */
export function createPublicPrivatesRoutes(supplied?: PrivatesRouteOptions): readonly RouteRegistration[] {
  const options = () => supplied ?? configured ?? (() => { throw new AppError('unavailable', 'Private lesson booking is not configured'); })();
  const t = () => options().t ?? translator;
  // The submission budget `/trial` and `/drop-in` share, counted before validation; uploads go through `/drop-in/signatures`'s own.
  const budget = rateLimit({ sharedKey: 'public.submissions', ipv6Prefix: 56, limit: 10, windowMs: 15 * 60_000 });
  // Steps that reach the payment provider or change a booking.
  const steps = rateLimit({ sharedKey: 'privates.steps', ipv6Prefix: 56, limit: 30, windowMs: 15 * 60_000 });
  const reads = rateLimit({ sharedKey: 'privates.open_times', ipv6Prefix: 56, limit: 300, windowMs: 15 * 60_000 });
  const bounded = bodyLimit({ maxSize: 1024 * 1024,
    onError: ctx => ctx.json(errorResponse(new AppError('invalid_request', 'Request too large'), ctx.get('context').requestId), 413) });
  const protect = (entry: RouteRegistration, referrer = 'same-origin'): RouteRegistration => ({ ...entry, moduleId: 'privates', mount(app, authorize) {
    entry.mount(app, permission => async (ctx, next) => {
      // 'same-origin' keeps the Origin header on the cookie-bearing posts, which the CSRF check requires, and sends no
      // Referer to Checkout. The cancel link's page sends only the origin, so its token never leaves in a Referer.
      ctx.header('Cache-Control', 'no-store'); ctx.header('Referrer-Policy', referrer); ctx.header('X-Content-Type-Options', 'nosniff');
      setPolicy(ctx, publicPageDirectives);
      return authorize(permission)(ctx, next);
    });
  } });
  const gymOf = (ctx: Context<RequestEnvironment>) => ctx.get('context').gym.gymId;
  const pending = (ctx: Context<RequestEnvironment>) => options().continuations.open(readAppCookie(ctx, privatesCookie), ctx.get('context').clock.now(), gymOf(ctx));
  async function page(ctx: Context<RequestEnvironment>, state: PrivatesStatusState, view?: PublicPrivateView | null, status: 200 | 404 | 409 = 200,
    extra: { outcome?: Parameters<typeof privatesStatusPage>[0]['outcome']; action?: string } = {}) {
    const gym = await options().service.branding(gymOf(ctx));
    // The release step's answer can't be opened again by its address: its language links go to the page that can. No
    // address shows a cancellation's outcome again, so that answer has no switcher.
    const shownAt = ctx.req.method === 'POST' && ctx.req.path === '/privates/release' ? '/privates/released' : undefined;
    const languages = state === 'cancelDone' ? undefined : languageChoices(ctx, shownAt);
    return ctx.html(privatesStatusPage({ gym, t: t(), languages, state, view: view ?? undefined, ...extra }), status);
  }
  /** The visitor's own booking as its return page shows it. */
  const stateOf = (view: PublicPrivateView | null): PrivatesStatusState => !view ? 'missing'
    : view.booking.status === 'held' ? 'confirming' : view.booking.status === 'released' ? 'released'
      : view.booking.status === 'cancelled' ? 'cancelled' : 'confirmed';
  async function own(ctx: Context<RequestEnvironment>) {
    const bookingId = pending(ctx);
    return { bookingId, view: bookingId ? await options().service.view(gymOf(ctx), bookingId) : null };
  }
  const tokenParams = z.object({ token: z.string().max(128) });
  const cancelPath = (token: string) => '/privates/cancel/' + encodeURIComponent(token);
  return [
    protect(route({ method: 'get', path: '/privates', permission: { kind: 'public' }, responses: html }, async ctx => {
      const gymId = gymOf(ctx), service = options().service;
      const [gym, offer] = await Promise.all([service.branding(gymId), service.options(gymId)]);
      const templates = offer.state === 'open' && offer.waiversRequired ? (await service.templates(gymId)) : [];
      return ctx.html(privatesPage({ gym, t: t(), languages: languageChoices(ctx), options: offer, templates }), 200);
    })),
    protect(route({ ...contracts.options, responses: json(contracts.options.response) }, async ctx =>
      ctx.json(contracts.options.response.parse({ data: await options().service.options(gymOf(ctx)) }), 200))),
    protect(route({ ...contracts.openTimes, middleware: [reads], request: { query: contracts.openTimes.query },
      responses: json(contracts.openTimes.response) }, async ctx =>
      ctx.json(contracts.openTimes.response.parse({ data: await options().service.openTimes(gymOf(ctx), ctx.req.valid('query')) }), 200))),
    protect(route({ ...contracts.book, middleware: [budget, bounded, namesRefusedFields(contracts.book.body)],
      request: { body: { required: true, content: { 'application/json': { schema: contracts.book.body } } } },
      responses: { ...json(contracts.book.response, 201), ...json(contracts.book.response) } }, async ctx => {
      const context = ctx.get('context'), gymId = gymOf(ctx), visitors = options().visitors;
      // The prospect an earlier refused or failed try of this visitor made, which this try reuses for the same details.
      const visitor = visitors.open(readAppCookie(ctx, privatesVisitorCookie), context.clock.now(), gymId);
      const remember = (memberId: string) => setAppCookie(ctx, privatesVisitorCookie, visitors.seal({ gymId, linkId: memberId,
        expiresAt: new Date(context.clock.now().getTime() + privatesVisitorLifetimeMs) }),
      { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: privatesVisitorLifetimeMs / 1000 });
      try {
        // The validator checks a JSON body only when the request says it sends one; the service parses every body.
        const result = await options().service.book(gymId, await readJsonBody(ctx.req),
          { timezone: context.gym.timezone, ipAddress: context.clientIp ?? 'unknown', requestId: context.requestId, visitor, remember,
            language: visitorLanguage(ctx) });
        const expiresAt = new Date(context.clock.now().getTime() + privatesCookieLifetimeMs);
        setAppCookie(ctx, privatesCookie, options().continuations.seal({ gymId, linkId: result.bookingId, expiresAt }),
          { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: privatesCookieLifetimeMs / 1000 });
        if (visitor) deleteAppCookie(ctx, privatesVisitorCookie);
        return ctx.json(contracts.book.response.parse({ data: result.data }), result.replayed ? 200 : 201);
      } catch (error) {
        // The gym's contact is looked up only for a full intake, to word the message with or without it.
        if (!isPublicIntakeRefusal(error)) throw error;
        // A failed lookup must not replace the refusal: word it as for a gym with no contact.
        const gym = await options().service.branding(gymId).catch(() => ({}));
        throw publicIntakeRefusal(error, ctx, t()('public/privates:' + contactKey('intakeLimited', gym)), t()('public/privates:retry')).error;
      }
    })),
    // Read-only: the webhook alone records the payment and confirms the booking; a GET never releases a hold.
    protect(route({ method: 'get', path: '/privates/return', permission: { kind: 'public' }, responses: html }, async ctx => {
      const { view } = await own(ctx);
      return page(ctx, stateOf(view), view);
    })),
    protect(route({ method: 'get', path: '/privates/released', permission: { kind: 'public' }, responses: html }, async ctx => {
      const { view } = await own(ctx), state = stateOf(view);
      if (state === 'confirmed') return ctx.redirect('/privates/return', 303);
      return page(ctx, state === 'confirming' ? 'held' : state, view);
    })),
    protect(route({ method: 'post', path: '/privates/release', permission: { kind: 'public' }, middleware: [steps], responses: html }, async ctx => {
      const bookingId = pending(ctx);
      if (!bookingId) return page(ctx, 'missing');
      await options().service.release(gymOf(ctx), bookingId);
      const view = await options().service.view(gymOf(ctx), bookingId), state = stateOf(view);
      if (state === 'confirmed') return ctx.redirect('/privates/return', 303);
      // Still held: the Checkout completed or a payment is processing, and the paid hook decides.
      return page(ctx, state === 'confirming' ? 'processing' : state, view);
    })),
    protect(route({ method: 'get', path: '/privates/cancel/{token}', permission: { kind: 'public' }, request: { params: tokenParams },
      responses: html }, async ctx => {
      const { token } = ctx.req.valid('param'), found = await options().service.cancelView(gymOf(ctx), token);
      if (!found) return page(ctx, 'linkMissing', null, 404);
      const refused = found.decision.refused;
      if (refused === null) return page(ctx, 'cancelOffer', found, 200, { action: cancelPath(token) });
      if (refused === 'held') return page(ctx, 'cancelHeld', found);
      return page(ctx, found.booking.status === 'cancelled' ? 'cancelled' : 'cancelContact', found);
    }), 'strict-origin'),
    protect(route({ method: 'post', path: '/privates/cancel/{token}', permission: { kind: 'public' }, middleware: [steps],
      request: { params: tokenParams }, responses: html }, async ctx => {
      const { token } = ctx.req.valid('param'), gymId = gymOf(ctx), service = options().service;
      let outcome;
      try { outcome = (await service.cancel(gymId, token))?.outcome; }
      catch (error) {
        if (!(error instanceof AppError) || error.code !== 'conflict') throw error;
        const found = await service.cancelView(gymId, token), reason = error.details?.reason?.[0];
        if (!found) return page(ctx, 'linkMissing', null, 404);
        if (reason === 'held') return page(ctx, 'cancelHeld', found, 409);
        return page(ctx, found.booking.status === 'cancelled' ? 'cancelled' : 'cancelContact', found, 409);
      }
      if (!outcome) return page(ctx, 'linkMissing', null, 404);
      return page(ctx, 'cancelDone', await service.cancelView(gymId, token), 200, { outcome });
    }), 'strict-origin'),
    protect(route({ method: 'get', path: '/privates/client.js', permission: { kind: 'public' },
      responses: { 200: { description: 'Private lesson page script' } } }, ctx => {
      ctx.header('Content-Type', 'text/javascript; charset=utf-8'); return ctx.body(privatesBrowserScript);
    })),
  ];
}
export const routes = createPublicPrivatesRoutes();
