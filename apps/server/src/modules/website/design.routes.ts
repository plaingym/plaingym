// SPDX-License-Identifier: AGPL-3.0-only
import { z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { AppError, type RoutePermission } from '@plaingym/shared';
import { websiteContracts, websiteDesignResponseSchema } from '@plaingym/shared/contracts';
import type { RequestEnvironment } from '../../core/context.js';
import type { MutationContext } from '../../core/interfaces/common.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import type { DesignService } from './design.service.js';
import { sitePages, type SitePage } from './site.page.js';

type Ctx = Context<RequestEnvironment>;
type Design = { readonly href: string; readonly mode: 'extend' | 'replace' } | null;
export interface DesignRouteOptions {
  readonly designs: () => DesignService;
  /** Renders a website page with the given design stylesheet (absent: the published one), under the website's own policy (`routes.ts`). */
  readonly preview: (c: Ctx, page: SitePage, design: Design | undefined) => Promise<Response>;
  /** The design kit's zip for the request's gym (`routes.ts`). */
  readonly kit: (c: Ctx, gymId: string) => Promise<ReadableStream<Uint8Array>>;
}

const publicAccess: RoutePermission = { kind: 'public' };
const manage: RoutePermission = { kind: 'staff', capability: 'settings.manage' };
/** A content-hashed asset file: 32 hex characters and a known extension. */
const fileParams = z.object({ file: z.string().regex(/^[a-f0-9]{32}\.(png|jpg|webp|woff2)$/) });
/** The draft stylesheet's version in its preview address, which changes whenever the draft does. */
const versionParams = z.object({ version: z.string().regex(/^[a-f0-9]{12}$/) });
const previewQuery =z.object({ page: z.enum(sitePages as [SitePage, ...SitePage[]]).optional() });
const refusedBody = (maxSize: number) => bodyLimit({ maxSize, onError: () => { throw new AppError('invalid_request', 'Request too large'); } });
const designResponses = { 200: { description: 'The website design', content: { 'application/json': { schema: websiteDesignResponseSchema } } } };
const json = <T extends z.ZodType>(schema: T) => ({ body: { required: true, content: { 'application/json': { schema } } } });

function staff(c: Ctx): MutationContext {
  const { principal, gym } = c.get('context');
  if (principal.kind !== 'staff' || principal.gymId !== gym.gymId) throw new AppError('not_found', 'Gym not found');
  return { gymId: gym.gymId, actor: { kind: 'user', userId: principal.userId } };
}
const stylesheet = (c: Ctx, css: string, cacheControl: string) => {
  c.header('Content-Type', 'text/css; charset=utf-8'); c.header('X-Content-Type-Options', 'nosniff'); c.header('Cache-Control', cacheControl);
  return c.body(css);
};
/** Asset names are content hashes, so a public one never changes; the draft's are private and not kept. */
const file = (c: Ctx, asset: { stream: ReadableStream; contentType: string }, cacheControl: string) => {
  c.header('Content-Type', asset.contentType); c.header('X-Content-Type-Options', 'nosniff'); c.header('Cache-Control', cacheControl);
  return c.body(asset.stream);
};

/** The published design's stylesheet and assets. They sit with the website's other public routes, behind the gym's switch. */
export function createDesignRoutes(options: DesignRouteOptions): readonly RouteRegistration[] {
  return [
    route({ method: 'get', path: '/website/style.css', permission: publicAccess, responses: { 200: { description: 'The published design stylesheet' } } }, async (c) => {
      const { css, version } = await options.designs().stylesheet(c.get('context').gym.gymId, 'published');
      // Only the address naming this exact version is kept for good; an older page's address revalidates.
      return stylesheet(c, css, c.req.query('v') === version ? 'public, max-age=31536000, immutable' : 'no-cache');
    }),
    route({ method: 'get', path: '/website/assets/{file}', permission: publicAccess, request: { params: fileParams },
      responses: { 200: { description: 'A published design asset' } } }, async (c) =>
      file(c, await options.designs().asset(c.get('context').gym.gymId, 'published', c.req.valid('param').file), 'public, max-age=31536000, immutable')),
  ];
}

/** Staff-only design editing and the draft's preview, available whether or not the website is on. */
export function createDesignSettingsRoutes(options: DesignRouteOptions): readonly RouteRegistration[] {
  const respond = async (c: Ctx, state: Promise<z.infer<typeof websiteDesignResponseSchema>['data']>) => {
    c.header('Cache-Control', 'no-store');
    return c.json({ data: await state }, 200);
  };
  const contract = <K extends keyof typeof websiteContracts>(key: K) => websiteContracts[key];
  return [
    route({ ...contract('design'), responses: designResponses }, async (c) => respond(c, options.designs().state(staff(c).gymId))),
    route({ ...contract('saveDesign'), middleware: refusedBody(1_300_000), request: json(contract('saveDesign').body), responses: designResponses },
      async (c) => respond(c, options.designs().save(staff(c), c.req.valid('json')))),
    route({ ...contract('discardDesign'), request: json(contract('discardDesign').body), responses: designResponses },
      async (c) => respond(c, options.designs().discard(staff(c), c.req.valid('json')))),
    route({ ...contract('uploadDesignAsset'), middleware: refusedBody(2_900_000), request: json(contract('uploadDesignAsset').body), responses: designResponses },
      async (c) => respond(c, options.designs().uploadAsset(staff(c), c.req.valid('json')))),
    route({ ...contract('removeDesignAsset'), request: json(contract('removeDesignAsset').body), responses: designResponses },
      async (c) => respond(c, options.designs().removeAsset(staff(c), c.req.valid('json')))),
    route({ ...contract('publishDesign'), request: json(contract('publishDesign').body), responses: designResponses },
      async (c) => respond(c, options.designs().publish(staff(c), c.req.valid('json')))),
    route({ ...contract('rollbackDesign'), request: json(contract('rollbackDesign').body), responses: designResponses },
      async (c) => respond(c, options.designs().rollback(staff(c), c.req.valid('json')))),
    route({ ...contract('resetDesign'), request: json(contract('resetDesign').body), responses: designResponses },
      async (c) => respond(c, options.designs().reset(staff(c), c.req.valid('json')))),
    route({ method: 'get', path: '/api/website/design/kit', permission: manage, responses: { 200: { description: 'The design kit, a zip' } } }, async (c) => {
      const kit = await options.kit(c, staff(c).gymId);
      c.header('Content-Type', 'application/zip'); c.header('Content-Disposition', 'attachment; filename="website-design-kit.zip"');
      c.header('Cache-Control', 'no-store'); c.header('X-Content-Type-Options', 'nosniff');
      return c.body(kit);
    }),
    // A page with the draft's stylesheet, or, without a draft, the page as the website serves it. The stylesheet names
    // its assets relative to its own address, so they resolve below the version's folder.
    route({ method: 'get', path: '/api/website/design/preview', permission: manage, request: { query: previewQuery },
      responses: { 200: { description: 'A website page with the draft design' } } }, async (c) => {
      const { gymId } = staff(c), draft = await options.designs().draft(gymId);
      c.header('X-Robots-Tag', 'noindex');
      const design = draft ? draft.version ? { href: `/api/website/design/preview/${draft.version}/style.css`, mode: draft.mode } : null : undefined;
      return options.preview(c, c.req.valid('query').page ?? 'home', design);
    }),
    route({ method: 'get', path: '/api/website/design/preview/{version}/style.css', permission: manage, request: { params: versionParams },
      responses: { 200: { description: 'The draft design stylesheet' } } }, async (c) =>
      stylesheet(c, (await options.designs().stylesheet(staff(c).gymId, 'draft')).css, 'no-store')),
    route({ method: 'get', path: '/api/website/design/preview/{version}/assets/{file}', permission: manage, request: { params: versionParams.extend(fileParams.shape) },
      responses: { 200: { description: 'A draft design asset' } } }, async (c) =>
      file(c, await options.designs().asset(staff(c).gymId, 'draft', c.req.valid('param').file), 'no-store')),
  ];
}
