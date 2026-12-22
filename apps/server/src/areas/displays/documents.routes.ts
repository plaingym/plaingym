// SPDX-License-Identifier: AGPL-3.0-only
import { z } from 'zod';
import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { forGym } from '@plaingym/db';
import { AppError, type Translator } from '@plaingym/shared';
import { displayContracts, displayPagePath, displayPagePaths, idSchema } from '@plaingym/shared/contracts';
import { documentUploadTooLarge } from '../../core/body-limit.js';
import type { RequestEnvironment } from '../../core/context.js';
import { setPolicy } from '../../core/csp.js';
import { createContextTranslator, personLocale, withLocale } from '../../core/language.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { rateLimit } from '../../core/rate-limit.js';
import { largeUploadLimit } from '../../core/upload-limit.js';
import { sandboxSettings } from '../../demo/config.js';
import { currentDemoGym } from '../../demo/request.js';
import { createSettingsService } from '../settings/settings.js';
import { brandScheme } from '../../public/pages/theme.js';
import { documentReadLimit } from '../waivers/document-read.js';
import { documentDetail, documentPage } from './documents.page.js';
import { displayDocumentService, documentUploadBytes, type DisplayDocumentService } from './documents.js';
import { displayPageDirectives } from './hub.page.js';
import { displayPageResponses, tokenParams } from './hub.routes.js';
import { displayAccess } from './link.js';
import type { DisplayTileProvider } from './tiles.js';
import linkMessages from '../../../../../locales/en/displays/link.json' with { type: 'json' };
import documentMessages from '../../../../../locales/en/displays/documents.json' with { type: 'json' };

const pageText = createContextTranslator({ 'displays/link': linkMessages, 'displays/documents': documentMessages });
const uploadSchema = z.strictObject({ file: z.file().meta({ type: 'string', format: 'binary' }) });
const pageParams = tokenParams.extend({ id: z.string().max(64) });
const notFound = (): never => { throw new AppError('not_found', 'Not found.'); };
/** A display page's document ID: anything but a well-formed ID is simply not found. */
const documentId = (id: string) => idSchema.safeParse(id).success ? id : notFound();
/** The shared demo showcase, as the demo request guard (mounted only in demo mode) holds the request's gym. */
const isShowcase = (gymId: string) => sandboxSettings(currentDemoGym(gymId)?.settings)?.kind === 'showcase';

function mutation(c: Context<RequestEnvironment>) {
  const { gym, principal } = c.get('context');
  if (principal.kind !== 'staff' || principal.gymId !== gym.gymId) throw new AppError('not_found', 'Gym not found');
  c.header('Cache-Control', 'no-store');
  return { gymId: gym.gymId, actor: { kind: 'user' as const, userId: principal.userId } };
}
const json = <T extends z.ZodType>(status: 200 | 201, description: string, schema: T) =>
  ({ [status]: { description, content: { 'application/json': { schema } } } });
const jsonBody = <T extends z.ZodType>(schema: T) => ({ body: { required: true, content: { 'application/json': { schema } } } });
const multipartOnly: MiddlewareHandler<RequestEnvironment> = async (c, next) => {
  if (c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'multipart/form-data')
    throw new AppError('invalid_request', pageText('displays/documents:multipartOnly'));
  await next();
};

export interface DocumentRouteOptions {
  readonly service?: () => DisplayDocumentService;
  readonly access?: MiddlewareHandler<RequestEnvironment>;
  readonly scope?: typeof forGym;
  readonly t?: Translator;
}

/**
 * Gym documents: the staff API under `displays.manage` (list, upload a file, create, change, delete, order), and under
 * the display link (behind `displayAccess()`) each document's page and its file, served inline as stored.
 */
