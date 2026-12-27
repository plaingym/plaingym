// SPDX-License-Identifier: AGPL-3.0-only
// Keeps the last 14 nightly prereleases (deploy/README.md, "Prereleases"). The Prerelease workflow's run on main
// deletes the ghcr.io/OWNER/app and ghcr.io/OWNER/updater versions tagged only for older nightlies, then each older
// nightly's GitHub release once all of its versions are gone, so a failed image delete is retried the next night.
// Versions an earlier run left behind are found from the older nightlies' tags, which stay, so the source-code link of
// an install still on one keeps working, and the images of a night that stopped before its release, which has no Git
// tag, from their own image tags. Stable releases, drafts, earlier v0.Y.Z prereleases and their images are never
// touched.
//
//   prune-nightlies.mjs OWNER/REPO
import { pathToFileURL } from 'node:url';
import { compare, defaultGh } from './release.mjs';
import { nightlyPattern } from './prerelease.mjs';

export const keepNightlies = 14;
/** The container packages publish.sh pushes a version's images to. */
const imagePackages = ['app', 'updater'];
/** The most releases `gh release list` returns here; a list this long may be cut off. */
const releaseLimit = 1000;
/** The image tags publish.sh pushes for a version: the multi-arch index and one per architecture. */
const imageSuffixes = ['', '-amd64', '-arm64'];
/** The nightly an image tag belongs to: TAG, TAG-amd64 or TAG-arm64. */
const nightlyOf = (imageTag) => imageTag.replace(/-(?:amd64|arm64)$/, '');

/**
 * Which nightlies to delete. A nightly is a published (non-draft) release GitHub marks prerelease whose tag matches
 * the nightly pattern; the `keep` highest stay and the rest are deleted. A nightly (from `tags` or an image's tags) that
 * has no release at all and sorts below the lowest kept nightly is one an earlier run deleted the release of, or one
 * whose night stopped before creating it: its images go too. A
 * package version is deleted only when it has at least one tag and every tag is TAG, TAG-amd64 or TAG-arm64 of a
 * deleted nightly or of such a tag, so a version that also carries a stable tag is never deleted. The rule is the same
 * for every package; `package` names a version's, and is kept on the versions to delete.
 * @param {{ releases: { tagName: string, isDraft?: boolean, isPrerelease?: boolean }[], tags?: string[],
 *   versions: { id: number, package?: string, metadata?: { container?: { tags?: string[] } } }[], keep?: number }} input
 */
export function planPrune({ releases, tags = [], versions, keep = keepNightlies }) {
  if (!Number.isSafeInteger(keep) || keep < 1) throw new Error('Keep at least one nightly.');
  const nightlies = [...new Set(releases.filter((release) => !release.isDraft && release.isPrerelease === true && nightlyPattern.test(release.tagName))
    .map((release) => release.tagName))].sort((a, b) => compare(b, a));
  const kept = nightlies.slice(0, keep);
  const pruned = nightlies.slice(keep).sort(compare);
  // Only once `keep` nightlies are kept is anything below them; a tag with any release, even a draft, isn't left over.
  const released = new Set(releases.map((release) => release.tagName));
  const lowest = kept.length === keep ? kept.at(-1) : undefined;
  const imaged = versions.flatMap((version) => version.metadata?.container?.tags ?? []).map(nightlyOf);
  const leftover = lowest ? [...new Set([...tags, ...imaged])].filter((tag) => nightlyPattern.test(tag) && !released.has(tag) && compare(tag, lowest) < 0).sort(compare) : [];
  const names = new Set([...pruned, ...leftover].flatMap((tag) => imageSuffixes.map((suffix) => tag + suffix)));
  const images = versions.map((version) => ({ id: version.id, package: version.package, tags: version.metadata?.container?.tags ?? [] }))
    .filter(({ tags: imageTags }) => imageTags.length > 0 && imageTags.every((tag) => names.has(tag)));
  return { kept, releases: pruned, leftover, versions: images };
}

