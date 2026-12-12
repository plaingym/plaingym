// SPDX-License-Identifier: AGPL-3.0-only
// The updater sidecar on the one-file Compose install (deploy/README.md, "The updater sidecar"), end to end on a plain
// Docker host. Releases v1.0.0 to v1.2.0 are built from IMAGE and UPDATER_IMAGE (relabelled; v1.0.2's health check
// always fails, and v1.1.1's updater image exits as it starts), published with release/publish.sh to a registry on this machine and signed with a throwaway key, and
// served by a GitHub stand-in (github-stand-in.mjs) that the updater and the app reach as github.com and
// api.github.com. The install is v1.0.0's compose.yaml asset in an empty folder with its two values filled in, the
// throwaway key as release-signing.pem, and a compose.override.yaml that only makes the stand-in's certificate trusted
// and the updater's schedule short. Then, after the gym's setup with backups to an S3 stand-in:
//
//   1. the nightly patch run (`plaingym-updater patch --now`) installs v1.0.1 and pins it in .env, with v1.0.1's updater
//      image, and once the run has ended the updater replaces itself with one on that image;
//   2. the next one tries v1.0.2, whose health check fails, rolls back to v1.0.1 and keeps both pins and the updater;
//   3. Update now, confirmed by the owner through the API, has the updater's schedule install the newer minor v1.1.0,
//      and the updater moves to v1.1.0's image;
//   4. Update now for v1.2.0, whose signed rollback floor is above v1.1.0, is refused and recorded, which ends the request;
//   5. requests the app never offered, written straight into its database as a compromised app could, for an unlisted
//      version and a nightly prerelease on the stable channel, are refused and recorded the same way; one for an older
//      version ends as updated in the app, which never names it to the updater;
//   6. the nightly patch v1.1.1 installs, but its updater image doesn't keep running: .env names v1.1.0's updater image
//      again and the updater runs on it;
//   7. an update by hand as install-nas.md gives it (stop the project, put v1.2.0's compose.yaml in place, delete the
//      pins, start it) runs v1.2.0 and its updater, and the updater pins v1.2.0, not the v1.1.1 container still there as
//      it starts, so a stop and start keeps it;
//   8. only the updater holds the Docker socket or the project folder, publishes no port and shares no network with the app.
//
//   node deploy/test/updater-sidecar.mjs IMAGE UPDATER_IMAGE
//
// Needs Docker 23 or later with Compose 2.23.1 or later, passwordless sudo (the updater writes the folder's files as root), Node.js,
// OpenSSL and ports 80 and 443 on E2E_LOOPBACK (127.0.0.1 by default). Removes its stacks, containers, volumes,
// registry, images and files.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const deploy = resolve(fileURLToPath(new URL('../', import.meta.url)));
const repository = resolve(deploy, '..');
const [image, updaterBase] = process.argv.slice(2);
if (!image || !updaterBase) throw new Error('Usage: node deploy/test/updater-sidecar.mjs IMAGE UPDATER_IMAGE');
const loopback = process.env.E2E_LOOPBACK ?? '127.0.0.1';
assert.match(loopback, /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/);
const id = randomUUID().slice(0, 8);
const project = `plaingym-sidecar-${id}`, hostname = 'gym.localhost';
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
const work = mkdtempSync(join(tmpdir(), 'plaingym-sidecar-'));
const folder = join(work, 'project'), github = join(work, 'github'), images = join(work, 'images'), keys = join(work, 'keys');
const options = { encoding: 'utf8', timeout: 600_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 };
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const step = (message) => console.log(`--- ${message}`);
const cleanups = [];

