// SPDX-License-Identifier: AGPL-3.0-only
import { compare } from './release.mjs';
import { releasePattern } from './version.mjs';

/** A backport must never move GitHub's latest release backwards. */
export function isLatest(version, releases) {
  if (!releasePattern.test(version.replace(/^v/, ''))) throw new Error('Expected a stable release version');
  return !releases.some(item => !item.isDraft && !item.isPrerelease &&
    releasePattern.test(item.tagName.replace(/^v/, '')) && compare(item.tagName, version) > 0);
}
