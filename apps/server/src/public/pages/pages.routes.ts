// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { AppError, type Translator } from '@plaingym/shared';
import { brandingContracts, maxDisplayBackgroundBytes, publicContracts as contracts, paginationSchema, publicTrialRequestSchema,
  waiverDocumentReadContracts, waiverSignerSchema } from '@plaingym/shared/contracts';
import { route, type RouteRegistration } from '../../core/registry.js';
import { joinPhone } from '@plaingym/shared/phone-countries';
import { rateLimit } from '../../core/rate-limit.js';
import type { RequestEnvironment } from '../../core/context.js';
import { isPublicIntakeRefusal, publicIntakeRefusal } from '../../core/rate-limit-intake.js';
import { previewOrigin } from '../../areas/waivers/document-delivery.js';
import { documentReadLimit } from '../../areas/waivers/document-read.js';
import { setPolicy } from '../../core/csp.js';
import { readSharedStylesheet } from '../links/assets.js';
import { checkSigners, createPublicPagesService, type PublicPagesOptions, type PublicPagesService } from './service.js';
import { contactKey, intakePage, privatesOn, publicPageDirectives } from './page.js';
import { brandScreens } from './theme.js';
import { readBrandFont } from './brand-images.js';
import { publicBrowserScript } from './browser.js';
import { namesRefusedFields } from './refused-fields.js';
import { intakeFieldProblems } from './intake.form.js';
import { configureDropInCleanup } from './pages.jobs.js';
import { createContextTranslator } from '../../core/language.js';
import { languageChoices, visitorLanguage } from '../language.page.js';

const translator = createContextTranslator();
/** What each page's shell takes from the request: the footer's private lesson link and the language switcher. */
const chrome = (ctx: Context<RequestEnvironment>) => ({ privates: privatesOn(ctx.get('context')), languages: languageChoices(ctx) });
interface PublicRoutesOptions { service: PublicPagesService; t?: Translator; stylesheet?: () => Promise<string>; font?: (file: string) => Promise<Uint8Array> }
let configured: PublicRoutesOptions | undefined;
export function readPublicStylesheet(options = configured) {
  return (options?.stylesheet ?? readSharedStylesheet)();
}
/** Integration supplies the same waiver/upload service and gym mail used by signed links. */
export function configurePublicPages(options: PublicPagesOptions & { t?: Translator; stylesheet?: () => Promise<string> }) {
  const service = createPublicPagesService(options);
  configureDropInCleanup(service.cleanup);
  configured = { service, ...(options.t ? { t: options.t } : {}), ...(options.stylesheet ? { stylesheet: options.stylesheet } : {}) };
  return service;
}
const optionsFrom = (supplied: PublicRoutesOptions | undefined) => () =>
  supplied ?? configured ?? (() => { throw new AppError('unavailable', 'Public pages are not configured'); })();
