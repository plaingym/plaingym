// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Global setup for a Vitest run started from `apps/web/`: refuses it and names the root command.
 * It prints and exits itself, because Vitest's own report of an error thrown from global setup fails to
 * format it.
 */
export default function refusePackageRun(): never {
  process.stderr.write(
    '\nWeb tests run from the repository root, which loads the test setup.\n'
    + 'Use `npx vitest run apps/web/<file>` there, not `pnpm --filter @plaingym/web exec vitest`.\n\n',
  );
  process.exit(1);
}
