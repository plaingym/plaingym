// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Global setup for a Vitest run started from `apps/server/`: refuses it and names the root command.
 * It prints and exits itself, because Vitest's own report of an error thrown from global setup fails to
 * format it.
 */
export default function refusePackageRun(): never {
  process.stderr.write(
    '\nServer tests run from the repository root, which loads the database and locale setup.\n'
    + 'Use `npx vitest run apps/server/<file>` there, not `pnpm --filter @plaingym/server exec vitest`.\n\n',
  );
  process.exit(1);
}
