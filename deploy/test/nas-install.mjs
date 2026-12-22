// SPDX-License-Identifier: AGPL-3.0-only
// The one-file Compose install on a plain Docker host, standing in for a NAS (deploy/README.md, "The one-file Compose
// install"): no installer, no systemd, no .env, only the release's compose.yaml in an empty folder with its two values
// filled in. It starts with Caddy's own certificate (the default route), the init withholds the setup link, the
// setup-link service prints it once the origin check comes back through the gym's address, and the link's token
// reaches setup over HTTPS (Caddy's own certificate authority for a .localhost name stands in for ACME, as in the
// image smoke test: nas-stack.mjs, certificateOverride). The updater sidecar starts with it, pins the app's image in
// the folder's .env, and is the only container that holds the Docker socket. A second `up`, a restart, and `down` then
// `up` keep every secret file, the link and the pin. With two database password files deleted the init refuses to start
// the project; made again with INIT_REGENERATE, they lock the app out until the line docs/install-nas.md gives
// (Backups) sets the roles' passwords to the files' values; the project stopped and started again, the gym is back.
// With every secret file gone the init refuses too, naming the backup to restore, until the files are put back.
// compose-files.zip starts the same way. nas-https.mjs covers the other routes.
//
//   node deploy/test/nas-install.mjs IMAGE UPDATER_IMAGE   the assets of this checkout's HEAD, with both images pushed
//                                                          to a registry on this machine so the asset can pin them by digest
//   node deploy/test/nas-install.mjs --assets DIR          the assets publish.sh wrote (its DIR/nas), whose images are pullable
//
// Needs Docker with Compose 2.23.1 or later, and ports 80 and 443 free on this machine; removes its stacks, volumes,
// registry and tags.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { readZip } from '../release/nas-assets.mjs';
import {
  buildAssets, caddyImage, certificateOverride, deploy, docker, fillIn, nonceFile, pause, project, request, run, runTest, secretDirectory,
  secretNames, startFirst, temporary, waitForSetupLink, waitHealthy,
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
  assert.ok(services.updater, 'the file has the updater service');
  for (const [service, definition] of Object.entries(services)) {
    assert.match(definition.image, /@sha256:[a-f0-9]{64}$/, `${service} is pinned by digest`);
    assert.equal(docker(['inspect', '-f', '{{.Config.Image}}', stack.container(service)]).trim(), definition.image, service);
  }
}

/**
 * The updater pins the app's image in the folder's .env (which every start of the project reads) and leaves the file
 * to the folder's owner, who runs Compose here without sudo; only its container holds the Docker socket or the
 * project folder, and it publishes no port. Returns the pin.
 */
async function checkUpdater(stack) {
  const app = docker(['inspect', '-f', '{{.Config.Image}}', stack.container('app')]).trim();
  const deadline = Date.now() + 120_000;
  const file = join(stack.folder, '.env');
  let pinned;
  for (;;) {
    let text = '';
    try {
      // Owned by this user again once the updater has written it: it can be read without sudo.
      if (statSync(file, { throwIfNoEntry: false })?.uid === process.getuid()) text = readFileSync(file, 'utf8');
    } catch { /* Being replaced. */ }
    pinned = /^APP_IMAGE=(.*)$/m.exec(text)?.[1];
    if (pinned) break;
    if (Date.now() > deadline) assert.fail(`The updater pinned no app image in a .env this user owns within two minutes:\n${stack.attempt(['logs', '--no-color', 'updater']).stdout}`);
    await pause(2000);
  }
  assert.equal(statSync(file).mode & 0o777, 0o600, '.env keeps mode 600');
  assert.equal(pinned, app, '.env pins the image the app runs');
  // Its scripts and signing keys are its image's own.
  assert.deepEqual(readdirSync(stack.folder).filter((name) => /\.(?:sh|pem)$/.test(name)), [], 'the updater puts no script or key in the folder');
  for (const service of Object.keys(JSON.parse(stack.compose(['config', '--format', 'json'])).services)) {
    const mounts = JSON.parse(docker(['inspect', '-f', '{{json .Mounts}}', stack.container(service)]));
    const socket = mounts.some((mount) => mount.Destination === '/var/run/docker.sock' || /docker\.sock$/.test(mount.Source ?? ''));
    const folder = mounts.some((mount) => mount.Destination === '/install');
    assert.equal(socket, service === 'updater', `${service} ${service === 'updater' ? 'holds' : 'has no'} the Docker socket`);
    assert.equal(folder, service === 'updater', `${service} ${service === 'updater' ? 'mounts' : 'has no'} the project folder`);
  }
  assert.match(docker(['inspect', '-f', '{{json .NetworkSettings.Ports}}', stack.container('updater')]).trim(), /^(null|\{\})$/);
  assert.equal(docker(['inspect', '-f', '{{.State.Status}}', stack.container('updater')]).trim(), 'running');
  return pinned;
}

