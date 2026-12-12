// SPDX-License-Identifier: AGPL-3.0-only
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, closeSync, openSync, readFileSync } from 'node:fs';

/**
 * Starting a container adds a veth pair, and a new Compose network a bridge, on the host. Their IPv6 link-local
 * addresses finish duplicate address detection about a second later, after `compose up --wait` has returned.
 * Chromium watches the host's addresses and fails every request in flight with ERR_NETWORK_CHANGED on a change,
 * so the walk waits until the host's interfaces have been quiet for a while before it starts a browser.
 */
export const networkSettled = ({ now, lastEventAt, tentative, quietMs }) => tentative === 0 && now - lastEventAt >= quietMs;

/** The times of the events in a log `ip -ts monitor` wrote: each event's first line starts with `[local time]`. */
export const eventTimes = text => [...text.matchAll(/^\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?)\d*\]/gm)].map(match => Date.parse(match[1]));

/**
 * Logs the host's link and address changes, on Linux, with the run's own markers. `ip` writes straight to the file:
 * through a pipe it would block while a synchronous command holds this process, and stamp events late.
 * `timeout` bounds a monitor this process can no longer stop (killed by a signal), well past any run's length;
 * `--foreground` keeps it in this process's group, so a Ctrl+C reaches `ip` as it reaches the runner.
 */
export function watchNetwork(file, { now = Date.now, maxLifetimeSeconds = 7200 } = {}) {
  const startedAt = now();
  appendFileSync(file, '');
  let monitor, available = false;
  const stop = () => {
    process.off('exit', stop);
    monitor?.kill();
  };
  if (process.platform === 'linux') {
    const fd = openSync(file, 'a');
    try {
      monitor = spawn('timeout', ['--foreground', '--kill-after=5', String(maxLifetimeSeconds), 'stdbuf', '-oL', 'ip', '-ts', 'monitor', 'link', 'address'], { stdio: ['ignore', fd, 'ignore'] });
      // A started child has its pid at once; the 'spawn' event would wait for this process's event loop, which the
      // runner's synchronous docker commands hold until the first gate's wait.
      available = monitor.pid !== undefined;
      if (available) process.once('exit', stop);
      // A monitor that exits (no `ip`, or `-ts` refused) sees nothing, so its silence must not read as a quiet network.
      monitor.on('error', () => { available = false; });
      monitor.on('exit', () => { available = false; process.off('exit', stop); });
    } catch { available = false; }
    finally { closeSync(fd); }
  }
  const events = () => eventTimes(readFileSync(file, 'utf8'));
  return {
    get available() { return available; },
    events,
    lastEventAt: () => Math.max(startedAt, ...events()),
    mark: label => appendFileSync(file, `-- ${new Date(now()).toISOString()} ${label}\n`),
    stop,
  };
}

/** Counts tentative IPv6 addresses, excluding dadfailed entries and interfaces without carrier. */
export function countTentativeAddresses(addrOutput, linkOutput = '') {
  const noCarrier = new Set();
  for (const line of linkOutput.split('\n')) {
    const match = /^\d+:\s+([^:@\s]+)(?:@[^:\s]+)?:\s+<([^>]*)>/.exec(line);
    if (match && match[2].split(',').includes('NO-CARRIER')) noCarrier.add(match[1]);
  }
  let count = 0;
  for (const line of addrOutput.split('\n')) {
    if (!line.trim() || /\bdadfailed\b/.test(line)) continue;
    const iface = /^\d+:\s+([^@\s]+)/.exec(line)?.[1];
    if (iface && noCarrier.has(iface)) continue;
    count++;
  }
  return count;
}

/** Host IPv6 addresses still in duplicate address detection; returns null if the check fails. */
export function tentativeAddresses(run = execFileSync) {
  try {
    const addrs = run('ip', ['-6', '-o', 'addr', 'show', 'tentative'], { encoding: 'utf8', timeout: 10_000 });
    const pending = addrs.split('\n').filter(line => line.trim() && !/\bdadfailed\b/.test(line));
    if (!pending.length) return 0;
    const links = run('ip', ['-o', 'link', 'show'], { encoding: 'utf8', timeout: 10_000 });
    return countTentativeAddresses(pending.join('\n'), links);
  } catch { return null; }
}

/** Waits until no host address is tentative and no change was seen for `quietMs`, at most `maxMs`. */
export async function waitForQuietNetwork(watcher, { quietMs = 3_000, maxMs = 30_000, now = Date.now, tentative = tentativeAddresses,
  pause = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const started = now();
  if (!watcher.available) return { waitedMs: 0, settled: false, reason: 'no network monitor' };
  for (;;) {
    // An exit is seen only once this process's event loop runs, so check again on every pass.
    if (!watcher.available) return { waitedMs: now() - started, settled: false, reason: 'network monitor stopped' };
    // A failed check still waits for the quiet period, and the result says the addresses went unchecked.
    const count = tentative();
    const unknown = count === null || count === undefined;
    if (networkSettled({ now: now(), lastEventAt: watcher.lastEventAt(), tentative: unknown ? 0 : count, quietMs })) {
      return unknown
        ? { waitedMs: now() - started, settled: false, tentative: 'unknown', reason: 'tentative address check failed' }
        : { waitedMs: now() - started, settled: true };
    }
    if (now() - started >= maxMs) {
      return { waitedMs: now() - started, settled: false, ...(unknown && { tentative: 'unknown' }), reason: `still changing after ${maxMs} ms` };
    }
    await pause(250);
  }
}
