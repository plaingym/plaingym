// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Release versions as the update check and the host's updater order them. Kept apart from the update check so the
 * automatic update settings can compare versions without importing it.
 */

/** A release, or with `nightly` set the nightly prerelease `X.Y.0-nightly.N` of the next minor release. */
export interface Semver { major: number; minor: number; patch: number; nightly?: number }
/**
 * A release `X.Y.Z` or a nightly prerelease `X.Y.0-nightly.N` (each with an optional leading `v`); other pre-release and
 * build suffixes do not count.
 */
export function parseVersion(value: string): Semver | null {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-nightly\.([1-9]\d*))?$/.exec(value.trim());
  if (!match) return null;
  const [major, minor, patch] = [match[1], match[2], match[3]].map(Number) as [number, number, number];
  const nightly = match[4] === undefined ? undefined : Number(match[4]);
  if (![major, minor, patch, nightly ?? 0].every(Number.isSafeInteger) || (nightly !== undefined && patch !== 0)) return null;
  return nightly === undefined ? { major, minor, patch } : { major, minor, patch, nightly };
}
/** The host's updater's order: a nightly of `X.Y` sorts above every `X.(Y-1).Z` release and below `X.Y.0`. */
export function compareVersions(a: Semver, b: Semver): number {
  const release = (version: Semver) => version.nightly === undefined ? 1 : 0;
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || release(a) - release(b) || (a.nightly ?? 0) - (b.nightly ?? 0);
}
/** The version without its `v`, as the update details give it. */
export const formatVersion = (version: Semver) =>
  `${version.major}.${version.minor}.${version.patch}${version.nightly === undefined ? '' : `-nightly.${version.nightly}`}`;
/**
 * Whether a server running `running` already has `wanted` or something newer. Either one not a release or nightly
 * prerelease (a development build's `0.0.0-dev`, say) can't be compared, which answers false.
 */
export function atOrPast(running: string | null | undefined, wanted: string | null | undefined): boolean {
  const a = running ? parseVersion(running) : null, b = wanted ? parseVersion(wanted) : null;
  return !!a && !!b && compareVersions(a, b) >= 0;
}
/** Whether `version` is older than `than`; false when either can't be compared ({@link atOrPast}). */
export function isOlderVersion(version: string, than: string): boolean {
  return atOrPast(than, version) && !atOrPast(version, than);
}
