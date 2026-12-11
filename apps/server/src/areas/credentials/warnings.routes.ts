// SPDX-License-Identifier: AGPL-3.0-only
import * as c from '@plaingym/shared/contracts';
import type { RequestContext } from '../../core/context.js';
import { credentialRoute } from './route-helpers.js';
import { createCredentialWarningsService, type CredentialWarningsService } from './warnings.js';

export function createCredentialWarningsRoutes(supplied?: CredentialWarningsService) {
  // The request clock keeps the day warnings are judged on consistent with the rest of the request.
  const current = (context: RequestContext) => supplied ?? createCredentialWarningsService({ clock: context.clock });
  const contracts = c.credentialWarningsContracts;
  return [
    credentialRoute(contracts.setTypeWarn, (actor, params, _query, body, context) =>
      current(context).setWarn(actor, params.typeId!, body as c.CredentialTypeWarnRequest)),
    credentialRoute(contracts.warnings, (actor, _params, _query, body, context) =>
      current(context).read(actor, body as c.CredentialWarningsRequest)),
  ];
}
export const routes = createCredentialWarningsRoutes();
