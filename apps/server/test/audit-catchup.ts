// SPDX-License-Identifier: AGPL-3.0-only
// Most tests call jobs and services without starting the runtime, which hands over the catch-up steps. They load at the
// first catch-up, so a test that never needs them doesn't pay for them and its own imports decide what loads first.
import { resolve } from 'node:path';
import { configureAuditCatchup } from '../src/core/ensure-caught-up.js';

/**
 * The path isn't a literal in the import: Vitest would count the steps, and all they import, as part of every test, and
 * `pnpm verify` would run every test after a change to any of them.
 */
async function loadSteps() {
  const file = resolve(import.meta.dirname, '../src/areas/health/audit-catchup.steps.ts');
  return await import(/* @vite-ignore */ file) as typeof import('../src/areas/health/audit-catchup.steps.js');
}

configureAuditCatchup(scope => {
  const catchup = async () => (await loadSteps()).appAuditCatchup(scope);
  return {
    run: async gymId => (await catchup()).run(gymId),
    ensureCaughtUp: async gymId => (await catchup()).ensureCaughtUp(gymId),
  };
});
