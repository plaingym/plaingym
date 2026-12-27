// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planPrune, pruneNightlies } from './prune-nightlies.mjs';

const nightly = (tagName) => ({ tagName, isDraft: false, isPrerelease: true });
const range = (minor, from, to) => Array.from({ length: to - from + 1 }, (_, index) => `v1.${minor}.0-nightly.${from + index}`);
/** 20 nightlies, two stable releases, a v0.Y.Z prerelease and a draft nightly, in GitHub's newest-first order. */
const releases = [
  { tagName: 'v1.2.0-nightly.9', isDraft: true, isPrerelease: true },
  ...range(2, 1, 8).reverse().map(nightly),
  { tagName: 'v1.1.0', isDraft: false, isPrerelease: false },
  ...range(1, 1, 12).reverse().map(nightly),
  { tagName: 'v1.0.0', isDraft: false, isPrerelease: false },
  { tagName: 'v0.5.0', isDraft: false, isPrerelease: true },
];
const version = (id, ...tags) => ({ id, name: `sha256:${String(id).padStart(64, '0')}`, metadata: { package_type: 'container', container: { tags } } });

test('only the nightlies beyond the 14 highest are deleted, never a release, a draft or a v0.Y.Z prerelease', () => {
  const plan = planPrune({ releases, versions: [] });
  assert.deepEqual(plan.releases, range(1, 1, 6));
  assert.deepEqual(plan.kept, [...range(1, 7, 12), ...range(2, 1, 8)].reverse());
  assert.equal(plan.kept[0], 'v1.2.0-nightly.8');
  // Fourteen or fewer nightlies: nothing to delete.
  for (const count of [14, 3, 0]) {
    const few = range(1, 1, count).map(nightly);
    assert.deepEqual(planPrune({ releases: [...few, ...releases.filter((release) => !/nightly/.test(release.tagName))], versions: [] }).releases, []);
  }
  // A nightly-shaped tag GitHub doesn't mark prerelease is neither counted nor deleted.
  const marked = releases.map((release) => release.tagName === 'v1.1.0-nightly.3' ? { ...release, isPrerelease: false } : release);
  const unmarked = planPrune({ releases: marked, versions: [] });
  assert.deepEqual(unmarked.releases, ['v1.1.0-nightly.1', 'v1.1.0-nightly.2', 'v1.1.0-nightly.4', 'v1.1.0-nightly.5', 'v1.1.0-nightly.6']);
  assert.equal(unmarked.kept.length, 14);
  assert.ok(!unmarked.kept.includes('v1.1.0-nightly.3'));
  // Malformed nightly tags are not nightlies.
  const odd = planPrune({ releases: [...releases, nightly('v1.1.0-nightly.01'), nightly('v1.1.1-nightly.1')], versions: [] });
  assert.deepEqual(odd.releases, range(1, 1, 6));
  assert.throws(() => planPrune({ releases, versions: [], keep: 0 }), /at least one/);
});

/** Every tag of `releases`, as the tags API lists them in pages. */
const tagPages = (list = releases) => [list.filter((release) => !release.isDraft).map((release) => ({ name: release.tagName }))];

/**
 * gh's answers: the release list, tags and each package's versions in pages (`updater` none by default, or the error
 * its list throws), and deletes that fail when `failing` names them.
 */
function fakeGh({ pages, updater = [[]], tags = tagPages(), list = releases, failing = [] }) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    if (args[0] === 'release' && args[1] === 'list') {
      assert.deepEqual([...args.slice(0, 3), args[3].toLowerCase(), ...args.slice(4)],
        ['release', 'list', '-R', 'example/app', '--limit', '1000', '--json', 'tagName,isDraft,isPrerelease']);
      return JSON.stringify(list);
    }
    if (args[0] === 'api' && args[1] === '--paginate') {
      assert.deepEqual(args.slice(0, 3), ['api', '--paginate', '--slurp']);
      if (/^\/repos\/example\/app\/tags\?per_page=100$/i.test(args[3])) return JSON.stringify(tags);
      if (args[3] === '/orgs/example/packages/container/updater/versions?per_page=100') {
        if (updater instanceof Error) throw updater;
        return JSON.stringify(updater);
      }
      assert.equal(args[3], '/orgs/example/packages/container/app/versions?per_page=100');
      return JSON.stringify(pages);
    }
    if (failing.some((name) => args.includes(name))) throw Object.assign(new Error('Command failed'), { stderr: 'HTTP 403: Resource not accessible by integration\n' });
    return '';
  };
  return { gh, calls };
}
const versionDelete = (id, name = 'app') => `/orgs/example/packages/container/${name}/versions/${id}`;
const deletesOf = (calls) => calls.filter((args) => args.includes('delete') || args.includes('DELETE'));

