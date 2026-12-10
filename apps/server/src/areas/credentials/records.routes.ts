// SPDX-License-Identifier: AGPL-3.0-only
import * as c from '@plaingym/shared/contracts';
import type { RequestContext } from '../../core/context.js';
import { createCredentialRecordsService, type CredentialRecordsService } from './records.js';
import { credentialRoute } from './route-helpers.js';

export function createCredentialRecordsRoutes(supplied?: CredentialRecordsService) {
  // The request clock keeps a change's time, and the day records are judged on, consistent within the request.
  const current = (context: RequestContext) => supplied ?? createCredentialRecordsService({ clock: context.clock });
  const contracts = c.credentialsContracts;
  return [
    credentialRoute(contracts.memberCredentials, (actor, params, _query, _body, context) =>
      current(context).holder(actor, { memberId: params.memberId! })),
    credentialRoute(contracts.staffCredentials, (actor, params, _query, _body, context) =>
      current(context).holder(actor, { staffProfileId: params.staffProfileId! })),
    credentialRoute(contracts.createRecord, (actor, _params, _query, body, context) =>
      current(context).create(actor, body as c.CreateCredentialRecordRequest)),
    credentialRoute(contracts.updateRecord, (actor, params, _query, body, context) =>
      current(context).update(actor, params.recordId!, body as c.UpdateCredentialRecordRequest)),
    credentialRoute(contracts.revokeRecord, (actor, params, _query, body, context) =>
      current(context).revoke(actor, params.recordId!, body as { revision: number })),
  ];
}
export const routes = createCredentialRecordsRoutes();
