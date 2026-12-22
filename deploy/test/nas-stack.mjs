// SPDX-License-Identifier: AGPL-3.0-only
// What the one-file Compose install's tests share (nas-install.mjs, nas-https.mjs): the release's assets for an image,
// the file filled in the way an owner fills it in, a project run the way a NAS's container manager runs one, requests
// to it, and the setup-link service's log. Everything a test makes is removed through `cleanups`, pass or fail.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { firstUp, heldOnOtherLoopback, waitForPortsFree } from './host-ports.mjs';

export const deploy = resolve(fileURLToPath(new URL('../', import.meta.url)));
export const run = randomUUID().slice(0, 8);
export const temporary = mkdtempSync(join(tmpdir(), 'plaingym-nas-test-'));
export const options = { encoding: 'utf8', timeout: 300_000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
export const docker = (args, extra = {}) => execFileSync('docker', args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], ...extra });
export const pause = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
export const secretDirectory = '/run/secrets/plaingym';
export const secretNames = ['POSTGRES_PASSWORD', 'APP_PASSWORD', 'MAINTENANCE_PASSWORD', 'APP_ENCRYPTION_KEY', 'AUTH_SECRET', 'SETUP_TOKEN'];
export const nonceFile = '/run/plaingym-origin/nonce';
export const cleanups = [];
const stacks = [];
// A proxy of the machine's own on another loopback address (host-ports.mjs): this run's stacks then publish 80 and 443
// on 127.0.0.1 only, where every request of these tests goes anyway. The shipped files stay as they are.
export const loopbackOnly = heldOnOtherLoopback([80, 443]);
if (loopbackOnly) console.log('Another loopback address already holds port 80 or 443: publishing them on 127.0.0.1 only.');
export const waitForPorts = (ports) => waitForPortsFree(ports, { beside: loopbackOnly });

/**
 * The values an owner fills in, each on its own line at the top of the file, and the x-https line of the route, the
 * one without a "#"; nothing else changes.
 */
export function fillIn(text, { hostname, email, route, tunnelToken }) {
  let filled = text;
  const lines = [['x-gym-hostname', 'gym_hostname', hostname], ['x-acme-email', 'acme_email', email],
    ...(tunnelToken === undefined ? [] : [['x-tunnel-token', 'tunnel_token', tunnelToken]])];
  for (const [key, anchor, value] of lines) {
    const line = new RegExp(`^${key}: &${anchor} ".*"$`, 'm');
    assert.equal(filled.split('\n').filter((item) => line.test(item)).length, 1, `compose.yaml has one ${key} line`);
    filled = filled.replace(line, `${key}: &${anchor} "${value}"`);
  }
  if (route) {
    const routes = filled.split('\n').filter((line) => /^#?x-https: /.test(line));
    assert.equal(routes.filter((line) => line.includes(`&https_route ${route},`)).length, 1, `compose.yaml has one x-https line for ${route}`);
    filled = filled.split('\n').map((line) => (/^#?x-https: /.test(line)
      ? `${line.includes(`&https_route ${route},`) ? '' : '#'}${line.replace(/^#/, '')}` : line)).join('\n');
  }
  return filled;
}

/**
 * One Compose project in its own folder, run the way Container Manager runs a project: `-p` and the folder. Each
 * override file stands in for something CI lacks (public DNS, a public certificate authority, Cloudflare).
 */
export function project(folder, name, overrides = [], { asRoot = false } = {}) {
  // Only the filled-in file counts: none of the caller's variables the file reads, and no COMPOSE_* setting.
  // The Synology script's is root's own too, mode 600.
  const text = asRoot ? execFileSync('sudo', ['-n', 'cat', join(folder, 'compose.yaml')], options) : readFileSync(join(folder, 'compose.yaml'), 'utf8');
  const read = new Set([...text.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map(([, variable]) => variable));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !read.has(key) && !key.startsWith('COMPOSE_')));
  if (loopbackOnly) Object.assign(env, { HTTP_PORT: '127.0.0.1:80', HTTPS_PORT: '127.0.0.1:443' });
  const prefix = ['compose', '--project-directory', folder, '-f', join(folder, 'compose.yaml'), ...overrides.flatMap((file) => ['-f', file]), '-p', name];
  // A folder root made (the Synology script's) keeps the updater's .env root's own, mode 600: Compose reads it as root.
  const [command, base] = asRoot ? ['sudo', ['-n', 'docker']] : ['docker', []];
  const compose = (args, extra = {}) => execFileSync(command, [...base, ...prefix, ...args],
    { ...options, stdio: ['ignore', 'pipe', 'pipe'], env, cwd: folder, ...extra });
  const attempt = (args, extra = {}) => spawnSync(command, [...base, ...prefix, ...args], { ...options, env, cwd: folder, ...extra });
  const container = (service) => compose(['ps', '-a', '-q', service]).trim();
  cleanups.push(() => {
    const removed = attempt(['down', '--volumes', '--remove-orphans', '--timeout', '10']);
    if (removed.status !== 0) console.warn(`::warning::Could not remove the stack ${name}: ${removed.stderr}`);
  });
  const stack = { compose, attempt, container, folder, name };
  stacks.push(stack);
  return stack;
}

