// SPDX-License-Identifier: AGPL-3.0-only
import * as c from '@plaingym/shared/contracts';
import type { RequestContext } from '../../core/context.js';
import { createCredentialRequirementsService, type CredentialRequirementsService } from './requirements.js';
import { credentialRoute } from './route-helpers.js';

export function createCredentialRequirementsRoutes(supplied?: CredentialRequirementsService) {
  // The request clock keeps the day a class is judged on consistent with the rest of the request.
  const current = (context: RequestContext) => supplied ?? createCredentialRequirementsService({ clock: context.clock });
  const contracts = c.credentialRequirementsContracts;
  return [
    credentialRoute(contracts.setTypeRequirements, (actor, params, _query, body, context) =>
      current(context).setRequirements(actor, params.typeId!, body as c.CredentialTypeRequirementsRequest)),
    credentialRoute(contracts.coachLapses, (actor, _params, _query, body, context) =>
      current(context).coachLapses(actor, body as c.CoachLapsesRequest)),
  ];
}
export const routes = createCredentialRequirementsRoutes();
