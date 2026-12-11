// SPDX-License-Identifier: AGPL-3.0-only
// The Synology install script (deploy/synology-install.sh, docs/install-nas.md) on a plain Docker host standing in for
// a NAS, as root, the way DSM's Task Scheduler runs it. An HTTPS server on this machine stands in for GitHub's release
// downloads, with this commit's assets (the script's own copy among them) and manifests signed by throwaway keys that
// the script's copy trusts in place of the release keys; it changes nothing else in the script but the values an owner
// fills in at its top.
//   * A manifest signed by another key, and a compose.yaml that doesn't match the signed manifest, stop it before
//     anything starts: no project folder, no container, no volume.
//   * In local test mode with the newest release, it installs from the one file, leaves the setup link in its text
//     file (the link the app gives), prints no secret but the link, and reports what it found.
//   * Run again, it reports what exists and changes nothing: the same file, containers and secrets.
//   * With a Compose older than 2.23.1 (a docker wrapper that reports one) and a nightly prerelease picked at its top,
//     it refuses that nightly signed with the release key, then installs it from compose-files.zip.
//
//   node deploy/test/synology-install.mjs IMAGE UPDATER_IMAGE | --assets DIR     (as nas-install.mjs)
//
// Needs Docker with Compose, sudo, OpenSSL, a private IPv4 address and port 8443 free on this machine; removes its
// stacks, volumes, folders, registry and tags.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { buildAssets, cleanups, deploy, docker, options, project, run, runTest, secretDirectory, temporary } from './nas-stack.mjs';

const stable = 'v9.8.7', nightly = 'v9.9.0-nightly.1', email = 'test@example.org';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const keyPair = () => generateKeyPairSync('ed25519');
const keyBody = (pair) => pair.publicKey.export({ type: 'spki', format: 'pem' }).toString().replace(/-----[A-Z ]+-----|\s/g, '');
const releaseKey = keyPair(), prereleaseKey = keyPair();
const scripts = join(temporary, 'scripts');
mkdirSync(scripts);

/** A signed manifest's two files for `version`, listing each asset's SHA-256 as publish.sh does. */
function release(version, assets, { key, channel } = {}) {
  const lines = ['format=plaingym-release-manifest/2', `version=${version}`, ...(channel ? [`channel=${channel}`] : []),
    'image=ghcr.io/plaingym/app', `digest=sha256:${'a'.repeat(64)}`, `digest.linux/amd64=sha256:${'b'.repeat(64)}`,
    `digest.linux/arm64=sha256:${'c'.repeat(64)}`, ...[...assets].map(([name, bytes]) => `nas.${name}=sha256:${sha256(bytes)}`)];
  const manifest = Buffer.from(`${lines.join('\n')}\n`);
  return { 'release-manifest.txt': manifest, 'release-manifest.txt.sig': sign(null, manifest, key.privateKey), ...Object.fromEntries(assets) };
}

