// SPDX-License-Identifier: AGPL-3.0-only
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { AppError } from '@plaingym/shared';
import * as c from '@plaingym/shared/contracts';
import type { RequestContext, RequestEnvironment } from '../../core/context.js';
import { rateLimit } from '../../core/rate-limit.js';
import { route, type RouteRegistration } from '../../core/registry.js';
import { largeUploadLimit } from '../../core/upload-limit.js';
import { proofTooLarge, proofUploadBytes } from './proofs.js';
import { credentialRoute, credentialStaff } from './route-helpers.js';
import { createCredentialSubmissionsService, type CredentialSubmissionsService } from './submissions.js';

/** A submission is one of the few large uploads running at once, one of at most 10 a minute from each network address (a
 * `busy` answer isn't counted), and a multipart form whose file is at most a proof's size; anything else is refused
 * before it is read. Each route that calls this gets a budget of its own. */
export function submissionBody(): MiddlewareHandler<RequestEnvironment>[] {
  return [largeUploadLimit, rateLimit({ limit: 10, windowMs: 60_000 }), async (ctx, next) => {
    if (ctx.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'multipart/form-data')
      throw new AppError('invalid_request', 'Send the submission as multipart/form-data');
    await next();
  }, bodyLimit({ maxSize: proofUploadBytes, onError: () => { throw proofTooLarge(); } })];
}

export function createCredentialSubmissionsRoutes(supplied?: CredentialSubmissionsService): readonly RouteRegistration[] {
  // The request clock keeps a change's time, and the day records are judged on, consistent within the request.
  const current = (context: RequestContext) => supplied ?? createCredentialSubmissionsService({ clock: context.clock });
  const contracts = c.credentialSubmissionContracts, submit = contracts.submitOwn;
  return [
    credentialRoute(contracts.ownCredentials, (actor, _params, _query, _body, context) => current(context).own(actor)),
    route({ method: submit.method, path: submit.path, permission: submit.permission, description: submit.description,
      middleware: submissionBody(),
      request: { body: { required: true, content: { 'multipart/form-data': { schema: submit.body } } } },
      responses: { 200: { description: 'The submission, waiting for review', content: { 'application/json': { schema: submit.response } } } },
    }, async ctx => {
      const context = ctx.get('context'), actor = credentialStaff(context), { file, ...fields } = ctx.req.valid('form');
      const result = await current(context).submitOwn(actor, fields, file ? new Uint8Array(await file.arrayBuffer()) : null);
      ctx.header('Cache-Control', 'no-store');
      return ctx.json(submit.response.parse(result), 200);
    }),
    credentialRoute(contracts.updateTypeSubmissions, (actor, params, _query, body, context) =>
      current(context).updateType(actor, params.typeId!, body as c.UpdateCredentialTypeSubmissionsRequest)),
  ];
}
export const routes = createCredentialSubmissionsRoutes();