test('package versions from every page are deleted only when all their tags belong to deleted nightlies', () => {
  const pages = [
    [version(1, 'v1.1.0-nightly.1'), version(2, 'v1.1.0-nightly.2-arm64'), version(3)],
    [version(4, 'v1.1.0-nightly.3', 'v1.1.0'), version(5, 'v1.0.0-amd64'), version(6, 'v1.2.0-nightly.8')],
    [version(7, 'v1.1.0-nightly.6-amd64', 'v1.1.0-nightly.6'), version(8, 'v0.5.0'), version(9, 'v1.1.0-nightly.7')],
  ];
  const lines = [];
  const { gh, calls } = fakeGh({ pages });
  const result = pruneNightlies({ repo: 'example/App', gh, log: (line) => lines.push(line) });
  assert.equal(result.failed, 0);
  assert.deepEqual(result.versions.map(({ id }) => id), [1, 2, 7]);
  // Every image goes before any release, so a release is only deleted once its images are.
  assert.deepEqual(deletesOf(calls), [
    ...[1, 2, 7].map((id) => ['api', '-X', 'DELETE', versionDelete(id)]),
    ...range(1, 1, 6).map((tag) => ['release', 'delete', tag, '-R', 'example/App', '--yes']),
  ]);
  // The old nightlies' tags stay: no call deletes a tag with its release or pushes one away.
  assert.ok(calls.every((args) => !args.includes('--cleanup-tag') && !args.includes('push')));
  assert.match(lines.at(-1), /^::notice::Kept 14 nightlies \(v1\.1\.0-nightly\.7 to v1\.2\.0-nightly\.8\); 6 older releases \(0 left for an image\) and 3 package versions to delete, 0 failed\.$/);
});

test('a failed image delete keeps its nightly\'s release, and the next run deletes both', () => {
  const pages = [[version(1, 'v1.1.0-nightly.1')], [version(2, 'v1.1.0-nightly.2-arm64'), version(3, 'v1.1.0-nightly.2-amd64')], []];
  const lines = [];
  const { gh, calls } = fakeGh({ pages, failing: [versionDelete(2)] });
  const result = pruneNightlies({ repo: 'example/app', gh, log: (line) => lines.push(line) });
  assert.equal(result.failed, 1);
  assert.ok(lines.includes('::error::Could not delete app package version 2 (v1.1.0-nightly.2-arm64): HTTP 403: Resource not accessible by integration'));
  // Every other delete is still tried; only the release of the nightly whose image is left stays.
  assert.ok(lines.includes('Deleted app package version 3 (v1.1.0-nightly.2-amd64).'));
  assert.ok(lines.includes('Deleted the v1.1.0-nightly.3 release.'));
  assert.ok(lines.includes('::warning::Kept the v1.1.0-nightly.2 release: an image of it is not deleted yet, so the next run tries again.'));
  assert.deepEqual(deletesOf(calls).filter((args) => args[0] === 'release').map((args) => args[2]), range(1, 1, 6).filter((tag) => tag !== 'v1.1.0-nightly.2'));
  assert.match(lines.at(-1), /6 older releases \(1 left for an image\) and 3 package versions to delete, 1 failed\.$/);
  // The next night still lists that release and its image, and deletes both, the image first.
  const remaining = releases.filter((release) => !range(1, 1, 6).includes(release.tagName) || release.tagName === 'v1.1.0-nightly.2');
  const again = fakeGh({ pages: [[version(2, 'v1.1.0-nightly.2-arm64')]], list: remaining });
  const second = pruneNightlies({ repo: 'example/app', gh: again.gh, log: () => {} });
  assert.equal(second.failed, 0);
  assert.deepEqual(deletesOf(again.calls), [['api', '-X', 'DELETE', versionDelete(2)], ['release', 'delete', 'v1.1.0-nightly.2', '-R', 'example/app', '--yes']]);
});

