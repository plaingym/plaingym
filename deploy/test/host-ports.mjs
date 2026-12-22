// SPDX-License-Identifier: AGPL-3.0-only
// The host ports the install tests publish. A fresh CI runner sometimes holds one for a moment, and Docker then fails
// the first start with "address already in use". So a test's first start waits, with a time limit, until nothing holds
// its ports; if it still loses one, it names what holds it and starts again from nothing, at most twice. Any other
// failure of that start is logged and fails at once. Some runners instead keep a proxy of their own on 127.0.0.2:443 for
// the whole job; there the tests publish on 127.0.0.1 only. Linux only: the sockets are read with ss. No side effects on
// import; deploy/release/host-ports.test.mjs covers it.
import { spawnSync } from 'node:child_process';

const portInUse = /address already in use/;

function read(command, args) {
  return spawnSync(command, args, { encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL', windowsHide: true });
}

/** A command's output; with `asRoot`, through passwordless sudo where there is one, so ss can name the processes. */
function output(command, args, { asRoot = false } = {}) {
  if (asRoot) {
    const root = read('sudo', ['-n', command, ...args]);
    if (root.status === 0) return root.stdout;
  }
  const result = read(command, args);
  return result.status === 0 ? result.stdout : `(${command} ${args.join(' ')} failed: ${result.error?.message ?? result.stderr.trim()})\n`;
}

// A loopback address other than 127.0.0.1, at the start of a socket's local address as ss writes it.
const otherLoopback = /^127\.(?!0\.0\.1[:%])/;

/**
 * The lines of `ss -Htan` output whose local port is one of `ports` and would stop a bind to it: a listener, or a
 * connection that took the port as its own end. A closed connection still winding down (TIME-WAIT, and the FIN-WAIT-2 a
 * stopped stack's server side leaves) doesn't. With `beside`, for a publish on 127.0.0.1 only, neither does a listener on
 * another loopback address, nor a connection it took.
 */
export function holding(text, ports, { beside = false } = {}) {
  return text.split('\n').filter((line) => {
    const [state, , , local] = line.trim().split(/\s+/);
    return !['TIME-WAIT', 'FIN-WAIT-2'].includes(state) && ports.some((port) => local?.endsWith(`:${port}`))
      && !(beside && otherLoopback.test(local));
  });
}

/**
 * Whether a listener on another loopback address holds one of `ports`, as a proxy some CI runners start at boot does
 * (127.0.0.2:443). It stays for the whole job and Docker can't publish on every address beside it, so waiting is no use:
 * a test then publishes on 127.0.0.1 only.
 */
export const heldOnOtherLoopback = (ports, list = sockets) => {
  const text = list().split('\n').filter((line) => line.trim().startsWith('LISTEN')).join('\n');
  return holding(text, ports).length > holding(text, ports, { beside: true }).length;
};

/** Every TCP socket; where ss can't list them, no port is known to be free, so that fails the wait. */
function sockets() {
  const text = output('ss', ['-Htanp'], { asRoot: true });
  if (text.startsWith('(ss ')) throw new Error(`Can't tell whether the ports are free: ${text.trim()}`);
  return text;
}

/** What a failed start needs to name a port's holder: the sockets, every container and the outgoing ports' range. */
export function diagnostics() {
  return [
    ['ss -ltnp', output('ss', ['-ltnp'], { asRoot: true })],
    ['ss -tanp', output('ss', ['-tanp'], { asRoot: true })],
    ['docker ps -a', output('docker', ['ps', '-a'])],
    ['net.ipv4.ip_local_port_range', output('cat', ['/proc/sys/net/ipv4/ip_local_port_range'])],
  ].map(([what, text]) => `--- ${what}:\n${text.trimEnd()}`).join('\n');
}

/** Waits until nothing holds any of `ports`; after `limit` milliseconds it fails, naming the holders. */
export async function waitForPortsFree(ports, { limit = 90_000, every = 2000, list = sockets, beside = false } = {}) {
  if (!ports.length) return;
  const deadline = Date.now() + limit;
  let waited = false;
  for (;;) {
    const held = holding(list(), ports, { beside });
    if (!held.length) return;
    if (!waited) console.log(`Waiting for port ${ports.join(', ')}, held by:\n${held.join('\n')}`);
    waited = true;
    if (Date.now() >= deadline) throw new Error(`Port ${ports.join(', ')} still held after ${limit / 1000} seconds by:\n${held.join('\n')}`);
    await new Promise((resolve) => setTimeout(resolve, every));
  }
}

/**
 * A test's first start. `up` runs it and throws with Compose's `stderr` when it fails. `ports` are the host ports it
 * publishes; `reset` removes what a failed start left, so that the next is a first start again.
 */
export async function firstUp(up, { ports = [], reset, retries = 2, wait = waitForPortsFree, report = diagnostics } = {}) {
  for (let retried = 0; ; retried += 1) {
    try {
      await wait(ports);
    } catch (error) {
      console.error(report());
      throw error;
    }
    try {
      return up();
    } catch (error) {
      console.error(`The first start failed:\n${error.stderr ?? error.message}\n${report()}`);
      if (!ports.length || retried >= retries || !portInUse.test(String(error.stderr))) throw error;
      console.log(`A port was taken; starting again from nothing (retry ${retried + 1} of ${retries}).`);
      reset();
    }
  }
}
