// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { checkMigrations } from './check-migrations.mjs';
import { migrations } from './migration-files.mjs';
import { git, root } from './version.mjs';

const read = (file) => readFileSync(join(root, '.github/workflows', file), 'utf8');

/** The lines of a block that starts at `header` and ends at the next line indented as far or less. */
function block(lines, header) {
  const start = lines.findIndex((line) => line === header);
  if (start < 0) return [];
  const indent = header.length - header.trimStart().length;
  const end = lines.findIndex((line, index) => index > start && line.trim() && line.length - line.trimStart().length <= indent);
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

const onBlock = (text) => block(text.split('\n'), 'on:');

/** The items of the push trigger's inline `key: [...]` list, as written in the workflow. */
function pushList(text, key) {
  const start = `    ${key}: [`;
  const line = block(onBlock(text), '  push:').find((entry) => entry.startsWith(start));
  assert.ok(line, `push trigger has an inline ${key} list`);
  return line.slice(start.length, line.lastIndexOf(']')).split(',').map((item) => item.trim().replace(/^'|'$/g, ''));
}

/** The push trigger's inline branch list, as written in the workflow. */
const pushBranches = (text) => pushList(text, 'branches');

const reuseJob = (text) => block(text.split('\n'), '  reuse:');
const reuseIf = "github.event_name == 'push' && (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/next')";

test('the check workflows run on next, start by hand, and reuse a passed run on main and next pushes', () => {
  for (const file of ['ci.yml', 'compliance.yml', 'e2e.yml', 'memory.yml', 'image.yml']) {
    const text = read(file);
    const branches = pushBranches(text);
    assert.ok(branches.includes('main') && branches.includes('next'), `${file} pushes: ${branches}`);
    assert.ok(onBlock(text).some((line) => /^ {2}workflow_dispatch:/.test(line)), `${file} has workflow_dispatch`);
    const conditions = reuseJob(text).filter((line) => line.startsWith('    if: '));
    assert.deepEqual(conditions, [`    if: ${reuseIf}`], file);
  }
});

test('End-to-end reuses a push run, or a dispatch whose report job passed', () => {
  const step = reuseJob(read('e2e.yml')).join('\n');
  for (const needed of ['.event == "push"', 'workflow_dispatch', '"report"']) assert.ok(step.includes(needed), needed);
});

/**
 * Whether a push to next starts a workflow: its push trigger's branch filter lets next through, or it has none. Only the trigger
 * counts: the text elsewhere may name next (the Prerelease workflow plans next's head).
 */
function pushesOnNext(text) {
  // The one-line forms, `on: push` and `on: [push, ...]`, have no filter.
  const inline = /^on:[ \t]+([^#\s].*)$/m.exec(text)?.[1];
  if (inline) return /\bpush\b/.test(inline.split('#')[0]);
  const on = onBlock(text);
  if (!on.some((entry) => entry.startsWith('  push:'))) return false;
  const filters = block(on, '  push:');
  if (filters.some((entry) => entry.startsWith('    branches:'))) return matchesNext(pushBranches(text));
  if (filters.some((entry) => entry.startsWith('    branches-ignore:'))) return !matchesNext(pushList(text, 'branches-ignore'));
  // A tag filter alone starts the workflow for tags only.
  return !filters.some((entry) => /^ {4}tags(?:-ignore)?:/.test(entry));
}

/** Whether branch patterns match next, as GitHub reads them: `*` stops at a slash, `**` doesn't, and a later `!` excludes. */
function matchesNext(patterns) {
  let matched = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    const source = (negated ? pattern.slice(1) : pattern).replace(/[.^${}()|\\]/g, '\\$&')
      .replace(/\*\*|\*/g, (stars) => (stars === '**' ? '.*' : '[^/]*'));
    if (new RegExp(`^${source}$`).test('next')) matched = !negated;
  }
  return matched;
}

test('release and upgrade run on next; the other workflows keep their triggers', () => {
  for (const file of ['release.yml', 'upgrade.yml']) assert.ok(pushBranches(read(file)).includes('next'), file);
  assert.deepEqual(pushBranches(read('image-scan.yml')), ['task/**']);
  for (const file of ['prerelease.yml', 'advisories.yml', 'cla.yml']) assert.ok(!pushesOnNext(read(file)), file);
  const cla = read('cla.yml');
  assert.ok(!pushesOnNext(`# Checked again on the next run.\n${cla}`));
  const withPush = (trigger) => cla.replace('\non:\n', `\non:\n${trigger}`);
  for (const trigger of ['  push:\n    branches: [next]\n', '  push:\n', "  push:\n    paths: ['deploy/**']\n",
    '  push:\n    branches-ignore: [main]\n', "  push:\n    branches: ['**']\n", "  push:\n    branches: ['n*', '!main']\n"])
    assert.ok(pushesOnNext(withPush(trigger)), trigger);
  for (const trigger of ['  push:\n    branches: [main]\n', "  push:\n    tags: ['v*']\n", '  push:\n    branches-ignore: [next]\n',
    "  push:\n    branches-ignore: ['n*']\n", "  push:\n    branches: ['**', '!next']\n", "  push:\n    branches: ['task/*']\n"])
    assert.ok(!pushesOnNext(withPush(trigger)), trigger);
  for (const line of ['on: push', 'on: [pull_request, push]']) assert.ok(pushesOnNext(`name: Example\n${line}\n`), line);
  assert.ok(!pushesOnNext('name: Example\non: pull_request # not on push\n'));
});

/** Whether a comment line ends `block(lines, header)` before a line that is still indented under the header. */
function cutByComment(lines, header) {
  const start = lines.findIndex((line) => line === header);
  if (start < 0) return false;
  const depth = (line) => line.length - line.trimStart().length;
  const comment = (line) => line.trim().startsWith('#');
  const kept = start + 1 + block(lines, header).length;
  const end = lines.findIndex((line, index) => index > start && line.trim() && !comment(line) && depth(line) <= depth(header));
  return lines.slice(kept, end < 0 ? undefined : end).some((line) => line.trim() && !comment(line));
}

/**
 * Why a workflow's triggers aren't in the shape `onBlock`, `pushList` and `pushesOnNext` read: one `on:` line, trigger keys
 * indented 2 spaces and push filters indented 4, with any list on the filter's line. Without this, another shape could read as
 * no push, or as an unfiltered one. Empty when the shape is readable.
 */
function triggerShapeProblems(text) {
  const problems = [];
  const indent = (line) => line.length - line.trimStart().length;
  const content = (lines) => lines.filter((line) => line.trim() && !line.trim().startsWith('#'));
  const onLines = text.split('\n').filter((line) => /^['"]?on['"]?[ \t]*:/.test(line));
  if (onLines.length !== 1 || onLines[0] !== 'on:') problems.push(`needs one line reading on:, has ${JSON.stringify(onLines)}`);
  const on = onBlock(text);
  // `block` stops at a comment line as at any other, so a comment indented too little would hide the lines after it.
  for (const [lines, header] of [[text.split('\n'), 'on:'], [on, '  push:']])
    if (cutByComment(lines, header)) problems.push(`a comment line ends ${header.trim()} before its last line`);
  const triggers = content(on);
  if (!triggers.length || indent(triggers[0]) !== 2) problems.push('on: has no trigger indented 2 spaces first');
  for (const line of triggers) {
    const depth = indent(line);
    if (depth === 2 ? !/^ {2}[a-z_]+:$/.test(line) : depth < 4) problems.push(`unreadable trigger line: ${line}`);
  }
  const filters = content(block(on, '  push:'));
  if (filters.length && indent(filters[0]) !== 4) problems.push(`push filters aren't indented 4 spaces: ${filters[0]}`);
  // A quoted list item may hold brackets, as a tag pattern does. `pushList` strips single quotes only, so double quotes are refused.
  for (const line of filters)
    if (indent(line) === 4 && !/^ {4}[a-z-]+:( \[(?:'[^']*'|[^\]{}'"])*\])?$/.test(line)) problems.push(`unreadable push filter: ${line}`);
  return problems;
}

test('every workflow writes its triggers in the shape the push checks read', () => {
  const files = readdirSync(join(root, '.github/workflows')).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(files.includes('cla.yml'));
  for (const file of files) assert.deepEqual(triggerShapeProblems(read(file)), [], file);
});

test('a trigger written in another shape is reported', () => {
  const cla = read('cla.yml');
  const inserted = (trigger) => ['\non:\n', `\non:\n${trigger}`];
  for (const [from, to] of [
    ['\non:\n', '\n"on":\n'], ['\non:\n', "\n'on':\n"], ['\non:\n', '\non: \n'],
    ['  pull_request_target:', '    pull_request_target:'], ['  pull_request_target:', '   pull_request_target:'],
    ['\non:\n', '\non: { push: { branches: [main] } }\n'],
    inserted('  push: { branches: [main] }\n'), inserted('  push:\n      branches: [main]\n'),
    inserted('  push:\n    { branches: [main] }\n'), inserted('  push:\n    branches: [main] # [next]\n'),
    inserted('# Pushes\n'), inserted('  push:\n    branches: ["next"]\n'),
    ['  issue_comment:', '# Pushes too\n  push:\n    branches: [next]\n  issue_comment:'],
    ['  issue_comment:', '  push:\n  # Filters\n    branches: [main]\n  issue_comment:'],
  ]) {
    assert.ok(cla.includes(from), from);
    assert.notDeepEqual(triggerShapeProblems(cla.replace(from, to)), [], to);
  }
});

test('a task branch that changes deploy/ runs the deploy shell tests as Image checks does, and builds images only for the Compose install', () => {
  const text = read('deploy-tests.yml');
  assert.deepEqual(onBlock(text).filter((line) => line.trim()), ['  push:', "    branches: ['task/**']",
    "    paths: ['deploy/**', 'scripts/release/*.mjs', '.github/workflows/ci.yml', '.github/workflows/deploy-tests.yml']"]);
  const checks = (file) => block(read(file).split('\n'), '      - name: Check scripts and configuration');
  assert.ok(checks('deploy-tests.yml').length, 'deploy-tests.yml checks scripts and configuration');
  assert.deepEqual(checks('deploy-tests.yml'), checks('image.yml'));
  for (const file of ['deploy-tests.yml', 'image.yml'])
    assert.ok(read(file).split('\n').some((line) => line.trim() === 'run: node --test deploy/release/*.test.mjs'), file);
  const commands = (file) => read(file).split('\n').map((line) => line.trim())
    .filter((line) => /^run: (?:sudo )?sh deploy\/test\/[\w-]+\.sh$/.test(line));
  assert.deepEqual(commands('deploy-tests.yml'), commands('image.yml'));
  const scripts = readdirSync(join(root, 'deploy/test')).filter((name) => name.endsWith('.sh')).sort();
  assert.deepEqual(commands('deploy-tests.yml').map((line) => line.split('/').at(-1)).sort(), scripts);
  // The shell job builds no image; only the Compose install's jobs do, to start the one-file Compose install with them.
  const jobs = block(text.split('\n'), 'jobs:').filter((line) => /^ {2}\S/.test(line)).map((line) => line.trim());
  assert.deepEqual(jobs.filter((line) => !line.startsWith('#')), ['shell:', 'compose-install:', 'updater-sidecar:']);
  assert.doesNotMatch(block(text.split('\n'), '  shell:').join('\n'), /docker\/|build-image|docker build/);
  const tests = (...scripts) => scripts.map((script) => `run: node deploy/test/${script}.mjs "$IMAGE" "$UPDATER_IMAGE"`);
  const installTests = ['nas-install', 'nas-https', 'synology-install'];
  for (const [job, run] of [['compose-install', tests(...installTests)], ['updater-sidecar', tests('updater-sidecar')]]) {
    const install = block(text.split('\n'), `  ${job}:`);
    assert.deepEqual(install.map((line) => line.trim()).filter((line) => line.startsWith('run: ')),
      ['run: echo "VERSION=$(node scripts/release/version-cli.mjs)" >> "$GITHUB_ENV"', ...run], job);
    assert.ok(install.some((line) => line.trim() === 'cache-from: type=gha,scope=image-amd64'), job);
    assert.ok(install.some((line) => line.trim() === 'file: deploy/updater/Dockerfile'), `${job} builds the updater`);
    assert.ok(!install.some((line) => line.includes('cache-to')), `${job}: a task branch writes no image cache`);
  }
  for (const file of ['deploy-tests.yml', 'image.yml'])
    for (const line of tests(...installTests))
      assert.ok(read(file).split('\n').some((each) => each.trim() === line), `${file}: ${line}`);
  assert.deepEqual(pushBranches(read('image.yml')), ['main', 'next', 'integration/**']);
});

test('Image scan and Image checks store every build stage only on main, and give arm64 as long', () => {
  const cacheTo = "cache-to: type=gha,scope=image-${{ matrix.arch }},mode=${{ github.ref == 'refs/heads/main' && 'max' || 'min' }},ignore-error=true";
  const lines = read('image-scan.yml').split('\n').map((line) => line.trim());
  assert.deepEqual(lines.filter((line) => line.startsWith('cache-to:')), [cacheTo]);
  assert.ok(lines.includes('timeout-minutes: ${{ matrix.minutes }}'), 'the scan job takes its timeout from the matrix');
  assert.ok(lines.includes('- {arch: amd64, runner: ubuntu-24.04, minutes: 30}'), 'amd64 timeout');
  assert.ok(lines.includes('- {arch: arm64, runner: ubuntu-24.04-arm, minutes: 40}'), 'arm64 timeout');
  const imageChecks = block(read('image.yml').split('\n'), '  native:').map((line) => line.trim());
  assert.ok(imageChecks.includes('timeout-minutes: 40'), 'Image checks timeout, which the arm64 scan matches');
  // The two write the same scopes, so a smaller mode in either would replace the other's full cache on main.
  assert.deepEqual(read('image.yml').split('\n').map((line) => line.trim()).filter((line) => line.startsWith('cache-to:')), [cacheTo],
    'Image checks cache');
});

test('every scripts/ module the deploy/release scripts import starts Deploy tests and Image checks', () => {
  const found = [];
  for (const name of readdirSync(join(root, 'deploy/release')).filter((entry) => entry.endsWith('.mjs'))) {
    const source = readFileSync(join(root, 'deploy/release', name), 'utf8');
    for (const [, spec] of source.matchAll(/\bfrom '(\.{1,2}\/[^']+)'/g)) {
      const path = relative(root, resolve(root, 'deploy/release', spec)).replaceAll('\\', '/');
      if (path.startsWith('deploy/')) continue;
      assert.match(path, /^scripts\/release\/[^/]+\.mjs$/, `${path}, imported by deploy/release/${name}, starts no run`);
      found.push(path);
    }
  }
  assert.ok(found.length, 'the deploy/release scripts import a scripts/ module');
  // Only the push trigger's paths count: the glob in a comment or another list starts no run.
  assert.ok(pushList(read('deploy-tests.yml'), 'paths').includes('scripts/release/*.mjs'), 'deploy-tests.yml watches the release scripts');
  assert.ok(block(block(onBlock(read('image.yml')), '  push:'), '    paths:').some((line) => line.trim() === "- 'scripts/release/*.mjs'"),
    'image.yml watches the release scripts');
});

test('Memory reuses only a run whose memory job passed', () => {
  const step = reuseJob(read('memory.yml')).join('\n');
  for (const needed of ['actions/runs/$id/jobs', '.name == "memory" and .conclusion == "success"'])
    assert.ok(step.includes(needed), needed);
});

test('the memory job keeps the name the reuse lookup looks for', () => {
  const job = block(read('memory.yml').split('\n'), '  memory:');
  assert.ok(job.length, 'memory.yml has a memory job');
  // A display name or a matrix would rename the job in the API, so every lookup would miss and measure again.
  assert.deepEqual(job.filter((line) => /^ {4}(?:name|strategy):/.test(line)), []);
});

describe('Memory\'s reuse lookup', { skip: process.platform === 'win32' }, () => {
  /** Runs the lookup in bash against a stand-in `gh`: `runs` lists earlier run IDs, `jobs` answers for one of them. */
  const lookup = (runs, jobs) => {
    const lines = reuseJob(read('memory.yml'));
    // The options below are the ones Actions gives a step that names bash; without that line it runs without pipefail.
    assert.ok(lines.includes('        shell: bash'), 'the lookup step names its shell');
    const script = block(lines, '        run: |').join('\n').replace(/\$\{\{[^}]*\}\}/g, '0');
    assert.ok(script.includes('gh api'), 'the reuse job has a lookup script');
    const gh = `gh() { case "$2" in */workflows/*) ${runs} ;; */runs/*/jobs*) id=\${2%/jobs*}; id=\${id##*/}; ${jobs} ;; esac; }`;
    const command = `GITHUB_OUTPUT=$(mktemp)\n${gh}\n${script}\ncat "$GITHUB_OUTPUT"\nrm "$GITHUB_OUTPUT"\n`;
    return execFileSync('bash', ['-eo', 'pipefail', '-c', command], { encoding: 'utf8' }).trim();
  };

  test('passes when any earlier run measured the commit', () => {
    assert.equal(lookup('printf "1\\n2\\n"', 'if [ "$id" = 2 ]; then echo 1; else echo 0; fi'), 'passed=true');
  });
  test('measures again when no earlier run did', () => {
    assert.equal(lookup('printf "1\\n2\\n"', 'echo 0'), 'passed=false');
    assert.equal(lookup('true', 'echo 1'), 'passed=false');
  });
  test('measures again when a lookup fails, whatever it printed', () => {
    assert.equal(lookup('echo 1; return 1', 'echo 1'), 'passed=false');
    assert.equal(lookup('echo 1', 'echo 1; return 1'), 'passed=false');
  });
});

/** A workflow script's lines from the one reading `first` up to, not including, the one that runs `command`. */
function linesBefore(file, first, command) {
  const lines = read(file).split('\n');
  const start = lines.findIndex((line) => line.trim() === first);
  const end = lines.findIndex((line, index) => index > start && line.includes(command));
  assert.ok(start >= 0 && end > start, `${file} runs ${command} after ${first}`);
  return lines.slice(start, end).join('\n');
}

describe('the workflows compare a branch with next where it left it', { skip: process.platform === 'win32' }, () => {
  let cwd = '', a = '', b = '', c = '';
  const run = (...args) => git(args, cwd);
  const write = (path, text) => writeFileSync(join(cwd, path), text);
  const commit = (subject) => { run('add', '-A'); run('commit', '-m', subject); return run('rev-parse', 'HEAD'); };
  const entry = (idx, tag, when) => ({ idx, tag, when });
  const writeJournal = (...entries) => write(`${migrations}/meta/_journal.json`, `${JSON.stringify({ version: '7', entries })}\n`);
  const zeros = '0'.repeat(40), gone = '1'.repeat(40);
  /** Runs a workflow script in bash, as the runner would, and gives the one line it prints. */
  const bash = (script, env) => execFileSync('bash', ['-euo', 'pipefail', '-c', script],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }).trim();
  /** Runs the workflow's lines with `head` at C and prints the migration base they choose. */
  const migrationBase = (ref, base) => bash(`head=${c}\nbase=${base}\n${
    linesBefore('compliance.yml', 'migration_base=$base', 'node scripts/release/check-migrations.mjs')}\necho "$migration_base"\n`,
  { GITHUB_REF: ref });
  /** The base Repo compliance checks C's commits from, given the push's earlier tip or a pull request's base. */
  const commitBase = (ref, before, prBase = '') => bash(`${
    linesBefore('compliance.yml', 'head=${PR_HEAD:-$GITHUB_SHA}', 'node scripts/release/check-commits.mjs')}\necho "$base"\n`,
  { GITHUB_REF: ref, GITHUB_SHA: c, BEFORE: before, PR_BASE: prBase, PR_HEAD: '' });
  /** The base Image checks hands the previous code check, with C checked out. */
  const previousCodeBase = (ref, before) => bash(`${
    linesBefore('image.yml', 'base=$BEFORE', 'node deploy/release/previous-code.mjs')}\necho "$base"\n`,
  { GITHUB_REF: ref, BEFORE: before });
  const withoutNext = (check) => {
    run('update-ref', '-d', 'refs/remotes/origin/next');
    try { check(); }
    finally { run('update-ref', 'refs/remotes/origin/next', b); }
  };

  before(() => {
    cwd = mkdtempSync(join(tmpdir(), 'compliance-next-'));
    run('init', '-b', 'work'); run('config', 'user.name', 'Release'); run('config', 'user.email', 'release@example.test');
    run('config', 'commit.gpgsign', 'false');
    mkdirSync(join(cwd, migrations, 'meta'), { recursive: true });
    write(`${migrations}/0000_first.sql`, 'create table example ();\n');
    writeJournal(entry(0, '0000_first', 1000));
    a = commit('chore: main');
    write(`${migrations}/0001_a.sql`, 'alter table example add column name text;\n');
    writeJournal(entry(0, '0000_first', 1000), entry(1, '0001_a', 2000));
    b = commit('feat: landed on next');
    write(`${migrations}/0001_a.sql`, 'alter table example add column title text;\n');
    c = commit('fix: edit the landed migration');
    run('update-ref', 'refs/remotes/origin/main', a);
    run('update-ref', 'refs/remotes/origin/next', b);
  });
  after(() => { if (cwd) rmSync(cwd, { recursive: true, force: true }); });

  test('task, integration and pull-request refs compare with their merge base with next', () => {
    for (const ref of ['refs/heads/task/r1-x', 'refs/heads/integration/r1', 'refs/pull/1/merge'])
      assert.equal(migrationBase(ref, a), b, ref);
  });

  test('a push to next or main compares with its previous tip', () => {
    assert.equal(migrationBase('refs/heads/next', b), b);
    assert.equal(migrationBase('refs/heads/next', a), a);
    assert.equal(migrationBase('refs/heads/main', a), a);
  });

  test('without next on origin, a task ref compares with its merge base with main', () => {
    withoutNext(() => assert.equal(migrationBase('refs/heads/task/r1-x', a), a));
  });

  test('a new or force-pushed branch has its commits checked from where it left next', () => {
    for (const ref of ['refs/heads/task/r1-x', 'refs/heads/integration/r1'])
      for (const before of ['', zeros, gone]) assert.equal(commitBase(ref, before), b, `${ref} ${before}`);
  });

  test('the commit check keeps an earlier tip or a pull request base it has', () => {
    assert.equal(commitBase('refs/heads/task/r1-x', a), a);
    assert.equal(commitBase('refs/heads/next', b), b);
    assert.equal(commitBase('refs/pull/1/merge', '', a), a);
  });

  test('the commit check compares next and main themselves, or any branch without next, with main', () => {
    for (const ref of ['refs/heads/next', 'refs/heads/main']) assert.equal(commitBase(ref, zeros), a, ref);
    withoutNext(() => assert.equal(commitBase('refs/heads/task/r1-x', zeros), a));
  });

  test('the previous code check starts a branch from where it left next', () => {
    for (const ref of ['refs/heads/task/r1-x', 'refs/heads/integration/r1', 'refs/pull/1/merge'])
      for (const before of ['', a]) assert.equal(previousCodeBase(ref, before), b, `${ref} ${before}`);
  });

  test('the previous code check keeps main\'s earlier tip, and compares next or a branch without next with main', () => {
    assert.equal(previousCodeBase('refs/heads/main', b), b);
    for (const before of ['', zeros, gone]) assert.equal(previousCodeBase('refs/heads/main', before), a, before);
    assert.equal(previousCodeBase('refs/heads/next', b), a);
    withoutNext(() => assert.equal(previousCodeBase('refs/heads/task/r1-x', ''), a));
  });

  test('a branch cannot edit a migration that landed on next', () => {
    const base = migrationBase('refs/heads/task/r1-x', a);
    assert.throws(() => checkMigrations(base, c, cwd), /Existing migration edited/);
  });
});
