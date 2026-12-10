// SPDX-License-Identifier: AGPL-3.0-only
import { z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';
import { AppError } from '@plaingym/shared';
import type * as c from '@plaingym/shared/contracts';
import type { RequestContext } from '../../core/context.js';
import { readJsonBody } from '../../core/errors.js';
import { route } from '../../core/registry.js';
import type { CredentialActor } from './view.js';

/** The signed-in staff user of the request's gym; anyone else finds nothing here. */
export function credentialStaff(context: RequestContext): CredentialActor {
  if (context.principal.kind !== 'staff' || context.principal.gymId !== context.gym.gymId) throw new AppError('not_found', 'Not found');
  return { gymId: context.gym.gymId, userId: context.principal.userId, roles: context.principal.roles, timezone: context.gym.timezone };
}

/** A JSON route for a credentials contract: the staff actor, its validated params, query and body, and no caching. */
export function credentialRoute(contract: c.EndpointContract,
  handler: (actor: CredentialActor, params: Record<string, string>, query: unknown, body: unknown, context: RequestContext) => Promise<unknown>) {
  const params = contract.params instanceof z.ZodObject ? contract.params : undefined;
  const query = contract.query instanceof z.ZodObject ? contract.query : undefined;
  return route({ ...contract, middleware: bodyLimit({ maxSize: 16_384, onError: () => { throw new AppError('invalid_request', 'Request too large'); } }),
    request: { ...(params ? { params } : {}), ...(query ? { query } : {}),
      ...(contract.body ? { body: { required: true, content: { 'application/json': { schema: contract.body } } } } : {}) },
    responses: { 200: { description: 'Credentials response', content: { 'application/json': { schema: contract.response } } } },
  }, async ctx => {
    const context = ctx.get('context'), actor = credentialStaff(context);
    const body = contract.body ? await readJsonBody(ctx.req) : undefined;
    const result = await handler(actor, ctx.req.param(), ctx.req.query(), body, context);
    ctx.header('Cache-Control', 'no-store');
    return ctx.json(contract.response.parse(result) as { data: unknown }, 200);
  });
}
