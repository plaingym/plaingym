// SPDX-License-Identifier: AGPL-3.0-only
// The updater sidecar on the one-file Compose install (deploy/README.md, "The updater sidecar"), end to end on a plain
// Docker host. Releases v1.0.0 to v1.2.4 are built from IMAGE and UPDATER_IMAGE (relabelled; v1.0.2's health check
// always fails, v1.1.1's updater image exits as it starts, and v1.2.1's manifest names another Caddy), published with
// release/publish.sh to a registry on this machine and signed with a throwaway key, which the updater images hold in place
// of the release key, and served by a GitHub stand-in (github-stand-in.mjs) that the updater and the app reach as
// github.com and api.github.com. v1.0.0's updater is an earlier release's, which put its scripts and key in the project
// folder and ran them there. The install is v1.0.0's compose.yaml asset in an empty folder with its two values filled in,
// the updater's schedule short in .env, and a few lines added to compose.yaml that make the stand-in's certificate trusted
// and the settle wait short. It has no Compose file of its own, which would keep its PostgreSQL and Caddy images.
// Then, after the gym's setup with backups to an S3 stand-in:
//
//   1. the nightly patch run (`plaingym-updater patch --now`) installs v1.0.1 and pins it in .env, with v1.0.1's updater
//      image, and once the run has ended the updater replaces itself with one on that image, which runs its own scripts
//      and trusts its own key. The folder's update.sh, lib.sh and key are then replaced with others, which have no effect
//      on any later step, and a folder that others can write in gets a warning in the log and on Health;
//   2. the next one tries v1.0.2, whose health check fails, rolls back to v1.0.1 and keeps both pins and the updater;
//   3. a request for v1.1.0 from 25 hours ago isn't installed, and Health says it lapsed; Update now, confirmed by the
//      owner through the API, has the updater's schedule install that newer minor, and the updater moves to its image;
//   4. Update now for v1.2.0, whose signed rollback floor is above v1.1.0, is refused and recorded, which ends the request;
//   5. requests the app never offered, written straight into its database as a compromised app could, for an unlisted
//      version and a nightly prerelease on the stable channel, are refused and recorded the same way; one for an older
//      version ends as updated in the app, which never names it to the updater;
//   6. the nightly patch v1.1.1 installs, but its updater image doesn't keep running: .env names v1.1.0's updater image
//      again and the updater runs on it;
//   7. an update by hand as install-nas.md gives it (stop the project, put v1.2.0's compose.yaml in place, delete the
//      pins, start it) runs v1.2.0 and its updater, and the updater pins v1.2.0, not the v1.1.1 container still there as
//      it starts, so a stop and start keeps it;
//   8. the nightly patch v1.2.1, whose manifest names another Caddy, moves Caddy with the app and names
//      infrastructure-images.yaml in .env's COMPOSE_FILE, which a stop and start of the project keeps;
//   9. only the updater holds the Docker socket or the project folder, publishes no port and shares no network with the app;
//  10. the patch v1.2.2, whose manifest names an older cloudflared, moves .env's TUNNEL_IMAGE and starts no tunnel on this
//      route, which leaves the tunnel off;
//  11. on the tunnel route (a Caddy copied into the tunnel's service in place of cloudflared, which needs a token Cloudflare
//      checks), the patch v1.2.3, whose manifest names the pinned cloudflared again, recreates the running tunnel on it,
//      which a stop and start keeps;
//  12. the patch v1.2.4, whose manifest names the older cloudflared, fails because the tunnel now exits as it starts, on
//      that image and on the previous one the rollback starts: the app runs v1.2.3 again all the same;
//  13. the same patch tried again finds the tunnel in that restart loop, installs, and recreates the tunnel on its image.
//
// The updater's move replaces its container, which can end a `compose exec` in it before the run's command returns, and
// starts only once a run has ended: the steps assert on a run's output and the install's state, never the exec status,
// and wait for a move to have happened, not only for none to be running.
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
const envValue = (key) => readEnv().split('\n').find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1);
const pinned = () => envValue('APP_IMAGE');
/** The version the app's container runs, from its image's label. */
const running = () => docker(['inspect', '-f', '{{index .Config.Labels "org.opencontainers.image.version"}}', container('app')]).trim();
/** The log of the updater's current container. */
const updaterLog = () => compose(['logs', '--no-color', '--no-log-prefix', 'updater']).stdout;
const updaterPinned = () => envValue('UPDATER_IMAGE');
/** The image a service's container runs, as Compose named it. */
const imageOf = (service) => docker(['inspect', '-f', '{{.Config.Image}}', container(service)]).trim();
/** The short-lived container that moves the updater to the image .env names, once an update's run has ended. */
const mover = `${project}-updater-replace`;
const moving = () => run('docker', ['container', 'inspect', mover], { check: false }).status === 0;
/**
 * Waits for the updater's log to say how its move ended (OUTCOME) and what the run before the move gave (RUN). The updater
 * writes the second to its standard output and a kept image's outcome to its standard error, which the container's log
 * doesn't keep in order, so either may come first.
 */
