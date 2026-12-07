// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatHeap, heapPoints, heapReport } from './heap.mjs';
import { anonymousMemory, processRole } from './process-memory.mjs';

const MiB = 1024 ** 2;

test('resident anonymous memory is split by the kind of mapping that holds it', () => {
  const smaps = [
    '00400000-00401000 r-xp 00000000 08:01 12 /usr/local/bin/node', 'Rss: 4 kB', 'Anonymous: 0 kB',
    '00600000-00601000 rw-p 00000000 08:01 12 /usr/local/bin/node', 'Anonymous:         8 kB', 'AnonHugePages: 999 kB',
    '0a000000-0b000000 rw-p 00000000 00:00 0                          [heap]', 'Anonymous:      1024 kB',
    // A second glibc arena: its used start, then the rest of the 64 MiB reservation.
    '7f0000000000-7f0000200000 rw-p 00000000 00:00 0', 'Anonymous:       128 kB',
    '7f0000200000-7f0004000000 ---p 00000000 00:00 0', 'Anonymous:         0 kB',
    '7f0010000000-7f0010100000 rw-p 00000000 00:00 0 ', 'Anonymous:       512 kB', 'LazyFree:        100 kB',
    '7f0010200000-7f0010300000 r-xp 00000000 00:00 0 [anon:v8]', 'Anonymous:       256 kB',
    '7ffd00000000-7ffd00021000 rw-p 00000000 00:00 0 [stack]', 'Anonymous:        16 kB', '',
  ].join('\n');
  assert.deepEqual(anonymousMemory(smaps), { brkHeap: 1024 * 1024, arenaAnon: 128 * 1024, fileAnon: 8 * 1024,
    mappedAnon: (512 + 256 + 16) * 1024, codeAnon: 256 * 1024, lazyFree: 100 * 1024 });
});

test('the probed server command is still the server process', () => {
  assert.equal(processRole('node\0--max-semi-space-size=4\0--import=/memory-harness/heap-probe.mjs\0server.mjs\0'), 'server');
});

test('each moment pairs the sampler\'s server memory with the process\'s own readings', () => {
  const marks = { loadStart: 10_000, loadEnd: 60_000, settled: 72_000, longSettled: 102_000 };
  const points = heapPoints(marks);
  assert.deepEqual(points.map(([name]) => name), ['before', 'just after', 'after 12 s', 'longer settle', 'warm idle']);
  const sample = (at, anon) => ({ at, services: { app: { processes: [
    { role: 'server', pssAnon: anon * MiB }, { role: 'maintenance', pssAnon: 900 * MiB }] } } });
  const report = heapReport([{ at: 9000, heapUsed: 40 * MiB }, { at: 101_000, heapUsed: 50 * MiB }],
    [sample(9000, 130), sample(61_000, 190), sample(101_000, 150)], points);
  assert.equal(report[0].pssAnon, 130 * MiB);
  assert.equal(report[0].heapUsed, 40 * MiB);
  assert.equal(report[1].pssAnon, 190 * MiB);
  assert.equal(report[1].heapUsed, null, 'a window the process never read says so');
  assert.equal(report[3].pssAnon, 150 * MiB);
  assert.equal(report[3].heapUsed, 50 * MiB);
  assert.match(formatHeap(report), /before +130\.0 +40\.0/);
  assert.match(formatHeap(report), /just after +190\.0 +-/);
});

test('a repeated load is read around every repeat, and after the collection when one was asked for', () => {
  const marks = { loadStart: 10_000, cycle1End: 60_000, cycle1Rested: 102_000, cycle2Start: 103_000,
    loadEnd: 150_000, settled: 162_000, longSettled: 192_000, collected: 197_000 };
  const points = heapPoints(marks, 2);
  assert.deepEqual(points.find(([name]) => name === 'load 1, longer settle'), ['load 1, longer settle', 99_000, 102_000]);
  assert.deepEqual(points.find(([name]) => name === 'load 2, before'), ['load 2, before', 100_000, 103_000]);
  assert.deepEqual(points.find(([name]) => name === 'load 2, just after'), ['load 2, just after', 150_000, 153_000]);
  assert.deepEqual(points.at(-1), ['forced collection', 195_000, 197_000]);
});
