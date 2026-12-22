// SPDX-License-Identifier: AGPL-3.0-only
// The Synology install script (deploy/synology-install.sh, docs/install-nas.md) on a plain Docker host standing in for
// a NAS, as root, the way DSM's Task Scheduler runs it. An HTTPS server on this machine stands in for GitHub's release
// downloads, with this commit's assets (the script's own copy among them) and manifests signed by throwaway keys that
// the script's copy trusts in place of the release keys; it changes nothing else in the script but the values an owner
// fills in at its top.
//   * A manifest signed by another key, a compose.yaml that doesn't match the signed manifest, a download over its
//     size cap through a curl that doesn't enforce it, a manifest that never ends through that curl (stopped at the
//     cap, with its own message), too little free memory, and a copy saved with Windows line endings stop it before
//     anything starts: no project folder, no container, no volume. A folder with another install's .env and no
//     compose.yaml is refused and left as it is. A release without the one-file install's assets stops it the same
//     way: the newest one points a tester at a nightly prerelease, one named in RELEASE only says it is older.
//   * With the tunnel, a start that fails with the tunnel's token in Docker's lines prints none of those lines, and no
//     process the script runs gets the token as an argument.
//   * In local test mode with the newest release, it installs from the one file, leaves the setup link in its text
//     file (the link the app gives), prints no secret but the link, and reports what it found; a short placeholder
//     left in TUNNEL_TOKEN with another way in hides nothing.
//   * Its text file, and a second run's output, say that nightly patches install themselves and that Settings >
//     Updates offers newer releases, so the script is never the way to update.
//   * Run again, it reports what exists and changes nothing: the same file, containers and secrets; it removes an empty
//     staging folder an interrupted first run left, and keeps one with a file in it. With the project stopped, a run
//     whose start fails exits 1, a run without COMPOSE_FILE starts it from compose.yaml and reports only a setup link
//     logged after its own start, and a run whose .env lists infrastructure-images.yaml (and an owner's own file)
//     starts PostgreSQL, Caddy and the tunnel on .env's images, ignoring Compose variables from the environment.
//   * compose.yaml and .env are readable by root only from the staging folder on, and after a second run over an
//     install that left them open; the text file stays readable, and leaves the link out once setup is complete.
//   * With a Compose older than 2.23.1 (a docker wrapper that reports one) and a nightly prerelease picked at its top,
//     it refuses that nightly signed with the release key; a run killed between the zip's files leaves only its
//     staging folder, one killed while moving them leaves its .env too, and the rerun installs it from
//     compose-files.zip. A nightly's .env holds UPDATE_CHANNEL=nightly; a release gets no such line.
//
//   node deploy/test/synology-install.mjs IMAGE UPDATER_IMAGE | --assets DIR     (as nas-install.mjs)
//
// Needs Docker with Compose, sudo, OpenSSL, a private IPv4 address and port 8443 free on this machine; removes its
// stacks, volumes, folders, registry and tags.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { diagnostics, waitForPortsFree } from './host-ports.mjs';
import { buildAssets, cleanups, deploy, docker, options, project, request, run, runTest, secretDirectory, setupLinkLog, temporary } from './nas-stack.mjs';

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
    if (typeof body === 'function') { body(response); return; }
    response.writeHead(body ? 200 : 404, { 'content-type': 'application/octet-stream' });
    response.end(body);
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  cleanups.push(() => server.close());
  return { site, port: server.address().port, ca: join(directory, 'site.crt') };
}

/**
 * A response of unknown length (chunked) that never ends: 64 KiB at a time for as long as the client reads, counted in
 * `counter.sent`. It gives up at 1 GiB only so that a script that doesn't stop it can't fill the runner's disk.
 */
function endless(counter) {
  return (response) => {
    let closed = false;
    response.on('close', () => { closed = true; });
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    const chunk = Buffer.alloc(65536, '#');
    const more = () => {
      while (!closed && counter.sent < 2 ** 30) {
        counter.sent += chunk.length;
        if (!response.write(chunk)) { response.once('drain', more); return; }
      }
      if (!closed) response.end();
    };
    more();
  };
}

/**
 * The asset's script with the stand-in's address and the throwaway keys in its release-source lines, and the values
 * at its top filled in; nothing else changes.
 */
function scriptCopy(text, name, port, values, { crlf = false } = {}) {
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
  writeFileSync(join(scripts, name), lines.join(crlf ? '\r\n' : '\n'));
  return name;
}