async function movedLog(outcome, run) {
  const before = `Before the updater's move: ${run}`;
  for (let attempt = 0; ; attempt += 1) {
    const log = updaterLog();
    if (log.includes(before) && log.includes(outcome)) return;
    assert.ok(attempt < 60, `The moved updater did not log "${before}" and "${outcome}":\n${log}`);
    await pause(2000);
  }
}
/** An older Caddy compose.yaml once pinned, which v1.2.1's manifest names: the test needs one that isn't the current pin. */
const otherCaddy = 'caddy:2.11.7-alpine@sha256:3095ad245c353e3bdb27a38f22a095c1cfa9e295ab21c0214c3e72b0e2960525';
/** An older cloudflared release than the one compose.yaml pins, which v1.2.2's and v1.2.4's manifests name for the tunnel. */
const olderTunnel = 'cloudflare/cloudflared:2026.9.3@sha256:072c067d25ccbe61d46e18f0d0723255f2bb5304f7317caa95b27031520ff92c';
const tunnelLine = /^ {4}image: (cloudflare\/cloudflared:\S+@sha256:[a-f0-9]{64})$/m;

/**
 * compose.yaml on the tunnel route, with a Caddy in the tunnel container's place on whichever cloudflared image the
 * install names, as the HTTPS routes' test does: the image is cloudflared's, which has no shell, so the Caddy binary
 * (STAND_IN, a folder beside compose.yaml) comes in as a file, and a token is no use without Cloudflare to check it.
 */
