// SPDX-License-Identifier: AGPL-3.0-only
import { defineConfig } from 'vitest/config';

// The test projects, the database setup and the locale setup live in the repository root's
// `vitest.config.ts`, and its file globs are relative to the root. A run from this folder would skip all
// of that, so it stops at once and names the root command instead of failing inside a test.
export default defineConfig({
  test: {
    globalSetup: ['./test/package-run-refusal.ts'],
  },
});