export function createDocumentRoutes(options: DocumentRouteOptions = {}): readonly RouteRegistration[] {
  const service = options.service ?? displayDocumentService, t = options.t ?? pageText;
  const settings = createSettingsService(options.scope ? { scope: options.scope } : {});
  const access = () => options.access ?? displayAccess();
  // The waiver template upload's budget: each gym stores at most 10 document files a minute.
  const uploadLimit = rateLimit({ limit: 10, windowMs: 60_000, perGym: true });
  const { documents, uploadDocumentFile, createDocument, updateDocument, deleteDocument, reorderDocuments } = displayContracts;
  const staff = <C extends { method: string; path: string; permission: unknown }>(contract: C) =>
    ({ method: contract.method, path: contract.path, permission: contract.permission }) as Pick<C, 'method' | 'path' | 'permission'>;
  return [
    route({ ...staff(documents), responses: json(200, 'The gym\'s display documents, in order', documents.response) },
      async (c) => c.json({ data: await service().list(mutation(c).gymId) }, 200)),
    route({ ...staff(uploadDocumentFile), middleware: [largeUploadLimit, uploadLimit, multipartOnly, bodyLimit({ maxSize: documentUploadBytes,
      onError: () => { throw documentUploadTooLarge(); } })],
    request: { body: { required: true, content: { 'multipart/form-data': { schema: uploadSchema } } } },
    responses: json(200, 'The checked file, named for creating or changing a document', uploadDocumentFile.response) },
    async (c) => {
      const context = mutation(c), file = c.req.valid('form').file;
      return c.json({ data: await service().uploadFile(context, new Uint8Array(await file.arrayBuffer())) }, 200);
    }),
    route({ ...staff(createDocument), request: jsonBody(createDocument.body), responses: json(201, 'The new document, last in order', createDocument.response) },
      async (c) => c.json({ data: await service().create(mutation(c), c.req.valid('json')) }, 201)),
    route({ ...staff(updateDocument), request: { params: updateDocument.params, ...jsonBody(updateDocument.body) },
      responses: json(200, 'The changed document; a replaced file is gone', updateDocument.response) },
    async (c) => c.json({ data: await service().update(mutation(c), c.req.valid('param').id, c.req.valid('json')) }, 200)),
    route({ ...staff(deleteDocument), request: { params: deleteDocument.params, ...jsonBody(deleteDocument.body) },
      responses: json(200, 'The deleted document; its file is gone', deleteDocument.response) },
    async (c) => c.json({ data: await service().remove(mutation(c), c.req.valid('param').id, c.req.valid('json')) }, 200)),
    route({ ...staff(reorderDocuments), request: jsonBody(reorderDocuments.body),
      responses: json(200, 'The documents in their new order', reorderDocuments.response) },
    async (c) => c.json({ data: await service().reorder(mutation(c), c.req.valid('json')) }, 200)),

    route({ method: 'get', path: displayPagePaths.document, permission: { kind: 'public' }, middleware: access(),
      request: { params: pageParams }, responses: displayPageResponses }, async (c) => {
      const { token, id } = c.req.valid('param'), gymId = c.get('context').gym.gymId;
      const document = await service().find(gymId, documentId(id)) ?? notFound();
      const { name, branding } = await settings.get(gymId);
      setPolicy(c, displayPageDirectives);
      // A shared screen shows the gym's language, whoever opened it.
      return c.html(withLocale(personLocale(null, c.get('context').gym), () => documentPage({ gymName: name, scheme: brandScheme(branding, 'display'), document, t,
        hubHref: displayPagePath(token), fileHref: displayPagePath(token, 'documentFile', document.id), showcase: isShowcase(gymId) })), 200);
    }),
    // Each address gets the waiver documents' read budget, so a link holder can't stream the files without end.
    route({ method: 'get', path: displayPagePaths.documentFile, permission: { kind: 'public' }, middleware: [access(), documentReadLimit()],
      request: { params: pageParams }, responses: { ...displayPageResponses, 200: { description: 'The document\'s PDF or image, inline',
        content: { 'application/pdf': { schema: z.string().meta({ format: 'binary' }) }, 'image/png': { schema: z.string().meta({ format: 'binary' }) },
          'image/jpeg': { schema: z.string().meta({ format: 'binary' }) } } } } }, async (c) => {
      const file = await service().file(c.get('context').gym.gymId, documentId(c.req.valid('param').id));
      // As the waiver template document: the file opens in the browser's own viewer and can run nothing of its own.
      setPolicy(c, ["default-src 'none'", 'sandbox', "frame-ancestors 'self'"]);
      const name = file.contentType === 'application/pdf' ? 'document.pdf' : file.contentType === 'image/png' ? 'document.png' : 'document.jpg';
      return c.body(file.body, 200, { 'Content-Type': file.contentType, 'Content-Disposition': `inline; filename="${name}"`,
        'Content-Length': String(file.bytes), 'X-Content-Type-Options': 'nosniff' });
    }),
  ];
}
export const routes: readonly RouteRegistration[] = createDocumentRoutes();

/** A hub tile for each document, in the gym's order; a PDF's tile opens its file in the screen's browser. */
export function createDocumentTiles(service: () => DisplayDocumentService = displayDocumentService): DisplayTileProvider {
  return { id: 'documents', order: 20, async tiles({ gymId, token }) {
    return (await service().list(gymId)).map((document) => ({ id: 'document:' + document.id, kind: 'document' as const,
      title: document.title, detail: documentDetail(document, pageText),
      href: displayPagePath(token, document.kind === 'pdf' ? 'documentFile' : 'document', document.id) }));
  } };
}
export const tiles: DisplayTileProvider = createDocumentTiles();
