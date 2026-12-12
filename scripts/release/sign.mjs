// SPDX-License-Identifier: AGPL-3.0-only
// `pnpm release:sign vX.Y.Z`: signs and publishes the draft stable release the Release workflow left for a pushed tag
// (deploy/README.md, "Releases"). The release signing key never reaches CI: the maintainer pastes it at a hidden
// prompt, and it stays in this process. It is never written to a file, an argument, an environment variable or a log.
//
// Before asking for the key, it recomputes from the tagged commit everything the release fixes and refuses on any
// difference: the version and commit, the deploy archive's files, owners, modes and times, `bootstrap.sh`'s bytes, the
// host-file digests, the PostgreSQL and Caddy images, the migrations digest, the rollback floor and the one-file Compose
// install's assets the tag lists (deploy/release/nas-assets.mjs, given the image digest). It can't rebuild
// the images, so it prints their digests and the Release run that pushed them, and asks for a yes. It refuses a key
// that isn't `deploy/release-signing.pem`'s, checks the signature the way an install does, uploads it, checks the
// draft's assets again, and publishes the draft. Anything refused or abandoned before publishing leaves the draft as
// it was, so the command can run again.
//
//   pnpm release:sign vX.Y.Z [--repository OWNER/REPO]
//   node scripts/release/sign.mjs vX.Y.Z --check-draft DIR --revision COMMIT --repository OWNER/REPO --image IMAGE --public-key PUBLIC.pem
//
// --check-draft runs only the draft check, on local copies of the draft's assets in DIR (deploy/test/release.sh
// checks what publish.sh --unsigned leaves); it signs and uploads nothing.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { buildNasAssets, nasListPath, nasManifestLines, readNasList } from '../../deploy/release/nas-assets.mjs';
import { isLatest } from './latest.mjs';
import { root } from './version.mjs';

export const stablePattern = /^v(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const releasedPattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
const postgresPattern = /^postgres:18(\.[0-9]{1,3})?@sha256:[a-f0-9]{64}$/;
const caddyPattern = /^caddy:2\.[0-9]{1,3}\.[0-9]{1,3}-alpine@sha256:[a-f0-9]{64}$/;
// deploy/lib.sh's tunnel_image_pattern.
const tunnelPattern = /^cloudflare\/cloudflared:[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,3}@sha256:[a-f0-9]{64}$/;
const sigName = 'release-manifest.txt.sig';
/** The draft's assets: the manifest, the deploy archive, bootstrap.sh and the Compose install's assets the tag lists;
 * publishing adds the signature. */
export const draftAssetNames = (version, nasNames = []) => ['release-manifest.txt', `plaingym-deploy-${version}.tar.gz`, 'bootstrap.sh', ...nasNames];

export class AbandonedError extends Error {
  constructor() { super('Abandoned. Nothing was uploaded or published.'); }
}

/** @param {string} command @param {string[]} args @param {{ binary?: boolean, cwd?: string }} [options] */
export function defaultRun(command, args, { binary = false, cwd = root } = {}) {
  const output = execFileSync(command, args, { cwd, maxBuffer: 256 * 1024 * 1024, timeout: 300_000, killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } });
  return binary ? output : output.toString('utf8');
}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// --- Tar ------------------------------------------------------------------------------------------------------

const block = 512;
const field = (header, start, end) => {
  const bytes = header.subarray(start, end);
  const stop = bytes.indexOf(0);
  return bytes.subarray(0, stop < 0 ? bytes.length : stop).toString('utf8');
};
const octal = (header, start, end) => {
  const text = header.subarray(start, end).toString('latin1').replace(/[\0 ]+$/, '').replace(/^ +/, '');
  if (!/^[0-7]*$/.test(text)) throw new Error('The archive has a header field that is not octal.');
  return text ? Number.parseInt(text, 8) : 0;
};
const paxPath = (data) => {
  let path;
  for (let offset = 0; offset < data.length;) {
    const space = data.indexOf(0x20, offset);
    const length = Number(data.subarray(offset, space).toString('latin1'));
    if (space < 0 || !Number.isInteger(length) || length <= 0) throw new Error('The archive has a malformed pax header.');
    const record = data.subarray(space + 1, offset + length - 1).toString('utf8');
    if (record.startsWith('path=')) path = record.slice(5);
    offset += length;
  }
  return path;
};

