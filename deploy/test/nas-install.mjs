// SPDX-License-Identifier: AGPL-3.0-only
// The one-file Compose install on a plain Docker host, standing in for a NAS (deploy/README.md, "The one-file Compose
// install"): no installer, no systemd, no .env, only the release's compose.yaml in an empty folder with its two values
// filled in. It starts with Caddy's own certificate (the default route), the init withholds the setup link, the
// setup-link service prints it once the origin check comes back through the gym's address, and the link's token
// reaches setup over HTTPS (Caddy's own certificate authority for a .localhost name stands in for ACME, as in the
// image smoke test: nas-stack.mjs, certificateOverride). A second `up`, a restart, and `down` then `up` keep every
// secret file and the link. compose-files.zip starts the same way. nas-https.mjs covers the other routes.
//
//   node deploy/test/nas-install.mjs IMAGE          the assets of this checkout's HEAD, with IMAGE pushed to a
//                                                   registry on this machine so the asset can pin it by digest
//   node deploy/test/nas-install.mjs --assets DIR   the assets publish.sh wrote (its DIR/nas), whose images are pullable
//
// Needs Docker with Compose 2.23.1 or later, and ports 80 and 443 free on this machine; removes its stacks, volumes,
// registry and tags.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { readZip } from '../release/nas-assets.mjs';
import {
  buildAssets, caddyImage, certificateOverride, deploy, docker, fillIn, nonceFile, pause, project, request, run, runTest, secretDirectory,
  secretNames, temporary, waitForSetupLink, waitHealthy,
} from './nas-stack.mjs';

const hostname = 'gym.localhost', email = 'test@example.org', origin = `https://${hostname}`;
const withheld = `The setup link follows in the setup-link container's log once ${origin} reaches this install`;

/** The init's lines from its latest run, as Container Manager's log shows them: the files, then the withheld link. */
function initRun(stack) {
  const lines = stack.compose(['logs', '--no-color', '--no-log-prefix', 'init']).trim().split('\n').map((line) => line.trim());
  const last = lines.lastIndexOf(withheld);
  assert.ok(last > secretNames.length, `the init printed its lines and withheld the link:\n${lines.join('\n')}`);
  assert.ok(!lines.some((line) => line.startsWith('Setup link:')), 'the init prints no setup link');
  return lines.slice(last - secretNames.length - 1, last);
}
const fileLines = (verb) => [...secretNames.map((name) => `${verb} ${name}_FILE ${secretDirectory}/${name.toLowerCase()}`), `${verb} PLAINGYM_ORIGIN_NONCE_FILE ${nonceFile}`];

/** Each secret file's owner, mode and digest, read as root in a one-off copy of the init. */
const secretFiles = (stack) => stack.compose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'sh', 'init', '-c',
  `cd ${secretDirectory} && for file in *; do printf "%s %s %s\\n" "$file" "$(stat -c "%u:%g %a" "$file")" "$(sha256sum < "$file" | cut -c1-64)"; done`]);

/** Setup over HTTPS on ports 80 and 443: the redirect, the page, and the link's token accepted where none is refused. */
async function reachSetup(stack, token) {
  const caddy = stack.container('caddy');
  const caPath = join(temporary, `${stack.name}-root.crt`);
  const deadline = Date.now() + 90_000;
  const at = (path, extra = {}) => request({ port: 443, host: hostname, servername: hostname, ca, path, ...extra });
  let ca;
  for (;;) {
    try {
      docker(['cp', `${caddy}:/data/caddy/pki/authorities/local/root.crt`, caPath]);
      ca = readFileSync(caPath);
      if ((await at('/healthz')).status === 200) break;
    } catch { /* Caddy is still making its certificate. */ }
    if (Date.now() > deadline) assert.fail('Caddy served no certificate for the hostname within 90 seconds.');
    await pause(2000);
  }
  assert.equal((await request({ protocol: http, port: 80, host: hostname, path: '/setup' })).status, 308);
  const page = await at('/setup', { headers: { accept: 'text/html' } });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /text\/html/);
  assert.equal((await at('/api/setup')).status, 200);
  // The token from the setup-link service's link is the one the app read from its file: past the token check, the
  // empty body is refused.
  assert.equal((await at('/api/setup/start', { method: 'POST', body: {} })).status, 403);
  assert.equal((await at('/api/setup/start', { method: 'POST', body: {}, headers: { 'x-setup-token': token } })).status, 400);
  assert.equal(stack.compose(['exec', '-T', 'app', 'gym-app', 'setup-link']).trim(), `${origin}/setup#token=${token}`);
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

/** `up -d`, then the init's lines and the link the setup-link service prints for this start. */
async function start(stack, command = [['up', '-d']]) {
  const since = new Date(Date.now() - 1000).toISOString();
  for (const args of command) stack.compose(args);
  const files = initRun(stack);
  const { link, token } = await waitForSetupLink(stack, origin, since);
  return { files, link, token };
}

async function installOneFile(asset) {
  const folder = join(temporary, 'one-file');
  mkdirSync(folder);
  const text = fillIn(readFileSync(asset, 'utf8'), { hostname, email });
  writeFileSync(join(folder, 'compose.yaml'), text);
  assert.deepEqual(readdirSync(folder), ['compose.yaml'], 'the folder holds only compose.yaml: no .env, no config files');
  const stack = project(folder, `plaingym-nas-${run}`, [certificateOverride(caddyImage(text), hostname)]);
  const first = await start(stack);
  assert.deepEqual(first.files, fileLines('generated'));
  console.log(`The setup-link service printed the setup link (${first.link.replace(/#token=.*/, '#token=…')}).`);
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
    if (what === 'a restart') for (const command of commands) stack.compose(command);
    else {
      const again = await start(stack, commands);
      assert.deepEqual(again.files, fileLines('kept'), what);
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
  let text;
  for (const [name, entry] of readZip(readFileSync(asset))) {
    if (name.endsWith('/')) { mkdirSync(join(folder, name), { recursive: true }); continue; }
    mkdirSync(dirname(join(folder, name)), { recursive: true });
    if (name === 'compose.yaml') text = fillIn(entry.data.toString('utf8'), { hostname, email });
    writeFileSync(join(folder, name), name === 'compose.yaml' ? text : entry.data);
  }
  const stack = project(folder, `plaingym-nas-zip-${run}`, [certificateOverride(caddyImage(text), hostname)]);
  const first = await start(stack);
  assert.deepEqual(first.files, fileLines('generated'));
  await waitHealthy(stack);
  checkImages(stack);
  checkFiles(stack);
  await reachSetup(stack, first.token);
  stack.compose(['down', '--volumes', '--remove-orphans', '--timeout', '10']);
}

await runTest(async () => {
  const assets = await buildAssets(process.argv.slice(2), 'Usage: node deploy/test/nas-install.mjs IMAGE | --assets DIR');
  await installOneFile(join(assets, 'compose.yaml'));
  await installZip(join(assets, 'compose-files.zip'));
  console.log('PASS: the one-file Compose install starts on plain Docker with two values, prints the setup link once the hostname reaches it and reaches setup; a second up, a restart and down then up keep every secret; compose-files.zip starts the same way.');
});
