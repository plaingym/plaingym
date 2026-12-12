// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { AbandonedError, checkDraft, checkDraftFolder, checkTag, defaultRun, draftAssetNames, expectedRelease, keyComplete, parseKey,
  readTar, readTerminal, signRelease } from './sign.mjs';
import { git, root } from './version.mjs';
import { isOtherReleaseAsset } from '../../deploy/release/nas-assets.mjs';

const version = 'v1.2.3', repository = 'release-test/plaingym', image = 'ghcr.io/release-test/app';
const head = git(['rev-parse', 'HEAD']);
const throwaway = () => generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const release = throwaway(), other = throwaway();
const digest = (character) => `sha256:${character.repeat(64)}`;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** A GNU tar archive as deploy-assets.sh writes it (GNU format, numeric root owner, no owner names). */
function writeTar(entries) {
  const blocks = [];
  const header = (name, type, mode, size, mtime, uid = 0) => {
    const bytes = Buffer.alloc(512);
    bytes.write(name, 0, 100, 'utf8');
    bytes.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'latin1');
    bytes.write(`${uid.toString(8).padStart(7, '0')}\0`, 108, 'latin1');
    bytes.write('0000000\0', 116, 'latin1');
    bytes.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
    bytes.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136, 'latin1');
    bytes.write(type, 156, 'latin1');
    bytes.write('ustar  \0', 257, 'latin1');
    bytes.fill(0x20, 148, 156);
    const sum = bytes.reduce((total, byte) => total + byte, 0);
    bytes.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    return bytes;
  };
  const data = (bytes) => [bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512)];
  for (const entry of entries) {
    if (Buffer.byteLength(entry.name) > 100) blocks.push(header('././@LongLink', 'L', 0o644, Buffer.byteLength(entry.name) + 1, 0), ...data(Buffer.from(`${entry.name}\0`)));
    blocks.push(header(entry.name.slice(0, 100), entry.type, entry.mode, entry.data.length, entry.mtime, entry.uid), ...data(entry.data));
  }
  return Buffer.concat([...blocks, Buffer.alloc(10240)]);
}

/** The images' digests a draft's manifest names: the app's, and the updater sidecar's when the tag has one. */
const imagesOf = (expected) => ({ digest: digest('a'), amd64: digest('b'), arm64: digest('c'), ...(expected.updaterImage ? { updater: digest('9') } : {}) });

function draftFor(expected, change = (entries) => entries) {
  const entries = [...expected.archive].sort(([a], [b]) => a.localeCompare(b))
    .map(([name, entry]) => ({ name, ...entry, mtime: expected.time, uid: 0 }));
  const archive = gzipSync(writeTar(change(entries)));
  const images = imagesOf(expected);
  const manifest = Buffer.from(expected.manifest({ ...images, released: '2026-12-09T12:00:00Z', archiveHash: sha256(archive) }));
  return { manifest, archive, bootstrap: expected.bootstrap, nas: Object.fromEntries(expected.nas(images.digest, images.updater)) };
}

const expected = expectedRelease({ commit: head, version, repository, image, publicKeyPem: release.publicKey });
const nasListed = expected.nasNames.length > 0;

/** A terminal that types whatever the test gives it once the prompt it waits for is shown. */
function terminal(answers = {}) {
  const input = Object.assign(new PassThrough(), { isTTY: true, modes: [], setRawMode(value) { this.modes.push(value); return this; } });
  const written = [];
  const output = { write(text) {
    written.push(text);
    for (const [prompt, typed] of Object.entries(answers)) if (text.includes(prompt)) setImmediate(() => { for (const chunk of [typed].flat()) input.write(chunk); });
    return true;
  } };
  return { input, output, written };
}