/**
 * The entries of an uncompressed tar archive: Git's pax archives and GNU tar's, with long names. Refuses a bad
 * checksum and anything after the end-of-archive blocks other than zeros. With `pax: false` it also refuses pax
 * headers: deploy-assets.sh writes GNU format with none, and GNU tar applies pax keys (a size, a sparse map) this
 * reader doesn't, so an archive that has them could unpack differently from what was checked.
 * @param {Buffer} bytes
 * @param {{ pax?: boolean }} [options]
 */
export function readTar(bytes, { pax = true } = {}) {
  const entries = [];
  let offset = 0, longName, extendedPath;
  while (offset + block <= bytes.length) {
    const header = bytes.subarray(offset, offset + block);
    if (header.every((byte) => byte === 0)) {
      if (!bytes.subarray(offset).every((byte) => byte === 0)) throw new Error('The archive has data after its end.');
      return entries;
    }
    let sum = 0;
    for (let index = 0; index < block; index += 1) sum += index >= 148 && index < 156 ? 0x20 : header[index];
    if (octal(header, 148, 156) !== sum) throw new Error('The archive has a header with a bad checksum.');
    const size = octal(header, 124, 136);
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const data = bytes.subarray(offset + block, offset + block + size);
    if (data.length !== size) throw new Error('The archive is truncated.');
    offset += block + Math.ceil(size / block) * block;
    if (!pax && (type === 'g' || type === 'x')) throw new Error('The archive has a pax header, which a GNU format archive never has.');
    if (type === 'g') continue;
    if (type === 'x') { extendedPath = paxPath(data); continue; }
    if (type === 'L') { longName = field(data, 0, data.length); continue; }
    let name = field(header, 0, 100);
    // POSIX ustar splits long names into a prefix; GNU tar's magic leaves that area to other fields.
    if (header.subarray(257, 263).toString('latin1') === 'ustar\0') {
      const prefix = field(header, 345, 500);
      if (prefix) name = `${prefix}/${name}`;
    }
    name = extendedPath ?? longName ?? name;
    extendedPath = longName = undefined;
    entries.push({ name, type, mode: octal(header, 100, 108), uid: octal(header, 108, 116), gid: octal(header, 116, 124),
      mtime: octal(header, 136, 148), linkname: field(header, 157, 257), uname: field(header, 265, 297),
      gname: field(header, 297, 329), data: Buffer.from(data) });
  }
  throw new Error('The archive has no end.');
}

// --- What the tag fixes ---------------------------------------------------------------------------------------

/** Replaces each `key=` line with `key=value`, each exactly once, as deploy-assets.sh's awk does (which also ends the
 * last line with a newline). */
function stamp(text, values, what) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const found = new Map();
  const stamped = lines.map((line) => {
    const key = line.endsWith('=') ? line.slice(0, -1) : '';
    if (!Object.hasOwn(values, key)) return line;
    found.set(key, (found.get(key) ?? 0) + 1);
    return `${line}${values[key]}`;
  });
  if (Object.keys(values).some((key) => found.get(key) !== 1)) throw new Error(`The tag's ${what} lacks its stamp lines.`);
  return Buffer.from(`${stamped.join('\n')}\n`);
}