/**
 * `up -d`, then the init's lines and the link the setup-link service prints for this start. A stack's first start names
 * the host `ports` it publishes.
 */
async function start(stack, command = [['up', '-d']], ports) {
  const since = new Date(Date.now() - 1000).toISOString();
  if (ports) await startFirst(stack, ['up', '-d'], ports);
  else for (const args of command) stack.compose(args);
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
  const first = await start(stack, undefined, [80, 443]);
  assert.deepEqual(first.files, fileLines('generated'));
  console.log(`The setup-link service printed the setup link (${first.link.replace(/#token=.*/, '#token=…')}).`);
  await waitHealthy(stack);
  checkImages(stack);
  checkFiles(stack);
  const pin = await checkUpdater(stack);
  console.log(`PASS: the updater pinned ${pin} in .env and is the only container with the Docker socket.`);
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
    assert.equal(await checkUpdater(stack), pin, `${what} keeps the pin`);
    console.log(`PASS: ${what} keeps every secret, the setup link and the pin.`);
  }
  await remadePasswords(stack, files, first.token);
  await lostSecrets(stack, first.token);
  stack.compose(['down', '--volumes', '--remove-orphans', '--timeout', '10']);
}

/**
 * Two database password files deleted, which docs/install-nas.md warns against: the next start's init refuses, naming
 * them, until INIT_REGENERATE names them in compose.yaml. PostgreSQL keeps the old passwords and refuses the app, until
 * the line the guide gives (Backups) sets each role's password to its file's value; the project stopped, the
 * INIT_REGENERATE line removed and started again, the gym is back as it was.
 */
async function remadePasswords(stack, files, token) {
  const guideLines = readFileSync(join(deploy, '..', 'docs', 'install-nas.md'), 'utf8').split('\n').map((line) => line.trim())
    .filter((line) => line.startsWith('for role in postgres app maintenance;'));
  assert.equal(guideLines.length, 1, 'the NAS guide gives one line that sets the role passwords');
  const remade = ['app_password', 'maintenance_password'];
  stack.compose(['stop', '--timeout', '10']);
  stack.compose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'rm', 'init', ...remade.map((file) => `${secretDirectory}/${file}`)]);
  const refusedSince = new Date(Date.now() - 1000).toISOString();
  assert.notEqual(stack.attempt(['up', '-d', 'postgres']).status, 0, 'the project does not start without the password files');
  const logged = stack.attempt(['logs', '--no-color', '--no-log-prefix', '--since', refusedSince, 'init']);
  const refusal = `${logged.stdout}${logged.stderr}`;
  for (const file of remade) assert.ok(refusal.includes(`--regenerate ${file.toUpperCase()}`), `the init names ${file}:\n${refusal}`);
  // The guide's line, in the init service's environment for this start.
  const compose = join(stack.folder, 'compose.yaml'), original = readFileSync(compose, 'utf8');
  const allowed = original.replace(/^ {6}SETUP_TOKEN_FILE: .*$/m,
    (line) => `${line}\n      INIT_REGENERATE: ${remade.map((file) => file.toUpperCase()).join(',')}`);
  assert.notEqual(allowed, original, 'compose.yaml gives the init its SETUP_TOKEN_FILE line');
  writeFileSync(compose, allowed);
  const since = new Date(Date.now() - 1000).toISOString();
  // PostgreSQL after the init, then the app alone: caddy waits for a healthy app, which this app can't become yet.
  stack.compose(['up', '-d', 'postgres']);
  stack.compose(['up', '-d', '--no-deps', 'app']);
  const changed = secretFiles(stack).trim().split('\n');
  const kept = files.trim().split('\n');
  for (const [index, line] of kept.entries()) {
    const file = line.split(' ')[0];
    assert.equal(changed[index].split(' ')[0], file);
    if (remade.includes(file)) assert.notEqual(changed[index], line, `the init made a new ${file}`);
    else assert.equal(changed[index], line, `the init kept ${file}`);
  }
  for (const deadline = Date.now() + 120_000; ;) {
    const log = stack.compose(['logs', '--no-color', '--since', since, 'postgres']);
    if (/password authentication failed for user "(app|maintenance)"/.test(log)) break;
    if (Date.now() > deadline) assert.fail(`PostgreSQL refused no role with a remade password file:\n${log}`);
    await pause(2000);
  }
  const output = stack.compose(['exec', '-T', 'postgres', 'sh', '-c', guideLines[0]]);
  assert.deepEqual(output.trim().split('\n'), ['postgres', 'app', 'maintenance'].map((role) => `${role}: password set from its file`));
  // The guide's next step: stop the project, remove the line and start it again.
  stack.compose(['stop', '--timeout', '10']);
  writeFileSync(compose, original);
  stack.compose(['up', '-d']);
  await waitHealthy(stack);
  await reachSetup(stack, token);
  console.log('PASS: with two database password files made again, the guide\'s line gives the roles their files\' passwords and the gym starts as it was.');
}

