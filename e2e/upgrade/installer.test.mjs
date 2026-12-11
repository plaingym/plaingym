// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { previousRelease, secretFiles } from './installer.mjs';

test('the previous release is the newest release tag merged into HEAD, other than one HEAD carries', () => {
  assert.equal(previousRelease(['v1.2.0', 'v1.10.0', 'v1.9.3', 'v1.11.0-nightly.2', 'v2.0.0-rc.1'], []), 'v1.10.0');
  assert.equal(previousRelease(['v1.2.0', 'v1.3.0'], ['v1.3.0']), 'v1.2.0');
  assert.equal(previousRelease(['v1.3.0-nightly.1'], []), undefined);
});

test("the checked files are the ones compose.yaml's init writes", () => {
  const compose = readFileSync(new URL('../../deploy/compose.yaml', import.meta.url), 'utf8');
  for (const [variable, [name]] of Object.entries(secretFiles)) {
    assert.ok(compose.includes(`      ${variable}_FILE: /run/secrets/plaingym/${name}\n`), variable);
  }
});
