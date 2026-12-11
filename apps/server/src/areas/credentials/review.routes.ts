// SPDX-License-Identifier: AGPL-3.0-only
import * as c from '@plaingym/shared/contracts';
import type { RequestContext } from '../../core/context.js';
import { createCredentialReviewService, type CredentialReviewService } from './review.js';
import { credentialRoute } from './route-helpers.js';

export function createCredentialReviewRoutes(supplied?: CredentialReviewService) {
  // The request clock keeps a change's time, and the day records are judged on, consistent within the request.
  const current = (context: RequestContext) => supplied ?? createCredentialReviewService({ clock: context.clock });
  const contracts = c.credentialSubmissionContracts;
  return [
    credentialRoute(contracts.submissions, (actor, _params, _query, _body, context) => current(context).list(actor)),
    credentialRoute(contracts.approve, (actor, params, _query, body, context) =>
      current(context).approve(actor, params.recordId!, body as { revision: number })),
    credentialRoute(contracts.reject, (actor, params, _query, body, context) =>
      current(context).reject(actor, params.recordId!, body as c.RejectCredentialSubmissionRequest)),
  ];
}
export const routes = createCredentialReviewRoutes();
