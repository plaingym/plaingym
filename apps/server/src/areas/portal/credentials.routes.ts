// SPDX-License-Identifier: AGPL-3.0-only
import { portalCredentialContracts as contracts } from '@plaingym/shared/contracts';
import { rateLimit } from '../../core/rate-limit.js';
import type { RouteRegistration } from '../../core/registry.js';
import { submissionBody } from '../credentials/submissions.routes.js';
import { portalRoute as route, portalIdentity } from './auth.permissions.js';
import { createPortalCredentialService, type PortalCredentialService } from './credentials.js';
import { ok } from './household.js';

export function createPortalCredentialRoutes(service: PortalCredentialService = createPortalCredentialService()): RouteRegistration[] {
  const { credentials, submit } = contracts;
  return [
    route({ ...credentials, responses: ok('The household\'s credentials', credentials.response) }, async c => {
      const context = c.get('context');
      c.header('Cache-Control', 'no-store');
      return c.json(await service.list(portalIdentity(context), context.gym.timezone), 200);
    }),
    // At most 10 a minute from each network address.
    route({ ...submit, middleware: [rateLimit({ limit: 10, windowMs: 60_000 }), ...submissionBody()],
      request: { body: { required: true, content: { 'multipart/form-data': { schema: submit.body } } } },
      responses: ok('The submission, waiting for review', submit.response) }, async c => {
      const context = c.get('context'), { file, ...fields } = c.req.valid('form');
      c.header('Cache-Control', 'no-store');
      return c.json(await service.submit(portalIdentity(context), fields, file ? new Uint8Array(await file.arrayBuffer()) : null, context.gym.timezone), 200);
    }),
  ];
}
export const routes: readonly RouteRegistration[] = createPortalCredentialRoutes();
