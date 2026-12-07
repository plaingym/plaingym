// SPDX-License-Identifier: AGPL-3.0-only
import { defineConfig } from 'vitest/config';

// The test projects and the locale setup live in the repository root's `vitest.config.ts`. Without this file
// a run from this folder would take `vite.config.ts`, whose route code splitting and missing setup fail tests,
// so it stops at once and names the root command instead.
export default defineConfig({
  test: {
    globalSetup: ['./test/package-run-refusal.ts'],
  },
});