/**
 * A stack's first start, publishing the host `ports` (host-ports.mjs): a start that loses one of them starts again after
 * `reset`, which by default removes the stack and its volumes.
 */
export const startFirst = (stack, args, ports, reset = ['down', '--volumes', '--remove-orphans', '--timeout', '10']) =>
  firstUp(() => stack.compose(args), { ports, reset: () => stack.compose(reset), wait: waitForPorts });

export async function waitHealthy(stack) {
  const deadline = Date.now() + 180_000;
  for (;;) {
    const state = docker(['inspect', '-f', '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}', stack.container('app')]).trim();
    if (state === 'running healthy') return;
    if (Date.now() > deadline) assert.fail(`The app is ${state} after three minutes.`);
    await pause(2000);
  }
}

/**
 * A request to `address`:`port` for the gym's `host`, verifying the certificate against `ca` for `servername` (or for
 * `address` when that is the name the certificate holds).
 */
export const request = ({ protocol = https, address = '127.0.0.1', port, host, servername, ca, path, method = 'GET', body, headers = {} }) =>
  new Promise((resolveRequest, reject) => {
    const sent = protocol.request({
      hostname: address, port, path, method, ca, timeout: 10_000, agent: false, ...(servername ? { servername } : {}),
      headers: { host, accept: 'application/json', ...(body ? { 'content-type': 'application/json', origin: `https://${host}` } : {}), ...headers },
    }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('end', () => resolveRequest({ status: response.statusCode, headers: response.headers, body: text }));
    });
    sent.on('timeout', () => sent.destroy(new Error('Request timeout')));
    sent.on('error', reject);
    sent.end(body ? JSON.stringify(body) : undefined);
  });

/** The setup link line for `origin` with a 64-character token, or undefined for any other line. */
export function linkToken(line, origin) {
  const prefix = `Setup link: ${origin}/setup#token=`;
  const token = line.startsWith(prefix) ? line.slice(prefix.length) : '';
  return /^[0-9a-f]{64}$/.test(token) ? token : undefined;
}

/** The setup-link service's log lines since `since` (an ISO time), as Container Manager's log shows them. */
export const setupLinkLog = (stack, since) => stack.compose(['logs', '--no-color', '--no-log-prefix', '--since', since, 'setup-link'])
  .trim().split('\n').map((line) => line.trim()).filter(Boolean);

/**
 * Waits for the setup-link service's run since `since` to print the link for `origin`, which it does only once the
 * origin check comes back through the gym's address; fails if it exits without one.
 */
export async function waitForSetupLink(stack, origin, since, limit = 240_000) {
  const deadline = Date.now() + limit;
  for (;;) {
    const lines = setupLinkLog(stack, since);
    const last = lines.findLastIndex((line) => linkToken(line, origin));
    if (last >= 0) return { lines, link: lines[last], token: linkToken(lines[last], origin) };
    const state = docker(['inspect', '-f', '{{.State.Status}} {{.State.ExitCode}}', stack.container('setup-link')]).trim();
    if (state.startsWith('exited') && state !== 'exited 0') assert.fail(`The setup-link service exited (${state}) without a link:\n${lines.join('\n')}`);
    if (Date.now() > deadline) assert.fail(`The setup-link service printed no link for ${origin} within ${limit / 1000} seconds:\n${lines.join('\n')}`);
    await pause(2000);
  }
}

/** The caddy image an asset pins, for the stand-ins. */
export function caddyImage(text) {
  const image = /^ {4}image: (caddy:\S+@sha256:[a-f0-9]{64})$/m.exec(text)?.[1];
  assert.ok(image, 'the asset pins the caddy image by digest');
  return image;
}

/** Writes a Compose override (JSON is YAML too) beside the project's folder, never in it, and returns its path. */
export function writeOverride(name, content) {
  const path = join(temporary, `${name}.override.json`);
  writeFileSync(path, `${JSON.stringify(content, null, 2)}\n`);
  return path;
}

