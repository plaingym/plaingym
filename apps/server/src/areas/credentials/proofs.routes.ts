// SPDX-License-Identifier: AGPL-3.0-only
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { AppError } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import type { RequestContext, RequestEnvironment } from '../../core/context.js';
import { setPolicy } from '../../core/csp.js';
import { rateLimit } from '../../core/rate-limit.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { largeUploadLimit } from '../../core/upload-limit.js';
import { createCredentialProofsService, proofTooLarge, proofUploadBytes, type CredentialProofsService } from './proofs.js';
import { credentialRoute, credentialStaff } from './route-helpers.js';

const extensions: Record<c.CredentialProofContentType, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'application/pdf': 'pdf' };

export function createCredentialProofsRoutes(supplied?: CredentialProofsService): readonly RouteRegistration[] {
  // The request clock keeps a change's time, and the day records are judged on, consistent within the request.
  const current = (context: RequestContext) => supplied ?? createCredentialProofsService({ clock: context.clock });
  const contracts = c.credentialProofContracts, upload = contracts.uploadProof, file = c.credentialProofFileContract;
  // Each gym stores at most 20 proof files a minute.
  const uploadLimit = rateLimit({ limit: 20, windowMs: 60_000, perGym: true });
  // Another gym's record is 404 before the body's shape is looked at, so the refusal says nothing about the request.
  const recordFound: MiddlewareHandler<RequestEnvironment> = async (ctx, next) => {
    const context = ctx.get('context'), recordId = ctx.req.param('recordId') ?? '';
    if (!c.idSchema.safeParse(recordId).success) throw new AppError('not_found', 'Credential record not found');
    await current(context).exists(credentialStaff(context), recordId);
    await next();
  };
  const multipartOnly: MiddlewareHandler<RequestEnvironment> = async (ctx, next) => {
    if (ctx.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'multipart/form-data')
      throw new AppError('invalid_request', 'Send the file as multipart/form-data');
    await next();
  };
  return [
    credentialRoute(contracts.options, (_actor, _params, _query, _body, context) => Promise.resolve(current(context).options())),
    credentialRoute(contracts.updateTypeProofs, (actor, params, _query, body, context) =>
      current(context).updateType(actor, params.typeId!, body as c.UpdateCredentialTypeProofsRequest)),
    route({ method: upload.method, path: upload.path, permission: upload.permission, description: upload.description,
      middleware: [largeUploadLimit, uploadLimit, recordFound, multipartOnly,
        bodyLimit({ maxSize: proofUploadBytes, onError: () => { throw proofTooLarge(); } })],
      request: { params: upload.params, body: { required: true, content: { 'multipart/form-data': { schema: upload.body } } } },
      responses: { 200: { description: 'The record with its new file', content: { 'application/json': { schema: upload.response } } } },
    }, async ctx => {
      const context = ctx.get('context'), actor = credentialStaff(context), form = ctx.req.valid('form');
      const result = await current(context).attach(actor, ctx.req.valid('param').recordId, form.revision, new Uint8Array(await form.file.arrayBuffer()));
      ctx.header('Cache-Control', 'no-store');
      return ctx.json(upload.response.parse(result), 200);
    }),
    credentialRoute(contracts.removeProof, (actor, params, _query, body, context) =>
      current(context).remove(actor, params.recordId!, body as { revision: number })),
    route({ method: file.method, path: file.path, permission: file.permission, middleware: recordFound,
      request: { params: file.params }, responses: file.responses,
    }, async ctx => {
      const context = ctx.get('context');
      const proof = await current(context).read(credentialStaff(context), ctx.req.valid('param').recordId);
      // As the waiver and display documents: the file opens in the browser's own viewer and can run nothing of its own.
      setPolicy(ctx, ["default-src 'none'", "img-src 'self'", 'sandbox', "frame-ancestors 'self'"]);
      return ctx.body(proof.stream, 200, { 'Content-Type': proof.contentType, 'Content-Length': String(proof.size),
        'Content-Disposition': `inline; filename="proof.${extensions[proof.contentType]}"`, 'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff' });
    }),
  ];
}
export const routes = createCredentialProofsRoutes();
