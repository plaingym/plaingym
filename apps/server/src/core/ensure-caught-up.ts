// SPDX-License-Identifier: AGPL-3.0-only
import type { forGym } from '@plaingym/db';
import type { createAuditCatchup } from './audit-catchup.js';

/** Makes the app's catch-up, with its steps, for a database scope (by default the app's own). */
export type AppAuditCatchup = (scope?: typeof forGym) => ReturnType<typeof createAuditCatchup>;
let app: AppAuditCatchup | undefined;

/**
 * Startup hands over the catch-up before any job or request runs. The steps import billing and member code that calls
 * `ensureCaughtUp`, so this module imports nothing at run time: an import of the steps here would close that loop.
 */
export function configureAuditCatchup(catchup: AppAuditCatchup): void { app = catchup; }
function configured(): AppAuditCatchup {
  if (!app) throw new Error('The audit catch-up has no steps yet: startup calls configureAuditCatchup first');
  return app;
}

/**
 * Called before work that reads state an earlier release may have left only in the audit rows, outside any transaction.
 * Returns the keys of the steps that failed; most callers go on whatever it returns. Throws before startup has handed
 * over the steps. Tests pass their database's scope.
 */
export async function ensureCaughtUp(gymId: string, scope?: typeof forGym): Promise<readonly string[]> {
  return configured()(scope).ensureCaughtUp(gymId);
}
/** The scheduled run of every step (`createAuditCatchup`). */
export async function runAuditCatchup(gymId: string): Promise<void> { await configured()().run(gymId); }
