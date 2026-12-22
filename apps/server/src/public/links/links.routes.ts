// SPDX-License-Identifier: AGPL-3.0-only
import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { AppError, type Translator } from '@plaingym/shared';
import { portalSignedLinkContracts as contracts, signedLinkActionContracts as actions, signedLinkCardUnavailableSchema, portalAccessContracts, waiverDocumentReadContracts,
  type PublicBranding } from '@plaingym/shared/contracts';
import type { PortalInvitationService } from '../../areas/members/household-users.invitations.js';
import { failureBudget, rateLimit } from '../../core/rate-limit.js';
import { previewOrigin } from '../../areas/waivers/document-delivery.js';
import { documentReadLimit, documentRetryPage } from '../../areas/waivers/document-read.js';
import { setPolicy } from '../../core/csp.js';
import { deleteAppCookie, readAppCookie, setAppCookie } from '../../core/cookies.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import type { RequestEnvironment } from '../../core/context.js';
import { createSignedLinksService } from '../../areas/links/service.js';
import { CustomerNotLinked } from '../../areas/billing/signed-link-checkout.js';
import { publicBrandingReader } from '../pages/service.js';
import { createLinkPageService, linkPrincipal, type LinkPageOptions, type LinkPageService } from './service.js';
import { checkoutReceipts } from './receipt.js';
import { linkPage } from './page.js';
import { cachedLinkAsset, readSharedStylesheet } from './assets.js';
import { createContextTranslator, withLocale, withPrincipalLanguage } from '../../core/language.js';
import type { Locale } from '../../core/context-locale.js';
import { visitorLanguage } from '../language.page.js';

const t = createContextTranslator();
const publicBranding = publicBrandingReader();
export const receiptCookie = 'plaingym_link_checkout';
/** One-click POSTs with unknown or malformed tokens, per client and gym each minute. */
export const oneClickGuessBudget = 300;
const browserScript = cachedLinkAsset('./public/links.js');
/** Signed-link pages load their script, styles, fonts and images (`data:` QR codes) from the app only. */
const linkPageDirectives = ["default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "connect-src 'self'", "img-src 'self' data:", "base-uri 'none'",
  "form-action 'self'", "frame-src 'self'", "frame-ancestors 'none'"];
