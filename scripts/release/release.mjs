// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { git, releasePattern } from './version.mjs';
import { checkCommits } from './check-commits.mjs';
import { checkMigrations } from './check-migrations.mjs';

/** Orders vX.Y.Z releases and vX.Y.0-nightly.N prereleases: a nightly sorts above every vX.(Y-1).* release and below
 * vX.Y.0, and the nightlies of one minor by N as a number. */
export function compare(a, b) {
  const key = (value) => {
    const [release = '', nightly] = value.replace(/^v/, '').split('-nightly.');
    const [major, minor, patch] = release.split('.').map(Number);
    return [major, minor, patch, nightly === undefined ? 1 : 0, nightly === undefined ? 0 : Number(nightly)];
  };
  const left = key(a), right = key(b);
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2] || left[3] - right[3] || left[4] - right[4];
}
export function proposal(previous, messages, migrations) {
  if (!previous) return '1.0.0';
  if (!messages.length && !migrations) return null;
  const [major, minor, patch] = previous.replace(/^v/, '').split('.').map(Number);
  if (messages.some((message) => /^[^\n:]+!:/.test(message) || /^BREAKING[ -]CHANGE: /m.test(message))) return `${major + 1}.0.0`;
  if (migrations || messages.some((message) => /^feat(?:\([^)]*\))?: /.test(message))) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

