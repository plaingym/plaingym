// SPDX-License-Identifier: AGPL-3.0-only
// The one-file Compose install on a plain Docker host, standing in for a NAS (deploy/README.md, "The one-file Compose
// install"): no installer, no systemd, no .env, only the release's compose.yaml in an empty folder with its two values
// filled in. It starts, the init's log holds the setup link, and the link's token reaches setup over HTTPS (Caddy's
// own certificate authority for a .localhost name stands in for ACME, as in the image smoke test). A second `up`, a
// restart, and `down` then `up` keep every secret file and the link. compose-files.zip starts the same way.
//
//   node deploy/test/nas-install.mjs IMAGE          the assets of this checkout's HEAD, with IMAGE pushed to a
//                                                   registry on this machine so the asset can pin it by digest
//   node deploy/test/nas-install.mjs --assets DIR   the assets publish.sh wrote (its DIR/nas), whose images are pullable
//
// Needs Docker with Compose 2.23.1 or later, and ports 80 and 443 free on this machine; removes its stacks, volumes,
// registry and tags.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readZip } from '../release/nas-assets.mjs';

const deploy = resolve(fileURLToPath(new URL('../', import.meta.url)));
const run = randomUUID().slice(0, 8);
const temporary = mkdtempSync(join(tmpdir(), 'plaingym-nas-install-'));
const hostname = 'gym.localhost', email = 'test@example.org';
const options = { encoding: 'utf8', timeout: 300_000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 16 * 1024 * 1024 };
const docker = (args, extra = {}) => execFileSync('docker', args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], ...extra });
const pause = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));
const secretDirectory = '/run/secrets/plaingym';
const secretNames = ['POSTGRES_PASSWORD', 'APP_PASSWORD', 'MAINTENANCE_PASSWORD', 'APP_ENCRYPTION_KEY', 'AUTH_SECRET', 'SETUP_TOKEN'];
const linkPrefix = `Setup link: https://${hostname}/setup#token=`;
/** The token of a setup link line for this hostname, or undefined for any other line. */
const linkToken = (line) => {
  const token = line.startsWith(linkPrefix) ? line.slice(linkPrefix.length) : '';
  return /^[0-9a-f]{64}$/.test(token) ? token : undefined;
};
const cleanups = [], stacks = [];

/** The two values an owner fills in, on their own lines at the top of the file; nothing else changes. */
function fillIn(text) {
  let filled = text;
  for (const [key, anchor, value] of [['x-gym-hostname', 'gym_hostname', hostname], ['x-acme-email', 'acme_email', email]]) {
    const line = new RegExp(`^${key}: &${anchor} ".*"$`, 'm');
    assert.equal(filled.split('\n').filter((item) => line.test(item)).length, 1, `compose.yaml has one ${key} line`);
    filled = filled.replace(line, `${key}: &${anchor} "${value}"`);
  }
  return filled;
}

/** A GET or POST to Caddy on this machine, for the gym's hostname, trusting Caddy's local certificate authority. */
const request = (protocol, port, ca, path, { method = 'GET', body, headers = {} } = {}) => new Promise((resolveRequest, reject) => {
  const sent = protocol.request({
    hostname: '127.0.0.1', port, path, servername: hostname, method, ca, timeout: 5000,
    headers: { host: hostname, accept: 'application/json', ...(body ? { 'content-type': 'application/json', origin: `https://${hostname}` } : {}), ...headers },
  }, (response) => {
    let text = '';
    response.setEncoding('utf8');
    response.on('data', (chunk) => { text += chunk; });
    response.on('end', () => resolveRequest({ status: response.statusCode, headers: response.headers, body: text }));
  });
  sent.on('timeout', () => sent.destroy(new Error('HTTPS timeout')));
  sent.on('error', reject);
  sent.end(body ? JSON.stringify(body) : undefined);
});

/** One Compose project in its own empty folder, run the way Container Manager runs a project: `-p` and the folder. */
function project(folder, name) {
  // Only the filled-in file counts: none of the caller's variables the file reads, and no COMPOSE_* setting.
  const text = readFileSync(join(folder, 'compose.yaml'), 'utf8');
  const read = new Set([...text.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)].map(([, variable]) => variable));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !read.has(key) && !key.startsWith('COMPOSE_')));
  const prefix = ['compose', '--project-directory', folder, '-f', join(folder, 'compose.yaml'), '-p', name];
  const compose = (args) => docker([...prefix, ...args], { env, cwd: folder });
  const attempt = (args) => spawnSync('docker', [...prefix, ...args], { ...options, env, cwd: folder });
  const container = (service) => compose(['ps', '-a', '-q', service]).trim();
  cleanups.push(() => {
    const removed = attempt(['down', '--volumes', '--remove-orphans', '--timeout', '10']);
    if (removed.status !== 0) console.warn(`::warning::Could not remove the stack ${name}: ${removed.stderr}`);
  });
  const stack = { compose, attempt, container, folder, name };
  stacks.push(stack);
  return stack;
}

