// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_LIFETIME_MS, DEFAULT_REMOVAL_TIMEOUT_MS, sweepLeftovers } from './sweep.mjs';

const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const OLD_ISO = new Date(NOW - DEFAULT_LIFETIME_MS - 60_000).toISOString();
const YOUNG_ISO = new Date(NOW - DEFAULT_LIFETIME_MS + 60_000).toISOString();

function createMockDocker({ containers = [], volumes = [], networks = [], failRemove = new Set() } = {}) {
  const calls = [];
  const line = (id, labels) => `${id} ${labels['com.docker.compose.project']}`;
  const exec = (binary, args, options = {}) => {
    assert.equal(binary, 'docker');
    calls.push({ args, options });
    if (args[0] === 'ps') return containers.map(c => line(c.Id, c.Config.Labels)).join('\n');
    if (args[0] === 'inspect') {
      const ids = new Set(args.slice(1));
      return JSON.stringify(containers.filter(c => ids.has(c.Id)));
    }
    if (args[0] === 'volume' && args[1] === 'ls') return volumes.map(v => line(v.Name, v.Labels)).join('\n');
    if (args[0] === 'volume' && args[1] === 'inspect') {
      const names = new Set(args.slice(2));
      return JSON.stringify(volumes.filter(v => names.has(v.Name)));
    }
    if (args[0] === 'network' && args[1] === 'ls') return networks.map(n => line(n.Id, n.Labels)).join('\n');
    if (args[0] === 'network' && args[1] === 'inspect') {
      const ids = new Set(args.slice(2));
      return JSON.stringify(networks.filter(n => ids.has(n.Id)));
    }
    if (failRemove.has(args[0]) || failRemove.has(`${args[0]} ${args[1]}`)) {
      throw new Error(`simulated ${args[0]} failure`);
    }
    return '';
  };
  return { exec, calls };
}

