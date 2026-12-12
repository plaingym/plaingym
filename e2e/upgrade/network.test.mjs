// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countTentativeAddresses, eventTimes, networkSettled, tentativeAddresses, waitForQuietNetwork } from './network.mjs';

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

test('tentative address count ignores dadfailed entries and NO-CARRIER interfaces', () => {
  const addrs = [
    '3: veth9bbeaa4    inet6 fe80::1/64 scope link tentative \\       valid_lft forever preferred_lft forever',
    '4: docker0    inet6 fe80::2/64 scope link tentative dadfailed \\       valid_lft forever preferred_lft forever',
    '5: br-idle    inet6 fe80::3/64 scope link tentative \\       valid_lft forever preferred_lft forever',
  ].join('\n');
  const links = [
    '3: veth9bbeaa4@if73: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 state UP',
    '4: docker0: <NO-CARRIER,BROADCAST,MULTICAST,UP> mtu 1500 state DOWN',
    '5: br-idle: <NO-CARRIER,BROADCAST,MULTICAST,UP> mtu 1500 state DOWN',
  ].join('\n');
  assert.equal(countTentativeAddresses(addrs, links), 1);
  assert.equal(tentativeAddresses((_bin, args) => (args[0] === '-6' ? addrs : links)), 1);
});

test('a failed tentative address check still waits for quiet and reports unknown instead of settled', async () => {
  assert.equal(tentativeAddresses(() => { throw new Error('ip failed'); }), null);
  const { watcher, options } = host({ changesAt: [1_000, 2_000] });
  options.tentative = () => null;
  assert.deepEqual(await waitForQuietNetwork(watcher, options), {
    waitedMs: 5_000,
    settled: false,
    tentative: 'unknown',
    reason: 'tentative address check failed',
  });
});