function onTunnelRoute(text) {
  const lines = text.split('\n');
  const routes = lines.filter((line) => /^#?x-https: /.test(line));
  assert.equal(routes.filter((line) => line.includes('&https_route tunnel,')).length, 1, 'compose.yaml has one x-https line for the tunnel');
  const routed = lines.map((line) => (/^#?x-https: /.test(line) ? `${line.includes('&https_route tunnel,') ? '' : '#'}${line.replace(/^#/, '')}` : line)).join('\n');
  const command = '    command: [tunnel, run]\n';
  const token = '      TUNNEL_TOKEN: *tunnel_token\n';
  assert.equal(routed.split(command).length, 2, 'compose.yaml has one tunnel command');
  assert.equal(routed.split(token).length, 2, 'compose.yaml has one tunnel token line');
  return routed.replace(command, () => [
    '    entrypoint: [/stand-in/caddy]',
    '    command: [run, --config, /stand-in/Caddyfile, --adapter, caddyfile]',
    '    volumes:',
    '      - ./tunnel-stand-in:/stand-in:ro',
    '    tmpfs:',
    '      - /tmp:mode=1777',
    ''].join('\n')).replace(token, () => `${token}      HOME: /tmp\n`);
}

/**
 * A commit whose updater still ran update.sh, lib.sh and the signing key from the project folder, where it put them: an
 * install from before the updater ran its image's own has such an updater.
 */
const earlierCommit = '3fa3b23d8365b182befc01f0795dc145e6c32a28';
/** The Health page's warning about the project folder, as the app says it. */
const { 'tile.folderWritable': folderWarning } = JSON.parse(readFileSync(join(repository, 'locales/en/health/auto-update.json'), 'utf8'));

/**
 * The two values an owner fills in, on their own lines at the top of the file, and this test's own lines: trust for the
 * stand-in's authority in the app and the updater, and a short wait for a start to settle.
 */
function fillIn(text) {
  let filled = text;
  for (const [key, anchor, value] of [['x-gym-hostname', 'gym_hostname', hostname], ['x-acme-email', 'acme_email', 'owner@example.org']]) {
    const line = new RegExp(`^${key}: &${anchor} ".*"$`, 'm');
    assert.ok(line.test(filled), `compose.yaml has its ${key} line`);
    filled = filled.replace(line, `${key}: &${anchor} "${value}"`);
  }
  for (const [after, added] of [
    ['      NODE_ENV: production', ['      NODE_EXTRA_CA_CERTS: /etc/plaingym-test-ca.pem']],
    ['      - appdata:/var/lib/plaingym', ['      - ./test-ca.pem:/etc/plaingym-test-ca.pem:ro']],
    ['      UPDATER_PATCH_SECONDS: ${UPDATER_PATCH_SECONDS:-3600}', ['      CURL_CA_BUNDLE: /install/test-ca.pem', '      UPDATE_SETTLE_SECONDS: "5"']],
  ]) {
    const line = `\n${after}\n`;
    assert.equal(filled.split(line).length, 2, `compose.yaml has one line ${after.trim()}`);
    filled = filled.replace(line, () => `${line}${added.join('\n')}\n`);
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
    // Not the exit status: the updater's move, which the run's end starts, can end this exec with its container.
    if (!output.includes('Another update is running') || attempt >= 30) return output;
    await pause(5000);
  }
}

/**
 * A release: the app's and the updater's images relabelled with its version, published and signed as a release is. With
 * `caddy` or `tunnel`, its manifest names that image instead of the commit's compose.yaml's; with `earlierUpdater`, its
 * updater is the one of `earlierCommit`.
 */
function publish(version, { floor, failing = false, brokenUpdater = false, earlierUpdater = false, caddy, tunnel, revision, key, publicKey, registry }) {
  const bare = version.slice(1);
  const derive = (base, tag, lines, context = 'empty') => {
    // Docker's own builder, which sees the images this machine holds (a CI job's buildx builder may be another).
    docker(['build', '-q', '-t', tag, '-f', '-', context], { cwd: work, env: { ...process.env, BUILDX_BUILDER: 'default' },
      input: [`FROM ${base}`, ...lines, `LABEL org.opencontainers.image.version="${version}" org.opencontainers.image.revision="${revision}"`, ''].join('\n') });
    cleanups.push(() => run('docker', ['image', 'rm', '-f', tag], { check: false }));
    const name = `${tag.replace(/[^\w.-]/g, '_')}.tar`;
    docker(['save', '-o', name, tag], { cwd: images });
    return join(images, name);
  };
  // The app reports this version (APP_VERSION) and offers what is newer. v1.0.2 starts, but its health check fails.
  const app = derive(image, `plaingym-sidecar-${id}:app-${version}`, [`ENV APP_VERSION=${bare}`,
    ...(failing ? ['HEALTHCHECK --interval=2s --timeout=2s --start-period=2s --retries=1 CMD ["false"]'] : [])]);
  // The updater's image holds the key it trusts: here the throwaway one. A broken one exits at once, every time it starts.
  const sidecar = derive(updaterBase, `plaingym-sidecar-${id}:updater-${version}`, ['COPY release-signing.pem /usr/share/plaingym-updater/',
    ...(earlierUpdater ? ['COPY update.sh lib.sh /usr/share/plaingym-updater/', 'COPY updater.sh /usr/local/bin/plaingym-updater',
      'COPY systemctl /usr/local/bin/systemctl', 'RUN chmod 0755 /usr/local/bin/plaingym-updater /usr/local/bin/systemctl',
      'ENV SYSTEMD_UNIT_DIR=/run/plaingym-updater/systemd'] : []),
    ...(brokenUpdater ? ['ENTRYPOINT ["sh", "-c", "exit 3"]'] : [])], earlierUpdater ? 'earlier-updater' : 'updater');
  // From deploy/, naming the script relative to it. The temporary folder's files reach it through its environment, so
  // their paths stay off the command line, which is the same text every time.
  run('sh', ['-c', 'exec sh release/publish.sh "$@" --archive "$ARCHIVE" --updater-archive "$UPDATER_ARCHIVE" --key "$KEY" --public-key "$PUBLIC_KEY" --out "$OUT"',
    'publish', '--registry', registry, '--name', 'plaingym-sidecar/app', '--insecure', '--version', version, '--revision', revision,
    '--migrations', '../packages/db/src/migrations', '--rollback-floor', floor, '--repository', 'plaingym/plaingym'],
  { cwd: deploy, env: { ...process.env, ARCHIVE: `${arch}=${app}`, UPDATER_ARCHIVE: `${arch}=${sidecar}`, KEY: key, PUBLIC_KEY: publicKey,
    OUT: join(github, 'download', version) } });
  rmSync(app, { force: true });
  rmSync(sidecar, { force: true });
  if (caddy || tunnel) {
    const assets = join(github, 'download', version), manifest = join(assets, 'release-manifest.txt');
    let named = readFileSync(manifest, 'utf8');
    for (const [key, value] of [['caddy_image', caddy], ['tunnel_image', tunnel]]) {
      if (!value) continue;
      assert.match(named, new RegExp(`^${key}=`, 'm'));
      named = named.replace(new RegExp(`^${key}=.*$`, 'm'), () => `${key}=${value}`);
    }
    writeFileSync(manifest, named);
    // Signed again with the same key, and checked as an install checks it.
    run('openssl', ['pkeyutl', '-sign', '-inkey', key, '-rawin', '-in', 'release-manifest.txt', '-out', 'release-manifest.txt.sig'], { cwd: assets });
    run('openssl', ['pkeyutl', '-verify', '-pubin', '-inkey', publicKey, '-rawin', '-in', 'release-manifest.txt', '-sigfile', 'release-manifest.txt.sig'], { cwd: assets });
  }
}
/** The releases GitHub lists from now on; the stand-in reads the file on every request. */
function list(...tags) {
  writeFileSync(join(github, 'releases.json.next'), `${JSON.stringify(tags)}\n`);
  renameSync(join(github, 'releases.json.next'), join(github, 'releases.json'));
}

async function main() {
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repository, encoding: 'utf8' }).trim();
  const updaterImage = join(work, 'updater'), earlierImage = join(work, 'earlier-updater');
  for (const directory of [folder, github, images, keys, join(work, 'empty'), updaterImage, earlierImage, join(github, 'download')]) mkdirSync(directory, { recursive: true });
  // The updater wrote some of the folder's files as root: those go as root, from inside the temporary folder, then the
  // folder itself. The delete runs only where it finds the marker, so a sudo that starts in another directory (a
  // sudoers runcwd) deletes nothing.
  writeFileSync(join(work, '.updater-sidecar-test'), '');
  cleanups.push(() => {
    run('sudo', ['-n', 'sh', '-c', 'test -f .updater-sidecar-test && exec find . -mindepth 1 -delete'], { cwd: work, check: false });
    rmSync(work, { recursive: true, force: true });
  });

  step('Publish v1.0.0 to v1.2.4 to a registry on this machine, signed with a throwaway key');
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
  for (const directory of [updaterImage, earlierImage]) writeFileSync(join(directory, 'release-signing.pem'), readFileSync(publicKey), { mode: 0o644 });
  for (const path of ['deploy/update.sh', 'deploy/lib.sh', 'deploy/updater/updater.sh', 'deploy/updater/systemctl']) {
    const text = execFileSync('git', ['show', `${earlierCommit}:${path}`], { cwd: repository, encoding: 'utf8', maxBuffer: options.maxBuffer });
    // Stamped as its image's build stamps it.
    writeFileSync(join(earlierImage, path.split('/').at(-1)), text.replace(/^updater_version=$/m, 'updater_version=v1.0.0'), { mode: 0o644 });
  }
  const release = { revision, key, publicKey, registry };
  /** .env pins the app's image of VERSION from this registry, by digest. */
  const assertPinned = (version) => {
    const prefix = `${registry}/plaingym-sidecar/app:${version}@`, pin = pinned() ?? '';
    assert.ok(pin.startsWith(prefix) && /^sha256:[a-f0-9]{64}$/.test(pin.slice(prefix.length)), `.env pins ${version} by digest, not ${pin}`);
  };
  /**
   * Waits for a move of the updater to start and end: .env pins VERSION's updater image by digest, the updater's
   * container runs that image and was never restarted, and no mover is left. The run's end starts the mover, after the
   * app has recorded the run's result, so a missing mover alone says nothing.
   */
  const assertUpdaterOn = async (version) => {
    const prefix = `${registry}/plaingym-sidecar/updater:${version}@`;
    const settled = () => {
      const pin = updaterPinned() ?? '';
      if (moving() || !pin.startsWith(prefix) || !/^sha256:[a-f0-9]{64}$/.test(pin.slice(prefix.length))) return false;
      // Unchecked: a move that starts just now may take the container away between the two commands.
      const state = run('docker', ['inspect', '-f', '{{.Config.Image}} {{.State.Running}} {{.RestartCount}}', container('updater')], { check: false });
      return state.stdout.trim() === `${pin} true 0`;
    };
    for (let attempt = 0; !settled(); attempt += 1) {
      if (attempt >= 150) {
        const move = run('docker', ['logs', mover], { check: false });
        assert.fail(`The updater did not move to ${version}; .env pins ${updaterPinned()}.\nThe mover's log:\n${move.stdout}${move.stderr}\n`
          + `The updater's log:\n${compose(['logs', '--no-color', '--tail', '80', 'updater'], { check: false }).stdout}`);
      }
      await pause(2000);
    }
  };
  publish('v1.0.0', { ...release, floor: 'v1.0.0', earlierUpdater: true });
  publish('v1.0.1', { ...release, floor: 'v1.0.0' });
  publish('v1.0.2', { ...release, floor: 'v1.0.0', failing: true });
  publish('v1.1.0', { ...release, floor: 'v1.0.0' });
  // A patch whose updater image can't keep running: the app moves to it, the updater stays where it was.
  publish('v1.1.1', { ...release, floor: 'v1.0.0', brokenUpdater: true });
  // A minor whose rollback floor is above v1.1.0: going back from it would need a restore.
  publish('v1.2.0', { ...release, floor: 'v1.1.5' });
  // A patch of it that moves Caddy.
  publish('v1.2.1', { ...release, floor: 'v1.1.5', caddy: otherCaddy });
  // Three more patches that move only the tunnel's image, back and forth between an older cloudflared and the one
  // compose.yaml pins (v1.2.2 and v1.2.4 name the older, v1.2.3 the pinned one), both real images that Docker Hub serves.
  const pinnedTunnel = tunnelLine.exec(readFileSync(join(github, 'download/v1.0.0/nas/compose.yaml'), 'utf8'))?.[1];
  assert.ok(pinnedTunnel && pinnedTunnel !== olderTunnel, 'the one-file install pins a cloudflared image other than the older one');
  publish('v1.2.2', { ...release, floor: 'v1.1.5', caddy: otherCaddy, tunnel: olderTunnel });
  publish('v1.2.3', { ...release, floor: 'v1.1.5', caddy: otherCaddy, tunnel: pinnedTunnel });
  publish('v1.2.4', { ...release, floor: 'v1.1.5', caddy: otherCaddy, tunnel: olderTunnel });
  // The image the test brings in goes again, once the project that runs it is gone.
  if (run('docker', ['image', 'inspect', otherCaddy], { check: false }).status !== 0) {
    cleanups.push(() => run('docker', ['image', 'rm', otherCaddy], { check: false }));
  }
  for (const tunnelImage of [olderTunnel, pinnedTunnel]) {
    if (run('docker', ['image', 'inspect', tunnelImage], { check: false }).status !== 0) {
      cleanups.push(() => run('docker', ['image', 'rm', tunnelImage], { check: false }));
    }
  }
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

  step("Install v1.0.0's compose.yaml asset in an empty folder, with the stand-in's authority");
  run('chmod', ['0755', 'project'], { cwd: work });
  writeFileSync(join(folder, 'compose.yaml'), fillIn(readFileSync(join(github, 'download/v1.0.0/nas/compose.yaml'), 'utf8')), { mode: 0o644 });
  writeFileSync(join(folder, 'test-ca.pem'), readFileSync(join(tls, 'ca.pem')));
  // A short schedule: a request is picked up within 15 seconds, and the hourly patch run waits for this test's own runs.
  writeFileSync(join(folder, '.env'), `HTTP_PORT=${loopback}:80\nHTTPS_PORT=${loopback}:443\nUPDATER_REQUEST_SECONDS=15\nUPDATER_PATCH_SECONDS=86400\n`, { mode: 0o600 });
  cleanups.push(() => compose(['down', '--volumes', '--remove-orphans', '--timeout', '30'], { check: false }));
  // Before the project goes: a move of the updater still under way would start it again.
  cleanups.push(() => run('docker', ['rm', '-f', mover], { check: false }));
  compose(['up', '-d']);
  for (let attempt = 0; pinned() === undefined; attempt += 1) {
    assert.ok(attempt < 60, `The updater pinned no app image in .env:\n${compose(['logs', '--no-color', 'updater'], { check: false }).stdout}`);
    await pause(2000);
  }
  assert.equal(pinned(), imageOf('app'), '.env pins the image the app runs');
  assertPinned('v1.0.0');
  // The updater runs the image compose.yaml names, which .env doesn't name yet.
  assert.equal(updaterPinned(), undefined);
  assert.ok(imageOf('updater').startsWith(`${registry}/plaingym-sidecar/updater:v1.0.0@sha256:`), `the updater runs ${imageOf('updater')}`);
  // The earlier updater put update.sh's files and its key in the folder, where it runs them.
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
  assert.match(patched, /Automatic patch update: updated from v1\.0\.0 to v1\.0\.1\./);
  await healthy('on v1.0.1');
  assert.equal(running(), 'v1.0.1');
  assertPinned('v1.0.1');
  const patchPin = pinned();
  // The same rename pinned v1.0.1's updater image, and once the run had ended the updater moved to it.
  assert.match(patched, /Once this run ends, the updater moves to /);
  await assertUpdaterOn('v1.0.1');
  // The moved updater's first run says so in its log, after the result of the run before the move, whose log went with
  // the container the move replaced.
  await movedLog('The updater moved to ', 'Automatic patch update: updated from v1.0.0 to v1.0.1.');
  // update.sh wrote .env as root; the updater gave it back to the folder's owner, who runs Compose there: at the latest
  // as the moved updater started, before the run that logged the move.
  const envFile = statSync(join(folder, '.env'));
  assert.deepEqual([envFile.uid, envFile.mode & 0o777], [process.getuid(), 0o600], '.env is the folder owner\'s again, mode 600');

  // From here on the updater is this commit's. The scripts and the key the earlier one left in the folder are replaced
  // with ones that leave a mark when they run and with another key, so every later step shows they have no effect.
  run('openssl', ['genpkey', '-algorithm', 'ed25519', '-out', 'other.pem'], { cwd: keys });
  const planted = {
    'release-signing.pem': run('openssl', ['pkey', '-in', 'other.pem', '-pubout'], { cwd: keys }).stdout,
    ...Object.fromEntries(['update.sh', 'lib.sh'].map((name) => [name, `#!/bin/sh\necho ${name} >> /install/folder-scripts-ran\nexit 9\n`])),
  };
  inFolder(['rm', '-f', 'release-signing.pem', 'update.sh', 'lib.sh']);
  for (const [name, text] of Object.entries(planted)) writeFileSync(join(folder, name), text, { mode: 0o755 });
  const assertPlantedUnused = () => {
    assert.ok(!existsSync(join(folder, 'folder-scripts-ran')), 'no script in the project folder ran');
    for (const [name, text] of Object.entries(planted)) assert.equal(inFolder(['cat', name]).stdout, text, `the updater left the folder's ${name} as it was`);
  };
  /** The Health page's tile about automatic updates, once its message passes CHECK. */
  const tileWhere = async (what, check) => {
    for (let attempt = 0; ; attempt += 1) {
      const tile = (await ok('/api/health', { headers: owner })).data.tiles.find((one) => one.id === 'automatic_updates');
      if (check(tile.message)) return tile;
      assert.ok(attempt < 20, `Health does not say ${what}: ${JSON.stringify(tile)}`);
      await pause(3000);
    }
  };

  step('   A folder that others can write in gets a warning in the log and on Health until that is put right');
  await tileWhere('nothing about the folder', (message) => !message.includes(folderWarning));
  const folderLog = 'Warning: accounts other than the owner can write to ';
  inFolder(['chmod', '0775', '.']);
  assert.ok((await updater(['request'])).includes(folderLog), 'the updater logs the warning');
  assert.equal((await tileWhere('that others can write in the folder', (message) => message.includes(folderWarning))).status, 'warning');
  inFolder(['chmod', '0755', '.']);
  assert.ok(!(await updater(['request'])).includes(folderLog), 'the warning is gone from the log');
  await tileWhere('nothing about the folder', (message) => !message.includes(folderWarning));
  // The other Compose files decide what runs as compose.yaml does: one that updates keep there,
  inFolder(['chmod', '0664', 'schema-compatibility.yaml']);
  assert.ok((await updater(['request'])).includes('/schema-compatibility.yaml (mode 664)'), 'the updater names the Compose file updates keep');
  inFolder(['chmod', '0600', 'schema-compatibility.yaml']); // as update.sh writes it
  // and one of the install's own. The update to v1.0.1 listed its files in .env's COMPOSE_FILE, so Compose loads this one,
  // and the updater checks it, only once it is listed there too.
  const envBefore = readEnv();
  const ownComposition = envValue('COMPOSE_FILE');
  assert.ok(ownComposition, 'the update listed its Compose files in .env');
  const replaceEnv = (text) => { // In one rename, since the updater reads .env on its own schedule too.
    writeFileSync(join(folder, '.env.test-next'), text, { mode: 0o600 });
    inFolder(['mv', '-f', '.env.test-next', '.env']);
  };
  writeFileSync(join(folder, 'compose.override.yaml'), 'services: {}\n');
  inFolder(['chmod', '0664', 'compose.override.yaml']);
  replaceEnv(envBefore.replace(`COMPOSE_FILE=${ownComposition}\n`, () => `COMPOSE_FILE=${ownComposition}:compose.override.yaml\n`));
  assert.ok((await updater(['request'])).includes('/compose.override.yaml (mode 664)'), 'the updater names the install\'s own Compose file');
  replaceEnv(envBefore);
  inFolder(['rm', '-f', 'compose.override.yaml']);
  assert.ok(!(await updater(['request'])).includes(folderLog), 'the warning is gone with the file');
  await tileWhere('nothing about the folder', (message) => !message.includes(folderWarning));

  step('2. A patch whose health check fails rolls back, and the updater stays as it is');
  // v1.1.0 is listed too: a nightly run takes only patches of the running minor; the owner's Update now takes it below.
  list('v1.0.0', 'v1.0.1', 'v1.0.2', 'v1.1.0');
  const updaterBefore = { container: container('updater'), pin: updaterPinned() };
  const failed = await updater(['patch', '--now']);
  assert.match(failed, /Automatic patch update: rolled_back, [a-z_]+ \(running v1\.0\.1, newest v1\.0\.2\)\./);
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
  // A request straight in the gym's settings, past the app's own check of the offer, made HOURS ago.
  const plant = (version, hours = 0) => {
    const sql = "UPDATE gyms SET settings = jsonb_set(settings, '{automaticUpdateRequest}', jsonb_build_object("
      + "'revision', COALESCE((settings->'automaticUpdateRequest'->>'revision')::int, 1) + 1, "
      + `'pending', jsonb_build_object('version', '${version}', 'requestedAt', to_char((clock_timestamp() - interval '${hours} hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), `
      + "'requestedBy', (SELECT user_id FROM staff_roles WHERE role = 'owner' LIMIT 1)), "
      + "'last', settings->'automaticUpdateRequest'->'last'))";
    assert.equal(compose(['exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'plaingym', '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql]).stdout.trim(), 'UPDATE 1');
  };

  step('3. A request from 25 hours ago is not installed; Update now installs the newer minor v1.1.0 the owner confirmed');
  const newer = await offered('1.1.0');
  plant('1.1.0', 25);
  assert.doesNotMatch(await updater(['request']), /the app asks for/, 'the updater is not asked for a lapsed request');
  assert.equal(running(), 'v1.0.1', 'still v1.0.1 after a lapsed request');
  await tileWhere('that the request lapsed', (message) => /Update now: the request for version 1\.1\.0 by .+ lapsed/.test(message));
  // Update now is offered again, and a new request takes the lapsed one's place.
  const before = await updates();
  assert.deepEqual([before.request, before.offer?.version, before.requestRevision], [null, '1.1.0', newer.requestRevision + 1]);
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
  // As a compromised app could. A nightly prerelease sorts above the running release, so the app names it; this install
  // follows stable releases.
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
  assert.match(broken, /Automatic patch update: updated from v1\.1\.0 to v1\.1\.1\./);
  assert.match(broken, /Once this run ends, the updater moves to /);
  await healthy('on v1.1.1');
  assert.equal(running(), 'v1.1.1');
  assertPinned('v1.1.1');
  // The move's end has .env name v1.1.0's updater image again, in place of v1.1.1's, and the updater run it.
  await assertUpdaterOn('v1.1.0');
  assert.equal(updaterPinned(), keptPin, '.env names v1.1.0\'s updater image again');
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
  assert.ok(imageOf('updater').startsWith(`${registry}/plaingym-sidecar/updater:v1.2.0@sha256:`), `the updater runs ${imageOf('updater')}`);
  // The next start of the project reads the pin.
  compose(['stop', '--timeout', '60']);
  compose(['up', '-d']);
  await healthy('on v1.2.0 after a stop and start');
  assert.equal(running(), 'v1.2.0');
  assertPinned('v1.2.0');

  step('8. A patch that names another Caddy moves it with the app, and a stop and start of the project keeps it');
  // The earlier updates named their schema guard there; none has had an image to name yet.
  const listedBefore = envValue('COMPOSE_FILE') ?? 'compose.yaml';
  assert.ok(!listedBefore.includes('infrastructure-images.yaml'), `.env lists ${listedBefore}`);
  assert.notEqual(imageOf('caddy'), otherCaddy);
  list('v1.0.0', 'v1.0.1', 'v1.0.2', 'v1.1.0', 'v1.1.1', 'v1.2.0', 'v1.2.1');
  const moved = await updater(['patch', '--now']);
  assert.match(moved, /Automatic patch update: updated from v1\.2\.0 to v1\.2\.1\./);
  await healthy('on v1.2.1');
  assert.equal(running(), 'v1.2.1');
  assertPinned('v1.2.1');
  assert.match(moved, /Once this run ends, the updater moves to /);
  await assertUpdaterOn('v1.2.1');
  const assertCaddyMoved = () => {
    assert.equal(envValue('CADDY_IMAGE'), otherCaddy, '.env names the release\'s Caddy');
    // Compose reads it at every start of the project, so the file that gives Caddy that image is loaded.
    assert.equal(envValue('COMPOSE_FILE'), `${listedBefore}:infrastructure-images.yaml`);
    assert.equal(imageOf('caddy'), otherCaddy, 'Caddy runs the release\'s image');
  };
  assertCaddyMoved();
  compose(['stop', '--timeout', '60']);
  compose(['up', '-d']);
  await healthy('on v1.2.1 after a stop and start');
  assert.equal(running(), 'v1.2.1');
  assertCaddyMoved();

  step('9. Only the updater holds the Docker socket and the project folder, with no port and no network shared with the app');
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

  step('10. A patch that names another tunnel image, on the route that leaves the tunnel off, moves .env and starts nothing');
  const tunnelContainer = () => docker(['ps', '-a', '-q', '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=tunnel']).trim();
  assert.equal(tunnelContainer(), '', 'the certificate route has no tunnel container');
  list('v1.0.0', 'v1.0.1', 'v1.0.2', 'v1.1.0', 'v1.1.1', 'v1.2.0', 'v1.2.1', 'v1.2.2');
  const idle = await updater(['patch', '--now']);
  assert.match(idle, /Automatic patch update: updated from v1\.2\.1 to v1\.2\.2\./);
  assert.ok(idle.includes(`The tunnel isn't running, so it isn't started; it runs ${olderTunnel} once the tunnel route starts it.`),
    'the update says the tunnel is not started');
  await healthy('on v1.2.2');
  assert.equal(running(), 'v1.2.2');
  assertPinned('v1.2.2');
  await assertUpdaterOn('v1.2.2');
  assert.equal(envValue('TUNNEL_IMAGE'), olderTunnel, '.env names the release\'s tunnel image');
  assert.equal(tunnelContainer(), '', 'the update started no tunnel');
  // The update pulled it and ran its checks on it, with the flags the updater gives them.
  docker(['image', 'inspect', olderTunnel]);

  step('11. On the tunnel route, a patch that names another tunnel image recreates the running tunnel on it');
  // The route's compose.yaml, with a Caddy in the tunnel's place (onTunnelRoute); Caddy, which publishes nothing there, is
  // reached through the app's own health from here on.
  const standIn = join(folder, 'tunnel-stand-in');
  mkdirSync(standIn);
  writeFileSync(join(standIn, 'Caddyfile'), '{\n\tadmin off\n\tauto_https off\n}\n:8082 {\n\trespond "tunnel stand-in"\n}\n');
  // As a plain copy: the image's own file carries a capability that the tunnel's hardening refuses.
  docker(['run', '--rm', '--network', 'none', '--memory', '128m', '--cpus', '1', '-v', './tunnel-stand-in:/out', '--entrypoint', 'cp',
    imageOf('caddy'), '/usr/bin/caddy', '/out/caddy'], { cwd: folder });
  compose(['stop', '--timeout', '60']);
  writeFileSync(join(folder, 'compose.yaml'), onTunnelRoute(readFileSync(join(folder, 'compose.yaml'), 'utf8')));
  compose(['up', '-d']);
  const appHealthy = async (what) => {
    for (let attempt = 0; ; attempt += 1) {
      const state = run('docker', ['inspect', '-f', '{{.State.Health.Status}}', container('app')], { check: false }).stdout.trim();
      if (state === 'healthy') return;
      assert.ok(attempt < 90, `${what}: the app is ${state || 'missing'}`);
      await pause(2000);
    }
  };
  await appHealthy('on the tunnel route');
  const tunnelState = (id) => docker(['inspect', '-f', '{{.Config.Image}} {{.State.Status}} {{.RestartCount}}', id]).trim();
  const tunnelBefore = tunnelContainer();
  assert.ok(tunnelBefore, 'the tunnel route starts the tunnel');
  assert.equal(tunnelState(tunnelBefore), `${olderTunnel} running 0`, 'the tunnel runs the image .env names');
  list('v1.0.0', 'v1.0.1', 'v1.0.2', 'v1.1.0', 'v1.1.1', 'v1.2.0', 'v1.2.1', 'v1.2.2', 'v1.2.3');
  const tunneled = await updater(['patch', '--now']);
  assert.match(tunneled, /Automatic patch update: updated from v1\.2\.2 to v1\.2\.3\./);
  assert.ok(!tunneled.includes("The tunnel isn't running"), 'the update found the tunnel running');
  await appHealthy('on v1.2.3');
  assert.equal(running(), 'v1.2.3');
  assertPinned('v1.2.3');
  await assertUpdaterOn('v1.2.3');
  assert.equal(envValue('TUNNEL_IMAGE'), pinnedTunnel, '.env names the release\'s tunnel image');
  const tunnelAfter = tunnelContainer();
  assert.ok(tunnelAfter && tunnelAfter !== tunnelBefore, 'the tunnel\'s container was recreated');
  assert.equal(tunnelState(tunnelAfter), `${pinnedTunnel} running 0`, 'the tunnel runs the release\'s image and kept running');
  // A stop and start of the project keeps it.
  compose(['stop', '--timeout', '60']);
  compose(['up', '-d']);
  await appHealthy('on v1.2.3 after a stop and start');
  assert.equal(tunnelState(tunnelContainer()), `${pinnedTunnel} running 0`, 'the tunnel starts on the release\'s image');

  step('12. A tunnel that exits as it starts fails the patch that moves it, and the rollback starts the app without it');
  const markerLeft = () => inFolder(['test', '-e', '.infrastructure-update'], { check: false }).status === 0;
  // The running stand-in read its configuration as it started; every start from here on exits at once, on any image.
  writeFileSync(join(standIn, 'Caddyfile'), '{\n\tno_such_option\n}\n');
  list('v1.0.0', 'v1.0.1', 'v1.0.2', 'v1.1.0', 'v1.1.1', 'v1.2.0', 'v1.2.1', 'v1.2.2', 'v1.2.3', 'v1.2.4');
  const exited = await updater(['patch', '--now']);
  assert.ok(!exited.includes('The tunnel keeps restarting'), 'the update found the tunnel running');
  assert.match(exited, /Automatic patch update: rolled_back, infrastructure_failed \(running v1\.2\.3, newest v1\.2\.4\)\./);
  await appHealthy('on v1.2.3 after the rollback');
  assert.equal(running(), 'v1.2.3');
  assertPinned('v1.2.3');
  assert.equal(envValue('TUNNEL_IMAGE'), pinnedTunnel, '.env keeps the previous tunnel image');
  // Compose may see the tunnel run for a moment between two exits, now or in a scheduled run since. The marker stays only
  // for a tunnel the rollback said did not start.
  if (markerLeft()) assert.ok(exited.includes('The tunnel did not start on the image .env names;'), 'the rollback said the tunnel did not start');
  const looping = tunnelContainer();
  let loop;
  for (let attempt = 0; ; attempt += 1) {
    loop = tunnelState(looping);
    if (/ [1-9]\d*$/.test(loop)) break;
    assert.ok(attempt < 30, `the tunnel is in no restart loop: ${loop}`);
    await pause(1000);
  }
  console.log(`    the tunnel: ${loop}`);
  assert.ok(loop.startsWith(`${pinnedTunnel} `), 'the rollback put the tunnel back on its previous image');

  step('13. The same patch, with the tunnel in a restart loop, installs and starts the tunnel on its new image');
  const looped = await updater(['patch', '--now']);
  assert.ok(looped.includes(`The tunnel keeps restarting, so it is started on ${olderTunnel} without checking that it keeps running there.`),
    'the update found the tunnel in a restart loop');
  assert.match(looped, /Automatic patch update: updated from v1\.2\.3 to v1\.2\.4\./);
  await appHealthy('on v1.2.4');
  assert.equal(running(), 'v1.2.4');
  assertPinned('v1.2.4');
  await assertUpdaterOn('v1.2.4');
  assert.equal(envValue('TUNNEL_IMAGE'), olderTunnel, '.env names the release\'s tunnel image');
  const recreated = tunnelContainer();
  assert.ok(recreated && recreated !== looping, 'the tunnel\'s container was recreated');
  assert.ok(tunnelState(recreated).startsWith(`${olderTunnel} `), 'the tunnel is on the release\'s image');
  assert.ok(!markerLeft(), 'the update removed the marker');
  assertPlantedUnused();

  console.log('PASS: an earlier updater installed a nightly patch and moved to its updater image, which ran only its own scripts and key, '
    + 'whatever the project folder held; it warned of a folder others can write in, rolled back a patch that failed '
    + 'its health check and stayed as it was, left a request from 25 hours ago alone, '
    + 'installed the newer minor an owner confirmed with Update now and moved with it, '
    + 'refused and recorded requests for a version above its rollback floor, an unlisted one and an older one, kept its image '
    + 'when a patch\'s updater image did not keep running, pinned the release of an update by hand, moved Caddy with a patch '
    + 'that names another one and kept it across a stop and start, alone holds the Docker socket, moved .env\'s tunnel image '
    + 'without starting a tunnel on the route that leaves it off, recreated a running tunnel on the tunnel route, started the app '
    + 'again after a tunnel that exits as it starts failed a patch, and moved a tunnel in a restart loop.');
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
