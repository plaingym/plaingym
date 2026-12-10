// SPDX-License-Identifier: AGPL-3.0-only
import * as c from '@plaingym/shared/contracts';
import type { RequestContext } from '../../core/context.js';
import { credentialRoute } from './route-helpers.js';
import { createCredentialTypesService, type CredentialTypesService } from './types.js';

export function createCredentialTypesRoutes(supplied?: CredentialTypesService) {
  // The request clock keeps a change's time consistent with everything else in the request.
  const current = (context: RequestContext) => supplied ?? createCredentialTypesService({ clock: context.clock });
  const contracts = c.credentialsContracts;
  return [
    credentialRoute(contracts.listTypes, (actor, _params, query, _body, context) => current(context).list(actor, query as c.CredentialTypeListQuery)),
    credentialRoute(contracts.createType, (actor, _params, _query, body, context) => current(context).create(actor, body as c.CreateCredentialTypeRequest)),
    credentialRoute(contracts.updateType, (actor, params, _query, body, context) =>
      current(context).update(actor, params.typeId!, body as c.UpdateCredentialTypeRequest)),
    credentialRoute(contracts.archiveType, (actor, params, _query, body, context) => current(context).archive(actor, params.typeId!, body as { revision: number })),
    credentialRoute(contracts.restoreType, (actor, params, _query, body, context) => current(context).restore(actor, params.typeId!, body as { revision: number })),
    credentialRoute(contracts.deleteType, (actor, params, _query, body, context) => current(context).remove(actor, params.typeId!, body as { revision: number })),
    credentialRoute(contracts.settings, (actor, _params, _query, _body, context) => current(context).settings(actor.gymId)),
  ];
}
export const routes = createCredentialTypesRoutes();
