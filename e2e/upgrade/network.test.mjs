// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventTimes, networkSettled, waitForQuietNetwork } from './network.mjs';

/** A clock that moves only when the wait pauses, and a watcher whose changes the test schedules. */
function host({ changesAt = [], tentativeUntil = 0 } = {}) {
  let time = 0;
  const watcher = { available: true, lastEventAt: () => Math.max(0, ...changesAt.filter(at => at <= time)) };
  const now = () => time;
  const pause = async ms => { time += ms; };
  return { watcher, options: { now, pause, quietMs: 3_000, maxMs: 30_000, tentative: () => (time < tentativeUntil ? 1 : 0) } };
}

test('the network is settled only with no tentative address and a quiet period behind it', () => {
  assert.equal(networkSettled({ now: 5_000, lastEventAt: 1_000, tentative: 0, quietMs: 3_000 }), true);
  assert.equal(networkSettled({ now: 3_500, lastEventAt: 1_000, tentative: 0, quietMs: 3_000 }), false);
  assert.equal(networkSettled({ now: 9_000, lastEventAt: 1_000, tentative: 1, quietMs: 3_000 }), false);
});

test('the browser waits for address changes that arrive after the stack is up', async () => {
  const { watcher, options } = host({ changesAt: [1_000, 2_000] });
  const result = await waitForQuietNetwork(watcher, options);
  assert.deepEqual(result, { waitedMs: 5_000, settled: true });
});

test('event times come from the stamp ip puts on each event, not from markers or continuation lines', () => {
  const log = [
    '-- 2026-12-11T06:14:18.855Z G5: compose up -d --wait',
    '[2026-12-11T06:14:25.712536] 74: veth9bbeaa4    inet6 fe80::e4c5:fcff:fe32:59ba/64 scope link ',
    '       valid_lft forever preferred_lft forever',
    '[2026-12-11T06:14:26.747870] 76: veth4c51235    inet6 fe80::d4ab:4fff:fe82:787f/64 scope link ',
  ].join('\n');
  assert.deepEqual(eventTimes(log), [Date.parse('2026-12-11T06:14:25.712'), Date.parse('2026-12-11T06:14:26.747')]);
});

test('the browser waits while an address is still tentative', async () => {
  const { watcher, options } = host({ tentativeUntil: 4_000 });
  assert.deepEqual(await waitForQuietNetwork(watcher, options), { waitedMs: 4_000, settled: true });
});

test('a network that never settles ends the wait at its limit and says so', async () => {
  const { watcher, options } = host({ changesAt: Array.from({ length: 200 }, (_, index) => (index + 1) * 1_000) });
  const result = await waitForQuietNetwork(watcher, options);
  assert.equal(result.settled, false);
  assert.equal(result.waitedMs, 30_000);
});

test('a monitor that stops during the wait ends it unsettled instead of reading its silence as quiet', async () => {
  const { watcher, options } = host();
  const pause = options.pause;
  options.pause = async ms => { await pause(ms); watcher.available = false; };
  assert.deepEqual(await waitForQuietNetwork(watcher, options), { waitedMs: 250, settled: false, reason: 'network monitor stopped' });
});

test('without a network monitor the walk starts at once and reports why', async () => {
  const { watcher, options } = host();
  watcher.available = false;
  assert.deepEqual(await waitForQuietNetwork(watcher, options), { waitedMs: 0, settled: false, reason: 'no network monitor' });
});
