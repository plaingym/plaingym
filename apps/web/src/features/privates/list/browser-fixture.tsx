// SPDX-License-Identifier: AGPL-3.0-only
// Standalone browser check, not imported by the application.
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ShellServicesContext } from '../../../app/context.js';
import { defaultShellServices } from '../../../app/services.js';
import '../../../app/styles.css';
import { portalHouseholdsKey, portalLoginKey } from '../../portal/household/api.js';
import { PrivateLessonsPage } from './page.js';
import { PortalPrivatesPage } from './portal.js';

// `?view=portal` shows the member portal's list (its household list already loaded, as under the portal shell).
const portal = new URLSearchParams(location.search).get('view') === 'portal';
const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const gymId = '0194a000-0000-7000-8000-000000000999', userId = '0194a000-0000-7000-8000-000000000998';
const householdId = '0194a000-0000-7000-8000-000000000997';
cache.setQueryData(portalHouseholdsKey(portalLoginKey(gymId, userId)), { current: householdId, households: [{ householdId, name: 'Lee household', role: 'payer' }] });
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={cache}>
  <ShellServicesContext.Provider value={defaultShellServices}><div className="p-4">{portal ? <PortalPrivatesPage /> : <PrivateLessonsPage />}</div></ShellServicesContext.Provider>
</QueryClientProvider>);
