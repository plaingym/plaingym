// SPDX-License-Identifier: AGPL-3.0-only
import { credentialReportContracts } from '@plaingym/shared/contracts';
import { credentialRoute } from '../credentials/route-helpers.js';
import { reportRoute } from './report-route.js';
import { createCredentialReportService } from './credentials.js';
import { createCredentialTileService } from './credentials.tile.js';

export function createCredentialReportRoutes(service = createCredentialReportService(), tile = createCredentialTileService()) {
  return [
    reportRoute(credentialReportContracts.credentials, 'Credential standings of active or frozen members and current staff', service),
    credentialRoute(credentialReportContracts.credentialTile, (actor, _params, _query, body) =>
      tile.set(actor, body as Parameters<typeof tile.set>[1])),
  ];
}
export const routes = createCredentialReportRoutes();