/** The stand-in for GitHub's release downloads: `site.latest` and `site.releases[TAG][FILE]`, changed between runs. */
async function startSite() {
  const directory = join(temporary, 'site');
  mkdirSync(directory);
  const config = join(directory, 'openssl.cnf');
  writeFileSync(config, ['[req]', 'distinguished_name = name', 'prompt = no', 'x509_extensions = server', '[name]', 'CN = 127.0.0.1',
    '[server]', 'subjectAltName = IP:127.0.0.1', 'basicConstraints = critical,CA:FALSE', 'keyUsage = critical,digitalSignature',
    'extendedKeyUsage = serverAuth', ''].join('\n'));
  execFileSync('openssl', ['req', '-x509', '-config', config, '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
    '-keyout', join(directory, 'site.key'), '-out', join(directory, 'site.crt')], { ...options, stdio: ['ignore', 'ignore', 'pipe'] });
  chmodSync(directory, 0o755);
  chmodSync(join(directory, 'site.crt'), 0o644);
  const site = { latest: '', releases: {} };
  const server = https.createServer({ key: readFileSync(join(directory, 'site.key')), cert: readFileSync(join(directory, 'site.crt')) }, (request, response) => {
    const match = /^\/plaingym\/plaingym\/releases\/(?:latest\/download|download\/([^/]+))\/([^/?]+)$/.exec(request.url ?? '');
    const files = match ? site.releases[match[1] ?? site.latest] : undefined;
    const body = files && Object.hasOwn(files, match[2]) ? files[match[2]] : undefined;
    response.writeHead(body ? 200 : 404, { 'content-type': 'application/octet-stream' });
    response.end(body);
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  cleanups.push(() => server.close());
  return { site, port: server.address().port, ca: join(directory, 'site.crt') };
}

/**
 * The asset's script with the stand-in's address and the throwaway keys in its release-source lines, and the values
 * at its top filled in; nothing else changes.
 */
function scriptCopy(text, name, port, values) {
  const lines = text.split('\n');
  const replace = (prefix, line) => {
    const at = lines.flatMap((item, index) => (item.startsWith(prefix) ? [index] : []));
    assert.equal(at.length, 1, `the script has one ${prefix} line`);
    lines[at[0]] = line;
  };
  replace('release_site=', `release_site=https://127.0.0.1:${port}`);
  replace('release_key=', `release_key=${keyBody(releaseKey)}`);
  replace('prerelease_key=', `prerelease_key=${keyBody(prereleaseKey)}`);
  for (const [key, value] of Object.entries(values)) replace(`${key}="`, `${key}="${value}"`);
  writeFileSync(join(scripts, name), lines.join('\n'));
  return name;
}

/** Runs a script copy as root, as Task Scheduler does; its exit status and everything it printed. */
function runScript(name, ca, path = process.env.PATH) {
  return new Promise((resolveRun, reject) => {
    const child = spawn('sudo', ['env', `PATH=${path}`, `CURL_CA_BUNDLE=${ca}`, 'sh', `./${name}`], { cwd: scripts, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 900_000);
    child.on('error', reject);
    child.on('close', (status) => { clearTimeout(timer); resolveRun({ status, output }); });
  });
}

/** Whatever a run made under a project name, removed by its Compose labels, and its folder (root's) removed by sudo. */
function removeAfterwards(folder, name) {
  cleanups.push(() => {
    const label = `label=com.docker.compose.project=${name}`;
    for (const [list, remove] of [[['ps', '-aq'], ['rm', '-f', '-v']], [['volume', 'ls', '-q'], ['volume', 'rm']], [['network', 'ls', '-q'], ['network', 'rm']]]) {
      const ids = spawnSync('docker', [...list, '--filter', label], options).stdout?.trim().split('\n').filter(Boolean) ?? [];
      if (ids.length) spawnSync('docker', [...remove, ...ids], options);
    }
    spawnSync('sudo', ['rm', '-rf', folder], options);
  });
}

/** Nothing of a refused run exists: no folder, container, volume or network of its project. */
function nothingMade(folder, name, output) {
  assert.ok(!existsSync(folder), `a refused run makes no project folder:\n${output}`);
  for (const list of [['ps', '-aq'], ['volume', 'ls', '-q'], ['network', 'ls', '-q']])
    assert.equal(docker([...list, '--filter', `label=com.docker.compose.project=${name}`]).trim(), '', `a refused run starts nothing (${list[0]}):\n${output}`);
}

/** The project's containers, each with its start time, and its secret files' values. */
const containers = (stack) => ['init', 'postgres', 'app', 'caddy', 'setup-link', 'updater']
  .map((service) => docker(['inspect', '-f', '{{.Id}} {{.State.StartedAt}}', stack.container(service)]).trim()).join('\n');
const secretValues = (stack) => stack.compose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'sh', 'init', '-c',
  `cd ${secretDirectory} && for file in *; do printf "%s=%s\\n" "$file" "$(cat "$file")"; done`]).trim().split('\n');

/** A finished install: the report in its text file with the link the app gives, and no secret but the link printed. */
function checkInstalled(folder, name, { output }, expected) {
  const report = readFileSync(join(folder, 'plaingym-setup.txt'), 'utf8');
  const link = /^Setup link: (https:\/\/((?:10|172|192)\.[0-9.]+):8443\/setup#token=([0-9a-f]{64}))$/m.exec(report);
  assert.ok(link, `the text file holds the setup link:\n${report}\n--- output:\n${output}`);
  const stack = project(folder, name, [], { asRoot: true });
  assert.equal(stack.compose(['exec', '-T', 'app', 'gym-app', 'setup-link']).trim(), link[1], 'the link is the one the app gives');
  for (const line of [`Release: ${expected.release}`, `Install file: ${expected.asset}`, `Signature checked with: ${expected.verifier}`,
    'Way in: local', `Address: https://${link[2]}:8443`,
    `Project: ${name} in ${folder}`, 'Caddy started: yes', `Kernel: ${execFileSync('uname', ['-r'], { encoding: 'utf8' }).trim()}`])
    assert.ok(report.split('\n').includes(line), `the report says "${line}":\n${report}`);
  assert.match(report, /^Architecture: (amd64|arm64) \(uname -m: \S+\)$/m);
  assert.match(report, /^Docker: \d+\.\d+/m);
  assert.match(report, /^Compose: \d+\.\d+\.\d+ \((plugin|standalone)\)$/m);
  for (const [file, value] of secretValues(stack).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])) {
    if (file === 'setup_token') {
      assert.equal(value, link[3], 'the link carries the setup token');
      assert.equal(output.split(value).length - 1, 1, 'the run prints the setup token once, in the link');
      continue;
    }
    assert.ok(value.length >= 16, `${file} has a value`);
    for (const [what, text] of [['output', output], ['text file', report]]) assert.ok(!text.includes(value), `the ${what} holds no ${file}`);
  }
  return { stack, report, link: link[1] };
}