interface PageRoutesOptions {
  /** Whose page it is and how to reach the gym: the read the core public pages use, by default. */
  brandingFor?: (gymId: string) => Promise<Pick<PublicBranding, 'name' | 'logoKey' | 'phone' | 'email' | 'scheme'>>;
  portalInvitations?: PortalInvitationService;
  service: LinkPageService;
  links: Pick<ReturnType<typeof createSignedLinksService>, 'resolve'>;
  receipts: ReturnType<typeof checkoutReceipts>;
  t?: Translator;
  localeFor?: (gymId: string) => string | Promise<string>;
  /** The language of whoever the link's token was made for; without it a page and an answer follow the request's. */
  readerLocale?: (gymId: string, token: string) => Promise<Locale>;
  stylesheet?: () => Promise<string>;
  browserScript?: () => Promise<string>;
}
let configured: PageRoutesOptions | undefined;
/** Runtime supplies real services, canonical payment origins and a stable receipt key. */
export function configureLinkPages(options: LinkPageOptions & { brandingFor?: PageRoutesOptions['brandingFor']; portalInvitations?: PortalInvitationService; receiptKey: Uint8Array; links?: Pick<ReturnType<typeof createSignedLinksService>, 'resolve' | 'readerLocale'>; t?: Translator; localeFor?: PageRoutesOptions['localeFor']; stylesheet?: () => Promise<string>; browserScript?: () => Promise<string> }) {
  const service = createLinkPageService(options), links = options.links ?? createSignedLinksService();
  configured = { service, ...(options.brandingFor ? { brandingFor: options.brandingFor } : {}), ...(options.portalInvitations ? { portalInvitations: options.portalInvitations } : {}), links, receipts: checkoutReceipts(options.receiptKey),
    readerLocale: (gymId, token) => links.readerLocale(gymId, token),
    ...(options.t ? { t: options.t } : {}), ...(options.localeFor ? { localeFor: options.localeFor } : {}), ...(options.stylesheet ? { stylesheet: options.stylesheet } : {}), ...(options.browserScript ? { browserScript: options.browserScript } : {}) };
  return service;
}
export function createLinkRoutes(supplied?: PageRoutesOptions): readonly RouteRegistration[] {
  const options = () => supplied ?? configured ?? (() => { throw new AppError('unavailable', 'Signed-link pages are not configured'); })();
  /** A page with a token is written in its member's language, unless the visitor chose one with the switcher. */
  async function presentation(c: Context<RequestEnvironment>, token?: string) {
    const ctx = c.get('context'), config = options();
    const [gym, password, locale, reader] = await Promise.all([
      (config.brandingFor ?? publicBranding)(ctx.gym.gymId),
      config.portalInvitations?.passwordRequired(ctx.gym.gymId),
      config.localeFor?.(ctx.gym.gymId),
      token && !visitorLanguage(c) ? config.readerLocale?.(ctx.gym.gymId, token) : undefined,
    ]);
    return { now: ctx.clock.now(), timezone: ctx.gym.timezone, t: config.t ?? t, gymName: gym.name, logoKey: gym.logoKey, scheme: gym.scheme,
      contact: { phone: gym.phone ?? null, email: gym.email ?? null },
      portalClaim: config.portalInvitations ? { password: password! } : undefined,
      ...(locale ? { locale } : reader ? { locale: reader.formattingLocale, language: reader.language } : {}) };
  }
  const empty = z.strictObject({});
  const unsubscribeLimit = rateLimit({ sharedKey: 'links.unsubscribe', limit: 30 });
  const unknownOneClicks = failureBudget({ limit: oneClickGuessBudget });
  const json = <T extends z.ZodType>(schema: T) => ({ 200: { description: 'Signed-link result', content: { 'application/json': { schema } } } });
  function protect(entry: RouteRegistration, bearer = true): RouteRegistration {
    return { ...entry, mount(app, authorize) {
      entry.mount(app, permission => async (c, next) => {
        c.header('Cache-Control', 'no-store, private');
        c.header('Referrer-Policy', 'no-referrer');
        c.header('X-Robots-Tag', 'noindex, nofollow');
        c.header('X-Content-Type-Options', 'nosniff');
        if (bearer) {
          const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(c.req.header('authorization') ?? '')?.[1];
          if (!token) throw new AppError('unauthenticated', 'Signed link required');
          // The request's language was set before the bearer was known. The answer is written in the language of the
          // link's reader, as its pages are, unless the visitor chose one with the switcher. Without such a choice, the
          // transaction that resolves the link reads the reader's too.
          const { links, readerLocale } = options();
          const resolved = await links.resolve(c.get('context').gym.gymId, token, undefined,
            { withReader: readerLocale !== undefined && !visitorLanguage(c) });
          if (resolved.status !== 'active') throw new AppError('not_found', 'Link not found');
          c.set('context', { ...c.get('context'), principal: resolved.principal });
          if (readerLocale) return withPrincipalLanguage(c, async () => authorize(permission)(c, next),
            { ownLanguage: async gymId => (resolved.reader ?? await readerLocale(gymId, token)).language });
        }
        return authorize(permission)(c, next);
      });
    } };
  }
  function html(c: Context<RequestEnvironment>, input: Parameters<typeof linkPage>[0], status: 200 | 404 = 200) {
    setPolicy(c, linkPageDirectives);
    const token = c.req.param('token');
    return c.html(linkPage({ ...input, ...(token ? { documentBase: '/l/' + encodeURIComponent(token) + '/documents/' } : {}) }), status);
  }
  // `documentReadLimit` writes the retry page after the handler, in the language the request arrived with: write it
  // again in the context's, which the handler sets to the link's reader once it has resolved one. The limit's own
  // refusal never reaches the handler, so it reads nothing.
  const readerRetryPage: MiddlewareHandler<RequestEnvironment> = async (c, next) => {
    await next();
    const { language, formattingLocale } = c.get('context'), status = c.res.status;
    if (language && formattingLocale && (status === 404 || status === 429)) {
      // The page's wording says to contact the gym only when the gym published a way to, and a shared tablet's says to
      // ask at the gym, as its page does. A failed lookup must not replace the retry page: word it as for no contact.
      const gym = c.req.query('tablet') === '1' ? {}
        : await (options().brandingFor ?? publicBranding)(c.get('context').gym.gymId).catch(() => ({}));
      c.res = withLocale({ language, formattingLocale }, () => documentRetryPage(c, status, undefined, undefined, gym));
    }
  };
  /** Sets the request's language to the link's reader, unless the visitor chose one with the switcher. */
  async function useReaderLanguage(c: Context<RequestEnvironment>, token: string) {
    const readerLocale = options().readerLocale;
    if (readerLocale) await withPrincipalLanguage(c, async () => {},
      { ownLanguage: async gymId => (await readerLocale(gymId, token)).language });
  }
  const textResponses = { 200: { description: 'Signed-link page' }, 404: { description: 'Unavailable signed link' } };
  const publicRoute = (entry: RouteRegistration) => protect(entry, false);
  const result: RouteRegistration[] = [
    protect(route({ ...waiverDocumentReadContracts.link, middleware: documentReadLimit(),
      request: { params: waiverDocumentReadContracts.link.params }, responses: json(waiverDocumentReadContracts.link.response) }, async c =>
      c.json(await options().service.document(c.get('context'), c.req.valid('param').templateId, previewOrigin(c)), 200))),
    // `readerRetryPage` writes a refused frame again with the contact, so the limit's own page needs no lookup.
    publicRoute(route({ method: 'get', path: '/l/{token}/documents/{templateId}', permission: { kind: 'public' }, middleware: [readerRetryPage, documentReadLimit(true, async () => ({}))],
      request: { params: z.strictObject({ token: z.string().max(128), templateId: z.uuid() }) }, responses: { 302: { description: 'Open the waiver document' } } }, async c => {
      const context = c.get('context'), params = c.req.valid('param');
      const resolved = await options().links.resolve(context.gym.gymId, params.token);
      // A used link has a reader too (a tab left open after signing). An unavailable one looks like a made-up token.
      if (resolved.status === 'used') await useReaderLanguage(c, params.token);
      if (resolved.status !== 'active') throw new AppError('not_found', 'Document not found');
      try {
        const result = await options().service.document({ ...context, principal: resolved.principal }, params.templateId, previewOrigin(c));
        if (c.req.query('tablet') !== '1') return c.redirect(result.data.url, 302);
        // The download keeps the tablet's mark, for the retry page its own read limit writes.
        const url = new URL(result.data.url);
        url.searchParams.set('tablet', '1');
        return c.redirect(url.href, 302);
      } catch (error) {
        // Only a refusal that shows the retry page needs the reader's language.
        if (error instanceof AppError && (error.code === 'not_found' || error.code === 'rate_limited'))
          await useReaderLanguage(c, params.token);
        throw error;
      }
    })),
    publicRoute(route({ method: 'get', path: '/l/client.js', permission: { kind: 'public' }, responses: { 200: { description: 'Signed-link progressive enhancement' } } }, async c => {
      c.header('Content-Type', 'text/javascript; charset=utf-8'); return c.body(await (options().browserScript ?? browserScript)());
    })),
    publicRoute(route({ method: 'get', path: '/l/styles.css', permission: { kind: 'public' }, responses: { 200: { description: 'Signed-link styles' } } }, async c => {
      c.header('Content-Type', 'text/css; charset=utf-8');
      return c.body(await (options().stylesheet ?? readSharedStylesheet)());
    })),
    publicRoute(route({ method: 'get', path: '/l/cleared', permission: { kind: 'public' }, responses: textResponses }, async c => {
      deleteAppCookie(c, receiptCookie);
      return html(c, { ...await presentation(c), state: 'cleared' });
    })),
    publicRoute(route({ method: 'get', path: '/l/return', permission: { kind: 'public' }, responses: { 302: { description: 'Return to the signed-link page' }, 404: { description: 'Unavailable return' } } }, async c => {
      const ctx = c.get('context'), receipt = options().receipts.open(readAppCookie(c, receiptCookie), ctx.clock.now(), { gymId: ctx.gym.gymId });
      if (!receipt) return html(c, { ...await presentation(c), state: 'unavailable' }, 404);
      return c.redirect('/l/' + receipt.token + '?returned=1' + (receipt.tablet ? '&tablet=1' : ''), 302);
    })),
    publicRoute(route({ method: 'get', path: '/l/{token}', permission: { kind: 'public' },
      // `lang` is the switcher's parameter: the language middleware reads it, and ignores a tag it doesn't list.
      request: { params: z.object({ token: z.string().max(128) }), query: z.strictObject({ tablet: z.literal('1').optional(), returned: z.literal('1').optional(), lang: z.string().optional() }) }, responses: textResponses }, async c => {
      const ctx = c.get('context'), config = options();
      const token = c.req.valid('param').token;
      const receipt = config.receipts.open(readAppCookie(c, receiptCookie), ctx.clock.now(), { gymId: ctx.gym.gymId });
      const resolution = await config.links.resolve(ctx.gym.gymId, token, receipt?.token === token ? receipt : undefined);
      // A Checkout a portal login started returns to the portal's billing page once the link is complete. An open link
      // keeps its page, whose script confirms the result and returns here; so does a payment still processing, which only
      // the page can explain.
      if (receipt?.token === token && receipt.portal && c.req.valid('query').returned === '1'
        && resolution.status === 'used' && !resolution.processing) {
        deleteAppCookie(c, receiptCookie);
        return c.redirect('/portal/billing', 302);
      }
      // Only a link that opens (or is done) follows its member's language: an unavailable one looks the same as a made-up token.
      const common = { ...await presentation(c, resolution.status === 'active' || resolution.status === 'used' ? token : undefined),
        tablet: c.req.valid('query').tablet === '1' };
      // A payer is often back from Checkout after its webhook has already paid the link, so the browser whose own session
      // paid gets the payment confirmation rather than the generic used-link page. A front-desk tablet keeps that page,
      // which clears itself.
      if (receipt?.token === token && !receipt.tablet && !common.tablet && c.req.valid('query').returned === '1'
        && resolution.status === 'used' && resolution.paid) {
        deleteAppCookie(c, receiptCookie);
        return html(c, { ...common, state: 'paid' });
      }
      if (resolution.status !== 'active') {
        // This is static guidance, never proof a credential or household exists. Other gyms see the same page.
        const replaced = resolution.status === 'not_found' && /^campaign_[A-Za-z0-9_-]{43}$/.test(c.req.valid('param').token);
        return html(c, { ...common, state: resolution.status === 'used' ? 'alreadyDone' : replaced ? 'replaced' : 'unavailable',
          processing: resolution.status === 'used' && Boolean(resolution.processing) }, resolution.status === 'used' ? 200 : 404);
      }
      try {
        const verified = { ...ctx, principal: resolution.principal };
        const data = await config.service.read(verified);
        if (data.purpose === 'sign_waiver' && await config.service.completeWaiverOnOpen(verified))
          return html(c, { ...common, state: 'alreadyDone' });
        const keepCard = await config.service.keepableCard(verified);
        // Completed while this page rendered: the used page, without its processing note until a reload.
        if (keepCard === 'used') return html(c, { ...common, state: 'alreadyDone' });
        return html(c, { ...common, data, keepCard, paymentWaiting: await config.service.paymentWaiting(verified) });
      } catch (error) {
        if (error instanceof AppError && error.code === 'not_found') return html(c, { ...common, state: 'unavailable' }, 404);
        throw error;
      }
    })),
  ];
  // The app's flood limit skips this POST (RFC 8058 providers share source addresses). Valid one-clicks share a large
  // budget (repeating one is harmless); an unknown token is also charged to a per-client budget the size
  // of the flood limit, which refuses that client before any database work once it is spent.
  const oneClick = contracts.oneClickUnsubscribe;
  // A token the contract refuses can't resolve either: charge it and answer the same 404 before the shared counter's
  // database write, which runs ahead of the parameter check.
  const malformedOneClick: MiddlewareHandler<RequestEnvironment> = async (c, next) => {
    if (!oneClick.params.safeParse({ token: c.req.param('token') }).success) {
      unknownOneClicks.charge(c);
      throw new AppError('not_found', 'Link not found');
    }
    await next();
  };
  result.push(publicRoute(route({ ...oneClick, middleware: [unknownOneClicks.check, malformedOneClick, rateLimit({ sharedKey: 'links.unsubscribe.oneClick', limit: 10_000 })],
    request: { params: oneClick.params, query: empty }, responses: json(oneClick.response) }, async c => {
    const ctx = c.get('context'), config = options();
    const resolved = await config.links.resolve(ctx.gym.gymId, c.req.valid('param').token);
    if (resolved.status !== 'active' || resolved.principal.link.purpose !== 'unsubscribe') {
      if (resolved.status === 'not_found') unknownOneClicks.charge(c);
      throw new AppError('not_found', 'Link not found');
    }
    // RFC 8058: mail clients send the one field as multipart/form-data (SHOULD) or URL-encoded (MAY).
    const type = c.req.header('content-type') ?? '';
    const fields = /^multipart\/form-data\s*;/i.test(type) ? [...(await c.req.formData().catch(() => new FormData())).entries()] : [];
    const oneClickBody = /^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i.test(type)
      ? await c.req.text() === 'List-Unsubscribe=One-Click'
      : fields.length === 1 && fields[0]![0] === 'List-Unsubscribe' && fields[0]![1] === 'One-Click';
    if (!oneClickBody) throw new AppError('invalid_request', 'Invalid one-click request');
    await config.service.announcementPreference({ ...ctx, principal: resolved.principal }, true);
    return c.json({ data: { optedOut: true as const } }, 200);
  })));
  const preference = contracts.announcementPreference;
  result.push(protect(route({ ...preference, middleware: unsubscribeLimit,
    request: { query: empty, body: { content: { 'application/json': { schema: preference.body } }, required: true } },
    responses: json(preference.response) }, async c => c.json(preference.response.parse({
      data: await options().service.announcementPreference(c.get('context'), c.req.valid('json').optedOut),
    }), 200))));
  for (const name of ['invoice', 'card', 'waiver', 'onboarding', 'unsubscribe'] as const) {
    const contract = contracts[name];
    result.push(protect(route({ ...contract, request: { query: empty }, responses: json(contract.response) }, async c =>
      c.json(contract.response.parse({ data: await options().service.read(c.get('context')) }), 200))));
  }
  for (const name of ['payInvoice', 'updateCard', 'onboardCard'] as const) {
    const contract = contracts[name];
    result.push(protect(route({ ...contract, request: { query: empty, body: { content: { 'application/json': { schema: empty } }, required: true } },
      responses: { 200: { description: 'Checkout redirect', content: { 'application/json': { schema: contract.response } } },
        503: { description: 'Customer is not linked', content: { 'application/json': { schema: signedLinkCardUnavailableSchema } } } } }, async c => {
      const ctx = c.get('context'), p = linkPrincipal(ctx), config = options();
      try {
        const { session, expiresAt } = await config.service.checkout(ctx);
        const token = c.req.header('authorization')!.slice(7);
        const cookie = config.receipts.seal({ token, gymId: p.gymId, linkId: p.linkId, sessionId: session.id,
          expires: Date.parse(expiresAt), tablet: c.req.header('x-link-tablet') === 'true' });
        // /l/return and /api/links/*/complete share only the root path. The encrypted
        // receipt is HttpOnly and is accepted only with its gym/link binding.
        setAppCookie(c, receiptCookie, cookie, { httpOnly: true, secure: true, sameSite: 'Lax', path: '/',
          maxAge: Math.max(1, Math.floor((Date.parse(expiresAt) - ctx.clock.now().getTime()) / 1000)) });
        return c.json(contract.response.parse({ data: { url: session.url, expiresAt } }), 200);
      } catch (error) {
        if (error instanceof CustomerNotLinked) return c.json({ cardSetupUnavailable: true as const }, 503);
        throw error;
      }
    })));
  }
  for (const name of ['signWaiver', 'onboardWaiver'] as const) {
    const contract = contracts[name];
    result.push(protect(route({ ...contract, request: { query: empty, body: { content: { 'application/json': { schema: contract.body } }, required: true } }, responses: json(contract.response) }, async c =>
      c.json({ data: await options().service.sign(c.get('context'), c.req.valid('json')) }, 200))));
  }
  for (const name of ['uploadWaiver', 'uploadOnboarding'] as const) {
    const contract = actions[name];
    result.push(protect(route({ ...contract, request: { query: empty, body: { content: { 'application/json': { schema: contract.body } }, required: true } }, responses: json(contract.response) }, async c => {
      const input = c.req.valid('json');
      return c.json({ data: await options().service.upload(c.get('context'), input.pngBase64, 'memberId' in input ? input.memberId : undefined) }, 200);
    })));
  }
  for (const name of ['completeInvoice', 'completeCard', 'completeOnboarding'] as const) {
    const contract = actions[name];
    // Only onboarding takes a body: `keepCard` keeps the household's saved default method instead of card setup.
    const body = name === 'completeOnboarding' ? actions.completeOnboarding.body : empty;
    result.push(protect(route({ ...contract, request: { query: empty, body: { content: { 'application/json': { schema: body } }, required: true } }, responses: json(contract.response) }, async c => {
      const ctx = c.get('context'), p = linkPrincipal(ctx), config = options();
      const receipt = config.receipts.open(readAppCookie(c, receiptCookie), ctx.clock.now(), { gymId: p.gymId, linkId: p.linkId });
      const sessionId = receipt?.gymId === p.gymId && receipt.linkId === p.linkId ? receipt.sessionId : null;
      const input: { keepCard?: true } = c.req.valid('json');
      const completed = await config.service.complete(ctx, sessionId, input.keepCard === true);
      if (completed && receipt && p.link.purpose === 'pay_invoice') {
        const resolution = await config.links.resolve(p.gymId, receipt.token, receipt);
        if (resolution.status === 'used' && resolution.processing) {
          // Keep the authenticated receipt for the read-only processing page.
          c.header('Content-Location', '/l/return');
          return c.json({ data: { completed } }, 200);
        }
      }
      if (completed) deleteAppCookie(c, receiptCookie);
      return c.json({ data: { completed } }, 200);
    })));
  }
  const claim = portalAccessContracts.claimOnboarding;
  result.push(protect(route({ ...claim, middleware: rateLimit({ sharedKey: 'links.claim', limit: 10 }), request: { query: empty, body: { required: true, content: { 'application/json': { schema: claim.body } } } }, responses: json(claim.response) }, async c => {
    const ctx = c.get('context'), principal = linkPrincipal(ctx), service = options().portalInvitations;
    if (!service) throw new AppError('unavailable', 'Portal invitations are not configured');
    return c.json(await service.claimOnboarding(principal.gymId, principal.linkId, c.req.valid('json'), ctx.clock), 200);
  })));
  return result;
}
export const routes = createLinkRoutes();