test('images a nightly whose release is already gone left behind are found from its tag, never one with a stable tag', () => {
  // An earlier run deleted the v1.1.0-nightly.1 to .6 releases; their tags stay. .2's arm64 image and .4's index were left.
  const remaining = releases.filter((release) => !range(1, 1, 6).includes(release.tagName));
  const tags = [[...tagPages(remaining)[0], ...range(1, 1, 6).map((name) => ({ name }))]];
  const pages = [[version(1, 'v1.1.0-nightly.2-arm64'), version(2, 'v1.1.0-nightly.4', 'v1.2.0'), version(3, 'v1.1.0-nightly.4-amd64')],
    [version(4, 'v1.1.0-nightly.7'), version(5, 'v1.0.0'), version(6, 'v0.5.0')]];
  const { gh, calls } = fakeGh({ pages, tags, list: remaining });
  const result = pruneNightlies({ repo: 'example/app', gh, log: () => {} });
  assert.equal(result.failed, 0);
  assert.deepEqual(result.releases, []);
  assert.deepEqual(result.leftover, range(1, 1, 6));
  // The version also tagged v1.2.0 stays, as do kept nightlies' and stable releases' images; no release is deleted.
  assert.deepEqual(deletesOf(calls), [1, 3].map((id) => ['api', '-X', 'DELETE', versionDelete(id)]));
  // A left-over tag counts only below the 14 kept, and only without any release: a draft's tag, a tag above the lowest
  // kept nightly, or fewer than 14 kept nightlies leave its images alone.
  const plan = (input) => planPrune({ versions: [version(9, 'v1.1.0-nightly.2'), version(10, 'v1.3.0-nightly.1')], ...input });
  assert.deepEqual(plan({ releases: remaining, tags: ['v1.1.0-nightly.2', 'v1.3.0-nightly.1', 'v1.2.0-nightly.9', 'v1.0.0'] }).versions.map(({ id }) => id), [9]);
  assert.deepEqual(plan({ releases: [...remaining, { tagName: 'v1.1.0-nightly.2', isDraft: true, isPrerelease: true }], tags: ['v1.1.0-nightly.2'] }).versions, []);
  assert.deepEqual(plan({ releases: remaining.slice(2), tags: ['v1.1.0-nightly.2'] }).versions, []);
  // A night that stopped before its release has no Git tag: its images are found from their own tags, by the same rule.
  const stopped = [version(11, 'v1.1.0-nightly.3-amd64'), version(12, 'v1.1.0-nightly.3', 'v1.1.0'), version(13, 'v1.2.0-nightly.9-amd64')];
  assert.deepEqual(planPrune({ releases: remaining, versions: stopped }).versions.map(({ id }) => id), [11]);
  assert.deepEqual(planPrune({ releases: remaining.slice(2), versions: stopped }).versions, []);
});

test('updater images are pruned by the app images\' rule, and a nightly\'s release stays until both are gone', () => {
  const pages = [[version(1, 'v1.1.0-nightly.1'), version(2, 'v1.1.0-nightly.7')]];
  const updater = [[version(11, 'v1.1.0-nightly.1'), version(12, 'v1.1.0-nightly.1-amd64'), version(13, 'v1.1.0-nightly.7')],
    [version(14, 'v1.1.0-nightly.2', 'v1.1.0'), version(15, 'v1.1.0-nightly.3-arm64'), version(16, 'v1.0.0'), version(17)]];
  const lines = [];
  const { gh, calls } = fakeGh({ pages, updater, failing: [versionDelete(15, 'updater')] });
  const result = pruneNightlies({ repo: 'example/app', gh, log: (line) => lines.push(line) });
  assert.equal(result.failed, 1);
  // Not the kept nightly's, the stable release's, the one that also carries a stable tag or the untagged one.
  assert.deepEqual(result.versions.map(({ package: name, id }) => `${name} ${id}`), ['app 1', 'updater 11', 'updater 12', 'updater 15']);
  assert.deepEqual(deletesOf(calls).filter((args) => args[0] === 'api').map((args) => args[3]),
    [versionDelete(1), ...[11, 12, 15].map((id) => versionDelete(id, 'updater'))]);
  assert.ok(lines.includes('Deleted updater package version 11 (v1.1.0-nightly.1).'));
  assert.ok(lines.includes('::warning::Kept the v1.1.0-nightly.3 release: an image of it is not deleted yet, so the next run tries again.'));
  assert.deepEqual(deletesOf(calls).filter((args) => args[0] === 'release').map((args) => args[2]), range(1, 1, 6).filter((tag) => tag !== 'v1.1.0-nightly.3'));
});