test('the key prompt reads a pasted PEM or its base64 line without echoing it, and Ctrl+C abandons', async () => {
  // A paste arrives in pieces, with CR line ends and bracketed-paste markers.
  const pem = release.privateKey.replace(/\n/g, '\r');
  const pasted = terminal({ Paste: ['\u001b[200~', pem.slice(0, 20), pem.slice(20), '\u001b[201~'] });
  const text = await readTerminal({ ...pasted, prompt: 'Paste: ', hidden: true, complete: keyComplete });
  assert.deepEqual(pasted.input.modes, [true, false]);
  assert.deepEqual(pasted.written, ['Paste: ', '\n']);
  assert.ok(createPublicKey(parseKey(text)).export({ type: 'spki', format: 'pem' }) === release.publicKey);

  // The base64 line alone, typed with a mistake and a backspace.
  const line = release.privateKey.split('\n').filter((item) => item && !item.startsWith('-----')).join('');
  const typed = terminal({ Paste: ['x\u007f', line, '\r\n'] });
  const lineText = await readTerminal({ ...typed, prompt: 'Paste: ', hidden: true, complete: keyComplete });
  assert.equal(lineText, `${line}\n`);
  assert.equal(typed.written.join(''), 'Paste: \n');
  assert.ok(createPublicKey(parseKey(lineText)).export({ type: 'spki', format: 'pem' }) === release.publicKey);

  // A PEM isn't finished at its first line.
  assert.equal(keyComplete(`${release.privateKey.split('\n')[0]}\n`), false);
  assert.equal(keyComplete('\n\n'), false);

  const stopped = terminal({ Paste: ['abc', '\u0003'] });
  await assert.rejects(readTerminal({ ...stopped, prompt: 'Paste: ', hidden: true, complete: keyComplete }), AbandonedError);
  assert.deepEqual(stopped.input.modes, [true, false]);
  // Never from a pipe or file: only a terminal.
  const piped = terminal();
  piped.input.isTTY = false;
  await assert.rejects(readTerminal({ ...piped, prompt: 'Paste: ', hidden: true, complete: keyComplete }), /in a terminal/);
});

test('only an unencrypted Ed25519 private key is accepted, and the refusal never quotes it', () => {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const locked = generateKeyPairSync('ed25519', { privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: randomBytes(16).toString('hex') },
    publicKeyEncoding: { type: 'spki', format: 'pem' } });
  for (const text of [rsa.privateKey, locked.privateKey, release.publicKey, 'not a key', `${release.privateKey.split('\n')[1]}\nextra\n`, '']) {
    assert.throws(() => parseKey(text), (error) => {
      assert.match(error.message, /not an unencrypted Ed25519 private key/);
      for (const line of text.split('\n').filter((item) => item.length > 8 && !item.startsWith('-----'))) assert.ok(!error.message.includes(line));
      return true;
    });
  }
});

test('the tar reader reads Git archives and GNU archives with long names', () => {
  const archive = readTar(defaultRun('git', ['archive', '--format=tar', head, 'deploy'], { binary: true }));
  assert.ok(archive.some((entry) => entry.name === 'deploy/' && entry.type === '5'));
  assert.equal(archive.find((entry) => entry.name === 'deploy/install.sh')?.data.toString('utf8'), git(['show', `${head}:deploy/install.sh`], root, { raw: true }));
  const long = `deploy/${'a'.repeat(120)}`;
  const entries = readTar(writeTar([{ name: long, type: '0', mode: 0o644, data: Buffer.from('x'), mtime: 1 }]));
  assert.deepEqual(entries.map((entry) => [entry.name, entry.data.toString()]), [[long, 'x']]);
  const broken = writeTar([{ name: 'deploy/a', type: '0', mode: 0o644, data: Buffer.from('x'), mtime: 1 }]);
  broken[0] = 0x45;
  assert.throws(() => readTar(broken), /bad checksum/);
  assert.throws(() => readTar(Buffer.concat([writeTar([]), Buffer.from('trailing')])), /data after its end/);
});

