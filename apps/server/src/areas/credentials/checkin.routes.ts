// SPDX-License-Identifier: AGPL-3.0-only
import * as c from '@plaingym/shared/contracts';
import type { RequestContext } from '../../core/context.js';
import { createCredentialCheckinService, type CredentialCheckinService } from './checkin.js';
import { credentialRoute } from './route-helpers.js';

export function createCredentialCheckinRoutes(supplied?: CredentialCheckinService) {
  const current = (context: RequestContext) => supplied ?? createCredentialCheckinService({ clock: context.clock });
  return [
    credentialRoute(c.credentialCheckinContracts.setTypeCheckin, (actor, params, _query, body, context) =>
      current(context).setCheckin(actor, params.typeId!, body as c.CredentialTypeCheckinRequest)),
  ];
}
export const routes = createCredentialCheckinRoutes();
