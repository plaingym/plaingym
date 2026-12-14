// SPDX-License-Identifier: AGPL-3.0-only
// The local check before handing off a branch: types, lint, compliance, and the tests the branch's
// changes since it left next (main while there is no next) affect. Vitest follows imports to find them;
// `forceRerunTriggers` in vitest.config.ts lists the changes that run every test. Whole-app tests (those
// that compose every area) are related to almost any change, so they run here only when their own folder
// changed; CI runs the full suite on code pushes and gates landing. Source-scanning tests always run,
// including for Markdown-only changes, because they read files outside the import graph. `--full` runs
// every test; `--list` prints the selected test files without running anything.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { branchBase, documentationTests } from './test-selection.mjs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const root = git('rev-parse', '--show-toplevel');
const slash = (path) => path.split('\\').join('/');
const isDocsTest = (file) => /\.docs\.test\.ts$/.test(file);
// These tests inspect source/configuration files outside Vitest's import graph (sync and async reads).
const sourceScanningTests = [
  'apps/server/src/areas/billing/webhooks/inbox-recovery.source.test.ts',
  'apps/server/src/areas/billing/customers.scan.test.ts',
  'apps/server/src/areas/billing/runner/payment-intents.scan.test.ts',
  'apps/server/src/areas/billing/stripe-state.scan.test.ts',
  'apps/server/src/areas/billing/transitions/effects.audit-reads.test.ts',
  'apps/server/src/areas/billing/transitions/payment-acceptance.scan.test.ts',
  'apps/server/src/areas/billing/webhooks/inbox.reasons.test.ts',
  'apps/server/src/areas/bookings/bookings.notice-lock.test.ts',
  'apps/server/src/areas/bookings/bookings.retention.test.ts',
  'apps/server/src/areas/kiosk/standing/standing.test.ts',
  'apps/web/src/features/portal/household/keys.test.ts',
  'apps/server/src/areas/health/audit-catchup.load-order.test.ts',
  'apps/server/src/areas/imports/export.catalog.test.ts',
  'apps/server/src/areas/reports/local-midnight.test.ts',
  'apps/server/src/areas/settings/go-live.inventory.test.ts',
  'apps/server/src/areas/settings/integrations.query.scan.test.ts',
  'apps/server/src/areas/timers/screen.browser.test.ts',
  'apps/server/src/areas/timers/screen.build.test.ts',
  'apps/server/src/areas/waivers/pdf.test.ts',
  'apps/server/src/core/cloudflare.test.ts',
  'apps/server/src/core/registry.test.ts',
  'apps/server/src/core/secret-files.test.ts',
  'apps/server/src/demo/landing-menu.test.ts',
  'apps/server/src/demo/landing.test.ts',
  'apps/server/src/modules/website/site.structure.test.ts',
  'apps/web/src/app/styles.test.ts',
  'apps/web/src/components/ui/no-break-words.test.ts',
  'apps/web/src/lib/api.sources.test.ts',
  'apps/web/src/lib/i18n.test.ts',
  'apps/web/src/lib/response.test.ts',
  'apps/web/src/lib/spoken-names.test.ts',
  'apps/web/src/lib/theme.test.ts',
  'apps/web/src/routes/route-files.test.ts',
  'apps/server/src/infra/pdf/coverage.test.ts',
  'apps/server/src/public/links/paths.test.ts',
  'apps/server/src/public/links/styles.build.test.ts',
  'apps/server/src/public/pages/theme.test.ts',
  'apps/server/test/contracts.test.ts',
  'apps/server/test/import-loops.test.ts',
  'apps/server/test/packs.test.ts',
  'e2e/ci.test.ts',
  'e2e/raw-color-lint.test.ts',
  'packages/db/src/budget.test.ts',
  'packages/db/src/catalog.test.ts',
  'packages/shared/src/contracts/imports.test.ts',
  'packages/shared/src/locale-completeness.test.ts',
  'packages/shared/src/locale-parity.test.ts',
  'packages/shared/src/money.sweep.test.ts',
];
const full = process.argv.includes('--full'), listOnly = process.argv.includes('--list');