test('sweeps only old plaingym-upgrade-* Compose projects and leaves young or other-prefix projects alone', () => {
  const { exec, calls } = createMockDocker({
    containers: [
      { Id: 'c-old', Created: OLD_ISO, Config: { Labels: { 'com.docker.compose.project': 'plaingym-upgrade-g3-old' } } },
      { Id: 'c-young', Created: YOUNG_ISO, Config: { Labels: { 'com.docker.compose.project': 'plaingym-upgrade-g4-young' } } },
      { Id: 'c-mixed-old', Created: OLD_ISO, Config: { Labels: { 'com.docker.compose.project': 'plaingym-upgrade-g5-mixed' } } },
      { Id: 'c-other', Created: OLD_ISO, Config: { Labels: { 'com.docker.compose.project': 'plaingym-agents' } } },
      { Id: 'c-exact', Created: OLD_ISO, Config: { Labels: { 'com.docker.compose.project': 'plaingym-upgrade' } } },
    ],
    volumes: [
      { Name: 'v-old', CreatedAt: OLD_ISO, Labels: { 'com.docker.compose.project': 'plaingym-upgrade-g3-old' } },
      { Name: 'v-other', CreatedAt: OLD_ISO, Labels: { 'com.docker.compose.project': 'plaingym-test-123' } },
    ],
    networks: [
      { Id: 'n-old', Created: OLD_ISO, Labels: { 'com.docker.compose.project': 'plaingym-upgrade-g3-old' } },
      { Id: 'n-mixed-young', Created: YOUNG_ISO, Labels: { 'com.docker.compose.project': 'plaingym-upgrade-g5-mixed' } },
      { Id: 'n-other', Created: OLD_ISO, Labels: { 'com.docker.compose.project': 'plaingym-agents' } },
    ],
  });
  const tempDir = mkdtempSync(join(tmpdir(), 'sweep-test-'));
  const logs = [];
  const warns = [];
  try {
    const result = sweepLeftovers({
      now: () => NOW,
      tempDir,
      exec,
      log: msg => logs.push(msg),
      warn: msg => warns.push(msg),
    });
    assert.deepEqual(result, {
      removedProjects: ['plaingym-upgrade-g3-old'],
      removedFolders: [],
      errors: [],
    });
    assert.deepEqual(warns, []);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /plaingym-upgrade-g3-old/);

    // Another project's resource can vanish before the inspect, which would fail the whole call.
    const inspected = calls.filter(c => c.args.includes('inspect')).flatMap(c => c.args.slice(c.args.indexOf('inspect') + 1));
    assert.deepEqual(inspected, ['c-old', 'c-young', 'c-mixed-old', 'v-old', 'n-old', 'n-mixed-young']);

    const removals = calls.filter(c => ['rm', 'volume', 'network'].includes(c.args[0]) && c.args[1] !== 'ls' && c.args[1] !== 'inspect');
    assert.deepEqual(removals, [
      { args: ['rm', '-fv', 'c-old'], options: { timeout: DEFAULT_REMOVAL_TIMEOUT_MS } },
      { args: ['volume', 'rm', 'v-old'], options: { timeout: DEFAULT_REMOVAL_TIMEOUT_MS } },
      { args: ['network', 'rm', 'n-old'], options: { timeout: DEFAULT_REMOVAL_TIMEOUT_MS } },
    ]);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('sweeps only old plaingym-upgrade-* directories in tempDir and leaves young, other-prefix, and files alone', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'sweep-test-'));
  const oldDir = join(tempDir, 'plaingym-upgrade-old');
  const youngDir = join(tempDir, 'plaingym-upgrade-young');
  const otherDir = join(tempDir, 'plaingym-test-old');
  const exactDir = join(tempDir, 'plaingym-upgrade');
  const oldFile = join(tempDir, 'plaingym-upgrade-file');
  mkdirSync(oldDir);
  writeFileSync(join(oldDir, 'G3.env'), 'SECRET=1\n');
  mkdirSync(youngDir);
  mkdirSync(otherDir);
  mkdirSync(exactDir);
  writeFileSync(oldFile, 'not a directory');

  const oldDate = new Date(NOW - DEFAULT_LIFETIME_MS - 60_000);
  const youngDate = new Date(NOW - DEFAULT_LIFETIME_MS + 60_000);
  utimesSync(oldDir, oldDate, oldDate);
  utimesSync(otherDir, oldDate, oldDate);
  utimesSync(exactDir, oldDate, oldDate);
  utimesSync(oldFile, oldDate, oldDate);
  utimesSync(youngDir, youngDate, youngDate);

  const { exec } = createMockDocker();
  const logs = [];
  const warns = [];
  try {
    const result = sweepLeftovers({
      now: () => NOW,
      tempDir,
      exec,
      log: msg => logs.push(msg),
      warn: msg => warns.push(msg),
    });
    assert.deepEqual(result, {
      removedProjects: [],
      removedFolders: [oldDir],
      errors: [],
    });
    assert.deepEqual(warns, []);
    assert.equal(logs.length, 1);
    assert.ok(!existsSync(oldDir), 'old plaingym-upgrade-* folder was removed');
    assert.ok(existsSync(youngDir), 'young plaingym-upgrade-* folder was kept');
    assert.ok(existsSync(otherDir), 'other-prefix folder was kept');
    assert.ok(existsSync(exactDir), 'exact prefix without trailing hyphen was kept');
    assert.ok(existsSync(oldFile), 'non-directory file was kept');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('logs failed removals and continues sweeping remaining projects and folders', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'sweep-test-'));
  const oldDir = join(tempDir, 'plaingym-upgrade-old');
  mkdirSync(oldDir);
  const oldDate = new Date(NOW - DEFAULT_LIFETIME_MS - 60_000);
  utimesSync(oldDir, oldDate, oldDate);

  const { exec } = createMockDocker({
    containers: [
      { Id: 'c-1', Created: OLD_ISO, Config: { Labels: { 'com.docker.compose.project': 'plaingym-upgrade-g3-1' } } },
      { Id: 'c-2', Created: OLD_ISO, Config: { Labels: { 'com.docker.compose.project': 'plaingym-upgrade-g4-2' } } },
    ],
    volumes: [
      { Name: 'v-1', CreatedAt: OLD_ISO, Labels: { 'com.docker.compose.project': 'plaingym-upgrade-g3-1' } },
      { Name: 'v-2', CreatedAt: OLD_ISO, Labels: { 'com.docker.compose.project': 'plaingym-upgrade-g4-2' } },
    ],
    failRemove: new Set(['rm']),
  });
  const logs = [];
  const warns = [];
  try {
    const result = sweepLeftovers({
      now: () => NOW,
      tempDir,
      exec,
      log: msg => logs.push(msg),
      warn: msg => warns.push(msg),
    });
    assert.deepEqual(result.removedProjects, []);
    assert.deepEqual(result.removedFolders, [oldDir]);
    assert.equal(result.errors.length, 2);
    assert.equal(warns.length, 2);
    assert.match(warns[0], /plaingym-upgrade-g3-1/);
    assert.match(warns[1], /plaingym-upgrade-g4-2/);
    assert.ok(!existsSync(oldDir), 'temp folder was still swept after Docker failure');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('removes no Docker resource when part of the listing fails', () => {
  const labels = { 'com.docker.compose.project': 'plaingym-upgrade-g3-old' };
  const { exec, calls } = createMockDocker({
    containers: [{ Id: 'c-old', Created: OLD_ISO, Config: { Labels: labels } }],
    volumes: [{ Name: 'v-old', CreatedAt: OLD_ISO, Labels: labels }],
  });
  const tempDir = mkdtempSync(join(tmpdir(), 'sweep-test-'));
  const warns = [];
  try {
    const result = sweepLeftovers({
      now: () => NOW,
      tempDir,
      exec: (binary, args, options) => {
        if (args[0] === 'network') throw new Error('simulated network listing failure');
        return exec(binary, args, options);
      },
      log: () => {},
      warn: msg => warns.push(msg),
    });
    assert.deepEqual(result.removedProjects, []);
    assert.equal(warns.length, 1);
    assert.ok(calls.every(c => !c.args.includes('rm')), 'nothing was removed');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('continues sweeping temp folders when Docker listing fails', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'sweep-test-'));
  const oldDir = join(tempDir, 'plaingym-upgrade-old');
  mkdirSync(oldDir);
  const oldDate = new Date(NOW - DEFAULT_LIFETIME_MS - 60_000);
  utimesSync(oldDir, oldDate, oldDate);

  const warns = [];
  try {
    const result = sweepLeftovers({
      now: () => NOW,
      tempDir,
      exec: () => { throw new Error('docker daemon unavailable'); },
      log: () => {},
      warn: msg => warns.push(msg),
    });
    assert.deepEqual(result.removedProjects, []);
    assert.deepEqual(result.removedFolders, [oldDir]);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /docker daemon unavailable/);
    assert.ok(!existsSync(oldDir));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
