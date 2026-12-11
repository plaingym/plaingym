// SPDX-License-Identifier: AGPL-3.0-only
// An install made by the previous release's own installer, moved to IMAGE, rolled back and moved again
// (e2e/upgrade/README.md, "Installer installs"). The installer and the update scripts run for real, as root, with real
// Docker; only the host commands that would change this machine (packages, firewall, swap, systemd) and the DNS lookup
// of the test hostname are stubbed. Run it only on a disposable Ubuntu 24.04 machine with passwordless sudo, as CI does.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repository = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const releasePattern = /^v(\d+)\.(\d+)\.(\d+)$/;
const versionKey = tag => releasePattern.exec(tag).slice(1).map(Number);
const compareReleases = (a, b) => versionKey(a).reduce((order, part, index) => order || part - versionKey(b)[index], 0);

/** The previous release: the newest release tag (vX.Y.Z) merged into HEAD, other than one HEAD itself carries. */
export function previousRelease(mergedTags, headTags) {
  return mergedTags.filter(tag => releasePattern.test(tag) && !headTags.includes(tag)).sort(compareReleases).at(-1);
}

// The six bootstrap secrets and their files (deploy/README.md, "Secret files"), with the owner and mode the init gives.
export const secretFiles = {
  POSTGRES_PASSWORD: ['postgres_password', '999:999 600'], APP_PASSWORD: ['app_password', '1000:999 640'],
  MAINTENANCE_PASSWORD: ['maintenance_password', '1000:999 640'], APP_ENCRYPTION_KEY: ['app_encryption_key', '1000:1000 600'],
  AUTH_SECRET: ['auth_secret', '1000:1000 600'], SETUP_TOKEN: ['setup_token', '1000:1000 600'],
};