/** A command as this user; its output, or a thrown failure with both streams. */
function run(command, args, { input, check = true, cwd, env } = {}) {
  const result = spawnSync(command, args, { ...options, input, cwd, env });
  if (result.error) throw result.error;
  if (check && result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed (exit ${result.status}):\n${result.stdout}\n${result.stderr}`);
  return result;
}
// The temporary folder's path never reaches a command line: each command runs in the folder it reads or writes (cwd)
// and names its files relative to it.
const docker = (args, settings) => run('docker', args, settings).stdout;
/** As root, in the project folder: `sudo` and its arguments, which name the folder's files relative to it. */
const inFolder = (args, settings = {}) => run('sudo', ['-n', ...args], { ...settings, cwd: folder });
/** Compose as root, from the project folder as Container Manager runs it: its compose.yaml, override and .env. */
const compose = (args, settings = {}) => inFolder(['docker', 'compose', '--project-directory', '.', '-p', project, ...args], settings);
const container = (service) => compose(['ps', '-a', '-q', service]).stdout.trim();
const readEnv = () => inFolder(['cat', '.env']).stdout;
const pinned = () => /^APP_IMAGE=(.*)$/m.exec(readEnv())?.[1];
/** The version the app's container runs, from its image's label. */
const running = () => docker(['inspect', '-f', '{{index .Config.Labels "org.opencontainers.image.version"}}', container('app')]).trim();
/** The log of the updater's current container. */
const updaterLog = () => compose(['logs', '--no-color', '--no-log-prefix', 'updater']).stdout;
const updaterPinned = () =>/^UPDATER_IMAGE=(.*)$/m.exec(readEnv())?.[1];
/** The image the updater's container runs, as Compose named it, and whether it runs, never restarted. */
const updaterImage = () => docker(['inspect', '-f', '{{.Config.Image}}', container('updater')]).trim();
const updaterSteady = () => docker(['inspect', '-f', '{{.State.Running}} {{.RestartCount}}', container('updater')]).trim() === 'true 0';
/** The short-lived container that moves the updater to the image .env names, once an update's run has ended. */
const mover = `${project}-updater-replace`;
const moving = () => run('docker', ['container', 'inspect', mover], { check: false }).status === 0;
async function moved() {
  for (let attempt = 0; moving(); attempt += 1) {
    assert.ok(attempt < 120, `The updater's move did not end:\n${run('docker', ['logs', mover], { check: false }).stdout}`);
    await pause(2000);
  }
}
/** Waits for the updater's log to say how its move ended (OUTCOME), after the result of the run before the move (RUN). */
async function movedLog(outcome, run) {
  const before = `Before the updater's move: ${run}`;
  for (let attempt = 0; ; attempt += 1) {
    const log = updaterLog();
    const at = log.indexOf(before);
    if (at >= 0 && log.indexOf(outcome, at) > at) return;
    assert.ok(attempt < 60, `The moved updater did not log "${before}" and then "${outcome}":\n${log}`);
    await pause(2000);
  }
}

/** The two values an owner fills in, on their own lines at the top of the file. */
function fillIn(text) {
  let filled = text;
  for (const [key, anchor, value] of [['x-gym-hostname', 'gym_hostname', hostname], ['x-acme-email', 'acme_email', 'owner@example.org']]) {
    const line = new RegExp(`^${key}: &${anchor} ".*"$`, 'm');
    assert.ok(line.test(filled), `compose.yaml has its ${key} line`);
    filled = filled.replace(line, `${key}: &${anchor} "${value}"`);
  }
  return filled;
}

let ca;
/** A request to the gym through Caddy, verified with Caddy's own local root certificate. */
const api = (path, { method = 'GET', body, headers = {} } = {}) => new Promise((resolvePromise, reject) => {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const outgoing = request({ host: loopback, port: 443, servername: hostname, path, method, ca, timeout: 60_000,
    headers: { host: hostname, origin: `https://${hostname}`, accept: 'application/json', ...headers,
      ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }) } }, (response) => {
    const chunks = [];
    response.on('error', reject);
    response.on('data', (chunk) => chunks.push(chunk));
    response.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch { /* Not JSON. */ }
      resolvePromise({ status: response.statusCode, json, text, cookies: response.headers['set-cookie'] ?? [] });
    });
  });
  outgoing.on('error', reject);
  outgoing.on('timeout', () => outgoing.destroy(new Error(`Timed out: ${method} ${path}`)));
  outgoing.end(payload);
});
const ok = async (path, settings) => {
  const response = await api(path, settings);
  assert.ok(response.status >= 200 && response.status < 300, `${settings?.method ?? 'GET'} ${path} answered ${response.status}: ${response.text.slice(0, 300)}`);
  return response.json;
};
async function healthy(what) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await api('/healthz').catch((error) => ({ status: 0, text: String(error) }));
    if (response.status === 200) return;
    assert.ok(attempt < 90, `${what}: /healthz answered ${response.status} ${response.text.slice(0, 200)}`);
    await pause(2000);
  }
}

/** One run of the updater's own command in its container; a run that found the lock taken is tried again. */
async function updater(args) {
  for (let attempt = 0; ; attempt += 1) {
    const result = compose(['exec', '-T', 'updater', 'plaingym-updater', ...args], { check: false });
    const output = `${result.stdout}${result.stderr}`;
    console.log(output.trim().split('\n').map((line) => `    ${line}`).join('\n'));
    if (!output.includes('Another update is running') || attempt >= 30) return { status: result.status, output };
    await pause(5000);
  }
}