/** deploy/lib.sh's compose_image: the first `image:` in SERVICE's block under `services:`. */
export function composeImage(text, service) {
  let services = false, inside = false;
  for (const line of text.split('\n')) {
    if (/^[^ #]/.test(line)) { services = /^services:\s*$/.test(line); inside = false; continue; }
    if (services && /^ {2}[^ #]/.test(line)) { inside = line.replace(/\s+$/, '') === `  ${service}:`; continue; }
    if (inside && line.startsWith('    image:')) {
      const value = line.replace(/^ {4}image:\s*/, '').replace(/\s+$/, '');
      return /^'.*'$|^".*"$/.test(value) ? value.slice(1, -1) : value;
    }
  }
  return '';
}

/** The release key's PEM as the release carries it (`openssl pkey -pubout`), and its one base64 line. */
export function normalPublicKey(pem) {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The release key is not an Ed25519 public key.');
  const text = String(key.export({ type: 'spki', format: 'pem' }));
  return { key, pem: Buffer.from(text), line: text.split('\n').filter((line) => line && !line.startsWith('-----')).join('') };
}

/**
 * Everything the tagged commit fixes about its release, computed the way deploy-assets.sh and publish.sh do: the deploy
 * archive's entries, bootstrap.sh's bytes, and the manifest lines that don't come from the images.
 */
export function expectedRelease({ commit, version, repository, image, publicKeyPem, run = defaultRun }) {
  const entries = readTar(run('git', ['archive', '--format=tar', commit, 'deploy', 'packages/db/src/migrations'], { binary: true }));
  const time = Number(run('git', ['show', '-s', '--format=%ct', commit]).trim());
  const files = new Map(entries.filter((entry) => entry.type === '0').map((entry) => [entry.name, entry.data]));
  const { pem, line } = normalPublicKey(publicKeyPem);
  const libText = files.get('deploy/lib.sh')?.toString('utf8');
  const bootstrapText = files.get('deploy/bootstrap.sh')?.toString('utf8');
  const composeText = files.get('deploy/compose.yaml')?.toString('utf8');
  if (libText === undefined || bootstrapText === undefined || composeText === undefined || !files.has('deploy/install.sh'))
    throw new Error(`${commit} has no deploy/install.sh, bootstrap.sh, lib.sh or compose.yaml.`);
  const replaced = new Map([['deploy/lib.sh', stamp(libText, { updater_version: version }, 'lib.sh')], ['deploy/release-signing.pem', pem]]);
  if (!files.has('deploy/release-signing.pem')) throw new Error(`${commit} has no deploy/release-signing.pem.`);
  /** @type {Map<string, { type: string, mode: number, data: Buffer }>} */
  const archive = new Map();
  for (const entry of entries.filter((item) => item.name === 'deploy/' || item.name.startsWith('deploy/'))) {
    if (entry.type === '5') archive.set(entry.name, { type: '5', mode: 0o755, data: Buffer.alloc(0) });
    else if (entry.type === '0') archive.set(entry.name, { type: '0', mode: entry.mode & 0o100 ? 0o755 : 0o644, data: replaced.get(entry.name) ?? entry.data });
    else throw new Error(`${commit}'s ${entry.name} is not a plain file or folder.`);
  }
  const hostFiles = /^host_files='([^']*)'$/m.exec(libText)?.[1].split(/\s+/).filter(Boolean) ?? [];
  if (!hostFiles.length) throw new Error(`${commit}'s lib.sh lists no host files.`);
  const hostLines = ['host_format=1', ...hostFiles.map((name) => {
    const file = archive.get(`deploy/${name}`);
    if (file?.type !== '0') throw new Error(`Missing host file: ${name}`);
    return `host.${name.toLowerCase()}=sha256:${sha256(file.data)}`;
  })];
  const postgres = composeImage(composeText, 'postgres'), caddy = composeImage(composeText, 'caddy');
  if (!postgresPattern.test(postgres) || !caddyPattern.test(caddy)) throw new Error(`${commit}'s compose.yaml must pin postgres:18 and caddy:2.N.N-alpine by digest.`);
  // The Cloudflare Tunnel image the tag's compose.nas.yaml pins, which deploy-assets.sh lists after Caddy's from the
  // release whose lib.sh has tunnel_image_pattern; an older tag's manifest has none.
  /** @type {string | undefined} */
  let tunnel;
  if (/^tunnel_image_pattern=/m.test(libText)) {
    tunnel = composeImage(files.get('deploy/compose.nas.yaml')?.toString('utf8') ?? '', 'tunnel');
    if (!tunnelPattern.test(tunnel)) throw new Error(`${commit}'s compose.nas.yaml must pin cloudflare/cloudflared:YYYY.M.N by digest for its tunnel service.`);
  }
  // publish.sh: `find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum` in the migrations folder.
  const prefix = 'packages/db/src/migrations/';
  const migrationFiles = entries.filter((entry) => entry.name.startsWith(prefix) && entry.type !== '5');
  if (!migrationFiles.length || migrationFiles.some((entry) => entry.type !== '0' || /[\\\n]/.test(entry.name)))
    throw new Error(`${commit}'s migrations are not plain files.`);
  const sums = migrationFiles.map((entry) => ({ path: Buffer.from(`./${entry.name.slice(prefix.length)}`), data: entry.data }))
    .sort((a, b) => Buffer.compare(a.path, b.path))
    .map((entry) => `${sha256(entry.data)}  ${entry.path.toString('utf8')}\n`).join('');
  const floorText = run('git', ['show', `${commit}:deploy/release/rollback-floor.txt`]).replace(/\n+$/, '');
  if (!floorText) throw new Error(`${commit} records no rollback floor (deploy/release/rollback-floor.txt).`);
  const floor = `v${floorText.replace(/^v/, '')}`;
  if (!stablePattern.test(floor)) throw new Error(`${commit}'s rollback floor is not a vX.Y.Z version: ${floor}`);
  // The updater sidecar's image, which publish.sh pushes beside the app's as OWNER/updater with the same tag and names
  // in the manifest (updater_image); a tag from before the sidecar has none.
  const updaterImage = /^updater_image_pattern=/m.test(libText) ? `${image.replace(/\/[^/]+$/, '')}/updater:${version}` : undefined;
  // The one-file Compose install's assets the tag lists (deploy/release/nas-assets.txt; a tag from before them lists
  // none), built as publish.sh builds them, with the images pinned by the digests the draft's manifest names.
  const nasList = files.get(`deploy/${nasListPath}`);
  const nasNames = nasList ? readNasList(nasList.toString('utf8')).map((asset) => asset.name) : [];
  /** @param {string} digest @param {string} [updater] @returns {Map<string, Buffer>} */
  const nas = (digest, updater) => (nasList
    ? buildNasAssets({ read: (path) => files.get(`deploy/${path}`), time, pins: {
      APP_IMAGE: `${image}:${version}@${digest}`, ...(updaterImage ? { UPDATER_IMAGE: `${updaterImage}@${updater}` } : {}) } })
    : new Map());
  return {
    time,
    archive,
    bootstrap: stamp(bootstrapText, { release_version: version, release_repository: repository, release_key: line }, 'bootstrap.sh'),
    nasNames,
    nas,
    updaterImage,
    tunnelImage: tunnel,
    /** The manifest publish.sh writes, given the image digests and release time only the draft can say. */
    manifest: ({ digest, amd64, arm64, updater, released, archiveHash }) => [
      'format=plaingym-release-manifest/2', `version=${version}`, `image=${image}`, `digest=${digest}`, `rollback_floor=${floor}`,
      `digest.linux/amd64=${amd64}`, `digest.linux/arm64=${arm64}`,
      `deploy_archive=plaingym-deploy-${version}.tar.gz`, `deploy_archive_sha256=sha256:${archiveHash}`,
      ...hostLines, `postgres_image=${postgres}`, `caddy_image=${caddy}`, ...(tunnel ? [`tunnel_image=${tunnel}`] : []), ...(updaterImage ? [`updater_image=${updaterImage}@${updater}`] : []),
      ...nasManifestLines(nas(digest, updater)),
      `revision=${commit}`, `migrations=sha256:${sha256(Buffer.from(sums))}`, `released=${released}`, ''].join('\n'),
  };
}

/**
 * Refuses a draft whose manifest, deploy archive, bootstrap.sh or Compose install assets differ from what the tagged
 * commit gives. Returns the image fields the commit can't check, for the maintainer to confirm.
 * @param {{ manifest: Buffer, archive: Buffer, bootstrap: Buffer, nas?: Record<string, Buffer | undefined> }} draft
 */
export function checkDraft(draft, expected) {
  const fields = new Map();
  for (const line of draft.manifest.toString('utf8').split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) fields.set(line.slice(0, at), fields.has(line.slice(0, at)) ? null : line.slice(at + 1));
  }
  const value = (key, pattern) => {
    const text = fields.get(key);
    if (typeof text !== 'string' || !pattern.test(text)) throw new Error(`The draft's manifest has no valid ${key} line.`);
    return text;
  };
  const images = { digest: value('digest', digestPattern), amd64: value('digest.linux/amd64', digestPattern), arm64: value('digest.linux/arm64', digestPattern),
    // The updater's digest, after its name and tag, which the manifest comparison below checks.
    ...(expected.updaterImage ? { updater: value('updater_image', /^[^@\s]+@sha256:[a-f0-9]{64}$/).replace(/^[^@]*@/, '') } : {}) };
  const manifest = expected.manifest({ ...images, released: value('released', releasedPattern), archiveHash: sha256(draft.archive) });
  if (!Buffer.from(manifest).equals(draft.manifest)) {
    const want = manifest.split('\n'), got = draft.manifest.toString('utf8').split('\n');
    const first = want.findIndex((line, at) => line !== got[at]);
    // Lines past the expected end, after an empty line, differ only in the draft.
    const index = first < 0 ? want.length : first;
    throw new Error(`The draft's manifest differs from the tag's at line ${index + 1}: expected ${index < want.length ? `"${want[index]}"` : 'its end'}, found "${got[index] ?? ''}".`);
  }
  if (!expected.bootstrap.equals(draft.bootstrap)) throw new Error("The draft's bootstrap.sh differs from the tag's.");
  // Each Compose install asset, rebuilt with the image digest the (now checked) manifest names.
  for (const [name, bytes] of expected.nas(images.digest, images.updater))
    if (!draft.nas?.[name]?.equals(bytes)) throw new Error(`The draft's ${name} differs from the tag's.`);
  let entries;
  try { entries = readTar(gunzipSync(draft.archive), { pax: false }); }
  catch (error) { throw new Error(`The draft's deploy archive can't be read: ${error instanceof Error ? error.message : error}`, { cause: error }); }
  const seen = new Set();
  for (const entry of entries) {
    const want = expected.archive.get(entry.name);
    if (!want) throw new Error(`The draft's deploy archive has ${entry.name}, which the tag's deploy/ folder doesn't.`);
    if (seen.has(entry.name)) throw new Error(`The draft's deploy archive has ${entry.name} twice.`);
    seen.add(entry.name);
    if (entry.type !== want.type || entry.mode !== want.mode || !entry.data.equals(want.data))
      throw new Error(`The draft's deploy archive's ${entry.name} differs from the tag's.`);
    if (entry.uid !== 0 || entry.gid !== 0 || entry.uname !== '' || entry.gname !== '' || entry.linkname !== '' || entry.mtime !== expected.time)
      throw new Error(`The draft's deploy archive's ${entry.name} has another owner or time than the tag's.`);
  }
  const missing = [...expected.archive.keys()].find((name) => !seen.has(name));
  if (missing) throw new Error(`The draft's deploy archive lacks ${missing}.`);
  return images;
}

// --- The tag on origin ----------------------------------------------------------------------------------------

/** The tagged commit, once origin's tag is the local one (or fetched), annotated, verified by GitHub, on its release
 * branch and at the root package version. */
export function checkTag({ version, repository, run = defaultRun, log }) {
  const remote = run('git', ['ls-remote', '--tags', 'origin', `refs/tags/${version}`, `refs/tags/${version}^{}`])
    .split('\n').map((line) => line.split('\t')).filter((parts) => parts.length === 2);
  const tagObject = remote.find(([, ref]) => ref === `refs/tags/${version}`)?.[0];
  const peeled = remote.find(([, ref]) => ref === `refs/tags/${version}^{}`)?.[0];
  if (!tagObject) throw new Error(`origin has no ${version} tag. Push the tag first; the Release workflow then leaves a draft to sign.`);
  if (!peeled) throw new Error(`origin's ${version} is not an annotated tag.`);
  let local = '';
  try { local = run('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${version}`]).trim(); } catch { /* No local tag. */ }
  if (!local) {
    run('git', ['fetch', '--no-tags', 'origin', `refs/tags/${version}:refs/tags/${version}`]);
    local = run('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${version}`]).trim();
    log(`Fetched ${version} from origin.`);
  }
  if (local !== tagObject) throw new Error(`origin's ${version} tag is not the one in this clone (${tagObject} on origin, ${local} here).`);
  const commit = run('git', ['rev-parse', `${version}^{commit}`]).trim();
  if (commit !== peeled) throw new Error(`${version} does not point at ${peeled}.`);
  if (run('gh', ['api', `repos/${repository}/git/tags/${tagObject}`, '--jq', '.verification.verified']).trim() !== 'true')
    throw new Error(`${version} is not a signed tag that GitHub verified.`);
  const [, major, minor, patch] = stablePattern.exec(version) ?? [];
  const branch = patch === '0' ? 'main' : `release/${major}.${minor}`;
  run('git', ['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
  try { run('git', ['merge-base', '--is-ancestor', commit, `refs/remotes/origin/${branch}`]); }
  catch { throw new Error(`${version} must be tagged on ${branch}.`); }
  const packageVersion = JSON.parse(run('git', ['show', `${commit}:package.json`])).version;
  if (`v${packageVersion}` !== version) throw new Error(`${version} does not match the root package.json version at ${commit}.`);
  return { commit, tagObject };
}

// --- The terminal ---------------------------------------------------------------------------------------------

/**
 * Reads from a terminal until `complete(text)`. Hidden input switches the terminal to raw mode and echoes nothing;
 * Ctrl+C abandons. Pasted line ends (CR, LF or CRLF) become LF, and escape sequences (bracketed paste) are dropped.
 */
export function readTerminal({ input, output, prompt, hidden = false, complete }) {
  if (!input.isTTY || typeof input.setRawMode !== 'function')
    return Promise.reject(new Error('Run pnpm release:sign in a terminal: it reads the key only at its own prompt.'));
  output.write(prompt);
  return new Promise((resolve, reject) => {
    let text = '', escape = 0, previous = '';
    const finish = (error, value) => {
      input.off('data', onData); input.off('end', onEnd); input.off('error', onError);
      if (hidden) { input.setRawMode(false); output.write('\n'); }
      input.pause();
      if (error) reject(error); else resolve(value);
    };
    const onEnd = () => finish(new AbandonedError());
    const onError = (error) => finish(error);
    const onData = (chunk) => {
      for (const char of String(chunk)) {
        const last = previous;
        previous = char;
        if (escape === 1) { escape = char === '[' ? 2 : 0; continue; }
        if (escape === 2) { if (char >= '@' && char <= '~') escape = 0; continue; }
        if (char === '\u001b') { escape = 1; continue; }
        if (char === '\u0003' || char === '\u0004') return finish(new AbandonedError());
        if (char === '\u007f' || char === '\b') { if (text && !text.endsWith('\n')) text = text.slice(0, -1); continue; }
        if (char === '\n' && last === '\r') continue;
        if (char === '\r' || char === '\n') {
          text += '\n';
          if (complete(text)) return finish(null, text);
          continue;
        }
        if (char < ' ') continue;
        text += char;
        if (text.length > 16_384) return finish(new Error('That is too long for a release key.'));
      }
    };
    input.on('data', onData); input.once('end', onEnd); input.once('error', onError);
    input.setEncoding?.('utf8');
    if (hidden) input.setRawMode(true);
    input.resume();
  });
}

/** A pasted PEM is complete at its END line; a pasted base64 line at its line end. */
export function keyComplete(text) {
  const lines = text.split('\n').slice(0, -1).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return false;
  return lines[0].startsWith('-----BEGIN') ? lines.some((line) => /^-----END [A-Z ]+-----$/.test(line)) : true;
}

/** The pasted text as an Ed25519 private key: a PKCS#8 PEM, or the one base64 line inside it. Errors never quote it. */
export function parseKey(text) {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const refuse = () => new Error('That is not an unencrypted Ed25519 private key (its PEM, or the one base64 line inside it). Nothing was uploaded.');
  // An encrypted or public key fails to parse without more input, and any other kind of key is refused below.
  let key;
  try {
    key = lines[0]?.startsWith('-----BEGIN')
      ? createPrivateKey({ key: `${lines.join('\n')}\n`, format: 'pem' })
      : lines.length === 1 && /^[A-Za-z0-9+/]+={0,2}$/.test(lines[0])
        ? createPrivateKey({ key: Buffer.from(lines[0], 'base64'), format: 'der', type: 'pkcs8' })
        : undefined;
  } catch { throw refuse(); }
  if (key?.asymmetricKeyType !== 'ed25519') throw refuse();
  return key;
}

// --- GitHub ---------------------------------------------------------------------------------------------------

const releasesOf = (repository, run) => JSON.parse(run('gh', ['api', '--paginate', '--slurp', `repos/${repository}/releases?per_page=100`])).flat();
const download = (repository, asset, run) => run('gh', ['api', '-H', 'Accept: application/octet-stream', `repos/${repository}/releases/assets/${asset.id}`], { binary: true });

/** The one draft for VERSION, refusing a published release, several drafts, or assets other than the draft's. */
function findDraft(version, repository, run, nasNames) {
  const tagged = releasesOf(repository, run).filter((item) => item.tag_name === version);
  if (tagged.some((item) => !item.draft)) throw new Error(`${version} is already published.`);
  if (!tagged.length) throw new Error(`There is no draft release for ${version}: its Release run hasn't finished, or failed.`);
  if (tagged.length > 1) throw new Error(`There are ${tagged.length} draft releases for ${version}. Delete all but the one the Release run for the tag made, then run this again.`);
  const draft = tagged[0];
  const names = draft.assets.map((asset) => asset.name).sort();
  const expected = draftAssetNames(version, nasNames);
  // A signature an earlier, interrupted run uploaded is replaced.
  const allowed = new Set([...expected, sigName]);
  if (names.some((name) => !allowed.has(name)) || expected.some((name) => !names.includes(name)) || new Set(names).size !== names.length)
    throw new Error(`The ${version} draft has the assets ${names.join(', ')}; expected ${expected.join(', ')}.`);
  if (draft.assets.some((asset) => asset.state !== 'uploaded')) throw new Error(`An asset of the ${version} draft isn't fully uploaded.`);
  return draft;
}

function assetsOf(release, repository, run) {
  return Object.fromEntries(release.assets.map((asset) => [asset.name, download(repository, asset, run)]));
}

/** The Release runs for the tag, for the maintainer to compare with the image digests. */
function releaseRuns(version, commit, repository, run) {
  try {
    const runs = JSON.parse(run('gh', ['api', `repos/${repository}/actions/workflows/release.yml/runs?event=push&head_sha=${commit}&per_page=20`])).workflow_runs ?? [];
    return runs.filter((item) => item.head_branch === version).map((item) => `${item.html_url} (${item.status}${item.conclusion ? `, ${item.conclusion}` : ''})`);
  } catch { return []; }
}

// --- The command ----------------------------------------------------------------------------------------------

export function defaultRepository(run = defaultRun) {
  let configured = '';
  try { configured = run('git', ['config', '--get', 'plaingym.repository']).trim(); } catch { /* Use the GitHub origin. */ }
  const origin = run('git', ['remote', 'get-url', 'origin']).trim();
  return configured || (/(?:github\.com[/:])([^/]+\/[^/]+?)(?:\.git)?$/.exec(origin)?.[1] ?? '');
}

/**
 * Maintainer entry point. Tests supply the commands' answers (`run`), a fake terminal, and their own trusted key and
 * tag check; the release key itself is only ever what the terminal gives.
 */
export async function signRelease({ version, repository, run = defaultRun, input = process.stdin, output = process.stdout,
  log = (line) => output.write(`${line}\n`), publicKeyPem, tag = checkTag }) {
  if (!stablePattern.test(version ?? '')) throw new Error('Usage: pnpm release:sign vX.Y.Z [--repository OWNER/REPO]');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? '')) throw new Error('Cannot determine the GitHub repository from origin (or plaingym.repository); give --repository OWNER/REPO.');
  const { commit } = tag({ version, repository, run, log });
  const trusted = normalPublicKey(publicKeyPem ?? run('git', ['show', `${commit}:deploy/release-signing.pem`]));
  const image = `ghcr.io/${repository.split('/')[0].toLowerCase()}/app`;
  const expected = expectedRelease({ commit, version, repository, image, publicKeyPem: trusted.pem, run });
  const draft = findDraft(version, repository, run, expected.nasNames);
  const downloaded = assetsOf(draft, repository, run);
  const [manifestName, archiveName, bootstrapName] = draftAssetNames(version);
  const checked = { manifest: downloaded[manifestName], archive: downloaded[archiveName], bootstrap: downloaded[bootstrapName],
    nas: Object.fromEntries(expected.nasNames.map((name) => [name, downloaded[name]])) };
  const images = checkDraft(checked, expected);
  const runs = releaseRuns(version, commit, repository, run);
  log(`The ${version} draft matches its tag: commit ${commit}, the deploy archive, bootstrap.sh, the host files, the migrations, the rollback floor${expected.nasNames.length ? ` and ${expected.nasNames.join(', ')}` : ''}.`);
  log('Its images can only be checked by the run that built and pushed them:');
  log(`  ${image}@${images.digest} (linux/amd64 ${images.amd64}, linux/arm64 ${images.arm64})`);
  if (expected.updaterImage) log(`  ${expected.updaterImage}@${images.updater}`);
  log(runs.length ? runs.map((line) => `  Release run: ${line}`).join('\n') : '  No Release run for the tag was found; check the repository\'s Actions.');
  const answer = await readTerminal({ input, output, prompt: `Sign and publish ${version}? Type yes: `, complete: () => true });
  if (answer.trim() !== 'yes') throw new AbandonedError();
  const pasted = await readTerminal({ input, output, hidden: true, complete: keyComplete,
    prompt: 'Paste the release signing key (its PEM, or the one base64 line inside it); nothing is shown: ' });
  const key = parseKey(pasted);
  if (!createPublicKey(key).export({ type: 'spki', format: 'der' }).equals(trusted.key.export({ type: 'spki', format: 'der' })))
    throw new Error("That key is not deploy/release-signing.pem's. Nothing was uploaded.");
  const signature = sign(null, checked.manifest, key);
  // As an install checks it (deploy/lib.sh, manifest_verify): 64 bytes of Ed25519 over the manifest's exact bytes.
  if (signature.length !== 64 || !verify(null, checked.manifest, trusted.key, signature)) throw new Error('The new signature does not verify. Nothing was uploaded.');

  const folder = mkdtempSync(join(tmpdir(), 'release-sign-'));
  let uploaded = false;
  try {
    writeFileSync(join(folder, sigName), signature);
    run('gh', ['release', 'upload', version, join(folder, sigName), '--clobber', '-R', repository]);
    uploaded = true;
    // Download every asset again: what installs will get must be what was checked and signed.
    const assertSame = (release, when) => {
      const names = release.assets.map((asset) => asset.name).sort();
      const all = [...draftAssetNames(version, expected.nasNames), sigName].sort();
      if (names.join('\n') !== all.join('\n')) throw new Error(`${when}, the ${version} release has the assets ${names.join(', ')}.`);
      const now = assetsOf(release, repository, run);
      for (const [name, bytes] of Object.entries({ ...checked.nas, [manifestName]: checked.manifest, [archiveName]: checked.archive, [bootstrapName]: checked.bootstrap, [sigName]: signature }))
        if (!now[name].equals(bytes)) throw new Error(`${when}, the ${version} release's ${name} is not the one that was checked.`);
    };
    assertSame(JSON.parse(run('gh', ['api', `repos/${repository}/releases/${draft.id}`])), 'After uploading the signature');
    const latest = isLatest(version, releasesOf(repository, run).map((item) => ({ tagName: item.tag_name, isDraft: item.draft, isPrerelease: item.prerelease })));
    run('gh', ['api', '-X', 'PATCH', `repos/${repository}/releases/${draft.id}`, '-F', 'draft=false', '-f', `make_latest=${latest}`]);
    uploaded = false;
    const published = JSON.parse(run('gh', ['api', `repos/${repository}/releases/${draft.id}`]));
    if (published.draft) throw new Error(`${version} is still a draft after publishing it.`);
    try { assertSame(published, 'After publishing'); }
    catch (error) { throw new Error(`${error instanceof Error ? error.message : error} Delete the ${version} release now, then find out what changed it.`, { cause: error }); }
    log(`Published ${version}${latest ? ' as the latest release' : ''}: ${published.html_url}`);
    return { published: true, latest };
  } catch (error) {
    // Before publishing, take the signature off again so the draft is as it was. A publish request that failed may
    // still have published the release, which then keeps its signature: installs need it.
    if (uploaded) {
      try {
        const current = JSON.parse(run('gh', ['api', `repos/${repository}/releases/${draft.id}`]));
        if (current.draft) {
          const asset = current.assets.find((item) => item.name === sigName);
          if (asset) run('gh', ['api', '-X', 'DELETE', `repos/${repository}/releases/assets/${asset.id}`]);
        } else log(`${version} was published although the request reported an error; its signature stays. Check that its release has all ${draftAssetNames(version, expected.nasNames).length + 1} assets.`);
      } catch { log(`Could not remove ${sigName} from the ${version} draft; running this again replaces it.`); }
    }
    throw error;
  } finally { rmSync(folder, { recursive: true, force: true }); }
}

/** --check-draft: the draft check alone, on local copies of the draft's assets. */
export function checkDraftFolder({ version, folder, revision, repository, image, publicKeyPem, run = defaultRun }) {
  if (!stablePattern.test(version ?? '')) throw new Error('--check-draft takes a vX.Y.Z version.');
  const expected = expectedRelease({ commit: revision, version, repository, image, publicKeyPem, run });
  const [manifestName, archiveName, bootstrapName] = draftAssetNames(version);
  // A Compose install asset the folder lacks is refused as different from the tag's, as a draft without it is.
  const optional = (name) => {
    try { return readFileSync(join(folder, name)); }
    catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return undefined; throw error; }
  };
  return checkDraft({ manifest: readFileSync(join(folder, manifestName)), archive: readFileSync(join(folder, archiveName)),
    bootstrap: readFileSync(join(folder, bootstrapName)),
    nas: Object.fromEntries(expected.nasNames.map((name) => [name, optional(name)])) }, expected);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), options = {};
  const version = args[0] && !args[0].startsWith('--') ? args.shift() : undefined;
  const flags = { '--repository': 'repository', '--check-draft': 'folder', '--revision': 'revision', '--image': 'image', '--public-key': 'publicKey' };
  try {
    while (args.length) {
      const flag = args.shift(), value = args.shift();
      if (!value || !Object.hasOwn(flags, flag)) throw new Error('Usage: pnpm release:sign vX.Y.Z [--repository OWNER/REPO]');
      options[flags[flag]] = value;
    }
    if (options.folder) {
      if (!options.revision || !options.repository || !options.image || !options.publicKey) throw new Error('--check-draft needs --revision, --repository, --image and --public-key.');
      checkDraftFolder({ version, folder: options.folder, revision: options.revision, repository: options.repository, image: options.image,
        publicKeyPem: readFileSync(options.publicKey) });
      console.log(`The ${version} draft in ${options.folder} matches ${options.revision}.`);
    } else {
      if (options.revision || options.image || options.publicKey) throw new Error('--revision, --image and --public-key go only with --check-draft.');
      await signRelease({ version, repository: options.repository ?? defaultRepository() });
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