/**
 * Caddy's own certificate for a .localhost name, where public DNS and a public certificate authority are out of reach:
 * Caddy's local certificate authority stands in for ACME, as in the image smoke test, and the gym's name leads the
 * setup-link service to Caddy on the network they share. A one-off copies the authority's root (Caddy keeps its data
 * to root alone) for the setup-link service to trust.
 */
export function certificateOverride(caddyImage, hostname) {
  const root = '/data/caddy/pki/authorities/local/root.crt';
  return writeOverride('certificate', {
    services: {
      'ca-copy': {
        image: caddyImage,
        entrypoint: ['sh', '-c', `i=0; until [ -f ${root} ] || [ $$i -ge 120 ]; do sleep 1; i=$$((i + 1)); done; install -m 0644 ${root} /ca/root.crt`],
        network_mode: 'none',
        volumes: ['caddy_data:/data:ro', 'test_ca:/ca'],
        depends_on: { caddy: { condition: 'service_started' } },
      },
      caddy: { networks: { web: { aliases: [hostname] } } },
      'setup-link': {
        environment: { NODE_EXTRA_CA_CERTS: '/test-ca/root.crt' },
        volumes: ['test_ca:/test-ca:ro'],
        depends_on: { 'ca-copy': { condition: 'service_completed_successfully' } },
      },
    },
    volumes: { test_ca: {} },
  });
}

/**
 * The release's assets: those of this checkout's HEAD for `IMAGE UPDATER_IMAGE`, pushed to a registry of this run's own
 * on this machine so the asset can pin them by digest, or those publish.sh wrote (`--assets DIR`), whose images are
 * pullable.
 */
export async function buildAssets(args, usage) {
  if (args[0] === '--assets' && args[1]) return resolve(args[1]);
  if (args.length !== 2 || args.some((arg) => arg.startsWith('-'))) throw new Error(usage);
  // Below 32768, where Linux's ephemeral ports start, so no outgoing connection holds it.
  const port = 20000 + (process.pid % 12000);
  const registry = `plaingym-nas-registry-${run}`;
  cleanups.push(() => spawnSync('docker', ['rm', '-f', '-v', registry], options));
  docker(['run', '-d', '--name', registry, '--network', 'host', '-e', `REGISTRY_HTTP_ADDR=127.0.0.1:${port}`,
    'registry:3@sha256:b3419cf99f8ec65bbda73e8a950fd26861012689beaf7b6577ee938995aa7d3f']);
  const deadline = Date.now() + 30_000;
  while (spawnSync('curl', ['--silent', '--fail', `http://localhost:${port}/v2/`], options).status !== 0) {
    if (Date.now() > deadline) assert.fail(`The registry on port ${port} did not start.`);
    await pause(1000);
  }
  const push = (image, name) => {
    const tagged = `localhost:${port}/plaingym-nas/${name}:test-${run}`;
    docker(['tag', image, tagged]);
    const pushed = /digest: (sha256:[a-f0-9]{64})/.exec(docker(['push', tagged]))?.[1];
    assert.ok(pushed, `the push of ${name} gave a digest`);
    cleanups.push(() => spawnSync('docker', ['image', 'rm', tagged, `${tagged}@${pushed}`], options));
    return `${tagged}@${pushed}`;
  };
  const pins = [['APP_IMAGE', push(args[0], 'app')], ['UPDATER_IMAGE', push(args[1], 'updater')]];
  const revision = execFileSync('git', ['-C', deploy, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const assets = join(temporary, 'assets');
  execFileSync(process.execPath, [join(deploy, 'release/nas-assets.mjs'), '--revision', revision,
    ...pins.flatMap(([name, value]) => ['--pin', `${name}=${value}`]), '--out', assets], { ...options, stdio: ['ignore', 'pipe', 'inherit'] });
  return assets;
}

/** Runs a test's main step; on failure prints each stack's last log lines without tokens; then removes everything. */
export async function runTest(main) {
  try {
    await main();
  } catch (error) {
    for (const stack of stacks) {
      const logs = stack.attempt(['logs', '--no-color', '--tail', '40']);
      if (logs.status === 0 && logs.stdout.trim()) console.error(`--- ${stack.name}:\n${logs.stdout.replace(/#token=[0-9a-f]+/g, '#token=…')}`);
    }
    throw error;
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try { cleanup(); } catch (error) { console.warn(`::warning::Cleanup incomplete: ${error instanceof Error ? error.message : error}`); }
    }
    rmSync(temporary, { recursive: true, force: true });
  }
}