await runTest(async () => {
  const assets = await buildAssets(process.argv.slice(2), 'Usage: node deploy/test/synology-install.mjs IMAGE UPDATER_IMAGE | --assets DIR');
  const files = new Map(['compose.yaml', 'compose-files.zip', 'synology-install.sh'].map((file) => [file, readFileSync(join(assets, file))]));
  const script = files.get('synology-install.sh').toString('utf8');
  assert.equal(script, readFileSync(join(deploy, 'synology-install.sh'), 'utf8'), 'the asset is the script as it is');
  const { site, port, ca } = await startSite();
  const values = (folder, extra = {}) => ({ GYM_HOSTNAME: '', ACME_EMAIL: email, HTTPS_ROUTE: 'local', TUNNEL_TOKEN: '', PROJECT_FOLDER: folder, RELEASE: '', ...extra });

  // Refused before anything starts: another key's signature, then an asset that doesn't match the signed manifest.
  site.latest = stable;
  const refusedFolder = join(temporary, `refused-${run}`), refusedName = `refused-${run}`;
  removeAfterwards(refusedFolder, refusedName);
  const copy = scriptCopy(script, 'refused.sh', port, values(refusedFolder));
  site.releases[stable] = release(stable, files, { key: keyPair() });
  let result = await runScript(copy, ca);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, new RegExp(`The ${stable.replaceAll('.', '\\.')} release manifest does not verify with the release signing key`), result.output);
  nothingMade(refusedFolder, refusedName, result.output);
  site.releases[stable] = { ...release(stable, files, { key: releaseKey }), 'compose.yaml': Buffer.concat([files.get('compose.yaml'), Buffer.from('# changed\n')]) };
  result = await runScript(copy, ca);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /compose\.yaml does not match the SHA-256 in the signed manifest\. Nothing was changed\./, result.output);
  nothingMade(refusedFolder, refusedName, result.output);
  console.log('PASS: a manifest signed by another key and a tampered compose.yaml stop the script before anything starts.');

  // The newest release in local test mode, from the one file.
  site.releases[stable] = release(stable, files, { key: releaseKey });
  const folder = join(temporary, `plaingym-script-${run}`), name = `plaingym-script-${run}`;
  removeAfterwards(folder, name);
  const installer = scriptCopy(script, 'install.sh', port, values(folder));
  const first = await runScript(installer, ca);
  assert.equal(first.status, 0, first.output);
  const installed = checkInstalled(folder, name, first, { release: `${stable} (release)`, asset: 'compose.yaml (one file)', verifier: 'this machine\'s OpenSSL' });
  // Beside what the updater sidecar keeps there once it starts (deploy/README.md, "The updater sidecar"): the pin in
  // .env, update.sh's files and its lock and state.
  const updaterFiles = /^(?:\.env|\.update\.lock|update\.sh|lib\.sh|(?:pre)?release-signing\.pem|auto-update\.[a-z]+)$/;
  assert.deepEqual(readdirSync(folder).filter((file) => !updaterFiles.test(file)).sort(), ['compose.yaml', 'plaingym-setup.txt'],
    'the folder holds the filled-in file and the text file');
  assert.match(readFileSync(join(folder, 'compose.yaml'), 'utf8'), /^x-https: \[&https_route local,/m);
  console.log(`PASS: the script installed ${stable} in local test mode and left the setup link in its text file.`);

  // Run again: it reports what exists and changes nothing.
  const before = { file: readFileSync(join(folder, 'compose.yaml')), containers: containers(installed.stack), secrets: secretValues(installed.stack) };
  const second = await runScript(installer, ca);
  assert.equal(second.status, 0, second.output);
  assert.match(second.output, /PlainGym is installed there\. This script changes nothing that exists\./);
  assert.match(second.output, /The project is running; nothing was started\./);
  assert.ok(readFileSync(join(folder, 'compose.yaml')).equals(before.file), 'a second run keeps compose.yaml');
  assert.equal(containers(installed.stack), before.containers, 'a second run starts and replaces no container');
  assert.deepEqual(secretValues(installed.stack), before.secrets, 'a second run keeps every secret');
  assert.ok(readFileSync(join(folder, 'plaingym-setup.txt'), 'utf8').includes(`Setup link: ${installed.link}\n`), 'the text file keeps the link');
  installed.stack.compose(['down', '--volumes', '--remove-orphans', '--timeout', '10']);
  console.log('PASS: a second run reported what exists and changed nothing.');

  // A Compose older than 2.23.1 and a nightly prerelease: the nightly signed with the release key is refused, the
  // keys never tried in turn; signed with the prerelease key, it installs from compose-files.zip.
  // Wrappers make this machine look like a NAS: a Compose older than 2.23.1, and an OpenSSL before 3.0, whose pkeyutl
  // has no -rawin, so the signature check runs in the pinned Node.js container.
  const wrapper = join(temporary, 'nas-tools');
  mkdirSync(wrapper);
  const real = (tool) => execFileSync('which', [tool], { encoding: 'utf8' }).trim();
  writeFileSync(join(wrapper, 'docker'), `#!/bin/sh\nif [ "$1" = compose ] && [ "$2" = version ]; then echo 'Docker Compose version v2.20.1'; exit 0; fi\nexec ${real('docker')} "$@"\n`);
  writeFileSync(join(wrapper, 'openssl'), ['#!/bin/sh', `if [ "$1" = version ]; then echo 'OpenSSL 1.1.1w  11 Sep 2023'; exit 0; fi`,
    `if [ "$1" = pkeyutl ]; then echo 'Usage: pkeyutl [options]' >&2; exit 1; fi`, `exec ${real('openssl')} "$@"`, ''].join('\n'));
  for (const tool of ['docker', 'openssl']) chmodSync(join(wrapper, tool), 0o755);
  chmodSync(wrapper, 0o755);
  const oldPath = `${wrapper}:${process.env.PATH}`;
  const zipFolder = join(temporary, `plaingym-zip-${run}`), zipName = `plaingym-zip-${run}`;
  removeAfterwards(zipFolder, zipName);
  const zipInstaller = scriptCopy(script, 'zip.sh', port, values(zipFolder, { RELEASE: nightly }));
  site.releases[nightly] = release(nightly, files, { key: releaseKey, channel: 'prerelease' });
  result = await runScript(zipInstaller, ca, oldPath);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /release manifest does not verify with the prerelease signing key/, result.output);
  nothingMade(zipFolder, zipName, result.output);
  site.releases[nightly] = release(nightly, files, { key: prereleaseKey, channel: 'prerelease' });
  result = await runScript(zipInstaller, ca, oldPath);
  assert.equal(result.status, 0, result.output);
  const verifierImage = script.split('\n').find((line) => line.startsWith('verifier_image='))?.slice('verifier_image='.length);
  const zipped = checkInstalled(zipFolder, zipName, result, {
    release: `${nightly} (prerelease)`, asset: 'compose-files.zip (Compose 2.20.1 is older than 2.23.1)',
    verifier: `Node.js in a container of ${verifierImage} (this machine's OpenSSL can't check Ed25519)`,
  });
  assert.match(zipped.report, /^OpenSSL: OpenSSL 1\.1\.1w {2}11 Sep 2023$/m);
  assert.equal(readFileSync(join(zipFolder, 'Caddyfile'), 'utf8'), readFileSync(join(deploy, 'Caddyfile'), 'utf8'));
  assert.equal(readFileSync(join(zipFolder, 'postgres/01-roles.sh'), 'utf8'), readFileSync(join(deploy, 'postgres/01-roles.sh'), 'utf8'));
  zipped.stack.compose(['down', '--volumes', '--remove-orphans', '--timeout', '10']);
  console.log(`PASS: with Compose 2.20.1 the script installed the ${nightly} prerelease from compose-files.zip.`);
  console.log('PASS: the Synology install script checks the signature before anything starts, installs and leaves the setup link in its text file, prints no other secret, and a second run changes nothing.');
});