/** The init's link and its lines from its latest run, as Container Manager's log shows them. */
function initRun(stack) {
  const lines = stack.compose(['logs', '--no-color', '--no-log-prefix', 'init']).trim().split('\n').map((line) => line.trim());
  const last = lines.findLastIndex((line) => linkToken(line));
  assert.ok(last >= secretNames.length, `the init printed its lines and the setup link:\n${lines.join('\n')}`);
  return { lines: lines.slice(last - secretNames.length, last), link: lines[last], token: linkToken(lines[last]) };
}

/** Each secret file's owner, mode and digest, read as root in a one-off copy of the init. */
const secretFiles = (stack) => stack.compose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'sh', 'init', '-c',
  `cd ${secretDirectory} && for file in *; do printf "%s %s %s\\n" "$file" "$(stat -c "%u:%g %a" "$file")" "$(sha256sum < "$file" | cut -c1-64)"; done`]);

async function waitHealthy(stack) {
  const deadline = Date.now() + 180_000;
  for (;;) {
    const state = docker(['inspect', '-f', '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}', stack.container('app')]).trim();
    if (state === 'running healthy') return;
    if (Date.now() > deadline) assert.fail(`The app is ${state} after three minutes.`);
    await pause(2000);
  }
}

/** Setup over HTTPS on ports 80 and 443: the redirect, the page, and the link's token accepted where none is refused. */
async function reachSetup(stack, token) {
  const caddy = stack.container('caddy');
  const caPath = join(temporary, `${stack.name}-root.crt`);
  const deadline = Date.now() + 90_000;
  let ca;
  for (;;) {
    try {
      docker(['cp', `${caddy}:/data/caddy/pki/authorities/local/root.crt`, caPath]);
      ca = readFileSync(caPath);
      const health = await request(https, 443, ca, '/healthz');
      if (health.status === 200) break;
    } catch { /* Caddy is still making its certificate. */ }
    if (Date.now() > deadline) assert.fail('Caddy served no certificate for the hostname within 90 seconds.');
    await pause(2000);
  }
  assert.equal((await request(http, 80, undefined, '/setup')).status, 308);
  const page = await request(https, 443, ca, '/setup', { headers: { accept: 'text/html' } });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.equal((await request(https, 443, ca, '/api/setup')).status, 200);
  // The token from the init's link is the one the app read from its file: past the token check, the empty body is refused.
  assert.equal((await request(https, 443, ca, '/api/setup/start', { method: 'POST', body: {} })).status, 403);
  assert.equal((await request(https, 443, ca, '/api/setup/start', { method: 'POST', body: {}, headers: { 'x-setup-token': token } })).status, 400);
  assert.equal(stack.compose(['exec', '-T', 'app', 'gym-app', 'setup-link']).trim(), `https://${hostname}/setup#token=${token}`);
}

/** The config files reached the containers byte for byte, and Caddy runs without sysctls. */
function checkFiles(stack) {
  assert.equal(stack.compose(['exec', '-T', 'caddy', 'cat', '/etc/caddy/Caddyfile']), readFileSync(join(deploy, 'Caddyfile'), 'utf8'));
  assert.equal(stack.compose(['exec', '-T', 'postgres', 'cat', '/opt/plaingym/01-roles.sh']), readFileSync(join(deploy, 'postgres/01-roles.sh'), 'utf8'));
  assert.match(docker(['inspect', '-f', '{{json .HostConfig.Sysctls}}', stack.container('caddy')]).trim(), /^(null|\{\})$/);
}

/** Every container runs the image the file pins, by digest. */
function checkImages(stack) {
  const services = JSON.parse(stack.compose(['config', '--format', 'json'])).services;
  for (const [service, definition] of Object.entries(services)) {
    assert.match(definition.image, /@sha256:[a-f0-9]{64}$/, `${service} is pinned by digest`);
    assert.equal(docker(['inspect', '-f', '{{.Config.Image}}', stack.container(service)]).trim(), definition.image, service);
  }
}

