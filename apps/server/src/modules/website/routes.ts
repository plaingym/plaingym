// SPDX-License-Identifier: AGPL-3.0-only
import { z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { AppError, listedLanguage, type RoutePermission, type Translator } from '@plaingym/shared';
import { websiteContracts } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { cspNonce, setPolicy } from '../../core/csp.js';
import { privatesOn } from '../../public/pages/page.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { createWebsiteService, type SitePart, type WebsiteOptions, type WebsiteService } from './service.js';
import { extraPagePath, pagePath, previewLinks, renderSitePage, sitePages, siteThemeCss, siteThemeVersion, sourceGuardVersion, viewPath,
  type ExtraPage, type SitePage } from './site.page.js';
import { sourceGuardCss } from './design.css.js';
import { createDesignService, type DesignService } from './design.service.js';
import { createDesignRoutes, createDesignSettingsRoutes, type DesignRouteOptions } from './design.routes.js';
import { designKit } from './design.kit.js';
import { createBrandFonts, registerBrandFonts } from '../../areas/settings/brand-fonts.js';
import { readSharedStylesheet } from '../../public/links/assets.js';
import { coachParamsSchema, photoParamsSchema, removeLogoRequestSchema, updateWebsiteRequestSchema, uploadLogoRequestSchema,
  uploadPhotoRequestSchema, websiteSettingsResponseSchema } from './content.js';
import { createContextTranslator } from '../../core/language.js';
import { languageChoices } from '../../public/language.page.js';

type Ctx = Context<RequestEnvironment>;
export interface WebsiteRouteOptions {
  readonly service: WebsiteService;
  /** The gym's website designs; without it the design routes fail closed. */
  readonly designs?: DesignService;
  /** The gym's canonical origin (the runtime's `originFor`); defaults to the request's own origin. */
  readonly origin?: (context: Ctx) => string;
  readonly t?: Translator;
  /** The shared public stylesheet the design kit holds; defaults to the built one. */
  readonly stylesheet?: () => Promise<string>;
}
const translator = createContextTranslator();
let configured: WebsiteRouteOptions | undefined;
/** The runtime supplies gym uploads and the canonical origin; until then the module's routes fail closed. */
export function configureWebsite(options: WebsiteOptions & { origin?: WebsiteRouteOptions['origin']; t?: Translator }) {
  const { origin, t, ...service } = options;
  const designs = createDesignService(service);
  configured = { service: createWebsiteService(service), designs, ...(origin ? { origin } : {}), ...(t ? { t } : {}) };
  // The brand's heading and body font may be one of the fonts uploaded to the design; core keeps its own copy.
  registerBrandFonts(createBrandFonts({ ...service, find: designs.font }));
  return configured.service;
}

/**
 * The pages run no script: the one inline element, the structured-data block, carries the response's nonce. Styles,
 * images and fonts (a design's uploaded `woff2` files) come only from the app's origin.
 */
const siteDirectives = (nonce: string) => [`default-src 'none'`, `script-src 'nonce-${nonce}'`, `style-src 'self'`, `img-src 'self'`,
  `font-src 'self'`, `base-uri 'none'`, `form-action 'self'`, `frame-ancestors 'none'`];
const parts: Record<SitePage, readonly SitePart[]> = {
  home: ['programs'], programs: ['programs', 'classes'], schedule: ['programs', 'classes', 'sessions'], plans: ['plans'], coaches: ['coaches'], contact: [],
};
const allParts: readonly SitePart[] = [...new Set(Object.values(parts).flat())];
const originFor = (c: Ctx, config: WebsiteRouteOptions) => (config.origin ?? ((context: Ctx) => new URL(context.req.url).origin))(c);
const publicAccess: RoutePermission = { kind: 'public' };
const tooLarge = bodyLimit({ maxSize: 720_000, onError: () => { throw new AppError('invalid_request', 'Request too large'); } });
const settingsResponses = { 200: { description: 'Website settings', content: { 'application/json': { schema: websiteSettingsResponseSchema } } } };
const json = <T extends z.ZodType>(schema: T) => ({ body: { required: true, content: { 'application/json': { schema } } } });

function staff(c: Ctx): MutationContext {
  const { principal, gym } = c.get('context');
  if (principal.kind !== 'staff' || principal.gymId !== gym.gymId) throw new AppError('not_found', 'Gym not found');
  return { gymId: gym.gymId, actor: { kind: 'user', userId: principal.userId } };
}
const image = (c: Ctx, file: { stream: ReadableStream | Uint8Array; contentType: string }, cacheControl = 'public, max-age=3600') => {
  // The caller sets the cache policy: public photos are cached briefly so a removed one does not linger; the private staff preview passes 'no-store'.
  c.header('Cache-Control', cacheControl); c.header('X-Content-Type-Options', 'nosniff'); c.header('Content-Type', file.contentType);
  return c.body(file.stream as ReadableStream);
};
const stylesheet = (c: Ctx, css: string, cacheControl: string) => {
  c.header('Content-Type', 'text/css; charset=utf-8'); c.header('X-Content-Type-Options', 'nosniff'); c.header('Cache-Control', cacheControl);
  return c.body(css);
};

const unconfigured = (): never => { throw new AppError('unavailable', 'The website is not configured'); };
/**
 * One website page under the website's own policy: a built-in page, or one of the design's extra pages (404 when the
 * design doesn't have it). The admin's preview isn't kept, and shows the draft, when there is one, in place of the
 * published design.
 */
async function renderPage(c: Ctx, config: WebsiteRouteOptions, page: SitePage | ExtraPage, preview = false) {
  const gym = c.get('context').gym, nonce = cspNonce(c);
  const site = typeof page === 'string' ? await config.service.site(gym.gymId, parts[page], { preview, hero: page === 'home' })
    : await config.service.site(gym.gymId, [], { preview, slug: page.slug });
  if (typeof page !== 'string' && !site.design?.page) throw new AppError('not_found', 'Page not found');
  setPolicy(c, siteDirectives(nonce));
  c.header('Cache-Control', preview ? 'no-store' : 'no-cache'); c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  // The preview's addresses are staff-only, so its theme, photos, menu and language links work while the website is off.
  return c.html(renderSitePage({ page, site, t: config.t ?? translator, origin: originFor(c, config), nonce, privates: privatesOn(c.get('context')),
    languages: languageChoices(c, preview ? previewLinks.page(page) : undefined), addressLanguage: listedLanguage(c.req.query('lang')),
    ...(preview ? { links: previewLinks } : {}) }), 200);
}
/**
 * The design kit: every page as the admin's preview shows it (the draft's header, footer, home banner and extra pages,
 * or the published design's without a draft), the draft's (or published) stylesheet and files, and the default theme.
 */
async function kit(c: Ctx, config: WebsiteRouteOptions, gymId: string) {
  const designs = config.designs ?? unconfigured();
  const [site, design, stylesheet] = await Promise.all([config.service.site(gymId, allParts, { preview: true, hero: true }), designs.source(gymId),
    (config.stylesheet ?? readSharedStylesheet)()]);
  // Each extra page reads what its own HTML shows. A page removed between the reads is left out.
  const extras = (await Promise.all((site.design?.pages ?? []).map((page) => config.service.site(gymId, [], { preview: true, slug: page.slug }))))
    .flatMap((extra) => extra.design?.page ? [extra] : []);
  return designKit({ design, stylesheet, extras, languages: (page) => languageChoices(c, viewPath(page)),
    page: { site, t: config.t ?? translator, origin: originFor(c, config), privates: privatesOn(c.get('context')) } });
}
const designRoutes = (options: () => WebsiteRouteOptions): DesignRouteOptions => ({
  designs: () => options().designs ?? unconfigured(), preview: (c, page) => renderPage(c, options(), page, true),
  kit: (c, gymId) => kit(c, options(), gymId) });
/** An extra page's address; a slug that can't be one finds no page. */
const extraParams = z.object({ slug: z.string().max(100) });

export function createWebsiteRoutes(supplied?: WebsiteRouteOptions): readonly RouteRegistration[] {
  const options = () => supplied ?? configured ?? unconfigured();
  const originOf = (c: Ctx) => originFor(c, options());
  return [
    ...sitePages.map((page) => route({ method: 'get', path: pagePath(page), permission: publicAccess,
      responses: { 200: { description: `Website ${page} page` } } }, (c) => renderPage(c, options(), page))),
    route({ method: 'get', path: '/p/{slug}', permission: publicAccess, request: { params: extraParams },
      responses: { 200: { description: 'One of the published design\'s extra pages' } } }, (c) => renderPage(c, options(), { slug: c.req.valid('param').slug })),
    ...createDesignRoutes(designRoutes(options)),
    route({ method: 'get', path: '/website/theme.css', permission: publicAccess, responses: { 200: { description: 'Website colors' } } }, async (c) => {
      const site = await options().service.site(c.get('context').gym.gymId);
      // Only the content hash names these exact colors; missing or stale versions revalidate.
      return stylesheet(c, siteThemeCss(site.gym.primaryColor), c.req.query('v') === siteThemeVersion(site.gym.primaryColor) ? 'public, max-age=31536000, immutable' : 'no-cache');
    }),
    // The app's own guard of the Source code link's strip, the same for every gym; pages with a design link it first.
    route({ method: 'get', path: '/website/source-link.css', permission: publicAccess, responses: { 200: { description: 'The Source code link strip' } } }, (c) =>
      stylesheet(c, sourceGuardCss, c.req.query('v') === sourceGuardVersion ? 'public, max-age=31536000, immutable' : 'no-cache')),
    route({ method: 'get', path: '/website/photos/{photoId}', permission: publicAccess, request: { params: photoParamsSchema },
      responses: { 200: { description: 'Website photo' } } }, async (c) =>
      image(c, await options().service.photo(c.get('context').gym.gymId, c.req.valid('param').photoId))),
    route({ method: 'get', path: '/website/coaches/{staffProfileId}/photo', permission: publicAccess, request: { params: coachParamsSchema },
      responses: { 200: { description: 'A public coach profile photo' } } }, async (c) =>
      image(c, await options().service.coachPhoto(c.get('context').gym.gymId, c.req.valid('param').staffProfileId))),
    route({ method: 'get', path: '/sitemap.xml', permission: publicAccess, responses: { 200: { description: 'Website sitemap' } } }, async (c) => {
      const site = await options().service.site(c.get('context').gym.gymId), origin = originOf(c), modified = site.gym.updatedAt.slice(0, 10);
      const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      // The published design's extra pages follow the built-in ones.
      const paths = [...sitePages.map(pagePath), ...(site.design?.pages ?? []).map((page) => extraPagePath(page.slug))];
      c.header('Content-Type', 'application/xml; charset=utf-8'); c.header('Cache-Control', 'no-cache');
      return c.body('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
        + paths.map((path) => `<url><loc>${escape(origin + path)}</loc><lastmod>${modified}</lastmod></url>\n`).join('') + '</urlset>\n');
    }),
    route({ method: 'get', path: '/robots.txt', permission: publicAccess, responses: { 200: { description: 'Crawler rules' } } }, (c) => {
      c.header('Content-Type', 'text/plain; charset=utf-8'); c.header('Cache-Control', 'no-cache');
      return c.body(['User-agent: *', ...['/admin', '/portal', '/kiosk', '/api/', '/l/', '/login', '/setup'].map((path) => 'Disallow: ' + path),
        'Allow: /', '', 'Sitemap: ' + originOf(c) + '/sitemap.xml', ''].join('\n'));
    }),
  ];
}

/** Administrative preparation remains available before the public site is enabled. */
export function createWebsiteSettingsRoutes(supplied?: WebsiteRouteOptions): readonly RouteRegistration[] {
  const options = () => supplied ?? configured ?? unconfigured();
  const settingsData = async (c: Ctx, data: Promise<z.infer<typeof websiteSettingsResponseSchema>['data']>) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ data: await data }, 200);
  };
  return [
    route({ method: 'get', path: '/api/website/photos/{photoId}', permission: { kind: 'staff', capability: 'settings.manage' },
      request: { params: photoParamsSchema }, responses: { 200: { description: 'Private website photo preview' } } }, async (c) => {
      const { gymId } = staff(c);
      return image(c, await options().service.photo(gymId, c.req.valid('param').photoId), 'no-store');
    }),
    // The gym's colors for the admin's preview, which links this in place of the public `/website/theme.css`.
    route({ method: 'get', path: '/api/website/theme.css', permission: { kind: 'staff', capability: 'settings.manage' },
      responses: { 200: { description: 'Website colors for the private preview' } } }, async (c) =>
      stylesheet(c, siteThemeCss((await options().service.site(staff(c).gymId)).gym.primaryColor), 'no-store')),
    // The preview's copy of `/website/source-link.css`, which answers only while the website is on.
    route({ method: 'get', path: '/api/website/source-link.css', permission: { kind: 'staff', capability: 'settings.manage' },
      responses: { 200: { description: 'The Source code link strip for the private preview' } } }, (c) => {
      staff(c); return stylesheet(c, sourceGuardCss, 'no-store');
    }),
    route({ ...websiteContracts.get, responses: settingsResponses }, async (c) => {
      staff(c); return settingsData(c, options().service.settings(c.get('context').gym.gymId));
    }),
    route({ ...websiteContracts.update, request: json(updateWebsiteRequestSchema), responses: settingsResponses }, async (c) =>
      settingsData(c, options().service.update(staff(c), c.req.valid('json')))),
    route({ ...websiteContracts.uploadPhoto, middleware: tooLarge, request: json(uploadPhotoRequestSchema), responses: settingsResponses },
      async (c) => settingsData(c, options().service.uploadPhoto(staff(c), c.req.valid('json')))),
    route({ ...websiteContracts.uploadLogo, middleware: tooLarge, request: json(uploadLogoRequestSchema), responses: settingsResponses },
      async (c) => settingsData(c, options().service.uploadLogo(staff(c), c.req.valid('json')))),
    route({ ...websiteContracts.removeLogo, request: json(removeLogoRequestSchema), responses: settingsResponses },
      async (c) => settingsData(c, options().service.removeLogo(staff(c), c.req.valid('json')))),
    ...createDesignSettingsRoutes(designRoutes(options)),
  ];
}
export const settingsRoutes = createWebsiteSettingsRoutes();
export const routes = createWebsiteRoutes();
