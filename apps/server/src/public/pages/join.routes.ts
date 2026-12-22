// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { AppError, type Translator } from '@plaingym/shared';
import { idSchema, maxJoinMembers, paginationSchema, publicContracts as contracts, publicSubmissionResponseSchema } from '@plaingym/shared/contracts';
import { route, type RouteRegistration } from '../../core/registry.js';
import type { RequestEnvironment } from '../../core/context.js';
import { rateLimit } from '../../core/rate-limit.js';
import { logError } from '../../core/log.js';
import { isPublicIntakeRefusal, publicIntakeRefusal } from '../../core/rate-limit-intake.js';
import { setPolicy } from '../../core/csp.js';
import { readAppCookie, setAppCookie } from '../../core/cookies.js';
import { contactKey, privatesOn, publicPageDirectives } from './page.js';
import { createJoinService, joinBodyBytes, type JoinOptions,
  type JoinService } from './join.service.js';
import { joinContinuations, joinCookie, joinCookieLifetimeMs, type JoinContinuations } from './join.continuation.js';
import { joinFormPage, joinPlansPage, joinStatusPage, type JoinPageState } from './join.page.js';
import { joinBrowserScript } from './join.browser.js';
import { namesRefusedFields } from './refused-fields.js';
import { codeRefused, JoinFormError, joinRefusalProblems, readJoinForm } from './join.form.js';
import { configureJoinCleanup, configureJoinSignIn } from './join.jobs.js';
import { createContextTranslator } from '../../core/language.js';
import { languageChoices, visitorLanguage } from '../language.page.js';