/** Every item of a paginated, slurped `gh api` list. */
function pagedList(gh, path, what) {
  const pages = JSON.parse(gh(['api', '--paginate', '--slurp', path]));
  if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) throw new Error(`The ${what} are not a list of pages.`);
  return pages.flat();
}

const reason = (error) => String(error?.stderr || error?.message || error).trim().split('\n')[0];

/**
 * The versions of the `name` package. GitHub answers 404 for the updater's until a nightly has pushed an updater image,
 * which leaves nothing to delete there, but also when the package doesn't give this repository's Actions access: a
 * warning names both, so a package the job can't read doesn't go unnoticed.
 */
function packageVersions(gh, owner, name, log) {
  try {
    return pagedList(gh, `/orgs/${owner}/packages/container/${name}/versions?per_page=100`, 'package versions')
      .map((version) => ({ ...version, package: name }));
  } catch (error) {
    if (name !== 'updater' || !reason(error).includes('(HTTP 404)')) throw error;
    log('::warning::GitHub found no updater package, so no updater images are deleted. Once a nightly has pushed one, '
      + 'give this repository\'s Actions the Admin role on the package.');
    return [];
  }
}

/**
 * Deletes the nightlies `planPrune` picks: first every package version, then each nightly's release, only when every
 * version of that nightly was deleted; otherwise its release stays for the next run to try again. Every delete is
 * tried, also after one failed; the result says how many failed. A failure to list releases, tags or package versions
 * deletes nothing and throws.
 * @param {{ repo: string, gh?: (args: string[]) => string, log?: (line: string) => void, keep?: number }} options
 */
export function pruneNightlies({ repo, gh = (args) => defaultGh(args, process.cwd()), log = console.log, keep = keepNightlies }) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '')) throw new Error('Usage: prune-nightlies.mjs OWNER/REPO');
  const owner = repo.split('/')[0].toLowerCase();
  const releases = JSON.parse(gh(['release', 'list', '-R', repo, '--limit', String(releaseLimit), '--json', 'tagName,isDraft,isPrerelease']));
  if (!Array.isArray(releases)) throw new Error('The release list is not a list.');
  // A list cut off at the limit would make an unlisted nightly's tag look left over, and its images go with its release kept.
  if (releases.length >= releaseLimit) throw new Error(`The release list reached its ${releaseLimit}-entry limit, so it may be incomplete.`);
  const tags = pagedList(gh, `/repos/${repo}/tags?per_page=100`, 'tags').map((tag) => tag?.name);
  if (tags.some((name) => typeof name !== 'string')) throw new Error('The tags have no names.');
  // Every list is read before the first delete.
  const versions = imagePackages.flatMap((name) => packageVersions(gh, owner, name, log));
  const plan = planPrune({ releases, tags, versions, keep });
  let failed = 0;
  const attempt = (what, args) => {
    try { gh(args); log(`Deleted ${what}.`); return true; }
    catch (error) { failed += 1; log(`::error::Could not delete ${what}: ${reason(error)}`); return false; }
  };
  const left = new Set();
  for (const { id, package: name, tags: imageTags } of plan.versions) {
    if (!attempt(`${name} package version ${id} (${imageTags.join(', ')})`, ['api', '-X', 'DELETE', `/orgs/${owner}/packages/container/${name}/versions/${id}`]))
      for (const tag of imageTags) left.add(nightlyOf(tag));
  }
  let kept = 0;
  for (const tag of plan.releases) {
    if (left.has(tag)) { kept += 1; log(`::warning::Kept the ${tag} release: an image of it is not deleted yet, so the next run tries again.`); }
    else attempt(`the ${tag} release`, ['release', 'delete', tag, '-R', repo, '--yes']);
  }
  log(`::notice::Kept ${plan.kept.length} nightlies${plan.kept.length ? ` (${plan.kept.at(-1)} to ${plan.kept[0]})` : ''}; `
    + `${plan.releases.length} older releases (${kept} left for an image) and ${plan.versions.length} package versions to delete, ${failed} failed.`);
  return { ...plan, failed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { failed } = pruneNightlies({ repo: process.argv[2] ?? '' });
  if (failed) process.exitCode = 1;
}