/** A release: the app's and the updater's images relabelled with its version, published and signed as a release is. */
function publish(version, { floor, failing = false, brokenUpdater = false, revision, key, publicKey, registry }) {
  const bare = version.slice(1);
  const derive = (base, tag, lines) => {
    // Docker's own builder, which sees the images this machine holds (a CI job's buildx builder may be another).
    docker(['build', '-q', '-t', tag, '-f', '-', 'empty'], { cwd: work, env: { ...process.env, BUILDX_BUILDER: 'default' },
      input: [`FROM ${base}`, ...lines, `LABEL org.opencontainers.image.version="${version}" org.opencontainers.image.revision="${revision}"`, ''].join('\n') });
    cleanups.push(() => run('docker', ['image', 'rm', '-f', tag], { check: false }));
    const name = `${tag.replace(/[^\w.-]/g, '_')}.tar`;
    docker(['save', '-o', name, tag], { cwd: images });
    return join(images, name);
  };
  // The app reports this version (APP_VERSION) and offers what is newer. v1.0.2 starts, but its health check fails.
  const app = derive(image, `plaingym-sidecar-${id}:app-${version}`, [`ENV APP_VERSION=${bare}`,
    ...(failing ? ['HEALTHCHECK --interval=2s --timeout=2s --start-period=2s --retries=1 CMD ["false"]'] : [])]);
  // A broken updater image exits at once, every time it starts.
  const sidecar = derive(updaterBase, `plaingym-sidecar-${id}:updater-${version}`, brokenUpdater ? ['ENTRYPOINT ["sh", "-c", "exit 3"]'] : []);
  // From deploy/, naming the script relative to it. The temporary folder's files reach it through its environment, so
  // their paths stay off the command line, which is the same text every time.
  run('sh', ['-c', 'exec sh release/publish.sh "$@" --archive "$ARCHIVE" --updater-archive "$UPDATER_ARCHIVE" --key "$KEY" --public-key "$PUBLIC_KEY" --out "$OUT"',
    'publish', '--registry', registry, '--name', 'plaingym-sidecar/app', '--insecure', '--version', version, '--revision', revision,
    '--migrations', '../packages/db/src/migrations', '--rollback-floor', floor, '--repository', 'plaingym/plaingym'],
  { cwd: deploy, env: { ...process.env, ARCHIVE: `${arch}=${app}`, UPDATER_ARCHIVE: `${arch}=${sidecar}`, KEY: key, PUBLIC_KEY: publicKey,
    OUT: join(github, 'download', version) } });
  rmSync(app, { force: true });
  rmSync(sidecar, { force: true });
}
/** The releases GitHub lists from now on; the stand-in reads the file on every request. */
function list(...tags) {
  writeFileSync(join(github, 'releases.json.next'), `${JSON.stringify(tags)}\n`);
  renameSync(join(github, 'releases.json.next'), join(github, 'releases.json'));
}