const translator = createContextTranslator();
/** In a demo sandbox, `testCardHint` names the test card for a gym's payment steps. */
type TestCardHint = (gymId: string) => Promise<string | undefined>;
interface JoinRouteOptions { service: JoinService; continuations: JoinContinuations; t?: Translator; testCardHint?: TestCardHint }
let configured: JoinRouteOptions | undefined;
/** Runtime supplies the shared waiver and signed-link Checkout services, portal invitations, accounts, payment readiness and a stable key. */
export function configureJoin(options: JoinOptions & { key: Uint8Array; t?: Translator; testCardHint?: TestCardHint }) {
  const service = createJoinService(options);
  configureJoinCleanup(service.cleanup);
  configureJoinSignIn(service.sendSignIn);
  configured = { service, continuations: joinContinuations(options.key), ...(options.t ? { t: options.t } : {}),
    ...(options.testCardHint ? { testCardHint: options.testCardHint } : {}) };
  return service;
}
export function createJoinRoutes(supplied?: JoinRouteOptions): readonly RouteRegistration[] {
  const options = () => supplied ?? configured ?? (() => { throw new AppError('unavailable', 'Online joining is not configured'); })();
  // Limits run before validation, so bots and repeats spend their budget before any household or Checkout session exists.
  const submissions = rateLimit({ sharedKey: 'join.submissions', ipv6Prefix: 56, limit: 10, windowMs: 15 * 60_000 });
  const admissions = rateLimit({ sharedKey: 'join.admissions', ipv6Prefix: 56, limit: 10, windowMs: 15 * 60_000 });
  // Steps that reach the payment provider or send mail; the read-only pages, which the confirming poll and the no-script refresh hit repeatedly, have only the global limit.
  const steps = rateLimit({ sharedKey: 'join.steps', ipv6Prefix: 56, limit: 30, windowMs: 15 * 60_000 });
  // Room for several chosen PNG files. The install-wide limiter in front allows the native form more, so it gets its own page.
  const bounded = bodyLimit({ maxSize: joinBodyBytes, onError: () => { throw new AppError('invalid_request', 'Request too large'); } });
  // The native form renders its own page rather than a JSON error. A browser shows a connection error instead of a
  // response sent before its upload finishes; the install-wide limiter capped the declared length, so discard the rest.
  const boundedForm = bodyLimit({ maxSize: joinBodyBytes, onError: async ctx => {
    const rest = ctx.req.raw.body;
    if (rest && !rest.locked) await rest.pipeTo(new WritableStream()).catch(() => undefined);
    return page(ctx, 'tooLarge', 413);
  } });
  const json = <T extends z.ZodType>(schema: T) => ({ 200: { description: 'Join response', content: { 'application/json': { schema } } } });
  const html = { 200: { description: 'Join page' }, 303: { description: 'Next join step' }, 400: { description: 'Please check the request' },
    413: { description: 'The form is too large' }, 429: { description: 'Too many attempts' }, 503: { description: 'Online joining is not available' } };
  const protect = (entry: RouteRegistration): RouteRegistration => ({ ...entry, mount(app, authorize) {
    entry.mount(app, permission => async (ctx, next) => {
      // Join URLs carry no credential. 'same-origin' keeps the Origin header on the cookie-bearing form posts, which the
      // CSRF check requires ('no-referrer' would send Origin: null), and sends no Referer to Checkout or anywhere else.
      ctx.header('Cache-Control', 'no-store'); ctx.header('Referrer-Policy', 'same-origin'); ctx.header('X-Content-Type-Options', 'nosniff');
      setPolicy(ctx, publicPageDirectives);
      return authorize(permission)(ctx, next);
    });
  } });
  const gymOf = (ctx: Context<RequestEnvironment>) => ctx.get('context').gym.gymId;
  async function page(ctx: Context<RequestEnvironment>, state: JoinPageState, status: 200 | 400 | 413 | 429 | 503 = 200, linkId?: string, processing = false) {
    const config = options();
    // Only the steps that lead to payment show the hint, so the other pages skip the lookup.
    const testCardHint = config.testCardHint && ['continue', 'cancelled', 'card', 'cancelledCard'].includes(state) ? await config.testCardHint(gymOf(ctx)) : undefined;
    // The review step: the first invoice, with any code's discount, before payment or card setup.
    const invoice = linkId && ['continue', 'card', 'manual'].includes(state) ? await config.service.firstInvoice(gymOf(ctx), linkId) : null;
    // A page answered to a form post can't be opened again by its address: its language links go to the page that can.
    // The review step shows again at /join/review. After a persisted admission failed there is none that doesn't invite
    // a second submission, so those pages have no switcher.
    const posted = ctx.req.method === 'POST';
    const shownAt = !posted ? undefined : ctx.req.path !== '/join' ? '/join/return'
      : ['continue', 'card', 'manual'].includes(state) ? '/join/review' : '/join';
    const languages = posted && ['admittedFailed', 'admittedUnavailable'].includes(state) ? undefined : languageChoices(ctx, shownAt);
    return ctx.html(joinStatusPage({ gym: await config.service.branding(gymOf(ctx)), t: config.t ?? translator, privates: privatesOn(ctx.get('context')),
      languages, state, testCardHint, invoice, processing }), status);
  }
  /**
   * HttpOnly, Secure, SameSite=Lax (it survives the return from Checkout), signed for this gym and short-lived. At `Path=/`,
   * which the `__Host-` name production gives it requires; a cookie from before that, scoped to /join, is still read.
   */
  function remember(ctx: Context<RequestEnvironment>, linkId: string) {
    const expiresAt = new Date(ctx.get('context').clock.now().getTime() + joinCookieLifetimeMs);
    setAppCookie(ctx, joinCookie, options().continuations.seal({ gymId: gymOf(ctx), linkId, expiresAt }),
      { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: joinCookieLifetimeMs / 1000 });
  }
  const pending = (ctx: Context<RequestEnvironment>) => options().continuations.open(readAppCookie(ctx, joinCookie), ctx.get('context').clock.now(), gymOf(ctx));
  /** The refusal for a full intake; the gym's contact is looked up only then, to word the message with or without it. */
  async function refusal(error: unknown, ctx: Context<RequestEnvironment>) {
    const t = options().t ?? translator;
    if (!isPublicIntakeRefusal(error)) return undefined;
    // A failed lookup must not replace the refusal: word it as for a gym with no contact.
    const gym = await options().service.branding(gymOf(ctx)).catch(() => ({}));
    return publicIntakeRefusal(error, ctx, t('public/join:' + contactKey('intakeLimited', gym)), t('public/join:retry'));
  }
  const settledOrGone = (error: unknown) => error instanceof AppError && ['conflict', 'not_found', 'forbidden'].includes(error.code);
  const result: RouteRegistration[] = [
    route({ ...contracts.plans, request: { query: paginationSchema }, responses: json(contracts.plans.response) }, async ctx =>
      ctx.json(await options().service.plans(gymOf(ctx), ctx.req.valid('query')), 200)),
    route({ ...contracts.joinAdmission, middleware: [admissions, bounded, namesRefusedFields(contracts.joinAdmission.body)],
      request: { body: { required: true, content: { 'application/json': { schema: contracts.joinAdmission.body } } } }, responses: json(contracts.joinAdmission.response) }, async ctx => {
      try { return ctx.json(await options().service.admit(gymOf(ctx), ctx.req.valid('json'), ctx.get('context').gym.timezone, undefined, visitorLanguage(ctx)), 200); }
      catch (error) { throw (await refusal(error, ctx))?.error ?? error; }
    }),
    // The same response for every address; only the cookie, naming this new household's pending join, continues it.
    route({ ...contracts.join, middleware: [submissions, bounded, namesRefusedFields(contracts.join.body)], request: { body: { required: true, content: { 'application/json': { schema: contracts.join.body } } } },
      responses: json(contracts.join.response) }, async ctx => {
      const context = ctx.get('context');
      remember(ctx, (await options().service.join(context.gym.gymId, ctx.req.valid('json'), context.gym.timezone, context.clientIp ?? 'unknown')).linkId);
      return ctx.json(publicSubmissionResponseSchema.parse({ data: { status: 'received' } }), 200);
    }),
    route({ method: 'get', path: '/join', permission: { kind: 'public' }, request: { query: z.object({ plan: z.string().optional(), members: z.string().optional() }) },
      responses: html }, async ctx => {
      const config = options(), gymId = gymOf(ctx), query = ctx.req.valid('query');
      const common = { gym: await config.service.branding(gymId), t: config.t ?? translator, privates: privatesOn(ctx.get('context')),
        languages: languageChoices(ctx, '/join') };
      let templates: Awaited<ReturnType<JoinService['ready']>>;
      try { templates = await config.service.ready(gymId); }
      catch (error) {
        if (error instanceof AppError && error.code === 'unavailable') {
          const status = error.details?.reason?.includes('payments_read_failed') ? 503 : 200;
          return ctx.html(joinPlansPage({ ...common, plans: [] }), status);
        }
        throw error;
      }
      if (query.plan && idSchema.safeParse(query.plan).success) {
        try {
          const plan = await config.service.joinablePlan(gymId, query.plan);
          const count = Math.min(maxJoinMembers, Math.max(1, Math.trunc(Number(query.members ?? 1)) || 1));
          return ctx.html(joinFormPage({ ...common, languages: languageChoices(ctx, `/join?plan=${plan.id}&members=${count}`), plan, count, templates }), 200);
        } catch (error) { if (!(error instanceof AppError && error.code === 'not_found')) throw error; }
      }
      return ctx.html(joinPlansPage({ ...common, plans: (await config.service.plans(gymId, { limit: 100, offset: 0 })).data }), 200);
    }),
    // Native multipart form: signature PNG files replace the canvases when JavaScript is unavailable.
    route({ method: 'post', path: '/join', permission: { kind: 'public' }, middleware: [submissions, boundedForm], responses: html }, async ctx => {
      const context = ctx.get('context'), service = options().service, gymId = context.gym.gymId;
      let fields: FormData | undefined;
      let templates: Awaited<ReturnType<JoinService['ready']>> | undefined;
      let admitted = false;
      try {
        const contentType = ctx.req.header('content-type')?.split(';')[0]?.trim().toLowerCase();
        if (contentType !== 'multipart/form-data') throw new AppError('invalid_request', 'Expected a form submission');
        const submitted = await ctx.req.raw.formData().catch(() => { throw new AppError('invalid_request', 'Invalid form submission'); });
        fields = submitted;
        templates = await service.ready(gymId);
        const admission = await readJoinForm(submitted, templates, options().t ?? translator, context.clock.now(), context.gym.timezone,
          service.refusesEmail(gymId));
        const images = await service.admit(gymId, admission, context.gym.timezone, templates, visitorLanguage(ctx));
        admitted = true;
        const { members, ...common } = admission;
        const { linkId } = await service.join(gymId, { ...common, members: members.map(({ member, signatures }, i) => ({ member,
          waivers: images.data[i]!.map((image, j) => ({ ...image, consent: true, signer: signatures[j]!.signer })) })) },
        context.gym.timezone, context.clientIp ?? 'unknown');
        remember(ctx, linkId);
        const state = await service.state(gymId, linkId), status = state.status;
        if (status === 'active') return ctx.redirect('/join/return', 303);
        return await page(ctx, status === 'manual' ? 'manual' : 'cardOnly' in state && state.cardOnly ? 'card' : 'continue', 200, linkId);
      } catch (error) {
        // Admission has persisted: a fresh form here could create a second household on resubmission.
        if (admitted) {
          logError('public.join.native_failed', { gymId }, error);
          if (!(error instanceof AppError)) throw error;
          if (error.code === 'unavailable') return page(ctx, 'admittedUnavailable', 503);
          return page(ctx, 'admittedFailed', 400);
        }
        const refused = await refusal(error, ctx);
        if (refused) return page(ctx, refused.state, 429);
        if (error instanceof AppError && error.code === 'unavailable') return page(ctx, 'unavailable', 503);
        if (fields && (error instanceof JoinFormError || error instanceof AppError && ['invalid_request', 'not_found', 'conflict'].includes(error.code))) {
          const values = Object.fromEntries([...fields].filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
          const count = Number(values.members);
          if (idSchema.safeParse(values.planId).success && Number.isInteger(count) && count >= 1 && count <= maxJoinMembers) {
            try {
              const [plan, currentTemplates, gym] = await Promise.all([service.joinablePlan(gymId, values.planId!),
                templates && !(error instanceof AppError && error.code === 'conflict') ? templates : service.ready(gymId), service.branding(gymId)]);
              const t = options().t ?? translator;
              return ctx.html(joinFormPage({ gym, t, privates: privatesOn(ctx.get('context')),
                languages: languageChoices(ctx, `/join?plan=${plan.id}&members=${count}`), plan, count, templates: currentTemplates, values,
                errors: joinRefusalProblems(error, t) }), 400);
            } catch (retryError) {
              if (!(retryError instanceof AppError && ['not_found', 'unavailable'].includes(retryError.code))) throw retryError;
            }
          }
        }
        if (codeRefused(error)) return page(ctx, 'codeRefused', 400);
        if (error instanceof JoinFormError || error instanceof AppError && ['invalid_request', 'not_found', 'conflict'].includes(error.code)) return page(ctx, 'failed', 400);
        throw error;
      }
    }),
    // Only the server learns the Checkout URL, from the provider; the browser follows a same-origin link here.
    route({ method: 'get', path: '/join/checkout', permission: { kind: 'public' }, middleware: [steps], responses: html }, async ctx => {
      const linkId = pending(ctx), service = options().service;
      const state = linkId ? await service.state(gymOf(ctx), linkId) : { status: 'missing' as const };
      if (state.status === 'missing' || state.status === 'closed' || state.status === 'ended') return page(ctx, state.status);
      if (state.status === 'active') return ctx.redirect('/join/return', 303);
      if (state.status === 'manual') return page(ctx, 'manual');
      try { return ctx.redirect(await service.checkout(gymOf(ctx), linkId!), 303); }
      catch (error) {
        if (error instanceof AppError && ['below_minimum', 'off_step'].includes(error.details?.reason?.[0] ?? '')) return page(ctx, 'manual');
        // Paid, or a session being recorded, continues on the return page; a void invoice, revoked link or ended join cannot be paid here.
        if (settledOrGone(error)) {
          const after = (await service.state(gymOf(ctx), linkId!)).status;
          return after === 'closed' || after === 'ended' ? page(ctx, after) : ctx.redirect('/join/return', 303);
        }
        if (error instanceof AppError && error.code === 'unavailable') return page(ctx, 'unavailable', 503);
        throw error;
      }
    }),
    // Read-only review step after a join with a code: the discounted first invoice, then payment or card setup.
    route({ method: 'get', path: '/join/review', permission: { kind: 'public' }, responses: html }, async ctx => {
      const linkId = pending(ctx), service = options().service;
      const state = linkId ? await service.state(gymOf(ctx), linkId) : { status: 'missing' as const };
      if (!linkId || state.status === 'missing' || state.status === 'closed' || state.status === 'ended')
        return page(ctx, state.status === 'closed' || state.status === 'ended' ? state.status : 'missing');
      if (state.status === 'active') return ctx.redirect('/join/return', 303);
      return page(ctx, state.status === 'manual' ? 'manual' : 'cardOnly' in state && state.cardOnly ? 'card' : 'continue', 200, linkId);
    }),
    // Read-only: it waits for the webhook, which alone records the payment and activates the membership.
    route({ method: 'get', path: '/join/return', permission: { kind: 'public' }, responses: html }, async ctx => {
      const linkId = pending(ctx), service = options().service;
      const state = linkId ? await service.state(gymOf(ctx), linkId) : { status: 'missing' as const };
      if (state.status === 'missing' || state.status === 'closed' || state.status === 'ended') return page(ctx, state.status);
      if (state.status === 'pending') return page(ctx, state.cardOnly ? 'confirmingCard' : 'confirming');
      if (state.status === 'manual') return page(ctx, 'manual');
      return page(ctx, await service.passwordMode(gymOf(ctx)) ? 'welcomePassword' : 'welcomeEmail', 200, undefined, 'processing' in state && state.processing);
    }),
    route({ method: 'get', path: '/join/cancelled', permission: { kind: 'public' }, responses: html }, async ctx => {
      const linkId = pending(ctx), state = linkId ? await options().service.state(gymOf(ctx), linkId) : { status: 'missing' as const };
      if (state.status === 'active') return ctx.redirect('/join/return', 303);
      return state.status === 'pending' ? page(ctx, state.cardOnly ? 'cancelledCard' : 'cancelled') : page(ctx, state.status);
    }),
    route({ method: 'post', path: '/join/sign-in', permission: { kind: 'public' }, middleware: [steps], responses: html }, async ctx => {
      const linkId = pending(ctx);
      if (!linkId) return page(ctx, 'missing');
      try {
        const state = await options().service.resend(gymOf(ctx), linkId);
        return page(ctx, 'resent', 200, undefined, state.processing);
      } catch (error) { if (settledOrGone(error)) return ctx.redirect('/join/return', 303); throw error; }
    }),
    route({ method: 'post', path: '/join/portal-login', permission: { kind: 'public' }, middleware: [steps], responses: html }, async ctx => {
      const linkId = pending(ctx);
      if (!linkId) return page(ctx, 'missing');
      // Issues nothing: in password mode the gym checks the person and then issues the printed portal invitation.
      const service = options().service, gymId = gymOf(ctx);
      if (!await service.passwordMode(gymId)) return ctx.redirect('/join/return', 303);
      const state = await service.state(gymId, linkId);
      if (state.status !== 'active') return ctx.redirect('/join/return', 303);
      return page(ctx, 'welcomePassword', 200, undefined, state.processing);
    }),
    route({ method: 'get', path: '/join/client.js', permission: { kind: 'public' }, responses: { 200: { description: 'Progressive form enhancement' } } }, ctx => {
      ctx.header('Content-Type', 'text/javascript; charset=utf-8'); return ctx.body(joinBrowserScript);
    }),
  ];
  return result.map(protect);
}
export const routes = createJoinRoutes();
