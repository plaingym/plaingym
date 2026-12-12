// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { isLatest } from './latest.mjs';
import { hasTagSignature } from './release.mjs';

test('latest follows stable semantic versions, including old-minor backports', () => {
  const releases = ['v1.9.12', 'v1.10.0'].map(tagName => ({ tagName }));
  assert.equal(isLatest('v1.9.13', releases), false);
  assert.equal(isLatest('v1.10.1', releases), true);
  assert.equal(isLatest('v1.11.0', [...releases, { tagName: 'v2.0.0', isDraft: true }, { tagName: 'v3.0.0', isPrerelease: true }]), true);
  assert.equal(isLatest('v1.0.0', []), true);
  assert.throws(() => isLatest('v1.0.0-rc.1', []), /stable/);
});

test('tag readback accepts each Git signing format and refuses an unsigned tag', () => {
  for (const envelope of ['SSH SIGNATURE', 'PGP SIGNATURE', 'SIGNED MESSAGE'])
    assert.equal(hasTagSignature(`tag message\n-----BEGIN ${envelope}-----\n`), true);
  assert.equal(hasTagSignature('unsigned annotated tag'), false);
});