export function changelogSection(text, version) {
  const sections = text.split(/(?=^## \[)/m);
  const section = sections.find((part) => part.startsWith(`## [${version.replace(/^v/, '')}]`));
  if (!section) throw new Error(`CHANGELOG.md has no section for ${version}`);
  return section.trim() + '\n';
}
export function insertSection(text, section, clearUnreleased = false) {
  const sections = text.split(/(?=^## \[)/m);
  const header = sections.shift();
  const unreleased = sections.shift();
  if (!unreleased?.startsWith('## [Unreleased]')) throw new Error('CHANGELOG.md needs ## [Unreleased] first');
  const versionOf = (value) => /^## \[([^\]]+)\]/.exec(value)?.[1] ?? '';
  const version = versionOf(section);
  if (sections.some((part) => versionOf(part) === version)) throw new Error(`Changelog already contains ${version}`);
  return [header?.trimEnd(), clearUnreleased ? '## [Unreleased]' : unreleased.trimEnd(), ...[...sections, section].sort((a, b) => compare(versionOf(b), versionOf(a))).map((part) => part.trimEnd())].join('\n\n') + '\n';
}

/** The text under `## [Unreleased]`: notes a release must carry into its own section. */
export function unreleasedNotes(text) {
  const section = text.split(/(?=^## \[)/m).find((part) => part.startsWith('## [Unreleased]'));
  return section?.replace('## [Unreleased]', '').trim() ?? '';
}
const upgradeHeading = /^### Upgrade notes[ \t]*$/m;
/** Unreleased notes in two parts: `lead` starts the release's notes, and `upgrade` is the text of every
 * `### Upgrade notes` section, which belongs in the release's own Upgrade notes, after its change lists. */
export function splitUpgradeNotes(text) {
  const isUpgrade = (part) => upgradeHeading.test(part.split('\n')[0]);
  const parts = text.split(/(?=^### )/m);
  return {
    lead: parts.filter((part) => !isUpgrade(part)).join('').trim(),
    upgrade: parts.filter(isUpgrade).map((part) => part.slice(part.split('\n')[0].length).trim()).filter(Boolean).join('\n'),
  };
}
/** Adds lines at the end of the notes' `### Upgrade notes` section, creating the section at the end when there is none. */
export function addUpgradeNotes(notes, upgrade) {
  const heading = upgradeHeading.exec(notes);
  if (!heading) return `${notes.trimEnd()}\n\n### Upgrade notes\n\n${upgrade}\n`;
  const start = heading.index + heading[0].length;
  const following = notes.slice(start).search(/^### /m);
  const end = following < 0 ? notes.length : start + following;
  const before = notes.slice(0, end).trimEnd();
  return `${before}${before.length > start ? '\n' : '\n\n'}${upgrade}\n${following < 0 ? '' : '\n' + notes.slice(end)}`;
}
/** The path filters of a workflow's `push` trigger. */
export function pushPathFilter(workflow) {
  const list = (key) => {
    const block = /^ {2}push:\n((?: {4}.*\n)*)/m.exec(workflow)?.[1] ?? '';
    const inline = new RegExp(`^ {4}${key}: \\[(.*)\\]$`, 'm').exec(block)?.[1];
    if (inline !== undefined) return inline.split(',').map((item) => item.trim().replace(/^'|'$/g, ''));
    const items = new RegExp(`^ {4}${key}:\\n((?: {6}- .*\\n)*)`, 'm').exec(block)?.[1] ?? '';
    return items.split('\n').filter(Boolean).map((item) => item.trim().replace(/^- /, '').replace(/^'|'$/g, ''));
  };
  return { paths: list('paths'), ignored: list('paths-ignore') };
}
const globPattern = (glob) => new RegExp('^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?|\*/g, (stars) => stars === '*' ? '[^/]*' : '.*') + '$');
/** Whether GitHub skips a workflow for a push that changes these paths. */
export function skippedByFilter({ paths, ignored }, changed) {
  const matches = (path, globs) => globs.some((glob) => globPattern(glob).test(path));
  if (paths.length) return !changed.some((path) => matches(path, paths));
  return ignored.length > 0 && changed.every((path) => matches(path, ignored));
}

const manifests = ['package.json', 'apps/server/package.json', 'apps/web/package.json', 'packages/db/package.json', 'packages/shared/package.json'];
const requiredWorkflows = { CI: 'ci.yml', 'Repo compliance': 'compliance.yml', 'Image checks': 'image.yml' };
export const defaultGh = (args, cwd) => execFileSync('gh', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, killSignal: 'SIGKILL' });
/** A required workflow has no passing run that covers the commit; lookup failures stay ordinary errors. */
export class WorkflowNotPassedError extends Error {}
/**
 * Each required workflow passed on HEAD or, when its path filters skipped HEAD, on the nearest commit it ran on. Every
 * commit in between must be one those filters skip, or the workflow never saw that change. A commit's filters are
 * read from that commit (`git show`), the workflow file GitHub ran for its push, never from the running checkout.
 */
export function assertWorkflowsPassed({ cwd, repo, head, gh, limit, workflows = requiredWorkflows }) {
  const run = (...args) => git(args, cwd);
  const runsOf = new Map();
  const runs = (commit) => {
    if (!runsOf.has(commit)) runsOf.set(commit, JSON.parse(gh(['run', 'list', '-R', repo, '--commit', commit, '--limit', '100', '--json', 'workflowName,conclusion,status,createdAt'], cwd)));
    return runsOf.get(commit);
  };
  for (const [name, file] of Object.entries(workflows)) {
    const filter = (commit) => pushPathFilter(git(['show', `${commit}:.github/workflows/${file}`], cwd, { raw: true }));
    for (let commit = head; ; commit = run('rev-parse', `${commit}^`)) {
      const latest = runs(commit).filter((item) => item.workflowName === name).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
      if (latest) {
        if (latest.status !== 'completed' || latest.conclusion !== 'success') throw new WorkflowNotPassedError(`${name} has not passed for ${commit}`);
        break;
      }
      if (commit === limit || !skippedByFilter(filter(commit), run('diff', '--name-only', `${commit}^`, commit).split('\n').filter(Boolean)))
        throw new WorkflowNotPassedError(`${name} has not passed for ${head}`);
    }
  }
}

/** Signs the tag with the terminal attached, so ssh-keygen or gpg can ask for the key's passphrase. */
function signTag(tag, cwd) {
  const result = spawnSync('git', ['tag', '-s', tag, '-m', tag], { cwd, stdio: 'inherit' });
  if (result.error || result.status !== 0) throw new Error(`git tag -s ${tag} failed`);
}

/**
 * Maintainer entry point. Tests supply only gh's answer and, for the removal check, their own `removals` list (otherwise
 * `removal-deadlines.json`); all repository operations and signatures are real.
 */
export function release({ cwd = process.cwd(), version: explicit, notesFile, rollbackFloor, gh = defaultGh, edit = editNotes, log = console.log, tag = signTag, removals: listed } = {}) {
  cwd = resolve(cwd);
  const run = (...args) => git(args, cwd);
  if (run('status', '--porcelain')) throw new Error('A release requires a clean working tree');
  const branch = run('branch', '--show-current');
  if (!branch) throw new Error('A release requires a branch, not detached HEAD');
  // Fetch only refs; no working files or tags are created by preflight.
  git(['fetch', 'origin', '--prune', '--tags'], cwd, { timeout: 600_000, interactive: true });
  const head = run('rev-parse', 'HEAD');
  if (head !== run('rev-parse', `refs/remotes/origin/${branch}`)) throw new Error(`The branch ${branch} is not level with origin`);
  // Prereleases (deploy/README.md, "Prereleases": the v0.Y.Z ones before 1.0.0, and vX.Y.0-nightly.N tags, which
  // releasePattern leaves out) are not releases: 1.0.0 is the first one.
  const tags = run('tag', '--merged', 'HEAD', '--list', 'v*').split('\n')
    .filter((tag) => releasePattern.test(tag.slice(1)) && compare(tag, '1.0.0') >= 0).sort((a, b) => compare(b, a));
  const previous = tags[0];
  const messages = (previous ? run('log', '--format=%B%x00', `${previous}..HEAD`) : '').split('\0')
    .map((message) => message.trim()).filter((message) => message && !/^(?:docs: changelog for v|chore\(release\): v)/.test(message));
  const changed = previous ? run('diff', '--name-only', previous, 'HEAD').split('\n').filter(Boolean) : [];
  const migrations = changed.some((path) => path.startsWith('packages/db/src/migrations/'));
  const next = proposal(previous, messages, migrations);
  if (next === null) { log('Nothing to release.'); return null; }
  const version = explicit?.replace(/^v/, '') ?? next;
  if (!releasePattern.test(version) || compare(version, '1.0.0') < 0) throw new Error('Public releases start at 1.0.0; use X.Y.Z');
  if (compare(version, next) < 0) throw new Error(`The commits and migrations require at least ${next}`);
  const [major, minor, patch] = version.split('.').map(Number);
  const isPatch = patch > 0;
  if (isPatch && (!previous || previous.replace(/^v/, '').split('.').slice(0, 2).join('.') !== `${major}.${minor}` || migrations))
    throw new Error('A patch must follow its existing minor and must not contain migrations');
  const requiredBranch = isPatch ? `release/${major}.${minor}` : 'next';
  if (branch !== requiredBranch) throw new Error(`${version} must be released on ${requiredBranch}`);
  if (run('tag', '--list', `v${version}`)) throw new Error(`v${version} already exists`);
  const removals = listed ?? JSON.parse(readFileSync(new URL('./removal-deadlines.json', import.meta.url), 'utf8')).removals;
  // A malformed version would compare as NaN and never refuse anything.
  for (const { from, file, identifier } of removals)
    if (!releasePattern.test(from) || !file || !identifier) throw new Error('removal-deadlines.json needs X.Y.Z, file and identifier in every entry');
  // A listed file that is gone counts as removed. The tree is clean and level with origin, so these are the released files.
  const overdue = removals.filter(({ from, file, identifier }) => compare(version, from) >= 0 &&
    existsSync(join(cwd, file)) && readFileSync(join(cwd, file), 'utf8').includes(identifier));
  if (overdue.length)
    throw new Error(`${version} must not ship code due for removal: ${overdue.map(({ identifier, file }) => `${identifier} in ${file}`).join(', ')}`);
  if (previous) { checkCommits(previous, head, cwd); checkMigrations(previous, head, cwd); }
  let signingKey = '', signingFormat = '';
  try { signingKey = run('config', '--get', 'user.signingkey'); } catch { /* Config exits 1 when absent. */ }
  try { signingFormat = run('config', '--get', 'gpg.format'); } catch { /* Default is OpenPGP. */ }
  if (!signingKey && signingFormat !== 'ssh') throw new Error('Configure user.signingkey or gpg.format ssh before releasing');
  const remote = run('remote', 'get-url', 'origin');
  const repository = /(?:github\.com[/:])([^/]+\/[^/]+?)(?:\.git)?$/.exec(remote)?.[1];
  // Scratch repositories still use the same explicit repository parameter, supplied as local configuration.
  let configuredRepository = '';
  try { configuredRepository = run('config', '--get', 'plaingym.repository'); } catch { /* Use the GitHub origin. */ }
  const repo = configuredRepository || repository;
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('Cannot determine the GitHub repository from origin (or plaingym.repository)');
  // Never past the previous release: the first commit with no parent to compare stops the walk too.
  assertWorkflowsPassed({ cwd, repo, head, gh, limit: previous ? run('rev-parse', `${previous}^{commit}`) : run('rev-list', '--max-parents=0', 'HEAD').split('\n')[0] });
  let nextPath;
  if (isPatch) {
    // A clone that fetches only some branches can hold a local next with nothing to compare it with.
    try { run('rev-parse', '--verify', '--quiet', 'refs/remotes/origin/next'); }
    catch { throw new Error('Fetch next from origin before adding the patch changelog.'); }
    // A clone made before next existed, or one that only fetched it, has no local branch to commit the changelog on.
    try { run('rev-parse', '--verify', '--quiet', 'refs/heads/next'); }
    catch { throw new Error('Create next from origin/next before adding the patch changelog.'); }
    if (run('rev-parse', 'next') !== run('rev-parse', 'origin/next')) throw new Error('next must be level with origin before adding the patch changelog');
    const worktree = run('worktree', 'list', '--porcelain').split('\n\n').find((entry) => entry.split('\n').includes('branch refs/heads/next'));
    nextPath = worktree?.split('\n')[0]?.replace(/^worktree /, '');
    if (nextPath && git(['status', '--porcelain'], nextPath)) throw new Error('The next worktree must be clean');
  }
  let floor = rollbackFloor;
  if (!floor && isPatch) floor = run('show', `${previous}:deploy/release/rollback-floor.txt`).trim();
  // The minor before this one is the previous release's, which versions can skip past.
  if (!floor) floor = !previous || minor === 0 ? version : `${previous.replace(/^v/, '').split('.').slice(0, 2).join('.')}.0`;
  floor = floor.replace(/^v/, '');
  if (!releasePattern.test(floor) || compare(floor, '1.0.0') < 0 || compare(floor, version) > 0) throw new Error('The rollback floor must be a release between 1.0.0 and this version');
  if (isPatch && floor !== run('show', `${previous}:deploy/release/rollback-floor.txt`).trim()) throw new Error('A patch cannot change its rollback floor');
  // The Release workflow would refuse this tag once pushed (deploy/release/previous-minor.mjs): only a major sets a boundary.
  if (!isPatch && minor > 0 && previous && compare(previous, floor) < 0) throw new Error(`The rollback floor ${floor} excludes the previous release ${previous}; use a major release for this boundary`);
  const hostFiles = changed.filter((path) => /^deploy\/(?:update\.sh|lib\.sh|rotate-key\.sh|install\.sh|compose\.yaml|Caddyfile|postgres\/|systemd\/|release-signing\.pem)/.test(path));
  const groups = { Added: [], Changed: [], Fixed: [] };
  for (const message of messages) groups[/^feat(?:\(|:|!)/.test(message) ? 'Added' : /^fix(?:\(|:|!)/.test(message) ? 'Fixed' : 'Changed']
    .push(`- ${message.split('\n')[0].replace(/^[^:]+: /, '')}`);
  const changes = previous ? Object.entries(groups).filter(([, entries]) => entries.length)
    .map(([heading, entries]) => `### ${heading}\n\n${entries.join('\n')}`).join('\n\n') : '### Added\n\n<!-- Write a short first-release summary here. -->';
  const migrationNote = !previous ? 'initial schema (fresh installation).' : migrations ? 'yes; take a pre-upgrade snapshot.' : 'none.';
  const changelogPath = join(cwd, 'CHANGELOG.md');
  // The release empties Unreleased, so what was written there goes into its notes.
  const unreleased = unreleasedNotes(readFileSync(changelogPath, 'utf8'));
  // Its upgrade notes join the release's own section: the notes must open with the change lists, and one section
  // holds every upgrade note.
  const { lead, upgrade } = splitUpgradeNotes(unreleased);
  const generated = `${lead ? lead + '\n\n' : ''}${changes}\n\n### Upgrade notes\n\n- Migrations: ${migrationNote}\n- Rollback floor: ${floor}.\n- Manual steps: ${hostFiles.length ? `review and copy the changed host files before updating: ${hostFiles.join(', ')}. Reload systemd if a unit changed. See deploy/README.md.` : 'none.'}\n`;
  const template = upgrade ? addUpgradeNotes(generated, upgrade) : generated;
  const temporary = mkdtempSync(join(tmpdir(), 'plaingym-release-notes-'));
  let notes;
  try {
    if (notesFile) {
      notes = readFileSync(resolve(notesFile), 'utf8');
      if (!notes.includes(unreleased)) {
        if (lead && !notes.includes(lead)) notes = `${lead}\n\n${notes}`;
        if (upgrade && !notes.includes(upgrade)) notes = addUpgradeNotes(notes, upgrade);
      }
    } else {
      const path = join(temporary, 'notes.md');
      writeFileSync(path, template); edit(path, cwd); notes = readFileSync(path, 'utf8');
    }
  } finally { rmSync(temporary, { recursive: true, force: true }); }
  // Repeat until nothing changes, so removing one comment can't join the pieces of another.
  for (let previous; previous !== notes;) { previous = notes; notes = notes.replace(/<!--[\s\S]*?-->/g, ''); }
  notes = notes.trim();
  if (!/### (?:Added|Changed|Fixed|Removed|Deprecated|Security)\s+\S/.test(notes.split('### Upgrade notes')[0])) throw new Error('Write a nonempty release summary before releasing');
  if (!notes.includes('### Upgrade notes') || !notes.includes(`Rollback floor: ${floor}`)) throw new Error('Keep Upgrade notes and the checked rollback floor in the release notes');
  if (!notes.includes(`Migrations: ${migrationNote}`) || !notes.includes('Manual steps:') || hostFiles.some((path) => !notes.includes(path)))
    throw new Error('Keep the migration facts and changed host-file instructions in the upgrade notes');
  const section = `## [${version}] - ${new Date().toISOString().slice(0, 10)}\n\n${notes}\n`;
  const changelog = insertSection(readFileSync(changelogPath, 'utf8'), section, true);
  let nextChangelog;
  if (isPatch) nextChangelog = insertSection(run('show', 'next:CHANGELOG.md'), section);
  // Every preflight and both changelogs are checked before modifying a working file.
  for (const path of manifests) {
    const file = join(cwd, path), manifest = JSON.parse(readFileSync(file, 'utf8'));
    manifest.version = version; manifest.private = true;
    writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
  }
  writeFileSync(changelogPath, changelog);
  mkdirSync(join(cwd, 'deploy/release'), { recursive: true });
  writeFileSync(join(cwd, 'deploy/release/rollback-floor.txt'), floor + '\n');
  run('add', '--', ...manifests, 'CHANGELOG.md', 'deploy/release/rollback-floor.txt');
  const before = run('rev-parse', 'HEAD');
  git(['commit', '-m', `chore(release): v${version}`], cwd, { timeout: 600_000, interactive: true });
  // Git can exit 0 with an unsigned annotated tag when the signer couldn't run (a passphrase it couldn't ask for), so
  // read the tag back. On any failure, the tag and the release commit go: the tree was clean, so nothing else is lost.
  try {
    tag(`v${version}`, cwd);
    const signed = hasTagSignature(run('cat-file', '-p', `v${version}`));
    if (!signed) throw new Error(`v${version} came back unsigned, so it and the release commit must be removed. Check user.signingkey and that its key's passphrase can be entered, then run the release again.`);
  } catch (error) {
    const errors = [error];
    try { if (run('tag', '--list', `v${version}`)) run('tag', '-d', `v${version}`); }
    catch (cleanupError) { errors.push(cleanupError); }
    try { run('reset', '--hard', before); }
    catch (cleanupError) { errors.push(cleanupError); }
    if (errors.length > 1) throw new AggregateError(errors, `${error.message}; release cleanup also failed`, { cause: error });
    throw error;
  }
  let createdWorktree = false;
  try {
    if (isPatch) {
      if (!nextPath) {
        nextPath = join(cwd, '.worktrees', `release-notes-${version}`);
        run('worktree', 'add', nextPath, 'next'); createdWorktree = true;
      }
      writeFileSync(join(nextPath, 'CHANGELOG.md'), nextChangelog);
      git(['add', '--', 'CHANGELOG.md'], nextPath);
      git(['commit', '-m', `docs: changelog for v${version}`], nextPath, { timeout: 600_000, interactive: true });
    }
  } finally { if (createdWorktree) run('worktree', 'remove', nextPath); }
  // A patch's tag must be on its release branch, a minor's on main (deploy/release/check-tag.sh --branches).
  log(isPatch
    ? `Created v${version}. Nothing was pushed. Review, then push next, ${branch} and refs/tags/v${version}; once the Release run leaves its draft, run pnpm release:sign v${version}.`
    : `Created v${version}. Nothing was pushed. Review, then push next; promote next to main once every check passed on its head, then push refs/tags/v${version}; once the Release run leaves its draft, run pnpm release:sign v${version}.`);
  return { version, floor, section };
}

/** Git's supported SSH, OpenPGP and X.509 tag signature envelopes. */
export function hasTagSignature(text) {
  return /^-----BEGIN (?:(?:SSH|PGP) SIGNATURE|SIGNED MESSAGE)-----$/m.test(text);
}

function editNotes(path, cwd) {
  const editor = git(['var', 'GIT_EDITOR'], cwd);
  const quoted = process.platform === 'win32' ? `"${path.replaceAll('"', '""')}"` : `'${path.replaceAll("'", "'\\''")}'`;
  const result = spawnSync(`${editor} ${quoted}`, { cwd, shell: true, stdio: 'inherit' });
  if (result.error || result.status !== 0) throw new Error('The release notes editor failed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2), options = {};
    if (args[0] && !args[0].startsWith('--')) options.version = args.shift();
    while (args.length) {
      const flag = args.shift(), value = args.shift();
      if (!value || !['--notes-file', '--rollback-floor'].includes(flag)) throw new Error('Usage: pnpm release [X.Y.Z] [--notes-file FILE] [--rollback-floor X.Y.Z]');
      options[flag === '--notes-file' ? 'notesFile' : 'rollbackFloor'] = value;
    }
    release(options);
  } catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
