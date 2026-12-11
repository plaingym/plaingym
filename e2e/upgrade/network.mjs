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
 */
export function watchNetwork(file, { now = Date.now } = {}) {
  const startedAt = now();
  appendFileSync(file, '');
  let monitor, available = false;
  if (process.platform === 'linux') {
    const fd = openSync(file, 'a');
    try {
      monitor = spawn('stdbuf', ['-oL', 'ip', '-ts', 'monitor', 'link', 'address'], { stdio: ['ignore', fd, 'ignore'] });
      // A started child has its pid at once; the 'spawn' event would wait for this process's event loop, which the
      // runner's synchronous docker commands hold until the first gate's wait.
      available = monitor.pid !== undefined;
      // A monitor that exits (no `ip`, or `-ts` refused) sees nothing, so its silence must not read as a quiet network.
      monitor.on('error', () => { available = false; });
      monitor.on('exit', () => { available = false; });
    } catch { available = false; }
    finally { closeSync(fd); }
  }
  const events = () => eventTimes(readFileSync(file, 'utf8'));
  return {
    get available() { return available; },
    events,
    lastEventAt: () => Math.max(startedAt, ...events()),
    mark: label => appendFileSync(file, `-- ${new Date(now()).toISOString()} ${label}\n`),
    stop: () => monitor?.kill(),
  };
}

/** Host IPv6 addresses still in duplicate address detection; each will be reported again when it finishes. */
export function tentativeAddresses() {
  try { return execFileSync('ip', ['-6', '-o', 'addr', 'show', 'tentative'], { encoding: 'utf8', timeout: 10_000 }).trim().split('\n').filter(Boolean).length; }
  catch { return 0; }
}

/** Waits until no host address is tentative and no change was seen for `quietMs`, at most `maxMs`. */
export async function waitForQuietNetwork(watcher, { quietMs = 3_000, maxMs = 30_000, now = Date.now, tentative = tentativeAddresses,
  pause = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const started = now();
  if (!watcher.available) return { waitedMs: 0, settled: false, reason: 'no network monitor' };
  for (;;) {
    // An exit is seen only once this process's event loop runs, so check again on every pass.
    if (!watcher.available) return { waitedMs: now() - started, settled: false, reason: 'network monitor stopped' };
    if (networkSettled({ now: now(), lastEventAt: watcher.lastEventAt(), tentative: tentative(), quietMs })) {
      return { waitedMs: now() - started, settled: true };
    }
    if (now() - started >= maxMs) return { waitedMs: now() - started, settled: false, reason: `still changing after ${maxMs} ms` };
    await pause(250);
  }
}