test('a repository with no updater package yet prunes the app images; any other failed updater list deletes nothing', () => {
  const missing = Object.assign(new Error('Command failed'), { stderr: 'gh: Package not found. (HTTP 404)\n' });
  const lines = [];
  const none = fakeGh({ pages: [[version(1, 'v1.1.0-nightly.1')]], updater: missing });
  const result = pruneNightlies({ repo: 'example/app', gh: none.gh, log: (line) => lines.push(line) });
  assert.equal(result.failed, 0);
  assert.deepEqual(result.versions.map(({ id }) => id), [1]);
  assert.deepEqual(result.releases, range(1, 1, 6));
  assert.ok(lines.includes('::warning::GitHub found no updater package, so no updater images are deleted. Once a nightly has '
    + 'pushed one, give this repository\'s Actions the Admin role on the package.'));
  const refused = fakeGh({ pages: [[version(1, 'v1.1.0-nightly.1')]], updater: Object.assign(new Error('Command failed'), { stderr: 'gh: Server Error (HTTP 502)\n' }) });
  assert.throws(() => pruneNightlies({ repo: 'example/app', gh: refused.gh, log: () => {} }), /Command failed/);
  assert.deepEqual(deletesOf(refused.calls), []);
  // The app's package is there from the first release: its 404 is a failed list too.
  const noApp = (args) => {
    if (args[0] === 'release') return JSON.stringify(releases);
    if (args[3].includes('/tags')) return JSON.stringify(tagPages());
    throw missing;
  };
  assert.throws(() => pruneNightlies({ repo: 'example/app', gh: noApp, log: () => {} }), /Command failed/);
});

test('a failed list deletes nothing', () => {
  const calls = [];
  const gh = (args) => { calls.push(args); if (args[0] === 'api') throw new Error('HTTP 404'); return JSON.stringify(releases); };
  assert.throws(() => pruneNightlies({ repo: 'example/app', gh, log: () => {} }), /HTTP 404/);
  assert.deepEqual(calls.map((args) => args.slice(0, 2)), [['release', 'list'], ['api', '--paginate']]);
  assert.throws(() => pruneNightlies({ repo: 'example', gh, log: () => {} }), /OWNER\/REPO/);
  const notPages = (args) => args[0] === 'api' ? JSON.stringify([{ id: 1 }]) : JSON.stringify(releases);
  assert.throws(() => pruneNightlies({ repo: 'example/app', gh: notPages, log: () => {} }), /not a list of pages/);
  // The tags listed but the package versions failed: still nothing deleted.
  const versionsFail = [];
  const failing = (args) => {
    versionsFail.push(args);
    if (args[0] === 'release') return JSON.stringify(releases);
    if (args[3].includes('/tags')) return JSON.stringify(tagPages());
    throw new Error('HTTP 502');
  };
  assert.throws(() => pruneNightlies({ repo: 'example/app', gh: failing, log: () => {} }), /HTTP 502/);
  assert.equal(versionsFail.length, 3);
  assert.ok(versionsFail.every((args) => !args.includes('delete') && !args.includes('DELETE')));
  // A release list as long as its limit may be cut off, so it counts as a failed list.
  const full = Array.from({ length: 1000 }, (_, index) => ({ tagName: `v1.0.${index}`, isDraft: false, isPrerelease: false }));
  const truncated = [];
  assert.throws(() => pruneNightlies({ repo: 'example/app', gh: (args) => { truncated.push(args); return JSON.stringify(full); }, log: () => {} }), /1000-entry limit/);
  assert.equal(truncated.length, 1);
  const nameless = (args) => args[0] === 'release' ? JSON.stringify(releases) : JSON.stringify([[{ commit: {} }]]);
  assert.throws(() => pruneNightlies({ repo: 'example/app', gh: nameless, log: () => {} }), /no names/);
});