/**
 * Every secret file gone beside a database that is still there (moved out of the init's sight within the volume): the
 * next start's init refuses, naming the backup to restore, and makes none; with the files back, the gym starts as it was.
 */
async function lostSecrets(stack, token) {
  const inSecrets = (script) => stack.compose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'sh', 'init', '-c', `cd ${secretDirectory} && ${script}`]);
  const files = secretFiles(stack);
  stack.compose(['stop', '--timeout', '10']);
  inSecrets('mkdir .kept && mv * .kept/');
  const since = new Date(Date.now() - 1000).toISOString();
  assert.notEqual(stack.attempt(['up', '-d', 'postgres']).status, 0, 'the project does not start without its secret files');
  const logged = stack.attempt(['logs', '--no-color', '--no-log-prefix', '--since', since, 'init']);
  const refusal = `${logged.stdout}${logged.stderr}`;
  assert.match(refusal, /Every secret file is gone, though an earlier start made them/, refusal);
  assert.match(refusal, /restore the gym from a backup, with its backup private key/, refusal);
  assert.equal(inSecrets('ls').trim(), '', 'the refused init made no secret file');
  inSecrets('mv .kept/* . && rmdir .kept');
  stack.compose(['up', '-d']);
  await waitHealthy(stack);
  assert.equal(secretFiles(stack), files, 'the files put back are kept');
  await reachSetup(stack, token);
  console.log('PASS: with every secret file gone beside the database, the init refuses and makes none; with them back, the gym starts as it was.');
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
  const first = await start(stack, undefined, [80, 443]);
  assert.deepEqual(first.files, fileLines('generated'));
  await waitHealthy(stack);
  checkImages(stack);
  checkFiles(stack);
  await checkUpdater(stack);
  await reachSetup(stack, first.token);
  stack.compose(['down', '--volumes', '--remove-orphans', '--timeout', '10']);
}

await runTest(async () => {
  const assets = await buildAssets(process.argv.slice(2), 'Usage: node deploy/test/nas-install.mjs IMAGE UPDATER_IMAGE | --assets DIR');
  await installOneFile(join(assets, 'compose.yaml'));
  await installZip(join(assets, 'compose-files.zip'));
  console.log('PASS: the one-file Compose install starts on plain Docker with two values, prints the setup link once the hostname reaches it and reaches setup; the updater pins the app in .env and alone holds the Docker socket; a second up, a restart and down then up keep every secret and the pin; compose-files.zip starts the same way.');
});