async function main() {
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim();
  for (const directory of [folder, github, images, keys, join(work, 'empty'), join(github, 'download')]) mkdirSync(directory, { recursive: true });
  // The updater wrote some of the folder's files as root: those go as root, from inside the temporary folder, then the
  // folder itself. The delete runs only where it finds the marker, so a sudo that starts in another directory (a
  // sudoers runcwd) deletes nothing.
  writeFileSync(join(work, '.updater-sidecar-test'), '');
  cleanups.push(() => {
    run('sudo', ['-n', 'sh', '-c', 'test -f .updater-sidecar-test && exec find . -mindepth 1 -delete'], { cwd: work, check: false });
    rmSync(work, { recursive: true, force: true });
  });

  step('Publish v1.0.0 to v1.2.0 to a registry on this machine, signed with a throwaway key');
  const port = 20000 + Math.floor(Math.random() * 12000), registry = `localhost:${port}`;
  cleanups.push(() => run('docker', ['rm', '-f', '-v', `${project}-registry`], { check: false }));
  docker(['run', '-d', '--name', `${project}-registry`, '--network', 'host', '-e', `REGISTRY_HTTP_ADDR=127.0.0.1:${port}`,
    'registry:3@sha256:b3419cf99f8ec65bbda73e8a950fd26861012689beaf7b6577ee938995aa7d3f']);
  for (let attempt = 0; !(await fetch(`http://127.0.0.1:${port}/v2/`).then((response) => response.ok, () => false)); attempt += 1) {
    assert.ok(attempt < 30, `The registry on port ${port} did not start.`);
    await pause(1000);
  }
  // Every image from this registry, also those Compose pulled by digest, which have no tag.
  cleanups.push(() => {
    const pulled = docker(['image', 'ls', '--no-trunc', '--format', '{{.ID}} {{.Repository}}']).split('\n')
      .filter((line) => line.split(' ')[1]?.startsWith(`${registry}/`)).map((line) => line.split(' ')[0]);
    if (pulled.length) run('docker', ['image', 'rm', '-f', ...new Set(pulled)], { check: false });
  });
  const key = join(keys, 'key.pem'), publicKey = join(keys, 'public.pem');
  run('openssl', ['genpkey', '-algorithm', 'ed25519', '-out', 'key.pem'], { cwd: keys });
  run('openssl', ['pkey', '-in', 'key.pem', '-pubout', '-out', 'public.pem'], { cwd: keys });
  const release = { revision, key, publicKey, registry };
  /** .env pins the app's image of VERSION from this registry, by digest. */
  const assertPinned = (version) => {
    const prefix = `${registry}/plaingym-sidecar/app:${version}@`, pin = pinned() ?? '';
    assert.ok(pin.startsWith(prefix) && /^sha256:[a-f0-9]{64}$/.test(pin.slice(prefix.length)), `.env pins ${version} by digest, not ${pin}`);
  };
  /** Once a move of the updater ended: it runs VERSION's updater image by digest, which .env pins, and keeps running. */
  const assertUpdaterOn = async (version) => {
    await moved();
    const prefix = `${registry}/plaingym-sidecar/updater:${version}@`, pin = updaterPinned() ?? '';
    assert.ok(pin.startsWith(prefix) && /^sha256:[a-f0-9]{64}$/.test(pin.slice(prefix.length)), `.env pins the updater of ${version} by digest, not ${pin}`);
    assert.equal(updaterImage(), pin, `the updater runs the image .env pins for ${version}`);
    assert.ok(updaterSteady(), 'the updater runs, never restarted');
  };
  publish('v1.0.0', { ...release, floor: 'v1.0.0' });
  publish('v1.0.1', { ...release, floor: 'v1.0.0' });
  publish('v1.0.2', { ...release, floor: 'v1.0.0', failing: true });
  publish('v1.1.0', { ...release, floor: 'v1.0.0' });
  // A patch whose updater image can't keep running: the app moves to it, the updater stays where it was.
  publish('v1.1.1', { ...release, floor: 'v1.0.0', brokenUpdater: true });
  // A minor whose rollback floor is above v1.1.0: going back from it would need a restore.
  publish('v1.2.0', { ...release, floor: 'v1.1.5' });
  list('v1.0.0');

  step('The GitHub stand-in, with a certificate from a throwaway authority');
  const tls = join(work, 'tls');
  mkdirSync(tls);
  const openssl = (args) => run('openssl', args, { cwd: tls });
  openssl(['req', '-x509', '-new', '-nodes', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-keyout', 'ca.key', '-out', 'ca.pem',
    '-days', '2', '-subj', '/CN=Updater sidecar test authority']);
  openssl(['req', '-new', '-nodes', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-keyout', 'tls.key', '-out', 'tls.csr', '-subj', '/CN=github.com']);
  writeFileSync(join(tls, 'extensions.cnf'), 'subjectAltName=DNS:github.com,DNS:api.github.com\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n');
  openssl(['x509', '-req', '-in', 'tls.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'tls.pem', '-days', '2', '-extfile', 'extensions.cnf']);
  for (const file of ['tls.key', 'tls.pem']) writeFileSync(join(github, file), readFileSync(join(tls, file)));

  step("Install v1.0.0's compose.yaml asset in an empty folder, with the release key and the stand-in's authority");
  writeFileSync(join(folder, 'compose.yaml'), fillIn(readFileSync(join(github, 'download/v1.0.0/nas/compose.yaml'), 'utf8')));
  writeFileSync(join(folder, 'release-signing.pem'), readFileSync(publicKey));
  writeFileSync(join(folder, 'test-ca.pem'), readFileSync(join(tls, 'ca.pem')));
  // Only trust for the stand-in and a short schedule: a request is picked up within 15 seconds, and the hourly patch run
  // waits for this test's own runs.
  writeFileSync(join(folder, 'compose.override.yaml'), [
    'services:',
    '  app:',
    '    environment:',
    '      NODE_EXTRA_CA_CERTS: /etc/plaingym-test-ca.pem',
    '    volumes:',
    '      - ./test-ca.pem:/etc/plaingym-test-ca.pem:ro',
    '  updater:',
    '    environment:',
    '      CURL_CA_BUNDLE: /install/test-ca.pem',
    '      UPDATE_SETTLE_SECONDS: "5"',
    '      UPDATER_REQUEST_SECONDS: "15"',
    '      UPDATER_PATCH_SECONDS: "86400"',
    ''].join('\n'));
  writeFileSync(join(folder, '.env'), `HTTP_PORT=${loopback}:80\nHTTPS_PORT=${loopback}:443\n`, { mode: 0o600 });
  cleanups.push(() => compose(['down', '--volumes', '--remove-orphans', '--timeout', '30'], { check: false }));
  // Before the project goes: a move of the updater still under way would start it again.
  cleanups.push(() => run('docker', ['rm', '-f', mover], { check: false }));
  compose(['up', '-d']);
  for (let attempt = 0; pinned() === undefined; attempt += 1) {
    assert.ok(attempt < 60, `The updater pinned no app image in .env:\n${compose(['logs', '--no-color', 'updater'], { check: false }).stdout}`);
    await pause(2000);
  }
  assert.equal(pinned(), docker(['inspect', '-f', '{{.Config.Image}}', container('app')]).trim(), '.env pins the image the app runs');
  assertPinned('v1.0.0');
  // The updater runs the image compose.yaml names, which .env doesn't name yet.
  assert.equal(updaterPinned(), undefined);
  assert.ok(updaterImage().startsWith(`${registry}/plaingym-sidecar/updater:v1.0.0@sha256:`), `the updater runs ${updaterImage()}`);
  // The updater put update.sh's files in the folder, and kept the release key it found there.
  assert.equal(inFolder(['cat', 'release-signing.pem']).stdout, readFileSync(publicKey, 'utf8'));
  inFolder(['test', '-f', 'update.sh', '-a', '-f', 'lib.sh']);

  cleanups.push(() => run('docker', ['rm', '-f', `${project}-github`], { check: false }));
  // Bind mounts named relative to the temporary folder (Docker 23 or later), with a copy of the stand-in beside them.
  copyFileSync(join(deploy, 'test/github-stand-in.mjs'), join(work, 'stand-in.mjs'));
  docker(['run', '-d', '--name', `${project}-github`, '--user', '0', '--memory', '256m', '-v', './github:/srv:ro',
    '-v', './stand-in.mjs:/stand-in.mjs:ro', '--entrypoint', 'node', image, '/stand-in.mjs', '/srv'], { cwd: work });
  for (const network of ['updater', 'web']) {
    docker(['network', 'connect', '--alias', 'github.com', '--alias', 'api.github.com', `${project}_${network}`, `${project}-github`]);
  }

  step('Set up the gym, with backups to an S3 stand-in');
  for (let attempt = 0; ; attempt += 1) {
    const certificate = compose(['exec', '-T', 'caddy', 'cat', '/data/caddy/pki/authorities/local/root.crt'], { check: false });
    if (certificate.status === 0 && certificate.stdout.includes('BEGIN CERTIFICATE')) { ca = certificate.stdout; break; }
    assert.ok(attempt < 60, 'Caddy made no local certificate authority.');
    await pause(2000);
  }
  await healthy('v1.0.0 installed');
  const s3Access = randomBytes(12).toString('hex'), s3Secret = randomBytes(24).toString('hex');
  writeFileSync(join(work, 's3.env'), `ROOT_ACCESS_KEY=${s3Access}\nROOT_SECRET_KEY=${s3Secret}\n`, { mode: 0o600 });
  cleanups.push(() => run('docker', ['rm', '-f', '-v', `${project}-s3`], { check: false }));
  docker(['run', '-d', '--name', `${project}-s3`, '--network', `${project}_database`, '--network-alias', 's3', '--memory', '256m',
    '--env-file', 's3.env', '--entrypoint', 'sh', 'versity/versitygw:v1.0.20@sha256:c2f9b9289d237b85736214dfbef376b7d092b8540e1456d547aaa35dd03ad0b3',
    '-c', 'mkdir -p /data/plaingym && exec versitygw --port :7070 --region auto posix /data'], { cwd: work });
  // From the app, as an owner whose router lacks NAT loopback gets it (docs/install-nas.md): the setup-link service
  // checks the address through public DNS, which this machine stands in for only in nas-install.mjs.
  const link = compose(['exec', '-T', 'app', 'gym-app', 'setup-link']).stdout.trim();
  const linkPrefix = `https://${hostname}/setup#token=`;
  const setupToken = link.startsWith(linkPrefix) ? link.slice(linkPrefix.length) : '';
  assert.match(setupToken, /^[0-9a-f]{64}$/, 'the app gave the setup link');
  const email = 'owner@example.invalid', password = randomBytes(16).toString('hex');
  await ok('/api/setup/start', { method: 'POST', body: { choice: 'fresh' }, headers: { 'x-setup-token': setupToken } });
  await ok('/api/setup/owner', { method: 'POST', body: { name: 'Sidecar Owner', email, password }, headers: { 'x-setup-token': setupToken } });
  const signIn = await api('/api/auth/sign-in/email', { method: 'POST', body: { email, password } });
  assert.equal(signIn.status, 200, `Sign-in answered ${signIn.status}`);
  const owner = { cookie: signIn.cookies.map((value) => value.split(';')[0]).join('; ') };
  const setupRevision = async () => (await ok('/api/setup', { headers: owner })).data.revision;
  const put = async (path, body, method = 'PUT') => ok(path, { method, headers: owner, body: { ...body, revision: await setupRevision() } });
  await put('/api/setup/gym', { name: 'Sidecar academy', timezone: 'UTC', currency: 'USD', address: {}, branding: { logoKey: null, primaryColor: null } });
  await put('/api/setup/packs', { packs: [{ packId: 'bjj', version: 1 }] }, 'POST');
  await put('/api/setup/website', { websiteEnabled: false, existingSiteUrl: null });
  await put('/api/setup/smtp', { choice: 'skip' });
  await put('/api/setup/stripe', { choice: 'skip' });
  const backupKey = (await put('/api/setup/backups', { destination: { endpoint: 'http://s3:7070', region: 'auto', bucket: 'plaingym',
    accessKeyId: s3Access, secretAccessKey: s3Secret } }, 'POST')).data;
  await put('/api/setup/backups/confirm', { privateKey: backupKey.privateKey }, 'POST');
  await put('/api/setup/finish', { choice: 'fresh' }, 'POST');
  const updates = async () => (await ok('/api/health/auto-update', { headers: owner })).data;
  const settings = await updates();
  assert.equal(settings.updater, 'sidecar', 'the app offers Update now');
  assert.equal(settings.enabled, true, 'automatic patch updates are on');

  step('1. The nightly patch run installs v1.0.1');
  list('v1.0.0', 'v1.0.1');
  const patched = await updater(['patch', '--now']);
  assert.equal(patched.status, 0, 'the patch run succeeded');
  assert.match(patched.output, /Automatic patch update: updated from v1\.0\.0 to v1\.0\.1\./);
  await healthy('on v1.0.1');
  assert.equal(running(), 'v1.0.1');
  assertPinned('v1.0.1');
  const patchPin = pinned();
  // The same rename pinned v1.0.1's updater image, and once the run had ended the updater moved to it.
  assert.match(patched.output, /Once this run ends, the updater moves to /);
  await assertUpdaterOn('v1.0.1');
  // update.sh wrote .env as root; the updater gave it back to the folder's owner, who runs Compose there.
  const envFile = statSync(join(folder, '.env'));
  assert.deepEqual([envFile.uid, envFile.mode & 0o777], [process.getuid(), 0o600], '.env is the folder owner\'s again, mode 600');
  // The moved updater's first run says so in its log, after the result of the run before the move, whose log went with
  // the container the move replaced.
  await movedLog('The updater moved to ', 'Automatic patch update: updated from v1.0.0 to v1.0.1.');

  step('2. A patch whose health check fails rolls back, and the updater stays as it is');
  // v1.1.0 is listed too: a nightly run takes only patches of the running minor; the owner's Update now takes it below.
  list('v1.0.0', 'v1.0.1', 'v1.0.2', 'v1.1.0');
  const updaterBefore = { container: container('updater'), pin: updaterPinned() };
  const failed = await updater(['patch', '--now']);
  assert.match(failed.output, /Automatic patch update: rolled_back, [a-z_]+ \(running v1\.0\.1, newest v1\.0\.2\)\./);
  assert.ok(!moving(), 'a rolled-back update starts no move of the updater');
  await healthy('rolled back to v1.0.1');
  assert.equal(running(), 'v1.0.1');
  assert.equal(pinned(), patchPin, 'the pin stays on v1.0.1');
  assert.deepEqual({ container: container('updater'), pin: updaterPinned() }, updaterBefore, 'the updater and its pin stay on v1.0.1');

  /** Update now as the owner gives it: the version the page offers, confirmed. */
  const offered = async (version) => {
    // The app reads GitHub's latest release once a day per process, starting with its first look: a restart reads it again.
    docker(['restart', '-t', '30', container('app')]);
    await healthy(`offering ${version}`);
    for (let attempt = 0; ; attempt += 1) {
      const current = await updates();
      if (current.offer?.version === version) return current;
      assert.ok(attempt < 30, `The app offers ${JSON.stringify(current.offer)}, not ${version}.`);
      await pause(2000);
    }
  };
  /** Waits for the updater's schedule to finish the request for VERSION; the app's record of how it ended. */
  const finished = async (version) => {
    for (let attempt = 0; ; attempt += 1) {
      const current = await api('/api/health/auto-update', { headers: owner }).catch(() => null);
      const data = current?.status === 200 ? current.json.data : null;
      if (data && data.request === null && data.lastRequest?.version === version) return data.lastRequest;
      assert.ok(attempt < 150, `The updater did not finish the request for ${version}:\n${compose(['logs', '--no-color', '--tail', '80', 'updater'], { check: false }).stdout}`);
      await pause(3000);
    }
  };
  step('3. Update now installs the newer minor v1.1.0 the owner confirmed');
  const before = await offered('1.1.0');
  await ok('/api/health/auto-update/request', { method: 'POST', headers: owner, body: { version: '1.1.0', revision: before.requestRevision, confirmed: true } });
  const minor = await finished('1.1.0');
  assert.equal(minor.result, 'updated');
  await healthy('on v1.1.0');
  assert.equal(running(), 'v1.1.0');
  assertPinned('v1.1.0');
  // The run that installed it ran in the updater it then replaced, whose log went with it: the moved updater's log names
  // the run's result.
  await assertUpdaterOn('v1.1.0');
  await movedLog('The updater moved to ', 'Update now: updated from v1.0.1 to v1.1.0.');

  step('4. Update now refuses v1.2.0, whose rollback floor is above the running version, and records it');
  list('v1.0.0', 'v1.0.1', 'v1.0.2', 'v1.1.0', 'v1.2.0');
  const floor = await offered('1.2.0');
  await ok('/api/health/auto-update/request', { method: 'POST', headers: owner, body: { version: '1.2.0', revision: floor.requestRevision, confirmed: true } });
  assert.equal((await finished('1.2.0')).result, 'failed');
  assert.match(updaterLog(), /Update now: skipped, rollback_floor_above \(running v1\.1\.0, newest v1\.2\.0\)\./);
  assert.equal(running(), 'v1.1.0');

  step('5. Requests the app never offered are refused and recorded: an unlisted version and one off the channel; an older one just ends');
  // As a compromised app could: straight into the gym's settings, past the app's own check of the offer.
  const plant = (version) => {
    const sql = "UPDATE gyms SET settings = jsonb_set(settings, '{automaticUpdateRequest}', jsonb_build_object("
      + "'revision', COALESCE((settings->'automaticUpdateRequest'->>'revision')::int, 1) + 1, "
      + `'pending', jsonb_build_object('version', '${version}', 'requestedAt', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), `
      + "'requestedBy', settings->'automaticUpdateRequest'->'last'->>'requestedBy'), "
      + "'last', settings->'automaticUpdateRequest'->'last'))";
    assert.equal(compose(['exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'plaingym', '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql]).stdout.trim(), 'UPDATE 1');
  };
  // A nightly prerelease sorts above the running release, so the app names it; this install follows stable releases.
  for (const [version, reason] of [['1.3.0', 'manifest_unavailable'], ['1.2.0-nightly.1', 'not_offered']]) {
    plant(version);
    assert.equal((await finished(version)).result, 'failed', version);
    const refusal = `Update now: skipped, ${reason} (running v1.1.0, newest v${version}).`;
    assert.ok(updaterLog().includes(refusal), `the updater logged "${refusal}"`);
    assert.equal(running(), 'v1.1.0', `still v1.1.0 after the request for ${version}`);
  }
  // A version the server already passed: the app ends the request as updated and never names it to the updater.
  plant('1.0.1');
  assert.equal((await finished('1.0.1')).result, 'updated');
  assert.ok(!updaterLog().includes('the app asks for v1.0.1'), 'the updater was never asked for v1.0.1');
  assert.equal(running(), 'v1.1.0', 'still v1.1.0 after the request for 1.0.1');

  step('6. A patch whose updater image does not keep running: the app takes v1.1.1, the updater stays on v1.1.0');
  list('v1.0.0', 'v1.0.1', 'v1.0.2', 'v1.1.0', 'v1.1.1', 'v1.2.0');
  const keptPin = updaterPinned();
  const broken = await updater(['patch', '--now']);
  assert.equal(broken.status, 0, 'the patch run succeeded');
  assert.match(broken.output, /Automatic patch update: updated from v1\.1\.0 to v1\.1\.1\./);
  assert.match(broken.output, /Once this run ends, the updater moves to /);
  await healthy('on v1.1.1');
  assert.equal(running(), 'v1.1.1');
  assertPinned('v1.1.1');
  await moved();
  assert.equal(updaterPinned(), keptPin, '.env names v1.1.0\'s updater image again');
  assert.equal(updaterImage(), keptPin, 'the updater runs v1.1.0\'s image again');
  assert.ok(updaterSteady(), 'the updater runs, never restarted');
  await movedLog('did not keep running, so the updater stays on ', 'Automatic patch update: updated from v1.1.0 to v1.1.1.');

  step('7. An update by hand to v1.2.0: the updater pins the release the new compose.yaml names, and runs its updater');
  // install-nas.md, "Update by hand": stop the project, replace compose.yaml, delete the APP_IMAGE and UPDATER_IMAGE lines
  // and start it. The updater starts at once, while the new app waits for PostgreSQL and the init, so v1.1.1's container
  // may be the project's only app container then.
  compose(['stop', '--timeout', '60']);
  writeFileSync(join(folder, 'compose.yaml'), fillIn(readFileSync(join(github, 'download/v1.2.0/nas/compose.yaml'), 'utf8')));
  inFolder(['sed', '-i', '-e', '/^APP_IMAGE=/d', '-e', '/^UPDATER_IMAGE=/d', '.env']);
  assert.equal(pinned(), undefined);
  assert.equal(updaterPinned(), undefined);
  compose(['up', '-d']);
  for (let attempt = 0; pinned() === undefined; attempt += 1) {
    assert.ok(attempt < 60, `The updater pinned no app image in .env:\n${compose(['logs', '--no-color', '--tail', '40', 'updater'], { check: false }).stdout}`);
    await pause(2000);
  }
  assertPinned('v1.2.0');
  await healthy('on v1.2.0 after the update by hand');
  assert.equal(running(), 'v1.2.0');
  assert.ok(updaterImage().startsWith(`${registry}/plaingym-sidecar/updater:v1.2.0@sha256:`), `the updater runs ${updaterImage()}`);
  // The next start of the project reads the pin.
  compose(['stop', '--timeout', '60']);
  compose(['up', '-d']);
  await healthy('on v1.2.0 after a stop and start');
  assert.equal(running(), 'v1.2.0');
  assertPinned('v1.2.0');

  step('8. Only the updater holds the Docker socket and the project folder, with no port and no network shared with the app');
  const services = compose(['config', '--services']).stdout.trim().split('\n');
  assert.ok(services.includes('updater') && services.includes('app'));
  // Every container of the project, the one-shots' too; a service its route leaves off (the tunnel) has none.
  for (const service of services.filter((name) => container(name))) {
    const mounts = JSON.parse(docker(['inspect', '-f', '{{json .Mounts}}', container(service)]));
    const socket = mounts.some((mount) => mount.Destination === '/var/run/docker.sock' || /docker\.sock$/.test(mount.Source ?? ''));
    assert.equal(socket, service === 'updater', `${service} ${service === 'updater' ? 'holds' : 'has no'} the Docker socket`);
    assert.equal(mounts.some((mount) => mount.Destination === '/install'), service === 'updater', `${service} and the project folder`);
  }
  const networks = (service) => Object.keys(JSON.parse(docker(['inspect', '-f', '{{json .NetworkSettings.Networks}}', container(service)])));
  assert.deepEqual(networks('updater'), [`${project}_updater`]);
  assert.ok(!networks('app').includes(`${project}_updater`), 'the app is not on the updater network');
  assert.match(docker(['inspect', '-f', '{{json .NetworkSettings.Ports}}', container('updater')]).trim(), /^(null|\{\})$/);
  // It gets none of the bootstrap secrets: no secrets volume, and no secret among its settings.
  const environment = JSON.parse(docker(['inspect', '-f', '{{json .Config.Env}}', container('updater')]));
  assert.deepEqual(environment.filter((entry) => /^[A-Z_]*(PASSWORD|SECRET|KEY|TOKEN)[A-Z_]*=/.test(entry)), []);
  console.log('PASS: the updater sidecar installed a nightly patch and moved to its updater image, rolled back a patch that failed '
    + 'its health check and stayed as it was, installed the newer minor an owner confirmed with Update now and moved with it, '
    + 'refused and recorded requests for a version above its rollback floor, an unlisted one and an older one, kept its image '
    + 'when a patch\'s updater image did not keep running, pinned the release of an update by hand, and alone holds the Docker socket.');
}

try {
  await main();
} catch (error) {
  // Before main made the project folder, compose can't start there: keep the first error.
  for (const service of existsSync(folder) ? ['updater', 'app'] : []) {
    const logs = compose(['logs', '--no-color', '--tail', '120', service], { check: false });
    if (logs.stdout?.trim()) console.error(`--- ${service}:\n${logs.stdout.replace(/#token=[0-9a-f]+/g, '#token=…')}`);
  }
  const move = spawnSync('docker', ['logs', '--tail', '60', mover], options);
  if (`${move.stdout ?? ''}${move.stderr ?? ''}`.trim() && move.status === 0) console.error(`--- the updater's move:\n${move.stdout}${move.stderr}`);
  const stand = spawnSync('docker', ['logs', '--tail', '60', `${project}-github`], options);
  if (stand.stdout?.trim()) console.error(`--- the GitHub stand-in:\n${stand.stdout}`);
  throw error;
} finally {
  for (const cleanup of cleanups.reverse()) {
    try { cleanup(); } catch (error) { console.warn(`::warning::Cleanup incomplete: ${error instanceof Error ? error.message : error}`); }
  }
}