async function main() {
  const image = process.argv[2];
  assert.ok(image, 'Usage: node e2e/upgrade/installer.mjs IMAGE');
  const loopback = process.env.E2E_LOOPBACK ?? '127.0.0.1';
  assert.match(loopback, /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/);
  const git = args => execFileSync('git', args, { cwd: repository, encoding: 'utf8', timeout: 30_000 }).trim().split('\n').filter(Boolean);
  const previous = process.env.PREVIOUS_RELEASE || previousRelease(git(['tag', '--merged', 'HEAD', '--list', 'v*']), git(['tag', '--points-at', 'HEAD']));
  if (!previous) { console.log('::notice::No earlier release exists; the installer upgrade check is skipped.'); return; }
  const previousImage = `ghcr.io/plaingym/app:${previous}`;
  const id = randomUUID().slice(0, 8);
  const project = `plaingym-installer-${id}`, hostname = 'gym.localhost';
  // update.sh pulls the image it is asked for, named by a semver tag or digest, so IMAGE goes to a throwaway registry
  // on the daemon's loopback (as deploy/test/rollback.sh's) under a tag that names no release version.
  // Below Linux's ephemeral range (32768 and up), so no outgoing connection holds it.
  const registryPort = 20000 + Math.floor(Math.random() * 12000), registryContainer = `${project}-registry`;
  const target = `localhost:${registryPort}/plaingym/app:v0.0.0-installer-${id}`;
  const work = mkdtempSync(join(tmpdir(), 'plaingym-installer-'));
  const root = join(work, 'install'), stubs = join(work, 'bin'), units = join(work, 'units'), source = join(work, 'previous');
  const caFile = join(work, 'caddy-root.crt'), s3Container = `${project}-s3`;
  const environment = { PATH: `${stubs}:${process.env.PATH}`, SYSTEMD_UNIT_DIR: units, COMPOSE_PROJECT_NAME: project,
    HTTP_PORT: `${loopback}:80`, HTTPS_PORT: `${loopback}:443`, STUB_LOOPBACK: loopback, STUB_HOSTNAME: hostname,
    STUB_CA: caFile, STUB_CADDY: `${project}-caddy-1` };
  /** A command as root, with the stubs first on PATH and this run's Compose project; its output, or a thrown failure. */
  const asRoot = (what, args, { timeout = 600_000, env = {} } = {}) => {
    const settings = Object.entries({ ...environment, ...env }).map(([name, value]) => `${name}=${value}`);
    const result = spawnSync('sudo', ['env', ...settings, ...args], { encoding: 'utf8', timeout, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${what} failed (exit ${result.status}):\n${result.stdout}\n${result.stderr}`);
    return result.stdout;
  };
  const docker = (what, args, options) => asRoot(what, ['docker', ...args], options);
  const compose = (what, args, options) => docker(what, ['compose', '--project-directory', root, ...args], options);
  // The install's own Compose files, as its scripts load them (lib.sh, compose_exec).
  const scriptCompose = (what, args, options) => asRoot(what, ['sh', '-c', 'ROOT=$1; shift; . "$ROOT/lib.sh"; compose "$@"', 'sh', root, ...args], options);
  const readEnv = () => Object.fromEntries(asRoot('read .env', ['cat', join(root, '.env')]).split('\n')
    .filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  const step = message => console.log(`--- ${message}`);
  let existedBefore = true, ca;

  /** A request to the gym through Caddy, verified with Caddy's own local root certificate. */
  const api = (path, { method = 'GET', body, headers = {} } = {}) => new Promise((resolvePromise, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const outgoing = request({ host: loopback, port: 443, servername: hostname, path, method, ca, timeout: 60_000,
      headers: { host: hostname, origin: `https://${hostname}`, ...headers,
        ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }) } }, (response) => {
      const chunks = [];
      response.on('error', reject);
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolvePromise({ status: response.statusCode, json, text, cookies: response.headers['set-cookie'] ?? [] });
      });
    });
    outgoing.on('error', reject);
    outgoing.on('timeout', () => outgoing.destroy(new Error(`Timed out: ${method} ${path}`)));
    outgoing.end(payload);
  });
  const ok = async (path, options) => {
    const response = await api(path, options);
    assert.ok(response.status >= 200 && response.status < 300, `${options?.method ?? 'GET'} ${path} answered ${response.status}: ${response.text.slice(0, 300)}`);
    return response.json;
  };
  const healthy = async (what) => {
    for (let attempt = 0; ; attempt++) {
      const response = await api('/healthz').catch(error => ({ status: 0, text: String(error) }));
      if (response.status === 200) return;
      assert.ok(attempt < 60, `${what}: /healthz answered ${response.status} ${response.text.slice(0, 200)}`);
      await new Promise(done => setTimeout(done, 2000));
    }
  };
  const appContainer = () => JSON.parse(docker('inspect the app', ['inspect', `${project}-app-1`]))[0];
  // The app runs this image, however the install's pin names it (a tag, a digest, or a rollback's image ID).
  const runs = (name) => assert.equal(appContainer().Image, docker('inspect an image', ['image', 'inspect', name, '--format', '{{.Id}}']).trim(), `the app runs ${name}`);
  const snapshot = () => {
    const output = compose('take a backup', ['exec', '-T', 'app', 'node', '/app/maintenance.mjs', 'snapshot']);
    const snapshotId = /^Snapshot: ([0-9a-f-]{36})$/m.exec(output)?.[1];
    assert.ok(snapshotId, `The backup named no snapshot: ${output}`);
    return snapshotId;
  };
  // The newest backup this check took opens with the backup settings the running app decrypts with its key. Only the
  // newest: retention keeps one snapshot an hour, so a newer one in the same hour prunes the one before.
  const snapshots = [];
  const backupsOpen = (what) => {
    const snapshotId = snapshots.at(-1);
    assert.match(compose(`check a backup ${what}`, ['exec', '-T', 'app', 'node', '/app/maintenance.mjs', 'snapshot-check', snapshotId]),
      /Snapshot availability: available/, `${what}: backup ${snapshotId}`);
  };
  // Each file equals its .env value, with the init's owner and mode, and the app reads them (secret-files.yaml). The
  // init's container compares each file with the value Compose passes it from .env, so no value leaves the server.
  const filesAdopted = (what) => {
    const kept = readEnv();
    const inspect = `cd /run/secrets/plaingym && for variable in ${Object.keys(secretFiles).join(' ')}; do `
      + 'file=$(printf %s "$variable" | tr "[:upper:]" "[:lower:]"); same=differs; [ "$(cat "$file")" != "$(printenv "$variable")" ] || same=equal; '
      + 'printf "%s %s %s\\n" "$file" "$(stat -c "%u:%g %a" "$file")" "$same"; done';
    const listed = scriptCompose(`read the secret files ${what}`, ['--profile', 'init', 'run', '--rm', '--no-deps', '-T', '--entrypoint', 'sh', 'init', '-c', inspect]);
    const files = Object.fromEntries(listed.trim().split('\n').map(line => line.split(' ')).map(([name, owner, mode, same]) => [name, { owner: `${owner} ${mode}`, same }]));
    for (const [variable, [name, owner]] of Object.entries(secretFiles)) {
      assert.ok(Boolean(kept[variable]), `${what}: .env keeps ${variable}`);
      assert.equal(files[name]?.owner, owner, `${what}: the owner and mode of ${name}`);
      assert.equal(files[name]?.same, 'equal', `${what}: ${name} equals .env's ${variable}`);
    }
    const app = appContainer();
    for (const variable of ['APP_PASSWORD', 'MAINTENANCE_PASSWORD', 'APP_ENCRYPTION_KEY', 'AUTH_SECRET', 'SETUP_TOKEN']) {
      assert.ok(app.Config.Env.includes(`${variable}_FILE=/run/secrets/plaingym/${secretFiles[variable][0]}`), `${what}: the app reads ${variable}_FILE`);
    }
    assert.ok(!app.Config.Env.some(entry => entry.startsWith('POSTGRES_PASSWORD_FILE=')), `${what}: the app never gets PostgreSQL's file`);
    assert.ok(app.Mounts.some(mount => mount.Destination === '/run/secrets/plaingym' && !mount.RW), `${what}: the secrets volume is read-only for the app`);
  };
  /** This branch's host files in the install, as a signed release's update installs them (lib.sh, host_apply). */
  const installHostFiles = () => {
    for (const [file, mode] of [['update.sh', '0700'], ['rotate-key.sh', '0700'], ['restore.sh', '0700'], ['lib.sh', '0644'],
      ['systemd/plaingym-update.service', '0644'], ['systemd/plaingym-update.timer', '0644']]) {
      asRoot(`install ${file}`, ['install', '-m', mode, join(repository, 'deploy', file), join(root, file)]);
    }
  };

  try {
    step(`Install ${previous} with its own installer`);
    try { execFileSync('docker', ['image', 'inspect', previousImage], { stdio: 'ignore', timeout: 30_000 }); } catch { existedBefore = false; }
    execFileSync('docker', ['run', '-d', '--name', registryContainer, '--network', 'host', '-e', `REGISTRY_HTTP_ADDR=127.0.0.1:${registryPort}`,
      'registry:3@sha256:b3419cf99f8ec65bbda73e8a950fd26861012689beaf7b6577ee938995aa7d3f'], { stdio: 'ignore', timeout: 300_000 });
    for (let attempt = 0; !(await fetch(`http://127.0.0.1:${registryPort}/v2/`).then(response => response.ok, () => false)); attempt++) {
      assert.ok(attempt < 30, `The registry on port ${registryPort} did not start.`);
      await new Promise(done => setTimeout(done, 1000));
    }
    execFileSync('docker', ['tag', image, target], { timeout: 30_000 });
    execFileSync('docker', ['push', '-q', target], { stdio: 'ignore', timeout: 600_000 });
    mkdirSync(join(source, 'deploy'), { recursive: true });
    // The previous release's deploy folder, through an archive file rather than a shell pipe.
    const archive = join(work, 'previous.tar');
    execFileSync('git', ['-C', repository, 'archive', '-o', archive, previous, 'deploy'], { timeout: 60_000 });
    execFileSync('tar', ['-x', '-f', archive, '-C', source], { timeout: 60_000 });
    mkdirSync(stubs);
    mkdirSync(units);
    const stub = (name, body) => writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    for (const name of ['apt-get', 'ufw', 'systemctl', 'fallocate', 'mkswap']) stub(name, 'exit 0');
    // Swap is on, so host.sh leaves it alone.
    stub('swapon', "echo '/swapfile file 1G 0B -2'");
    // The test hostname resolves to this run's loopback address; check_dns accepts a .localhost name there.
    stub('getent', 'if [ "$1" = ahosts ] && [ "$2" = "$STUB_HOSTNAME" ]; then printf "%s STREAM %s\\n" "$STUB_LOOPBACK" "$2"; exit 0; fi\nexec /usr/bin/getent "$@"');
    // The installer's public checks reach Caddy, whose certificate for a .localhost name comes from its own local CA.
    stub('curl', '[ -s "$STUB_CA" ] || docker exec "$STUB_CADDY" cat /data/caddy/pki/authorities/local/root.crt > "$STUB_CA" 2>/dev/null || rm -f "$STUB_CA"\n'
      + 'if [ -s "$STUB_CA" ]; then exec /usr/bin/curl --cacert "$STUB_CA" "$@"; fi\nexec /usr/bin/curl "$@"');
    // An S3 stand-in for the backup bucket (the memory check's, deploy/test/memory), started once the install's
    // database network exists. It runs beside the install, not as an own Compose file: an updater from before this
    // release takes any own Compose file for one naming the app's image, and refuses to update.
    const s3Access = randomBytes(12).toString('hex'), s3Secret = randomBytes(24).toString('hex');
    writeFileSync(join(work, 's3.env'), `ROOT_ACCESS_KEY=${s3Access}\nROOT_SECRET_KEY=${s3Secret}\n`, { mode: 0o600 });
    asRoot('make the install directory', ['install', '-d', '-m', '0700', root]);
    // host.sh reads the SSH port from sshd -T, which needs the directory a running sshd creates.
    asRoot('prepare sshd -T', ['install', '-d', '-m', '0755', '/run/sshd']);
    const installed = asRoot(`the ${previous} installer`, ['sh', join(source, 'deploy/install.sh'), '--hostname', hostname,
      '--email', 'owner@example.org', '--image', previousImage, '--directory', root], { timeout: 1_200_000 });
    assert.match(installed, /Private setup link \(keep it secret\):/);
    ca = asRoot('read Caddy\'s root certificate', ['cat', caFile]);
    await healthy(`${previous} installed`);
    assert.ok(asRoot('read the timer', ['cat', join(units, 'plaingym-update.timer')]).includes('OnCalendar=hourly'), 'the installer installed the update timer');

    step('Set up the gym, with backups to the S3 stand-in');
    docker('start the S3 stand-in', ['run', '-d', '--name', s3Container, '--network', `${project}_database`, '--network-alias', 's3',
      '--memory', '256m', '--env-file', join(work, 's3.env'), '--entrypoint', 'sh',
      'versity/versitygw:v1.0.20@sha256:c2f9b9289d237b85736214dfbef376b7d092b8540e1456d547aaa35dd03ad0b3',
      '-c', 'mkdir -p /data/plaingym && exec versitygw --port :7070 --region auto posix /data']);
    const setupToken = readEnv().SETUP_TOKEN, email = 'owner@example.invalid', password = randomBytes(16).toString('hex');
    await ok('/api/setup/start', { method: 'POST', body: { choice: 'fresh' }, headers: { 'x-setup-token': setupToken } });
    await ok('/api/setup/owner', { method: 'POST', body: { name: 'Installer Owner', email, password }, headers: { 'x-setup-token': setupToken } });
    const signIn = await api('/api/auth/sign-in/email', { method: 'POST', body: { email, password } });
    assert.equal(signIn.status, 200, `Sign-in answered ${signIn.status}`);
    const owner = { cookie: signIn.cookies.map(value => value.split(';')[0]).join('; ') };
    const revision = async () => (await ok('/api/setup', { headers: owner })).data.revision;
    const put = async (path, body, method = 'PUT') => ok(path, { method, headers: owner, body: { ...body, revision: await revision() } });
    await put('/api/setup/gym', { name: 'Installer academy', timezone: 'UTC', currency: 'USD', address: {}, branding: { logoKey: null, primaryColor: null } });
    await put('/api/setup/packs', { packs: [{ packId: 'bjj', version: 1 }] }, 'POST');
    await put('/api/setup/website', { websiteEnabled: false, existingSiteUrl: null });
    await put('/api/setup/smtp', { choice: 'skip' });
    await put('/api/setup/stripe', { choice: 'skip' });
    const key = (await put('/api/setup/backups', { destination: { endpoint: 'http://s3:7070', region: 'auto', bucket: 'plaingym',
      accessKeyId: s3Access, secretAccessKey: s3Secret } }, 'POST')).data;
    await put('/api/setup/backups/confirm', { privateKey: key.privateKey }, 'POST');
    await put('/api/setup/finish', { choice: 'fresh' }, 'POST');
    snapshots.push(snapshot());
    backupsOpen(`on ${previous}`);

    step(`Update to the new image with ${previous}'s own updater`);
    asRoot(`${previous}'s update.sh`, ['sh', join(root, 'update.sh'), '--unsigned', target]);
    await healthy('updated by the previous updater');
    runs(target);
    backupsOpen('after the update, from .env');

    step("The next run of this release's updater writes the secret files from .env (the expand step)");
    installHostFiles();
    const expanded = asRoot('the expand step', ['sh', join(root, 'update.sh'), '--unsigned', target]);
    assert.match(expanded, /Already on the requested image\./);
    // The app reads the files from its next start.
    scriptCompose('restart the app on the files', ['up', '-d', '--no-deps', '--wait', '--wait-timeout', '180', 'app']);
    await healthy('reading the secret files');
    filesAdopted('after the expand step');
    backupsOpen('with the key read from its file');
    snapshots.push(snapshot());

    step('rotate-key.sh replaces the key in .env and its file');
    const before = readEnv().APP_ENCRYPTION_KEY;
    assert.match(asRoot('rotate-key.sh', ['sh', join(root, 'rotate-key.sh')]), /runs with the new key/);
    // A boolean, so a failure prints no key.
    assert.ok(readEnv().APP_ENCRYPTION_KEY !== before, 'rotate-key.sh changed APP_ENCRYPTION_KEY in .env');
    await healthy('after the key rotation');
    filesAdopted('after the key rotation');
    backupsOpen('with the rotated key');
    // A backup under the rotated key, which the rolled-back release opens next.
    snapshots.push(snapshot());

    step(`Roll back to ${previous}`);
    asRoot('update.sh --rollback', ['sh', join(root, 'update.sh'), '--rollback']);
    await healthy(`rolled back to ${previous}`);
    runs(previousImage);
    backupsOpen(`on ${previous} again`);
    snapshots.push(snapshot());

    step('Update to the new image again');
    if (!readFileSync(join(repository, 'deploy/update.sh')).equals(Buffer.from(asRoot('read update.sh', ['cat', join(root, 'update.sh')])))) installHostFiles();
    asRoot('update.sh', ['sh', join(root, 'update.sh'), '--unsigned', target]);
    await healthy('updated again');
    runs(target);
    filesAdopted('after updating again');
    backupsOpen('after updating again');
    console.log(`PASS: ${previous}'s installer install updated to the new image, wrote and read its secret files, rotated its key, rolled back, `
      + 'started and updated again; each step\'s newest backup opened with the settings the running version decrypted.');
  } catch (error) {
    for (const service of ['app', 'postgres', 'caddy']) {
      try { console.error(compose(`logs of ${service}`, ['logs', '--no-color', '--tail', '60', service], { timeout: 60_000 })); }
      catch { /* Keep the original failure if the logs are unavailable. */ }
    }
    throw error;
  } finally {
    // The S3 stand-in and the registry, then everything this run's Compose project made, whichever Compose files named
    // it, then its files and image tags.
    const left = [];
    const remove = (kind, list, removal, filter = `label=com.docker.compose.project=${project}`) => {
      const listed = spawnSync('sudo', ['docker', ...list, '--filter', filter, '--quiet'], { encoding: 'utf8', timeout: 60_000 });
      for (const item of (listed.stdout ?? '').split('\n').filter(Boolean)) {
        const removed = spawnSync('sudo', ['timeout', '120', 'docker', ...removal, item], { encoding: 'utf8', timeout: 150_000 });
        if (removed.status !== 0) left.push(`${kind} ${item}`);
      }
    };
    remove('container', ['ps', '-a'], ['rm', '-fv'], `name=^/?${s3Container}$`);
    remove('container', ['ps', '-a'], ['rm', '-fv'], `name=^/?${registryContainer}$`);
    remove('container', ['ps', '-a'], ['rm', '-fv']);
    remove('volume', ['volume', 'ls'], ['volume', 'rm']);
    remove('network', ['network', 'ls'], ['network', 'rm']);
    spawnSync('sudo', ['rm', '-rf', '--', work], { timeout: 120_000 });
    spawnSync('docker', ['image', 'rm', target], { stdio: 'ignore', timeout: 120_000 });
    if (!existedBefore) spawnSync('timeout', ['120', 'docker', 'image', 'rm', previousImage], { stdio: 'ignore', timeout: 150_000 });
    if (left.length) console.warn(`::warning::Could not remove ${left.join(', ')}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
