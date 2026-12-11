// SPDX-License-Identifier: AGPL-3.0-only
// Standalone browser check, not imported by the application.
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ShellServicesContext } from '../../app/context.js';
import { defaultShellServices } from '../../app/services.js';
import '../../app/styles.css';
import { ReportsPage } from './page.js';
createRoot(document.getElementById('root')!).render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
  <ShellServicesContext.Provider value={defaultShellServices}>
    {/* The admin shell's widths: its 240 px navigation from 768 px and its main padding, so tables get the space they get there. */}
    <div className="md:flex"><div className="hidden md:block md:w-60 md:shrink-0" />
      <div className="min-w-0 flex-1 px-4 py-6 sm:px-6 lg:px-8"><ReportsPage /></div></div>
  </ShellServicesContext.Provider>
</QueryClientProvider>);