test('a draft passes only when its manifest, deploy archive and bootstrap.sh are what the tag gives', () => {
  const draft = draftFor(expected);
  assert.deepEqual(checkDraft(draft, expected), imagesOf(expected));
  const manifest = draft.manifest.toString('utf8');
  assert.match(manifest, new RegExp(`^revision=${head}$`, 'm'));
  assert.match(manifest, /^rollback_floor=v\d+\.\d+\.\d+$/m);
  assert.match(manifest, /^migrations=sha256:[a-f0-9]{64}$/m);
  assert.doesNotMatch(manifest, /^channel=/m);

  const refused = (changed, message) => assert.throws(() => checkDraft(changed, expected), message);
  for (const [from, to] of [[/^rollback_floor=.*$/m, 'rollback_floor=v0.1.0'], [/^revision=.*$/m, `revision=${'0'.repeat(40)}`],
    [/^migrations=.*$/m, `migrations=${digest('d')}`], [/^image=.*$/m, 'image=ghcr.io/someone/app'], [/^version=.*$/m, 'version=v1.2.4'],
    [/^released=.*\n/m, 'released=2026-12-09T12:00:00Z\nchannel=prerelease\n'], [/^host\.lib\.sh=.*$/m, `host.lib.sh=${digest('e')}`]])
    refused({ ...draft, manifest: Buffer.from(manifest.replace(from, to)) }, /manifest differs from the tag's/);
  refused({ ...draft, manifest: Buffer.from(manifest.replace(/^digest=.*$/m, 'digest=latest')) }, /no valid digest line/);
  refused({ ...draft, manifest: Buffer.from(`${manifest}\nchannel=prerelease\n`) }, /at line \d+: expected its end, found "channel=prerelease"/);
  // The archive must be the one the manifest lists, and hold exactly the tag's deploy files, modes, owners and times.
  refused({ ...draft, archive: draftFor(expected, (entries) => entries.slice(1)).archive }, /manifest differs/);
  // Each with a manifest that lists the changed archive, so only the archive's contents are wrong.
  const archive = (change) => draftFor(expected, change);
  refused(archive((entries) => entries.map((entry) => entry.name === 'deploy/update.sh' ? { ...entry, data: Buffer.from('#!/bin/sh\n') } : entry)), /update\.sh differs/);
  refused(archive((entries) => entries.map((entry) => entry.name === 'deploy/install.sh' ? { ...entry, mode: 0o777 } : entry)), /install\.sh differs/);
  refused(archive((entries) => entries.map((entry) => entry.name === 'deploy/lib.sh' ? { ...entry, uid: 1000 } : entry)), /another owner or time/);
  refused(archive((entries) => entries.map((entry) => entry.name === 'deploy/lib.sh' ? { ...entry, mtime: entry.mtime + 1 } : entry)), /another owner or time/);
  refused(archive((entries) => [...entries, { name: 'deploy/extra.sh', type: '0', mode: 0o755, data: Buffer.from('x'), mtime: expected.time, uid: 0 }]), /has deploy\/extra\.sh/);
  refused(archive((entries) => entries.filter((entry) => entry.name !== 'deploy/restore.sh')), /lacks deploy\/restore\.sh/);
  refused(archive((entries) => [...entries, entries.find((entry) => entry.name === 'deploy/lib.sh')]), /twice/);
  // GNU tar applies a pax size or sparse map this reader doesn't, so a draft archive with any pax header is refused.
  for (const type of ['x', 'g'])
    refused(archive((entries) => entries.flatMap((entry) => entry.name === 'deploy/lib.sh'
      ? [{ name: 'deploy/PaxHeader', type, mode: 0o644, data: Buffer.from('12 size=999\n'), mtime: expected.time, uid: 0 }, entry] : [entry])), /pax header/);
  refused(archive((entries) => entries.map((entry) => entry.name === 'deploy/release-signing.pem' ? { ...entry, data: Buffer.from(other.publicKey) } : entry)), /release-signing\.pem differs/);
  refused({ ...draft, bootstrap: Buffer.from(draft.bootstrap.toString('utf8').replace(/^release_repository=.*$/m, 'release_repository=someone/else')) }, /bootstrap\.sh differs/);
  // The Compose install's assets: each as the tag builds it with the manifest's image digest, and listed with its SHA-256.
  assert.deepEqual(expected.nasNames, nasListed ? ['compose.yaml', 'compose-files.zip', 'synology-install.sh'] : []);
  for (const name of expected.nasNames) {
    const line = `nas.${name}=sha256:${sha256(draft.nas[name])}`;
    assert.ok(manifest.split('\n').includes(line), line);
    refused({ ...draft, nas: { ...draft.nas, [name]: Buffer.concat([draft.nas[name], Buffer.from('\n')]) } }, { message: `The draft's ${name} differs from the tag's.` });
    refused({ ...draft, nas: { ...draft.nas, [name]: undefined } }, { message: `The draft's ${name} differs from the tag's.` });
    const relisted = manifest.split('\n').map((entry) => (entry === line ? `nas.${name}=${digest('f')}` : entry)).join('\n');
    refused({ ...draft, manifest: Buffer.from(relisted) }, /manifest differs from the tag's/);
  }
  if (nasListed) {
    // The compose asset pins the app by the manifest's digest, so another digest gives another asset and manifest line.
    const pinned = `    image: \${APP_IMAGE:-${image}:${version}@${digest('a')}}`;
    assert.ok(draft.nas['compose.yaml'].toString('utf8').split('\n').includes(pinned), pinned);
    const another = draftFor(expected);
    refused({ ...another, manifest: Buffer.from(another.manifest.toString('utf8').replace(/^digest=.*$/m, `digest=${digest('d')}`)) }, /manifest differs from the tag's/);
  }
  // The updater sidecar's image: pushed beside the app's as OWNER/updater with the release's tag, by the manifest's digest.
  assert.equal(expected.updaterImage, 'ghcr.io/release-test/updater:v1.2.3');
  assert.ok(manifest.split('\n').includes(`updater_image=ghcr.io/release-test/updater:v1.2.3@${digest('9')}`));
  if (nasListed) {
    const pinned = `    image: \${UPDATER_IMAGE:-ghcr.io/release-test/updater:v1.2.3@${digest('9')}}`;
    assert.ok(draft.nas['compose.yaml'].toString('utf8').split('\n').includes(pinned), pinned);
    // Another updater digest pins another compose asset, so the manifest's asset lines no longer match.
    refused({ ...draft, manifest: Buffer.from(manifest.replace(/^updater_image=.*$/m, `updater_image=ghcr.io/release-test/updater:v1.2.3@${digest('8')}`)) },
      /manifest differs from the tag's/);
  }
  for (const to of [`updater_image=ghcr.io/someone/updater:v1.2.3@${digest('9')}`, `updater_image=ghcr.io/release-test/updater:v1.2.4@${digest('9')}`])
    refused({ ...draft, manifest: Buffer.from(manifest.replace(/^updater_image=.*$/m, to)) }, /manifest differs from the tag's/);
  refused({ ...draft, manifest: Buffer.from(manifest.replace(/^updater_image=.*\n/m, '')) }, /no valid updater_image line/);
  // The Cloudflare Tunnel image: the one the tag's compose.nas.yaml pins for its tunnel service, right after Caddy's.
  const tunnelPin = /^ {2}tunnel:\n(?: {4}#.*\n)* {4}image: (\S+)$/m.exec(git(['show', `${head}:deploy/compose.nas.yaml`]))?.[1];
  assert.match(expected.tunnelImage ?? '', /^cloudflare\/cloudflared:\d{4}\.\d{1,2}\.\d{1,3}@sha256:[a-f0-9]{64}$/);
  assert.equal(expected.tunnelImage, tunnelPin);
  const lines = manifest.split('\n');
  assert.equal(lines[lines.findIndex((line) => line.startsWith('caddy_image=')) + 1], `tunnel_image=${tunnelPin}`);
  for (const to of [`tunnel_image=${tunnelPin.replace(/@.*/, `@${digest('7')}`)}`, `tunnel_image=cloudflare/cloudflared:2020.1.0@${tunnelPin.replace(/^.*@/, '')}`])
    refused({ ...draft, manifest: Buffer.from(manifest.replace(/^tunnel_image=.*$/m, to)) }, /manifest differs from the tag's/);
  refused({ ...draft, manifest: Buffer.from(manifest.replace(/^tunnel_image=.*\n/m, '')) }, /manifest differs from the tag's/);
  // The stamps are the version's and the key's.
  const library = gunzipSync(draft.archive).includes(Buffer.from(`\nupdater_version=${version}\n`));
  assert.ok(library);
  assert.match(draft.bootstrap.toString('utf8'), new RegExp(`^release_key=${release.publicKey.split('\n')[1].replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')}$`, 'm'));
});

test('--check-draft refuses a folder without one of the Compose install assets as it refuses a changed one', { skip: !nasListed && 'the tag lists no Compose install assets' }, () => {
  const folder = mkdtempSync(join(tmpdir(), 'release-sign-folder-'));
  try {
    const draft = draftFor(expected);
    const [manifestName, archiveName, bootstrapName] = draftAssetNames(version);
    for (const [name, bytes] of [[manifestName, draft.manifest], [archiveName, draft.archive], [bootstrapName, draft.bootstrap], ...Object.entries(draft.nas)])
      writeFileSync(join(folder, name), bytes);
    const check = () => checkDraftFolder({ version, folder, revision: head, repository, image, publicKeyPem: release.publicKey });
    assert.deepEqual(check(), imagesOf(expected));
    const [first] = expected.nasNames;
    rmSync(join(folder, first));
    assert.throws(check, { message: `The draft's ${first} differs from the tag's.` });
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('the Compose install assets may not take the name of any other asset a draft holds', () => {
  for (const name of [...draftAssetNames(version), 'release-manifest.txt.sig']) assert.ok(isOtherReleaseAsset(name), name);
});

test('a tag from before the Compose install assets expects none, as its own publish.sh left none', () => {
  // The tag's deploy/ without deploy/release/nas-assets.txt, as a patch release from an older release branch has it.
  const older = expectedRelease({ commit: head, version, repository, image, publicKeyPem: release.publicKey, run: (command, args, options) => {
    const output = defaultRun(command, args, options);
    if (command !== 'git' || args[0] !== 'archive') return output;
    return writeTar(readTar(output).filter((entry) => (entry.type === '0' || entry.type === '5') && entry.name !== 'deploy/release/nas-assets.txt')
      .map((entry) => ({ name: entry.name, type: entry.type, mode: entry.mode, data: entry.data, mtime: entry.mtime, uid: 0 })));
  } });
  assert.deepEqual(older.nasNames, []);
  assert.deepEqual(draftAssetNames(version, older.nasNames), ['release-manifest.txt', `plaingym-deploy-${version}.tar.gz`, 'bootstrap.sh']);
  const draft = { ...draftFor(older), nas: {} };
  assert.doesNotMatch(draft.manifest.toString('utf8'), /^nas\./m);
  assert.deepEqual(checkDraft(draft, older), imagesOf(older));
});

test('a tag from before the updater sidecar expects no updater image, as its own publish.sh pushed none', () => {
  // The tag's lib.sh without updater_image_pattern and its Compose install without the updater service, as a patch
  // release from an older release branch has them.
  const without = { 'deploy/lib.sh': /^updater_image_pattern=.*\n/m, 'deploy/compose.nas.yaml': /^ {2}updater:\n(?: {4}.*\n)*/m };
  const older = expectedRelease({ commit: head, version, repository, image, publicKeyPem: release.publicKey, run: (command, args, options) => {
    const output = defaultRun(command, args, options);
    if (command !== 'git' || args[0] !== 'archive') return output;
    return writeTar(readTar(output).filter((entry) => entry.type === '0' || entry.type === '5')
      .map((entry) => ({ name: entry.name, type: entry.type, mode: entry.mode, mtime: entry.mtime, uid: 0,
        data: without[entry.name] ? Buffer.from(entry.data.toString('utf8').replace(without[entry.name], '')) : entry.data })));
  } });
  assert.equal(older.updaterImage, undefined);
  const draft = draftFor(older);
  assert.doesNotMatch(draft.manifest.toString('utf8'), /^updater_image=/m);
  assert.deepEqual(checkDraft(draft, older), { digest: digest('a'), amd64: digest('b'), arm64: digest('c') });
});

/** expectedRelease for HEAD with some of its deploy files changed, as an older or broken tag has them. */
const releaseWith = (changes) => expectedRelease({ commit: head, version, repository, image, publicKeyPem: release.publicKey, run: (command, args, options) => {
  const output = defaultRun(command, args, options);
  if (command !== 'git' || args[0] !== 'archive') return output;
  return writeTar(readTar(output).filter((entry) => entry.type === '0' || entry.type === '5')
    .map((entry) => ({ name: entry.name, type: entry.type, mode: entry.mode, mtime: entry.mtime, uid: 0,
      data: changes[entry.name] ? Buffer.from(changes[entry.name](entry.data.toString('utf8'))) : entry.data })));
} });

test('a tag from before the tunnel image was listed expects no tunnel_image line, as its own deploy-assets.sh wrote none', () => {
  const older = releaseWith({ 'deploy/lib.sh': (text) => text.replace(/^tunnel_image_pattern=.*\n/m, '') });
  assert.equal(older.tunnelImage, undefined);
  const draft = draftFor(older);
  assert.doesNotMatch(draft.manifest.toString('utf8'), /^tunnel_image=/m);
  assert.deepEqual(checkDraft(draft, older), imagesOf(older));
  // Its draft with the line a newer release has differs from what the tag gives.
  const added = draft.manifest.toString('utf8').replace(/^(caddy_image=.*\n)/m, `$1tunnel_image=${expected.tunnelImage}\n`);
  assert.throws(() => checkDraft({ ...draft, manifest: Buffer.from(added) }, older), /manifest differs from the tag's/);
});

test('a tag whose compose.nas.yaml pins another tunnel image, or none, has no release', () => {
  const tunnelImage = /^( {4}image: )cloudflare\/cloudflared:.*$/m;
  for (const change of [(text) => text.replace(tunnelImage, '$1cloudflare/cloudflared:latest'),
    (text) => text.replace(tunnelImage, `$1cloudflare/cloudflared:2026.12.0`),
    (text) => text.replace(tunnelImage, `$1example/cloudflared:2026.12.0@${digest('7')}`),
    (text) => text.replace(/^ {2}tunnel:\n/m, '  other:\n')])
    assert.throws(() => releaseWith({ 'deploy/compose.nas.yaml': change }), /compose\.nas\.yaml must pin cloudflare\/cloudflared:YYYY\.M\.N by digest/);
});

/** GitHub as `gh` answers for one draft (and, optionally, other releases), recording every write. */
function github(draft, { releases = [], failPublish = false, publishThenFail = false, drafts = 1 } = {}) {
  let nextAsset = 100;
  const state = { draft: true, latest: undefined, writes: [],
    assets: [['release-manifest.txt', draft.manifest], [`plaingym-deploy-${version}.tar.gz`, draft.archive], ['bootstrap.sh', draft.bootstrap],
      ...Object.entries(draft.nas ?? {})]
      .map(([name, data]) => ({ id: nextAsset++, name, data, state: 'uploaded' })) };
  const view = (id = 7) => ({ id, tag_name: version, draft: state.draft, prerelease: false, html_url: `https://github.com/${repository}/releases/tag/${version}`,
    assets: state.assets.map(({ id: assetId, name, state: assetState }) => ({ id: assetId, name, state: assetState })) });
  const run = (command, args, options) => {
    if (command === 'git') return defaultRun(command, args, options);
    const text = args.join(' ');
    if (text === `api --paginate --slurp repos/${repository}/releases?per_page=100`)
      return JSON.stringify([[...Array.from({ length: drafts }, (_, index) => view(7 + index)), ...releases]]);
    if (text === `api repos/${repository}/releases/7`) return JSON.stringify(view());
    let match = /^api -H Accept: application\/octet-stream repos\/[^ ]+\/releases\/assets\/(\d+)$/.exec(text);
    if (match) return state.assets.find((asset) => asset.id === Number(match[1])).data;
    if (text.startsWith(`api repos/${repository}/actions/workflows/release.yml/runs?event=push&head_sha=${head}`))
      return JSON.stringify({ workflow_runs: [{ head_branch: version, html_url: 'https://github.com/runs/1', status: 'completed', conclusion: 'success' }] });
    state.writes.push(text);
    match = /^release upload (\S+) (.+) --clobber -R (\S+)$/.exec(text);
    if (match) {
      state.assets = state.assets.filter((asset) => asset.name !== basename(match[2]));
      state.assets.push({ id: nextAsset++, name: basename(match[2]), data: readFileSync(match[2]), state: 'uploaded' });
      return '';
    }
    match = /^api -X PATCH repos\/[^ ]+\/releases\/7 -F draft=false -f make_latest=(true|false)$/.exec(text);
    if (match) {
      if (failPublish) throw new Error('HTTP 502');
      state.draft = false; state.latest = match[1];
      if (publishThenFail) throw new Error('timed out');
      return '{}';
    }
    match = /^api -X DELETE repos\/[^ ]+\/releases\/assets\/(\d+)$/.exec(text);
    if (match) { state.assets = state.assets.filter((asset) => asset.id !== Number(match[1])); return ''; }
    throw new Error(`Unexpected gh call: ${text}`);
  };
  return { run, state };
}

const signing = (draft, key = release.privateKey, answer = 'yes\r', options = {}) => {
  const hub = github(draft, options);
  const io = terminal({ 'Type yes': answer, Paste: key });
  const lines = [];
  const result = signRelease({ version, repository, run: hub.run, ...io, log: (line) => lines.push(line), publicKeyPem: release.publicKey,
    tag: () => ({ commit: head }) });
  return { result, hub, io, lines };
};

test('pnpm release:sign signs the checked manifest so installs verify it, uploads the signature and publishes the draft', async () => {
  const draft = draftFor(expected);
  const { result, hub, io, lines } = signing(draft);
  assert.deepEqual(await result, { published: true, latest: true });
  assert.equal(hub.state.draft, false);
  assert.equal(hub.state.latest, 'true');
  assert.deepEqual(hub.state.assets.map((asset) => asset.name).sort(), [...draftAssetNames(version, expected.nasNames), 'release-manifest.txt.sig'].sort());
  const signature = hub.state.assets.find((asset) => asset.name === 'release-manifest.txt.sig').data;
  assert.equal(signature.length, 64);
  assert.ok(verify(null, draft.manifest, createPublicKey(release.publicKey), signature));
  // The key never reaches the output, and the maintainer saw the image digests and the Release run before the prompt.
  const shown = [...io.written, ...lines].join('\n');
  for (const line of release.privateKey.split('\n').filter((item) => item && !item.startsWith('-----'))) assert.ok(!shown.includes(line));
  assert.match(lines.join('\n'), new RegExp(`${image}@${digest('a')}[^\\n]*linux/amd64 ${digest('b')}, linux/arm64 ${digest('c')}`));
  assert.match(lines.join('\n'), /Release run: https:\/\/github\.com\/runs\/1 \(completed, success\)/);

  // As an install checks it, with deploy/lib.sh's manifest_verify (OpenSSL), where a POSIX shell and OpenSSL are at hand.
  const shell = spawnSync('sh', ['-c', 'command -v openssl'], { encoding: 'utf8' });
  if (process.platform !== 'win32' && shell.status === 0) {
    const folder = mkdtempSync(join(tmpdir(), 'release-sign-test-'));
    try {
      writeFileSync(join(folder, 'public.pem'), release.publicKey);
      writeFileSync(join(folder, 'release-manifest.txt'), draft.manifest);
      writeFileSync(join(folder, 'release-manifest.txt.sig'), signature);
      // The library is named relative to the working directory, so no absolute path reaches the shell's command line.
      const checked = spawnSync('sh', ['-c', '. ./deploy/lib.sh; manifest_verify "$1/public.pem" "$1/release-manifest.txt" "$1/release-manifest.txt.sig"', 'sh', folder], { cwd: root });
      assert.equal(checked.status, 0, String(checked.stderr));
    } finally { rmSync(folder, { recursive: true, force: true }); }
  }
});

test('a backport below a newer stable release is published without becoming the latest', async () => {
  const { result, hub } = signing(draftFor(expected), release.privateKey, 'yes\r', { releases: [{ id: 3, tag_name: 'v1.3.0', draft: false, prerelease: false, assets: [] }] });
  assert.deepEqual(await result, { published: true, latest: false });
  assert.equal(hub.state.latest, 'false');
});

test('signing refuses another key, a changed draft or a no, before anything is uploaded', async () => {
  const draft = draftFor(expected);
  const wrongKey = signing(draft, other.privateKey);
  await assert.rejects(wrongKey.result, /not deploy\/release-signing\.pem's\. Nothing was uploaded/);
  assert.deepEqual(wrongKey.hub.state.writes, []);

  const changed = { ...draft, bootstrap: Buffer.from(`${draft.bootstrap}# changed\n`) };
  const tampered = signing(changed);
  await assert.rejects(tampered.result, /bootstrap\.sh differs/);
  assert.deepEqual(tampered.hub.state.writes, []);
  assert.ok(!tampered.io.written.some((text) => text.includes('Paste')), 'no key is asked for a draft that fails its check');

  const declined = signing(draft, release.privateKey, 'no\r');
  await assert.rejects(declined.result, AbandonedError);
  assert.deepEqual(declined.hub.state.writes, []);
  assert.ok(!declined.io.written.some((text) => text.includes('Paste')));

  const abandoned = signing(draft, '\u0003');
  await assert.rejects(abandoned.result, AbandonedError);
  assert.deepEqual(abandoned.hub.state.writes, []);

  const published = signing(draft, release.privateKey, 'yes\r', { releases: [{ id: 9, tag_name: version, draft: false, prerelease: false, assets: [] }] });
  await assert.rejects(published.result, /already published/);
  const twice = signing(draft, release.privateKey, 'yes\r', { drafts: 2 });
  await assert.rejects(twice.result, /2 draft releases/);
  for (const run of [published, twice]) assert.deepEqual(run.hub.state.writes, []);
});

test('a publish that fails after the upload takes the signature off again, and a second run publishes', async () => {
  const draft = draftFor(expected);
  const failed = signing(draft, release.privateKey, 'yes\r', { failPublish: true });
  await assert.rejects(failed.result, /HTTP 502/);
  assert.equal(failed.hub.state.draft, true);
  assert.deepEqual(failed.hub.state.assets.map((asset) => asset.name).sort(), [...draftAssetNames(version, expected.nasNames)].sort());
  assert.match(failed.hub.state.writes.at(-1), /^api -X DELETE /);
  // A signature an interrupted run left on the draft is replaced.
  const again = signing(draft);
  await again.result;
  assert.equal(again.hub.state.draft, false);

  // A publish request that fails after GitHub published the release leaves the signature on it.
  const late = signing(draft, release.privateKey, 'yes\r', { publishThenFail: true });
  await assert.rejects(late.result, /timed out/);
  assert.equal(late.hub.state.draft, false);
  assert.ok(late.hub.state.assets.some((asset) => asset.name === 'release-manifest.txt.sig'));
  assert.ok(!late.hub.state.writes.some((text) => text.startsWith('api -X DELETE ')));
  assert.match(late.lines.join('\n'), /published although the request reported an error/);
});

test('the tag check takes origin\'s annotated, verified tag on its release branch at the package version', () => {
  const tagObject = 'f'.repeat(40);
  const answers = (overrides = {}) => {
    const calls = [];
    const replies = { 'ls-remote': `${tagObject}\trefs/tags/v1.4.0\n${head}\trefs/tags/v1.4.0^{}\n`, 'rev-parse --verify': tagObject,
      'rev-parse v1.4.0^{commit}': head, verified: 'true', 'merge-base': '', package: '{ "version": "1.4.0" }', ...overrides };
    const run = (command, args) => {
      const text = args.join(' ');
      calls.push(`${command} ${text}`);
      const key = text.startsWith('ls-remote') ? 'ls-remote' : text.startsWith('rev-parse --verify') ? 'rev-parse --verify'
        : text.startsWith('api ') ? 'verified' : text.startsWith('merge-base') ? 'merge-base' : text.startsWith('show') ? 'package'
          : text.startsWith('fetch') ? 'fetch' : text;
      const reply = replies[key];
      if (reply instanceof Error) throw reply;
      return reply ?? '';
    };
    return { run, calls };
  };
  const ok = answers();
  assert.deepEqual(checkTag({ version: 'v1.4.0', repository, run: ok.run, log: () => {} }), { commit: head, tagObject });
  assert.ok(ok.calls.includes('git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main'));
  const patch = answers({ 'ls-remote': `${tagObject}\trefs/tags/v1.4.2\n${head}\trefs/tags/v1.4.2^{}\n`, 'rev-parse v1.4.2^{commit}': head, package: '{ "version": "1.4.2" }' });
  checkTag({ version: 'v1.4.2', repository, run: patch.run, log: () => {} });
  assert.ok(patch.calls.includes(`git merge-base --is-ancestor ${head} refs/remotes/origin/release/1.4`));
  const refuse = (overrides, message) => assert.throws(() => checkTag({ version: 'v1.4.0', repository, run: answers(overrides).run, log: () => {} }), message);
  refuse({ 'ls-remote': '' }, /origin has no v1\.4\.0 tag/);
  refuse({ 'ls-remote': `${head}\trefs/tags/v1.4.0\n` }, /not an annotated tag/);
  refuse({ 'rev-parse --verify': 'e'.repeat(40) }, /not the one in this clone/);
  refuse({ verified: 'false' }, /signed tag that GitHub verified/);
  refuse({ 'merge-base': new Error('exit 1') }, /must be tagged on main/);
  refuse({ package: '{ "version": "1.3.9" }' }, /does not match the root package\.json version/);
});

test('deploy-assets.sh\'s archive, bootstrap.sh and manifest lines are what the draft check expects',
  { skip: process.platform === 'win32' && 'needs a POSIX shell, GNU tar, Unix file modes and line ends' }, () => {
    const folder = mkdtempSync(join(tmpdir(), 'release-sign-assets-'));
    try {
      writeFileSync(join(folder, 'public.pem'), release.publicKey);
      const built = spawnSync('sh', [join(root, 'deploy/release/deploy-assets.sh'), '--revision', head, '--version', version, '--repository', repository,
        '--public-key', join(folder, 'public.pem'), '--out', folder], { encoding: 'utf8' });
      assert.equal(built.status, 0, built.stderr);
      const archive = readFileSync(join(folder, `plaingym-deploy-${version}.tar.gz`));
      const manifest = expected.manifest({ ...imagesOf(expected), released: '2026-12-09T12:00:00Z', archiveHash: sha256(archive) });
      assert.ok(manifest.includes(readFileSync(join(folder, 'host-digests.txt'), 'utf8')), `${manifest}\n---\n${readFileSync(join(folder, 'host-digests.txt'), 'utf8')}`);
      assert.ok(manifest.includes(readFileSync(join(folder, 'infrastructure-images.txt'), 'utf8')));
      // The Compose install's assets as publish.sh has nas-assets.mjs build them, pinned by the index digests.
      if (nasListed) {
        const pins = ['--pin', `APP_IMAGE=${image}:${version}@${digest('a')}`,
          ...(expected.updaterImage ? ['--pin', `UPDATER_IMAGE=${expected.updaterImage}@${digest('9')}`] : [])];
        const lines = spawnSync(process.execPath, [join(root, 'deploy/release/nas-assets.mjs'), '--revision', head, ...pins,
          '--out', folder], { encoding: 'utf8' });
        assert.equal(lines.status, 0, lines.stderr);
        assert.ok(manifest.includes(lines.stdout), `${manifest}\n---\n${lines.stdout}`);
      }
      writeFileSync(join(folder, 'release-manifest.txt'), manifest);
      assert.deepEqual(checkDraftFolder({ version, folder, revision: head, repository, image, publicKeyPem: release.publicKey }), imagesOf(expected));
    } finally { rmSync(folder, { recursive: true, force: true }); }
  });