export function createPublicRoutes(supplied?: PublicRoutesOptions): readonly RouteRegistration[] {
  const options = optionsFrom(supplied);
  const budget = rateLimit({ sharedKey: 'public.submissions', ipv6Prefix: 56, limit: 10, windowMs: 15 * 60_000 });
  const admissionBudget = rateLimit({ sharedKey: 'public.admissions', ipv6Prefix: 56, limit: 10, windowMs: 15 * 60_000 });
  async function intake<T>(ctx: Context<RequestEnvironment>, work: () => Promise<T>) {
    try { return await work(); }
    catch (error) { throw (await refusal(error, ctx))?.error ?? error; }
  }
  /** The refusal for a full intake; the gym's contact is looked up only then, to word the message with or without it. */
  async function refusal(error: unknown, ctx: Context<RequestEnvironment>) {
    const t = options().t ?? translator;
    if (!isPublicIntakeRefusal(error)) return undefined;
    // A failed lookup must not replace the refusal: word it as for a gym with no contact.
    const contact = await options().service.contact(ctx.get('context').gym.gymId).catch(() => ({}));
    return publicIntakeRefusal(error, ctx, t('public/pages:' + contactKey('intakeLimited', contact)), t('public/pages:retry'));
  }
  const bounded = bodyLimit({ maxSize: 1024 * 1024, onError: () => { throw new AppError('invalid_request', 'Request too large'); } });
  const json = <T extends z.ZodType>(schema: T) => ({ 200: { description: 'Public page response', content: { 'application/json': { schema } } } });
  const pages = { 200: { description: 'Public gym page' }, 400: { description: 'Please check the request' } };
  const protect = (entry: RouteRegistration): RouteRegistration => ({ ...entry, mount(app, authorize) {
    entry.mount(app, permission => async (ctx, next) => {
      ctx.header('Cache-Control', 'no-store'); ctx.header('Referrer-Policy', 'no-referrer'); ctx.header('X-Content-Type-Options', 'nosniff');
      setPolicy(ctx, publicPageDirectives);
      return authorize(permission)(ctx, next);
    });
  } });
  const result: RouteRegistration[] = [
    route({ ...waiverDocumentReadContracts.public, middleware: documentReadLimit(ctx => ctx.req.query('view') === '1', gymId => options().service.contact(gymId)),
      request: { params: waiverDocumentReadContracts.public.params, query: waiverDocumentReadContracts.public.query },
      responses: { ...json(waiverDocumentReadContracts.public.response), 302: { description: 'Open the waiver document' } } }, async ctx => {
      const result = await options().service.document(ctx.get('context').gym.gymId, ctx.req.valid('param').templateId, previewOrigin(ctx));
      return ctx.req.valid('query').view === '1' ? ctx.redirect(result.data.url, 302) : ctx.json(result, 200);
    }),
    route({ ...contracts.config, responses: json(contracts.config.response) }, async ctx => ctx.json(await options().service.config(ctx.get('context').gym.gymId), 200)),
    route({ ...contracts.waivers, request: { query: paginationSchema }, responses: json(contracts.waivers.response) }, async ctx =>
      ctx.json(await options().service.templates(ctx.get('context').gym.gymId, ctx.req.valid('query')), 200)),
    route({ ...contracts.trial, middleware: [budget, bounded, namesRefusedFields(contracts.trial.body)], request: { body: { required: true, content: { 'application/json': { schema: contracts.trial.body } } } }, responses: json(contracts.trial.response) }, async ctx => {
      const context = ctx.get('context');
      return ctx.json(await intake(ctx, () => options().service.trial(context.gym.gymId, ctx.req.valid('json'), context.gym.timezone, context.requestId, visitorLanguage(ctx))), 200);
    }),
    route({ ...contracts.dropIn, middleware: [budget, bounded, namesRefusedFields(contracts.dropIn.body)], request: { body: { required: true, content: { 'application/json': { schema: contracts.dropIn.body } } } }, responses: json(contracts.dropIn.response) }, async ctx => {
      const context = ctx.get('context'); return ctx.json(await options().service.dropIn(context.gym.gymId, ctx.req.valid('json'), context.gym.timezone, context.clientIp ?? 'unknown', context.requestId), 200);
    }),
    route({ ...contracts.dropInAdmission, middleware: [admissionBudget, bounded, namesRefusedFields(contracts.dropInAdmission.body)],
      request: { body: { required: true, content: { 'application/json': { schema: contracts.dropInAdmission.body } } } },
      responses: json(contracts.dropInAdmission.response) }, async ctx => {
      const context = ctx.get('context'); return ctx.json(await intake(ctx, () => options().service.admit(context.gym.gymId, ctx.req.valid('json'), context.gym.timezone, visitorLanguage(ctx))), 200);
    }),
    route({ method: 'get', path: '/public/pages/client.js', permission: { kind: 'public' }, responses: { 200: { description: 'Progressive form enhancement' } } }, ctx => {
      ctx.header('Content-Type', 'text/javascript; charset=utf-8'); return ctx.body(publicBrowserScript);
    }),
    route({ method: 'get', path: '/public/pages/styles.css', permission: { kind: 'public' }, responses: { 200: { description: 'Shared public styles' } } }, async ctx => {
      ctx.header('Content-Type', 'text/css; charset=utf-8'); return ctx.body(await readPublicStylesheet(options()));
    }),
    route({ method: 'get', path: '/public/pages/theme.css', permission: { kind: 'public' }, responses: { 200: { description: 'Gym colors and brand' } } }, async ctx => {
      const screen = brandScreens.find(name => name === ctx.req.query('screen')) ?? 'page';
      ctx.header('Content-Type', 'text/css; charset=utf-8'); return ctx.body(await options().service.brandCss(ctx.get('context').gym.gymId, screen));
    }),
    route({ method: 'get', path: '/public/pages/fonts/{file}', permission: { kind: 'public' },
      request: { params: z.object({ file: z.string().regex(/^[a-z]+-latin(-ext)?\.woff2$/) }) }, responses: { 200: { description: 'Bundled brand font' } } }, async ctx => {
      const font = await (options().font ?? readBrandFont)(ctx.req.valid('param').file);
      ctx.header('Cache-Control', 'public, max-age=86400');
      ctx.header('Content-Type', 'font/woff2'); return ctx.body(new Uint8Array(font));
    }),
    route({ method: 'get', path: '/public/pages/brand-font/{version}', permission: { kind: 'public' },
      request: { params: z.object({ version: z.string().regex(/^[0-9a-f-]{36}$/) }) }, responses: { 200: { description: 'The gym\'s uploaded brand font' } } }, async ctx => {
      const font = await options().service.brandFont(ctx.get('context').gym.gymId, ctx.req.valid('param').version);
      ctx.header('Cache-Control', 'public, max-age=31536000, immutable'); ctx.header('X-Content-Type-Options', 'nosniff');
      ctx.header('Content-Type', 'font/woff2'); return ctx.body(font);
    }),
    route({ method: 'get', path: '/public/pages/display-background/{version}', permission: { kind: 'public' },
      request: { params: z.object({ version: z.string().regex(/^[0-9a-f-]{36}$/) }) }, responses: { 200: { description: 'Display background image' } } }, async ctx => {
      const image = await options().service.displayBackground(ctx.get('context').gym.gymId, ctx.req.valid('param').version);
      ctx.header('Cache-Control', 'public, max-age=31536000, immutable');
      ctx.header('Content-Type', image.contentType); return ctx.body(image.stream);
    }),
    route({ method: 'get', path: '/public/pages/logo/{version}', permission: { kind: 'public' },
      request: { params: z.object({ version: z.string().regex(/^[0-9a-f]{12}$/) }) }, responses: { 200: { description: 'Gym logo' } } }, async ctx => {
      const logo = await options().service.logo(ctx.get('context').gym.gymId, ctx.req.valid('param').version);
      ctx.header('Cache-Control', 'public, max-age=31536000, immutable');
      ctx.header('Content-Type', logo.contentType); return ctx.body(logo.stream);
    }),
  ];
  for (const kind of ['trial', 'drop-in'] as const) {
    for (const received of [false, true]) {
      result.push(route({ method: 'get', path: '/' + kind + (received ? '/received' : ''), permission: { kind: 'public' }, responses: pages }, async ctx => {
        const context = ctx.get('context'), config = options(), data = (await config.service.config(context.gym.gymId)).data;
        let templates: Awaited<ReturnType<PublicPagesService['required']>> = [], unavailable = false;
        if (!received && kind === 'drop-in') {
          try { templates = await config.service.required(context.gym.gymId); }
          catch (error) { if (!(error instanceof AppError) || error.code !== 'unavailable') throw error; unavailable = true; }
        }
        return ctx.html(intakePage({ ...data, kind, templates, t: config.t ?? translator, ...chrome(ctx),
          ...(received ? { state: 'received' } : unavailable ? { state: 'unavailable' } : {}) }), 200);
      }));
    }
    // Native forms work without JavaScript; drop-ins can select a PNG instead of drawing.
    result.push(route({ method: 'post', path: '/' + kind, permission: { kind: 'public' }, middleware: [budget, bounded], responses: pages }, async ctx => {
      const context = ctx.get('context'), config = options();
      let submitted: FormData | undefined;
      try {
        const contentType = ctx.req.header('content-type')?.split(';')[0]?.trim().toLowerCase();
        if (contentType !== 'application/x-www-form-urlencoded' && contentType !== 'multipart/form-data')
          throw new AppError('invalid_request', 'Expected a form submission');
        const fields = await ctx.req.raw.formData().catch(() => { throw new AppError('invalid_request', 'Invalid form submission'); });
        submitted = fields;
        const value = (name: string) => String(fields.get(name) ?? '');
        const phone = joinPhone(value('phoneCountry'), value('phone'));
        const input = publicTrialRequestSchema.parse({ contact: { name: value('contactName'), email: value('email'), ...(phone ? { phone } : {}) },
          member: { firstName: value('firstName'), lastName: value('lastName'), dateOfBirth: value('dateOfBirth') }, honeypot: value('honeypot') });
        if (kind === 'trial') await config.service.trial(context.gym.gymId, input, context.gym.timezone, context.requestId, visitorLanguage(ctx));
        else {
          const templates = await config.service.required(context.gym.gymId);
          // Check the signers before admitting, so a refused name or relationship leaves no admission behind.
          const signers = templates.map((_template, i) => waiverSignerSchema.parse(value(`waiver-${i}-kind`) === 'guardian'
            ? { kind: 'guardian', name: value(`waiver-${i}-name`), relationship: value(`waiver-${i}-relationship`) }
            : { kind: 'self', name: value(`waiver-${i}-name`) }));
          checkSigners(signers.map(signer => ({ signer })));
          const signatures = await Promise.all(templates.map(async (_template, i) => {
            const file = fields.get(`waiver-${i}-image`);
            if (!(file instanceof File) || !file.size || file.size > 256 * 1024 || value(`waiver-${i}-consent`) !== 'on') throw new AppError('invalid_request', 'Signature and consent required');
            return { templateId: value(`waiver-${i}-template`), templateVersion: Number(value(`waiver-${i}-version`)), pngBase64: Buffer.from(await file.arrayBuffer()).toString('base64') };
          }));
          const images = await config.service.admit(context.gym.gymId, { ...input, signatures, signers }, context.gym.timezone, visitorLanguage(ctx));
          await config.service.dropIn(context.gym.gymId, { ...input, waivers: images.data.map((image, i) => ({ ...image,
            signer: signers[i], consent: true })) }, context.gym.timezone, context.clientIp ?? 'unknown', context.requestId);
        }
        return ctx.html(intakePage({ ...(await config.service.config(context.gym.gymId)).data, kind, t: config.t ?? translator, ...chrome(ctx),
          languages: languageChoices(ctx, `/${kind}/received`), state: 'received' }), 200);
      } catch (error) {
        const refused = await refusal(error, ctx);
        if (refused)
          return ctx.html(intakePage({ ...(await config.service.config(context.gym.gymId)).data, kind, t: config.t ?? translator, ...chrome(ctx),
            state: refused.state }), 429);
        if (!(error instanceof z.ZodError) && !(error instanceof AppError && error.code === 'invalid_request')) throw error;
        const page = { ...(await config.service.config(context.gym.gymId)).data, kind, t: config.t ?? translator, ...chrome(ctx) };
        const templates = kind === 'trial' ? [] : await config.service.required(context.gym.gymId).catch((cause: unknown) => {
          if (cause instanceof AppError && cause.code === 'unavailable') return null;
          throw cause;
        });
        // A post that couldn't be read, or a drop-in with no documents to sign, has no form to show again.
        if (!submitted || !templates) return ctx.html(intakePage({ ...page, state: 'failed' }), 400);
        const values = Object.fromEntries([...submitted].filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
        return ctx.html(intakePage({ ...page, templates,
          refused: { values, problems: await intakeFieldProblems(submitted, templates, context.clock.now(), context.gym.timezone) } }), 400);
      }
    }));
  }
  return result.map(protect);
}
/** The staff side of the brand's display background; the image itself is public, like the logo. */
export function createDisplayBackgroundRoutes(supplied?: PublicRoutesOptions): readonly RouteRegistration[] {
  const options = optionsFrom(supplied);
  const { uploadDisplayBackground: upload, removeDisplayBackground: remove } = brandingContracts;
  const tooLarge = bodyLimit({ maxSize: Math.ceil(maxDisplayBackgroundBytes / 3) * 4 + 1024,
    onError: () => { throw new AppError('invalid_request', 'Request too large'); } });
  const staff = (ctx: Context<RequestEnvironment>) => {
    const { principal, gym } = ctx.get('context');
    if (principal.kind !== 'staff' || principal.gymId !== gym.gymId) throw new AppError('not_found', 'Gym not found');
    ctx.header('Cache-Control', 'no-store');
    return { gymId: gym.gymId, actor: { kind: 'user' as const, userId: principal.userId } };
  };
  const json = <T extends z.ZodType>(schema: T) => ({ 200: { description: 'Gym settings', content: { 'application/json': { schema } } } });
  const body = <T extends z.ZodType>(schema: T) => ({ body: { required: true, content: { 'application/json': { schema } } } });
  return [
    route({ ...upload, middleware: tooLarge, request: body(upload.body), responses: json(upload.response) }, async ctx => {
      const context = staff(ctx);
      return ctx.json({ data: await options().service.displayBackgrounds.upload(context, ctx.req.valid('json')) }, 200);
    }),
    route({ ...remove, request: body(remove.body), responses: json(remove.response) }, async ctx => {
      const context = staff(ctx);
      return ctx.json({ data: await options().service.displayBackgrounds.remove(context, ctx.req.valid('json')) }, 200);
    }),
  ];
}
/**
 * `/` is the website module's home page while the gym has the website on; with it off, visitors go to the member
 * portal. Mounted before every other route (`order`), this hands the request on while the website is on. Core names
 * no module code here: it reads only the gym's enabled modules.
 */
export function createRootRedirect(): RouteRegistration {
  const entry = route({ method: 'get', path: '/', permission: { kind: 'public' }, responses: { 302: { description: 'The member portal' } } },
    ctx => ctx.redirect('/portal', 302));
  return { ...entry, id: 'GET / (portal redirect)', order: -1, mount(app, authorize) {
    app.get('/', async (ctx, next) => {
      if (ctx.get('context').gym.enabledModules.has('website')) return next();
      await authorize(entry.definition.permission)(ctx, async () => { ctx.res = ctx.redirect('/portal', 302); });
      return ctx.res;
    });
  } };
}
export const routes = [...createPublicRoutes(), ...createDisplayBackgroundRoutes(), createRootRedirect()];