/** Runs a script copy as root, as Task Scheduler does; its exit status and everything it printed. */
function runScript(name, ca, path = process.env.PATH, environment = {}) {
  return new Promise((resolveRun, reject) => {
    const variables = Object.entries(environment).map(([key, value]) => `${key}=${value}`);
    const child = spawn('sudo', ['env', `PATH=${path}`, `CURL_CA_BUNDLE=${ca}`, ...variables, 'sh', `./${name}`], { cwd: scripts, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 900_000);
    child.on('error', reject);
    child.on('close', (status) => { clearTimeout(timer); resolveRun({ status, output }); });
  });
}

/** The path of the real `tool`, outside any stand-in folder. */
const real = (tool) => execFileSync('which', [tool], { encoding: 'utf8' }).trim();

/** A folder of stand-in tools, each a shell script given by its body, for the front of a run's PATH. */
function standIns(name, tools) {
  const folder = join(temporary, name);
  mkdirSync(folder);
  for (const [tool, lines] of Object.entries(tools)) {
    writeFileSync(join(folder, tool), ['#!/bin/sh', ...lines, ''].join('\n'));
    chmodSync(join(folder, tool), 0o755);
  }
  chmodSync(folder, 0o755);
  return folder;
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

/** The project's .env, or nothing when there is none; read as root, since the updater keeps it readable by root only. */
const envFile = (folder) => execFileSync('sudo', ['sh', '-c', '[ ! -e .env ] || cat .env'], { ...options, cwd: folder });

/** The project's compose.yaml, read as root, the only one who may. */
const composeFile = (folder) => execFileSync('sudo', ['cat', 'compose.yaml'], { ...options, cwd: folder });

/** A project file only root may read, whatever user runs this test. */
function assertPrivate(path, what) {
  const { mode, uid } = statSync(path);
  assert.equal((mode & 0o777).toString(8), '600', `${what} is readable by its owner only`);
  assert.equal(uid, 0, `${what} is root's`);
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

/** The report's updates paragraph: nightly patches install themselves, and Settings > Updates offers newer releases. */
function assertNamesUpdates(text, what) {
  const flat = text.replace(/\s+/g, ' ');
  assert.match(flat, /Updates: the project's updater container keeps the gym up to date, so this script never updates it\./, `the ${what} says how the gym updates:\n${text}`);
  assert.match(flat, /Nightly patches install themselves once backups are set up/, `the ${what} says nightly patches install themselves:\n${text}`);
  assert.match(flat, /Settings > Updates in the gym's admin picks their nightly window and offers newer releases with Update now/,
    `the ${what} names Settings > Updates for newer releases:\n${text}`);
}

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
  assertNamesUpdates(report, 'text file');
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
  // A curl before 8.4 (a stand-in that drops --max-filesize) and a compose.yaml over the script's cap, listed in the
  // signed manifest: the script stops reading it one byte past the cap and refuses it.
  const oldCurl = standIns('old-curl', { curl: ['skip=', 'for argument do', '  shift',
    '  if [ -n "$skip" ]; then skip=; continue; fi', '  if [ "$argument" = --max-filesize ]; then skip=1; continue; fi',
    '  set -- "$@" "$argument"', 'done', `exec ${real('curl')} "$@"`] });
  site.releases[stable] = release(stable, new Map([...files, ['compose.yaml', Buffer.alloc(1048577, '#')]]), { key: releaseKey });
  result = await runScript(copy, ca, `${oldCurl}:${process.env.PATH}`);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Stopped: The download of compose\.yaml went past 1048576 bytes, more than the release's file is, so this script stopped it there\. Nothing was changed\./, result.output);
  assert.doesNotMatch(result.output, /internet connection/, result.output);
  nothingMade(refusedFolder, refusedName, result.output);
  // The same curl and a newest manifest that never ends (chunked, its length unknown): the script stops reading at its
  // cap, so the stand-in sends little more than what fills the connection's buffers, and the stop says it was too large.
  const counter = { sent: 0 };
  site.releases[stable] = { ...release(stable, files, { key: releaseKey }), 'release-manifest.txt': endless(counter) };
  const endlessStarted = Date.now();
  result = await runScript(copy, ca, `${oldCurl}:${process.env.PATH}`);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Stopped: The download of the newest release's manifest went past 4096 bytes, more than the release's file is, so this script stopped it there\. Nothing was changed\./, result.output);
  assert.doesNotMatch(result.output, /internet connection/, result.output);
  assert.ok(counter.sent < 64 * 1024 * 1024, `the script stopped the endless download early (${counter.sent} bytes sent)`);
  assert.ok(Date.now() - endlessStarted < 120_000, 'the script stopped the endless download without waiting for curl\'s time limit');
  nothingMade(refusedFolder, refusedName, result.output);
  // Less memory free than the 900 MiB floor (an awk stand-in reports 512 MiB from /proc/meminfo): the stop names the
  // floor and the guide's recommendation.
  const lowMemory = standIns('low-memory', { awk: ['for argument do last=$argument; done',
    'if [ "$last" = /proc/meminfo ]; then echo 512; exit 0; fi', `exec ${real('awk')} "$@"`] });
  site.releases[stable] = release(stable, files, { key: releaseKey });
  result = await runScript(copy, ca, `${lowMemory}:${process.env.PATH}`);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /^Stopped: This NAS has 512 MiB of memory free; the gym needs at least 900 MiB free, and about 1\.1 GB is recommended \(docs\/install-nas\.md, "What you need first"\)\./m, result.output);
  nothingMade(refusedFolder, refusedName, result.output);
  // Saved with Windows line endings, as an editor might: the first check stops it, and nothing else runs.
  site.releases[stable] = release(stable, files, { key: releaseKey });
  result = await runScript(scriptCopy(script, 'crlf.sh', port, values(refusedFolder), { crlf: true }), ca);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /^Stopped: this script was saved with Windows line endings \(CRLF\), so it can't run\. Nothing was changed\./, result.output);
  assert.equal(result.output.trim().split('\n').length, 1, `the stop is all it prints:\n${result.output}`);
  nothingMade(refusedFolder, refusedName, result.output);
  // A folder with another install's .env and no compose.yaml, even beside a staging folder: refused and left as it is.
  // Only the one line a first run writes for a nightly, beside its staging folder, is taken for the script's own.
  const otherFolder = join(temporary, `other-${run}`), otherEnv = 'UPDATE_CHANNEL=nightly\nAPP_IMAGE=kept\n';
  mkdirSync(join(otherFolder, '.install-staging'), { recursive: true });
  writeFileSync(join(otherFolder, '.env'), otherEnv);
  result = await runScript(scriptCopy(script, 'other.sh', port, values(otherFolder, { RELEASE: nightly })), ca);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /holds files of another install but no compose\.yaml\. Choose an empty folder for PROJECT_FOLDER\./, result.output);
  assert.equal(readFileSync(join(otherFolder, '.env'), 'utf8'), otherEnv, 'a refused folder keeps its .env');
  assert.deepEqual(readdirSync(otherFolder).sort(), ['.env', '.install-staging'], 'a refused folder gets no file');
  // A release without the NAS assets: the newest one (RELEASE empty) says what a tester can do; a named one stays about itself.
  const oldFolder = join(temporary, `old-${run}`), oldName = `old-${run}`;
  removeAfterwards(oldFolder, oldName);
  site.releases[stable] = release(stable, new Map(), { key: releaseKey });
  result = await runScript(scriptCopy(script, 'old.sh', port, values(oldFolder)), ca);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /No published release has the one-file Compose install yet \(the newest, v9\.8\.7, has no [^)]+\)\. A tester can set RELEASE .* nightly prerelease such as v1\.4\.0-nightly\.N, from the releases page\. Nothing was changed\./, result.output);
  nothingMade(oldFolder, oldName, result.output);
  result = await runScript(scriptCopy(script, 'old-named.sh', port, values(oldFolder, { RELEASE: stable })), ca);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /The v9\.8\.7 release has no [^;]+; it is older than the one-file Compose install\. Nothing was changed\./, result.output);
  nothingMade(oldFolder, oldName, result.output);
  console.log('PASS: a newest release without the NAS assets points a tester at a nightly; a named one stays about its version.');
  console.log('PASS: a manifest signed by another key, a tampered compose.yaml, a download over its cap, one that never ends, too little memory, a copy with Windows line endings and another install\'s .env stop the script before anything starts.');

  // The tunnel route with a token, and a start that fails with the token in Docker's and the containers' lines (a docker
  // stand-in, so nothing starts): those lines are left out of the output and the text file, and no process gets the
  // token as an argument, where another user of the machine could read it. Every tool the script runs is a stand-in
  // that logs its arguments; grep's also logs the mode and owner of a pattern file. The second run finds the first
  // one's token in the installed file and has another at its top.
  site.releases[stable] = release(stable, files, { key: releaseKey });
  const tunnelFolder = join(temporary, `tunnel-${run}`), tunnelName = `tunnel-${run}`;
  removeAfterwards(tunnelFolder, tunnelName);
  const tokens = ['installed', 'top'].map((label) => Buffer.from(`${label} stand-in tunnel token ${run}`).toString('base64'));
  const argumentLog = join(temporary, 'arguments.log'), patternLog = join(temporary, 'patterns.log');
  for (const file of [argumentLog, patternLog]) writeFileSync(file, '');
  const logged = (tool, lines = []) => [`printf '%s\\n' "${tool} $*" >> ${argumentLog}`, ...lines, `exec ${real(tool)} "$@"`];
  const watched = standIns('watched', {
    ...Object.fromEntries(['awk', 'basename', 'cat', 'chmod', 'cp', 'curl', 'cut', 'date', 'head', 'hostname', 'id', 'ip', 'ls', 'mkdir', 'mktemp', 'mv',
      'openssl', 'rm', 'rmdir', 'sed', 'sha256sum', 'tail', 'tr', 'uname', 'wc'].map((tool) => [tool, logged(tool)])),
    grep: logged('grep', ['previous=', 'for argument do', `  [ "$previous" != -f ] || stat -c '%a %u' "$argument" >> ${patternLog}`, '  previous=$argument', 'done']),
    docker: logged('docker', ['case "$*" in',
      `  *' up -d') echo 'up refused: ${tokens[0]}'; echo 'up refused: ${tokens[1]}'; echo 'up refused by the test'; exit 1 ;;`,
      `  'ps -aq '*service=init|'ps -aq '*service=setup-link) echo stand-in; exit 0 ;;`,
      `  'logs '*stand-in) echo 'log line with ${tokens[0]}'; echo 'log line with ${tokens[1]}'; echo 'log line without a token'; exit 0 ;;`,
      `  'inspect '*stand-in) echo 'exited (exit 1)'; exit 0 ;;`, 'esac']),
  });
  for (const [index, token] of tokens.entries()) {
    const installer = scriptCopy(script, `tunnel-${index}.sh`, port, values(tunnelFolder, { GYM_HOSTNAME: 'gym.example.org', HTTPS_ROUTE: 'tunnel', TUNNEL_TOKEN: token }));
    result = await runScript(installer, ca, `${watched}:${process.env.PATH}`);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, index ? /already installed, but the project did not start/ : /PlainGym on this NAS: the project did not start/, result.output);
    assert.match(result.output, /^up refused by the test$/m, result.output);
    assert.match(result.output, /^log line without a token$/m, result.output);
    assert.ok(composeFile(tunnelFolder).includes(`x-tunnel-token: &tunnel_token "${tokens[0]}"`), 'the installed file holds the first run\'s token');
    const report = readFileSync(join(tunnelFolder, 'plaingym-setup.txt'), 'utf8'), processArguments = readFileSync(argumentLog, 'utf8');
    // The first run knows only its own token; the second also the installed one.
    for (const known of tokens.slice(0, index + 1)) {
      assert.ok(!result.output.includes(known) && !report.includes(known), 'the output and the text file hold no known tunnel token');
      assert.ok(!processArguments.includes(known), 'no process gets the tunnel token as an argument');
    }
  }
  const patternFiles = readFileSync(patternLog, 'utf8').trim().split('\n'), argumentLines = readFileSync(argumentLog, 'utf8').split('\n');
  assert.ok(patternFiles.length >= 6, `both runs filtered lines with a pattern file (${patternFiles.length})`);
  assert.deepEqual([...new Set(patternFiles)], ['600 0'], 'only root can read a pattern file');
  assert.equal(argumentLines.filter((line) => /^rm -f -- \S+\/tokens$/.test(line)).length, patternFiles.length, 'each pattern file is removed after its use');
  console.log('PASS: a failed start leaves the tunnel token out of the output and the text file, and no process gets it as an argument.');

  // The newest release in local test mode, from the one file.
  site.releases[stable] = release(stable, files, { key: releaseKey });
  const folder = join(temporary, `plaingym-script-${run}`), name = `plaingym-script-${run}`;
  removeAfterwards(folder, name);
  // A short placeholder left in TUNNEL_TOKEN with another way in, which the setup link's line holds: it hides nothing.
  const installer = scriptCopy(script, 'install.sh', port, values(folder, { TUNNEL_TOKEN: 'token' }));
  // The script runs this first start itself, so it isn't retried: wait for the port, and log its holders on a failure.
  await waitForPortsFree([8443]);
  const first = await runScript(installer, ca);
  if (first.status !== 0) console.error(diagnostics());
  assert.equal(first.status, 0, first.output);
  const installed = checkInstalled(folder, name, first, { release: `${stable} (release)`, asset: 'compose.yaml (one file)', verifier: 'this machine\'s OpenSSL' });
  assert.match(installed.report, /^TUNNEL_TOKEN is filled in, but HTTPS_ROUTE is local, so the file leaves it out\.$/m);
  // Beside what the updater sidecar keeps there once it starts (deploy/README.md, "The updater sidecar"): the pin in
  // .env, and update.sh's lock and state.
  const updaterFiles = /^(?:\.env|\.update\.lock|auto-update\.[a-z]+)$/;
  assert.deepEqual(readdirSync(folder).filter((file) => !updaterFiles.test(file)).sort(), ['compose.yaml', 'plaingym-setup.txt'],
    'the folder holds the filled-in file and the text file');
  assertPrivate(join(folder, 'compose.yaml'), 'a first run\'s compose.yaml');
  // The owner opens the text file in File Station, as a user of the NAS.
  assert.equal((statSync(join(folder, 'plaingym-setup.txt')).mode & 0o777).toString(8), '644', 'the text file can be opened');
  const installedFile = composeFile(folder);
  assert.match(installedFile, /^x-https: \[&https_route local,/m);
  assert.doesNotMatch(installedFile, /&tunnel_token "token"/, 'the placeholder stays out of the file');
  // A release gets no channel line, in any .env the updater has written by now.
  assert.doesNotMatch(envFile(folder), /UPDATE_CHANNEL/, 'a release install writes no update channel');
  assert.doesNotMatch(installed.report, /UPDATE_CHANNEL/, 'a release install\'s text file names no update channel');
  console.log(`PASS: the script installed ${stable} in local test mode and left the setup link in its text file, with a placeholder token left at its top.`);

  // Run again: it reports what exists and changes nothing. The staging folder a first run stopped at its very end
  // leaves (after moving compose.yaml, before removing the folder: only the empty postgres folder left in it) goes.
  const before = { file: installedFile, containers: containers(installed.stack), secrets: secretValues(installed.stack) };
  // Run in the root-owned project folder, naming paths relative to it.
  const staging = join(folder, '.install-staging'), inFolder = { ...options, cwd: folder };
  execFileSync('sudo', ['mkdir', '-p', '.install-staging/postgres'], inFolder);
  // An earlier version of the script left compose.yaml readable by everyone: this run makes it private.
  execFileSync('sudo', ['chmod', '0644', 'compose.yaml'], inFolder);
  const second = await runScript(installer, ca);
  assert.equal(second.status, 0, second.output);
  assertPrivate(join(folder, 'compose.yaml'), 'an older install\'s compose.yaml after a second run');
  assert.match(second.output, /^Others on this machine could read \S+\/compose\.yaml; now only its owner can\.$/m, second.output);
  assert.ok(!existsSync(staging), `a second run removes the empty staging folder:\n${second.output}`);
  assert.match(second.output, /^Removed the empty \S+\/\.install-staging folder an earlier first run left behind\.$/m, second.output);
  assert.match(second.output, /PlainGym is installed there\. This script keeps every file as it is, readable by its owner only where it can hold a secret\./);
  assert.match(second.output, /The project is running; nothing was started\./);
  assert.match(second.output, /^It does not update the gym either: once backups are set up, nightly patches install themselves, and Settings > Updates offers newer releases\.$/m);
  assertNamesUpdates(second.output, 'second run\'s output');
  assertNamesUpdates(readFileSync(join(folder, 'plaingym-setup.txt'), 'utf8'), 'second run\'s text file');
  assert.equal(composeFile(folder), before.file, 'a second run keeps compose.yaml');
  assert.equal(containers(installed.stack), before.containers, 'a second run starts and replaces no container');
  assert.deepEqual(secretValues(installed.stack), before.secrets, 'a second run keeps every secret');
  assert.ok(readFileSync(join(folder, 'plaingym-setup.txt'), 'utf8').includes(`Setup link: ${installed.link}\n`), 'the text file keeps the link');
  console.log('PASS: a second run reported what exists and changed nothing.');

  // The project stopped, and a run whose start fails (a docker stand-in that refuses `up`): it exits 1, as a first
  // run's failed start does. The setup-link container still holds the earlier start's link in its log, but the report
  // gives only a line logged after this run's start. A staging folder with a file in it stays as it is.
  installed.stack.compose(['stop', '--timeout', '10']);
  execFileSync('sudo', ['sh', '-c', 'mkdir -p .install-staging/postgres && echo kept > .install-staging/postgres/01-roles.sh'], inFolder);
  const failingUp = standIns('failing-up', { docker: ['for argument do', '  if [ "$argument" = up ]; then echo "up refused by the test" >&2; exit 1; fi',
    'done', `exec ${real('docker')} "$@"`] });
  const refusedStart = await runScript(installer, ca, `${failingUp}:${process.env.PATH}`);
  assert.equal(refusedStart.status, 1, refusedStart.output);
  assert.match(refusedStart.output, /^PlainGym on this NAS: already installed, but the project did not start$/m, refusedStart.output);
  assert.match(refusedStart.output, /The project is not running: starting it with the files it has\./);
  assert.match(refusedStart.output, /Starting the project failed/);
  assert.equal(readFileSync(join(staging, 'postgres', '01-roles.sh'), 'utf8'), 'kept\n', 'a staging folder with a file in it stays');
  assert.match(refusedStart.output, /^\S+\/\.install-staging still holds files, so this script left them there\.$/m, refusedStart.output);
  execFileSync('sudo', ['rm', '-rf', '.install-staging'], inFolder);
  assert.match(refusedStart.output, /^No setup link yet\./m, refusedStart.output);
  assert.ok(!refusedStart.output.includes(installed.link), `an earlier start's link is not reported:\n${refusedStart.output}`);
  assert.doesNotMatch(readFileSync(join(folder, 'plaingym-setup.txt'), 'utf8'), /^Setup link: /m, 'the text file holds no earlier start\'s link');
  // Started for real (no COMPOSE_FILE in .env yet), it starts from compose.yaml and the report holds the link the
  // restarted setup-link container logged.
  assert.doesNotMatch(envFile(folder), /^COMPOSE_FILE=/m, 'an install before any image update lists no COMPOSE_FILE');
  const composeImage = (pattern, service) => {
    const match = pattern.exec(installedFile);
    assert.ok(match, `compose.yaml pins ${service}'s image by digest`);
    return match[1];
  };
  const composePostgres = composeImage(/^ {4}image: (postgres:\S+@sha256:[a-f0-9]{64})$/m, 'postgres');
  const composeCaddy = composeImage(/^ {4}image: (caddy:\S+@sha256:[a-f0-9]{64})$/m, 'caddy');
  const composeTunnel = composeImage(/^ {4}image: (cloudflare\/cloudflared:\S+@sha256:[a-f0-9]{64})$/m, 'tunnel');
  const containerOf = (service) => docker(['ps', '-aq', '--filter', `label=com.docker.compose.project=${name}`,
    '--filter', `label=com.docker.compose.service=${service}`]).trim().split('\n')[0] ?? '';
  const imageOf = (service) => {
    const cid = containerOf(service);
    assert.ok(cid, `${service} has a container in ${name}`);
    return docker(['inspect', '-f', '{{.Config.Image}}', cid]).trim();
  };
  const restartedAt = Date.now();
  const restart = await runScript(installer, ca);
  assert.equal(restart.status, 0, restart.output);
  assert.match(restart.output, /This run started the project, which was not running\./);
  assert.ok(readFileSync(join(folder, 'plaingym-setup.txt'), 'utf8').includes(`Setup link: ${installed.link}\n`), `the text file holds the link:\n${restart.output}`);
  const setupLinkStart = Date.parse(docker(['inspect', '-f', '{{.State.StartedAt}}', installed.stack.container('setup-link')]).trim());
  assert.ok(setupLinkStart >= restartedAt - 1000, 'the reported link comes from a setup-link start during this run');
  assert.equal(imageOf('postgres'), composePostgres, 'without COMPOSE_FILE, postgres runs compose.yaml\'s image');
  assert.equal(imageOf('caddy'), composeCaddy, 'without COMPOSE_FILE, caddy runs compose.yaml\'s image');
  assert.deepEqual(secretValues(installed.stack), before.secrets, 'a restart keeps every secret');

  // Stopped again, after an update moved PostgreSQL, Caddy and the tunnel through infrastructure-images.yaml in
  // .env's COMPOSE_FILE (with an owner's own Compose file listed too): a second run starts every container on .env's
  // images and loads the owner's file, while ignoring COMPOSE_FILE, COMPOSE_PATH_SEPARATOR, COMPOSE_PROFILES and image
  // variables from the caller's environment.
  installed.stack.compose(['stop', '--timeout', '10']);
  const movedPostgres = `plaingym-test-postgres:${run}`;
  const movedCaddy = `plaingym-test-caddy:${run}`;
  const movedTunnel = `plaingym-test-tunnel:${run}`;
  docker(['tag', composePostgres, movedPostgres]);
  docker(['tag', composeCaddy, movedCaddy]);
  docker(['tag', composeCaddy, movedTunnel]);
  cleanups.unshift(() => spawnSync('docker', ['image', 'rm', movedPostgres, movedCaddy, movedTunnel], options));
  const writeRootFile = (fileName, text, mode = '0644') => execFileSync(
    'sudo', ['-n', 'sh', '-c', 'cat > "$1" && chmod "$2" "$1"', 'sh', fileName, mode],
    { ...inFolder, input: text, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  writeRootFile('infrastructure-images.yaml', [
    '# Written by update.sh; don\'t edit. PostgreSQL, Caddy and the tunnel run the images .env names (POSTGRES_IMAGE, CADDY_IMAGE, TUNNEL_IMAGE).',
    'services:',
    '  postgres:',
    `    image: '\${POSTGRES_IMAGE:-${composePostgres}}'`,
    '  caddy:',
    `    image: '\${CADDY_IMAGE:-${composeCaddy}}'`,
    '  tunnel:',
    `    image: '\${TUNNEL_IMAGE:-${composeTunnel}}'`,
    '',
  ].join('\n'));
  writeRootFile('own-override.yaml', [
    'services:',
    '  app:',
    '    labels:',
    '      plaingym.test.owner-override: kept',
    '  tunnel:',
    '    entrypoint: ["sh", "-c", "trap \'exit 0\' TERM INT; sleep 300 & wait", "--"]',
    '',
  ].join('\n'));
  const keptEnv = envFile(folder).split('\n').filter((line) => line && !/^(?:COMPOSE_FILE|COMPOSE_PROFILES|POSTGRES_IMAGE|CADDY_IMAGE|TUNNEL_IMAGE)=/.test(line));
  const movedEnvLines = [
    'COMPOSE_FILE=compose.yaml:own-override.yaml:infrastructure-images.yaml',
    'COMPOSE_PROFILES=tunnel',
    `POSTGRES_IMAGE=${movedPostgres}`,
    `CADDY_IMAGE=${movedCaddy}`,
    `TUNNEL_IMAGE=${movedTunnel}`,
  ];
  // Readable by everyone, as an earlier version of the script wrote it.
  writeRootFile('.env', `${[...keptEnv, ...movedEnvLines].join('\n')}\n`, '0644');
  const movedRestart = await runScript(installer, ca, process.env.PATH, {
    COMPOSE_FILE: 'nonexistent-from-environment.yaml',
    COMPOSE_PATH_SEPARATOR: ';',
    COMPOSE_PROFILES: 'from-environment',
    POSTGRES_IMAGE: 'from-environment-postgres:ignored',
    CADDY_IMAGE: 'from-environment-caddy:ignored',
    TUNNEL_IMAGE: 'from-environment-tunnel:ignored',
  });
  assert.equal(movedRestart.status, 0, movedRestart.output);
  assert.match(movedRestart.output, /This run started the project, which was not running\./);
  assert.equal(imageOf('postgres'), movedPostgres, 'a second run starts postgres on .env\'s POSTGRES_IMAGE');
  assert.equal(imageOf('caddy'), movedCaddy, 'a second run starts caddy on .env\'s CADDY_IMAGE');
  assert.equal(imageOf('tunnel'), movedTunnel, 'a second run starts tunnel on .env\'s TUNNEL_IMAGE');
  assert.equal(docker(['inspect', '-f', '{{index .Config.Labels "plaingym.test.owner-override"}}', containerOf('app')]).trim(), 'kept',
    'a second run loads the owner\'s Compose file listed in .env\'s COMPOSE_FILE');
  for (const line of movedEnvLines) assert.ok(envFile(folder).split('\n').includes(line), `a second run keeps ${line} in .env`);
  assert.equal(composeFile(folder), before.file, 'a second run keeps compose.yaml');
  assertPrivate(join(folder, '.env'), 'an older install\'s .env after a second run');
  assert.match(movedRestart.output, /^Others on this machine could read \S+\/\.env; now only its owner can\.$/m, movedRestart.output);
  assert.deepEqual(secretValues(installed.stack), before.secrets, 'a restart with moved images keeps every secret');
  assert.ok(readFileSync(join(folder, 'plaingym-setup.txt'), 'utf8').includes(`Setup link: ${installed.link}\n`),
    `the text file holds the link after restarting on moved images:\n${movedRestart.output}`);

  // Setup completed since that start, whose setup-link container still has the link in its log: a run leaves the link
  // out. The owner account is made with the link's token, and the database is then told that the wizard finished.
  const { host, hostname: address, hash } = new URL(installed.link);
  const token = new URLSearchParams(hash.slice(1)).get('token');
  const owner = await request({ address, port: 8443, host, ca: installed.stack.compose(['exec', '-T', 'caddy', 'cat', '/run/plaingym-origin/local-test.crt']),
    path: '/api/setup/owner', method: 'POST', headers: { 'x-setup-token': token },
    body: { name: 'Test Owner', email, password: 'a long test passphrase' } });
  assert.equal(owner.status, 200, 'the link\'s token creates the owner account');
  const finished = installed.stack.compose(['exec', '-T', 'postgres', 'psql', '-X', '-U', 'postgres', '-d', 'plaingym', '-v', 'ON_ERROR_STOP=1', '-c',
    `update gyms set settings = jsonb_set(settings, '{setup,completed}', 'true')`]);
  assert.equal(finished.trim(), 'UPDATE 1');
  assert.ok(setupLinkLog(installed.stack, '2000-01-01T00:00:00Z').includes(`Setup link: ${installed.link}`), 'the setup-link container\'s log still has the link');
  const complete = await runScript(installer, ca);
  assert.equal(complete.status, 0, complete.output);
  const completeText = readFileSync(join(folder, 'plaingym-setup.txt'), 'utf8');
  for (const [what, text] of [['output', complete.output], ['text file', completeText]]) {
    assert.ok(!text.includes(token), `once setup is complete, the ${what} holds no setup token`);
    assert.ok(!/^Setup link: /m.test(text), `once setup is complete, the ${what} holds no setup link`);
    assert.ok(text.split('\n').includes(`setup is complete: sign in at https://${host}/login`), `the ${what} says where to sign in`);
  }
  console.log('PASS: once setup is complete, a run leaves the setup link out of its text file and output.');
  installed.stack.compose(['down', '--volumes', '--remove-orphans', '--timeout', '10']);
  console.log('PASS: a run that restarts the stopped project reports only a setup link logged after its own start, and keeps .env\'s PostgreSQL, Caddy and tunnel images and COMPOSE_FILE.');

  // A Compose older than 2.23.1 and a nightly prerelease: the nightly signed with the release key is refused, the
  // keys never tried in turn; signed with the prerelease key, it installs from compose-files.zip.
  // Wrappers make this machine look like a NAS: a Compose older than 2.23.1, and an OpenSSL before 3.0, whose pkeyutl
  // has no -rawin, so the signature check runs in the pinned Node.js container.
  const wrapper = standIns('nas-tools', {
    docker: [`if [ "$1" = compose ] && [ "$2" = version ]; then echo 'Docker Compose version v2.20.1'; exit 0; fi`, `exec ${real('docker')} "$@"`],
    openssl: [`if [ "$1" = version ]; then echo 'OpenSSL 1.1.1w  11 Sep 2023'; exit 0; fi`,
      `if [ "$1" = pkeyutl ]; then echo 'Usage: pkeyutl [options]' >&2; exit 1; fi`, `exec ${real('openssl')} "$@"`],
  });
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
  // A first run stopped between the zip's files, as when the task is stopped or the NAS loses power: a cp stand-in
  // kills the script (and the subshell it copies in) at once while it copies postgres/01-roles.sh, after the Caddyfile.
  const stopping = standIns('stopping-cp', { cp: ['case "$*" in *01-roles.sh*)',
    '  kill -KILL "$(ps -o ppid= -p "$PPID" | tr -d " ")" "$PPID"; exit 1 ;;', 'esac', `exec ${real('cp')} "$@"`] });
  const killedTemporary = join(temporary, 'killed-tmp');
  mkdirSync(killedTemporary);
  cleanups.push(() => spawnSync('sudo', ['rm', '-rf', killedTemporary], options));
  result = await runScript(zipInstaller, ca, `${stopping}:${oldPath}`, { TMPDIR: killedTemporary });
  assert.notEqual(result.status, 0, result.output);
  assert.ok(existsSync(join(zipFolder, '.install-staging', 'Caddyfile')), `the stopped run had written the Caddyfile:\n${result.output}`);
  assert.deepEqual(readdirSync(zipFolder), ['.install-staging'], 'the stopped run moved nothing into place');
  for (const list of [['ps', '-aq'], ['volume', 'ls', '-q']])
    assert.equal(docker([...list, '--filter', `label=com.docker.compose.project=${zipName}`]).trim(), '', `the stopped run started nothing (${list[0]})`);
  // The next run removes that folder and writes the files again, and is stopped while moving them into place, after
  // the .env with the nightly's channel line and before compose.yaml: an mv stand-in kills it there.
  const stoppingMove = standIns('stopping-mv', { mv: ['case "$*" in *.install-staging/compose.yaml*)',
    '  kill -KILL "$(ps -o ppid= -p "$PPID" | tr -d " ")" "$PPID"; exit 1 ;;', 'esac', `exec ${real('mv')} "$@"`] });
  result = await runScript(zipInstaller, ca, `${stoppingMove}:${oldPath}`, { TMPDIR: killedTemporary });
  assert.notEqual(result.status, 0, result.output);
  assert.deepEqual(readdirSync(zipFolder).sort(), ['.env', '.install-staging', 'Caddyfile', 'postgres'], `the stopped run moved all but compose.yaml:\n${result.output}`);
  assert.equal(envFile(zipFolder), 'UPDATE_CHANNEL=nightly\n', 'the channel line is in place before compose.yaml');
  assertPrivate(join(zipFolder, '.env'), 'a first run\'s .env');
  assertPrivate(join(zipFolder, '.install-staging', 'compose.yaml'), 'compose.yaml in the staging folder');
  for (const list of [['ps', '-aq'], ['volume', 'ls', '-q']])
    assert.equal(docker([...list, '--filter', `label=com.docker.compose.project=${zipName}`]).trim(), '', `the stopped run started nothing (${list[0]})`);
  // The rerun takes that .env for its own, removes the staging folder and installs.
  result = await runScript(zipInstaller, ca, oldPath);
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(readdirSync(zipFolder).filter((file) => !updaterFiles.test(file)).sort(),
    ['Caddyfile', 'compose.yaml', 'plaingym-setup.txt', 'postgres'], 'the rerun leaves no staging folder');
  const verifierImage = script.split('\n').find((line) => line.startsWith('verifier_image='))?.slice('verifier_image='.length);
  const zipped = checkInstalled(zipFolder, zipName, result, {
    release: `${nightly} (prerelease)`, asset: 'compose-files.zip (Compose 2.20.1 is older than 2.23.1)',
    verifier: `Node.js in a container of ${verifierImage} (this machine's OpenSSL can't check Ed25519)`,
  });
  assert.match(zipped.report, /^OpenSSL: OpenSSL 1\.1\.1w {2}11 Sep 2023$/m);
  // The nightly's channel line, which the updater keeps when it adds the app's image to .env.
  assert.match(envFile(zipFolder), /^UPDATE_CHANNEL=nightly$/m, 'a nightly install follows the nightly channel');
  assert.match(zipped.report, /^RELEASE is a nightly prerelease, so this run wrote UPDATE_CHANNEL=nightly to \S+\/\.env: /m, zipped.report);
  assert.equal(readFileSync(join(zipFolder, 'Caddyfile'), 'utf8'), readFileSync(join(deploy, 'Caddyfile'), 'utf8'));
  assert.equal(readFileSync(join(zipFolder, 'postgres/01-roles.sh'), 'utf8'), readFileSync(join(deploy, 'postgres/01-roles.sh'), 'utf8'));
  zipped.stack.compose(['down', '--volumes', '--remove-orphans', '--timeout', '10']);
  console.log(`PASS: with Compose 2.20.1 the script installed the ${nightly} prerelease from compose-files.zip.`);
  console.log('PASS: the Synology install script checks the signature before anything starts, installs and leaves the setup link in its text file, prints no other secret, and a second run changes nothing.');
});