async function installOneFile(asset) {
  const folder = join(temporary, 'one-file');
  mkdirSync(folder);
  writeFileSync(join(folder, 'compose.yaml'), fillIn(readFileSync(asset, 'utf8')));
  assert.deepEqual(readdirSync(folder), ['compose.yaml'], 'the folder holds only compose.yaml: no .env, no config files');
  const stack = project(folder, `plaingym-nas-${run}`);
  stack.compose(['up', '-d']);
  const first = initRun(stack);
  assert.deepEqual(first.lines, secretNames.map((name) => `generated ${name}_FILE ${secretDirectory}/${name.toLowerCase()}`));
  console.log(`The init printed the setup link (${first.link.replace(/#token=.*/, '#token=…')}).`);
  await waitHealthy(stack);
  checkImages(stack);
  checkFiles(stack);
  await reachSetup(stack, first.token);
  const files = secretFiles(stack);
  assert.deepEqual(files.trim().split('\n').map((line) => line.split(' ').slice(0, 3).join(' ')), [
    'app_encryption_key 1000:1000 600', 'app_password 1000:999 640', 'auth_secret 1000:1000 600',
    'maintenance_password 1000:999 640', 'postgres_password 999:999 600', 'setup_token 1000:1000 600',
  ]);
  // A second `up`, a restart, and `down` then `up` (a project stopped and started again) keep every secret.
  for (const [what, commands] of [['a second up', [['up', '-d']]], ['a restart', [['restart']]], ['down and up', [['down'], ['up', '-d']]]]) {
    for (const command of commands) stack.compose(command);
    if (what !== 'a restart') {
      const again = initRun(stack);
      assert.deepEqual(again.lines, secretNames.map((name) => `kept ${name}_FILE ${secretDirectory}/${name.toLowerCase()}`), what);
      assert.equal(again.link, first.link, `${what} prints the same link`);
    }
    await waitHealthy(stack);
    assert.equal(secretFiles(stack), files, `${what} keeps every secret file`);
    await reachSetup(stack, first.token);
    console.log(`PASS: ${what} keeps every secret and the setup link.`);
  }
  stack.compose(['down', '--volumes', '--remove-orphans', '--timeout', '10']);
}

async function installZip(asset) {
  const folder = join(temporary, 'zip');
  for (const [name, entry] of readZip(readFileSync(asset))) {
    if (name.endsWith('/')) { mkdirSync(join(folder, name), { recursive: true }); continue; }
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    writeFileSync(join(folder, name), name === 'compose.yaml' ? fillIn(entry.data.toString('utf8')) : entry.data);
  }
  const stack = project(folder, `plaingym-nas-zip-${run}`);
  stack.compose(['up', '-d']);
  const first = initRun(stack);
  assert.deepEqual(first.lines, secretNames.map((name) => `generated ${name}_FILE ${secretDirectory}/${name.toLowerCase()}`));
  await waitHealthy(stack);
  checkImages(stack);
  checkFiles(stack);
  await reachSetup(stack, first.token);
  stack.compose(['down', '--volumes', '--remove-orphans', '--timeout', '10']);
}

async function main() {
  const args = process.argv.slice(2);
  let assets;
  if (args[0] === '--assets' && args[1]) assets = resolve(args[1]);
  else if (args.length === 1 && !args[0].startsWith('-')) {
    // A registry of this run's own on the daemon's loopback, so the asset can pin this image by digest.
    const port = 20000 + (process.pid % 20000);
    const registry = `plaingym-nas-registry-${run}`;
    cleanups.push(() => spawnSync('docker', ['rm', '-f', '-v', registry], options));
    docker(['run', '-d', '--name', registry, '--network', 'host', '-e', `REGISTRY_HTTP_ADDR=127.0.0.1:${port}`,
      'registry:3@sha256:b3419cf99f8ec65bbda73e8a950fd26861012689beaf7b6577ee938995aa7d3f']);
    const deadline = Date.now() + 30_000;
    while (spawnSync('curl', ['--silent', '--fail', `http://localhost:${port}/v2/`], options).status !== 0) {
      if (Date.now() > deadline) assert.fail(`The registry on port ${port} did not start.`);
      await pause(1000);
    }
    const tagged = `localhost:${port}/plaingym-nas/app:test-${run}`;
    docker(['tag', args[0], tagged]);
    const pushed = /digest: (sha256:[a-f0-9]{64})/.exec(docker(['push', tagged]))?.[1];
    assert.ok(pushed, 'the push gave a digest');
    cleanups.push(() => spawnSync('docker', ['image', 'rm', tagged, `${tagged}@${pushed}`], options));
    const revision = execFileSync('git', ['-C', deploy, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    assets = join(temporary, 'assets');
    execFileSync(process.execPath, [join(deploy, 'release/nas-assets.mjs'), '--revision', revision, '--pin', `APP_IMAGE=${tagged}@${pushed}`, '--out', assets],
      { ...options, stdio: ['ignore', 'pipe', 'inherit'] });
  } else throw new Error('Usage: node deploy/test/nas-install.mjs IMAGE | --assets DIR');
  await installOneFile(join(assets, 'compose.yaml'));
  await installZip(join(assets, 'compose-files.zip'));
  console.log('PASS: the one-file Compose install starts on plain Docker with two values, prints the setup link and reaches setup; a second up, a restart and down then up keep every secret; compose-files.zip starts the same way.');
}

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