/**
 * Files changed since `since`: committed, staged, unstaged and untracked. Absolute paths with forward slashes,
 * as Vitest's `moduleId`s are (`resolve` gives backslashes on Windows).
 */
function changedFiles(since) {
  const lines = [git('diff', '--name-only', since), git('ls-files', '--others', '--exclude-standard')].join('\n');
  return [...new Set(lines.split('\n').filter(Boolean))].map((file) => slash(resolve(root, file)));
}

// Modules that compose every area (or every demo seed); a test importing one is a whole-app test.
const compositionRoots = new Set(['core/registry-areas', 'core/runtime', 'demo/runtime', 'demo/service', 'demo/seed/index', 'closed-app']
  .map((module) => resolve(root, 'apps/server/src', module)));
function isWholeApp(testFile) {
  const source = readFileSync(testFile, 'utf8');
  for (const [, specifier] of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
    if (compositionRoots.has(resolve(dirname(testFile), specifier).replace(/\.(js|ts|tsx)$/, ''))) return true;
  }
  return false;
}

/** The test files to run, or null for every test. */
async function selectTests(since) {
  const changed = changedFiles(since);
  // Locale catalogs are validated by `pnpm generate`; no module imports their JSON directly.
  const related = changed.filter((file) => !/[\\/]locales[\\/].*\.json$/.test(file));
  const { createVitest } = await import('vitest/node');
  const vitest = await createVitest('test', { root, related, watch: false, run: true, reporters: [] });
  try {
    const specifications = await vitest.globTestSpecifications();
    const docs = documentationTests(specifications);
    const all = new Set(specifications.map((spec) => spec.moduleId));
    const selected = new Set((await vitest.getRelevantTestSpecifications()).map((spec) => spec.moduleId));
    if (selected.size === all.size) return null; // A rerun trigger changed.
    const changedDirs = new Set(changed.map((file) => slash(dirname(file))));
    for (const spec of docs) selected.add(spec.moduleId);
    for (const file of sourceScanningTests) {
      const absolute = slash(resolve(root, file));
      if (![...all].some(test => slash(test) === absolute)) throw new Error(`Source-scanning test not found: ${file}`);
      selected.add(absolute);
    }
    return [...selected]
      .filter((file) => isDocsTest(file) || sourceScanningTests.includes(slash(relative(root, file))) || changed.includes(slash(file)) || changedDirs.has(slash(dirname(file))) || !isWholeApp(file))
      .map((file) => slash(relative(root, file)))
      .sort();
  } finally { await vitest.close(); }
}

function pnpm(script, args = [], env = process.env) {
  const command = [script, ...args].join(' ');
  console.log(`\n> pnpm ${command}`);
  // Through the shell, so pnpm's Windows .cmd shim resolves.
  const result = spawnSync('pnpm', [script, ...args], { stdio: 'inherit', shell: true, env, cwd: root });
  if (result.status !== 0) { console.error(`\nVerification failed at pnpm ${command}.`); process.exit(result.status ?? 1); }
}

const since = full ? null : branchBase(git);
// check-types generates the shared inputs once, before discovery. The remaining commands
// share the package-script bodies so generation does not repeat that work.
if (!listOnly) pnpm('check-types');
let tests = null;
if (since) {
  if (!existsSync(join(root, 'packages/shared/dist/locales.gen.ts'))) pnpm('generate');
  tests = await selectTests(since);
  console.log(tests === null
    ? `\nChanges since ${since.slice(0, 12)} touch shared test inputs: running every test.`
    : `\n${tests.length} test files affected by changes since ${since.slice(0, 12)} (whole-app tests run in CI).`);
}
if (listOnly) {
  for (const file of tests ?? ['(every test file)']) console.log(file);
  process.exit(0);
}
pnpm('lint');
if (tests === null) pnpm('test:run');
else if (tests.length) {
  const directory = mkdtempSync(join(tmpdir(), 'plaingym-verify-'));
  try {
    const list = join(directory, 'tests.txt');
    writeFileSync(list, tests.join('\n') + '\n');
    pnpm('test:run', [], { ...process.env, PLAINGYM_TEST_FILES: list });
  } finally { rmSync(directory, { recursive: true, force: true }); }
} else console.log('No tests affected.');
pnpm('compliance:run');
console.log('\nVerified.');
