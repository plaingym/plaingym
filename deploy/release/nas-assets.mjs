// SPDX-License-Identifier: AGPL-3.0-only
// nas-assets.mjs: the release assets of the one-file Compose install (deploy/README.md, "The one-file Compose
// install"), built from a commit's deploy/ folder. publish.sh runs it once the multi-arch index is pushed and lists each
// asset's SHA-256 in the signed release manifest; scripts/release/sign.mjs builds them again from the tag to check a
// draft. The same commit, pins and time always give the same bytes.
//
//   node deploy/release/nas-assets.mjs --revision COMMIT --pin APP_IMAGE=IMAGE:TAG@sha256:DIGEST
//     --pin UPDATER_IMAGE=IMAGE:TAG@sha256:DIGEST [--pin ...] --out DIR
//
// DIR gets every asset the commit's deploy/release/nas-assets.txt lists (the one list), and the command prints their
// manifest lines, `nas.NAME=sha256:HEX`, in that order. A --pin replaces each `image: ${NAME:?...}` of a source with
// `${NAME:-REFERENCE}`: the release's image unless the install's .env names another, as the updater sidecar does for
// the version it installed. Every image of every asset must then be pinned by digest, or nothing is written.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** The list of assets, as a path in deploy/: read from the commit being released, so an older tag has none. */
export const nasListPath = 'release/nas-assets.txt';
const kinds = new Set(['compose', 'zip', 'file']);

/**
 * The assets a nas-assets.txt lists, in order: `NAME KIND SOURCE` lines, `#` comments and empty lines skipped.
 * @param {string} text
 * @returns {Array<{ name: string, kind: string, source: string }>}
 */
export function readNasList(text) {
  const list = [];
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 3 || !kinds.has(parts[1])) throw new Error(`Invalid ${nasListPath} line: ${line}`);
    list.push({ name: parts[0], kind: parts[1], source: parts[2] });
  }
  if (!list.length) throw new Error(`${nasListPath} lists no assets.`);
  return list;
}

const digestReference = /^[^\s'"$@]+@sha256:[a-f0-9]{64}$/;
const placeholder = /^\$\{([A-Z][A-Z0-9_]*)(?::?[?-][^}]*)?\}$/;
const assetName = /^[a-z0-9][a-z0-9._-]*$/;
const sourcePath = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;

/** The release's other assets (publish.sh, deploy-assets.sh), whose names no asset of the list may take. */
const otherReleaseAssets = new Set(['release-manifest.txt', 'release-manifest.txt.sig', 'bootstrap.sh']);
/** @param {string} name */
export const isOtherReleaseAsset = (name) => otherReleaseAssets.has(name) || name.startsWith('plaingym-deploy-');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** No carriage return and no NUL. @param {string} text */
const plainText = (text) => !text.includes('\r') && !text.includes('\u0000');

/**
 * Replaces each `image: ${NAME...}` whose NAME is pinned with `${NAME:-REFERENCE}`, then refuses any image left without
 * a digest, and a pin no image uses.
 * @param {string} text @param {Record<string, string>} pins @param {string} what
 */
export function pinImages(text, pins, what) {
  for (const [name, reference] of Object.entries(pins))
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || !digestReference.test(reference)) throw new Error(`Invalid pin ${name}=${reference}: give NAME=IMAGE[:TAG]@sha256:DIGEST.`);
  const used = new Set();
  const lines = text.split('\n').map((line) => {
    const match = /^(\s+image:\s*)(\S.*?)\s*$/.exec(line);
    if (!match) return line;
    const name = placeholder.exec(match[2])?.[1];
    const pinned = name !== undefined && Object.hasOwn(pins, name);
    const value = pinned ? pins[name] : match[2];
    if (pinned) used.add(name);
    if (!digestReference.test(value)) throw new Error(`${what} names the image ${match[2]}, which is not pinned by digest.`);
    return pinned ? `${match[1]}\${${name}:-${value}}` : `${match[1]}${value}`;
  });
  const unused = Object.keys(pins).filter((name) => !used.has(name));
  if (unused.length) throw new Error(`${what} has no image \${${unused.join('}, ${')}} to pin.`);
  return lines.join('\n');
}

/**
 * The `file:` lines of the top-level `configs:` block, as this repository's compose files lay it out (two-space names,
 * four-space keys): each config's line index and its path in deploy/.
 * @param {string} text @param {string} what
 */
export function configFiles(text, what) {
  const lines = text.split('\n');
  const found = [];
  let inside = false;
  lines.forEach((line, index) => {
    if (/^[^\s#]/.test(line)) { inside = /^configs:\s*$/.test(line); return; }
    const match = inside ? /^ {4}file:\s*(\S+)\s*$/.exec(line) : null;
    if (!match) return;
    const path = match[1].replace(/^\.\//, '');
    if (!match[1].startsWith('./') || !sourcePath.test(path) || path.split('/').some((part) => part === '..'))
      throw new Error(`${what}'s config file ${match[1]} is not a ./ path inside deploy/.`);
    found.push({ index, path });
  });
  return found;
}

/**
 * A config file's text for a literal block scalar: refused when the block couldn't keep it byte for byte. Each `$` is
 * written `$$`, since Compose interpolates `content:` like every other value.
 * @param {Buffer} bytes @param {string} path
 */
function blockLines(bytes, path) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes) || !plainText(text)) throw new Error(`${path} is not plain UTF-8 text with LF line ends.`);
  if (!text.endsWith('\n') || text.endsWith('\n\n')) throw new Error(`${path} must end with exactly one line end.`);
  if (/^\s/.test(text)) throw new Error(`${path} must not start with white space.`);
  return text.slice(0, -1).split('\n').map((line) => line.replaceAll('$', '$$$$'));
}

/**
 * The source with each `file:` config written inline as `content: |`.
 * @param {string} text @param {(path: string) => Buffer | undefined} read @param {string} what
 */
export function inlineConfigs(text, read, what) {
  const lines = text.split('\n');
  const files = configFiles(text, what);
  for (const { index, path } of [...files].reverse()) {
    const bytes = read(path);
    if (!bytes) throw new Error(`${what} names the config file ${path}, which deploy/ lacks.`);
    lines.splice(index, 1, '    content: |', ...blockLines(bytes, path).map((line) => (line ? `      ${line}` : '')));
  }
  return lines.join('\n');
}

// --- Zip ------------------------------------------------------------------------------------------------------

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let value = n;
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
/** @param {Buffer} bytes */
const crc32 = (bytes) => {
  let value = 0xffffffff;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
};

/**
 * A zip archive without compression, so every tool and every zlib reads and writes the same bytes: the entries in the
 * given order, each folder before its files, owned by no one, modes 0644 and 0755, all at TIME (UTC, in the format's
 * two-second steps).
 * @param {Array<{ name: string, data: Buffer }>} files @param {number} time Unix seconds
 */
export function writeZip(files, time) {
  const date = new Date(time * 1000);
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1980 || date.getUTCFullYear() > 2107) throw new Error(`Invalid zip time: ${time}`);
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  const dosDate = ((date.getUTCFullYear() - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  /** @type {Array<{ name: string, data: Buffer, folder: boolean }>} */
  const entries = [];
  const folders = new Set();
  for (const file of files) {
    if (!sourcePath.test(file.name)) throw new Error(`Invalid zip entry name: ${file.name}`);
    const parts = file.name.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      const folder = `${parts.slice(0, depth).join('/')}/`;
      if (!folders.has(folder)) { folders.add(folder); entries.push({ name: folder, data: Buffer.alloc(0), folder: true }); }
    }
    if (entries.some((entry) => entry.name === file.name)) throw new Error(`The zip has ${file.name} twice.`);
    entries.push({ name: file.name, data: file.data, folder: false });
  }
  const locals = [], centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(10, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10); local.writeUInt16LE(dosDate, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18); local.writeUInt32LE(entry.data.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE((3 << 8) | 20, 4); central.writeUInt16LE(10, 6); central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10); central.writeUInt16LE(dosTime, 12); central.writeUInt16LE(dosDate, 14); central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20); central.writeUInt32LE(entry.data.length, 24); central.writeUInt16LE(name.length, 28);
    // Unix mode in the high half; the folder bit for tools that read only the DOS attributes.
    central.writeUInt32LE((((entry.folder ? 0o40755 : 0o100644) << 16) | (entry.folder ? 0x10 : 0)) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, entry.data);
    centrals.push(central, name);
    offset += local.length + name.length + entry.data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/**
 * The entries of a zip writeZip wrote (no compression, no comment): each name with its data and Unix mode.
 * @param {Buffer} zip
 */
export function readZip(zip) {
  const end = zip.length - 22;
  if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50) throw new Error('The zip has no end record where writeZip puts it.');
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  /** @type {Map<string, { data: Buffer, mode: number }>} */
  const entries = new Map();
  for (let index = 0; index < count; index++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error('The zip has a broken central directory.');
    const method = zip.readUInt16LE(at + 10), size = zip.readUInt32LE(at + 20), nameLength = zip.readUInt16LE(at + 28);
    const extra = zip.readUInt16LE(at + 30), comment = zip.readUInt16LE(at + 32), local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    if (method !== 0) throw new Error(`The zip's ${name} is compressed.`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    if (crc32(data) !== zip.readUInt32LE(at + 16)) throw new Error(`The zip's ${name} fails its CRC.`);
    entries.set(name, { data: Buffer.from(data), mode: zip.readUInt32LE(at + 38) >>> 16 });
    at += 46 + nameLength + extra + comment;
  }
  return entries;
}

// --- The assets -----------------------------------------------------------------------------------------------

/**
 * Every asset a commit's deploy/release/nas-assets.txt lists, built from its deploy/ files (`read` gives a file of
 * deploy/ by its path there, or nothing).
 * @param {{ read: (path: string) => Buffer | undefined, pins: Record<string, string>, time: number }} options
 * @returns {Map<string, Buffer>}
 */
export function buildNasAssets({ read, pins, time }) {
  const listed = read(nasListPath);
  if (!listed) throw new Error(`deploy/${nasListPath} is missing.`);
  /** @type {Map<string, Buffer>} */
  const built = new Map();
  for (const asset of readNasList(listed.toString('utf8'))) {
    if (!assetName.test(asset.name) || built.has(asset.name)) throw new Error(`Invalid or repeated asset name: ${asset.name}`);
    if (isOtherReleaseAsset(asset.name)) throw new Error(`The asset name ${asset.name} is another release asset's.`);
    if (!sourcePath.test(asset.source)) throw new Error(`Invalid asset source: ${asset.source}`);
    const source = read(asset.source);
    if (!source) throw new Error(`deploy/${asset.source} is missing.`);
    const what = `deploy/${asset.source}`;
    if (asset.kind === 'file') { built.set(asset.name, Buffer.from(source)); continue; }
    const text = source.toString('utf8');
    if (!plainText(text)) throw new Error(`${what} is not plain text with LF line ends.`);
    const pinned = pinImages(text, pins, what);
    if (asset.kind === 'compose') {
      built.set(asset.name, Buffer.from(inlineConfigs(pinned, read, what), 'utf8'));
      continue;
    }
    const files = configFiles(pinned, what).map(({ path }) => {
      const data = read(path);
      if (!data) throw new Error(`${what} names the config file ${path}, which deploy/ lacks.`);
      return { name: path, data };
    });
    built.set(asset.name, writeZip([{ name: 'compose.yaml', data: Buffer.from(pinned, 'utf8') }, ...files], time));
  }
  return built;
}

/**
 * The manifest lines of built assets, in list order.
 * @param {Map<string, Buffer>} assets
 */
export const nasManifestLines = (assets) => [...assets].map(([name, bytes]) => `nas.${name}=sha256:${sha256(bytes)}`);

// --- Command --------------------------------------------------------------------------------------------------

/**
 * A commit's deploy/ files and time, read with git. `read` gives nothing only for a path the commit's tree lacks; any
 * other git failure (a commit or object a shallow clone lacks, a repository git refuses) throws with git's own message,
 * so it never reads as a missing file.
 * @param {string} repository @param {string} revision
 */
export function gitDeployFiles(repository, revision) {
  /** @param {string[]} args */
  const git = (args) => {
    // The repository may belong to another user than the one running this (a root test on a runner's checkout).
    const result = spawnSync('git', ['-c', `safe.directory=${repository}`, '-C', repository, ...args],
      { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString('utf8').trim()}`);
    return result.stdout;
  };
  return {
    time: Number(git(['show', '-s', '--format=%ct', revision]).toString('utf8').trim()),
    /** @param {string} path */
    read: (path) => {
      // `MODE TYPE OBJECT\tPATH`, or nothing for a path the tree lacks. A folder or a submodule is no file to read.
      const entry = git(['--literal-pathspecs', 'ls-tree', revision, '--', `deploy/${path}`]).toString('utf8');
      if (!entry) return undefined;
      if (entry.split(' ')[1] !== 'blob') throw new Error(`deploy/${path} is not a file.`);
      return git(['show', `${revision}:deploy/${path}`]);
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    /** @type {Record<string, string>} */
    const pins = {};
    let revision = '', out = '';
    while (args.length) {
      const flag = args.shift(), value = args.shift();
      if (value === undefined) throw new Error(`Missing value for ${flag}`);
      if (flag === '--revision') revision = value;
      else if (flag === '--out') out = value;
      else if (flag === '--pin') {
        const at = value.indexOf('=');
        if (at < 1 || Object.hasOwn(pins, value.slice(0, at))) throw new Error(`Invalid or repeated --pin: ${value}`);
        pins[value.slice(0, at)] = value.slice(at + 1);
      } else throw new Error(`Unknown argument: ${flag}`);
    }
    if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('Use --revision with a full commit SHA.');
    if (!out) throw new Error('Give --out.');
    const { read, time } = gitDeployFiles(resolve(dirname(fileURLToPath(import.meta.url)), '../..'), revision);
    const assets = buildNasAssets({ read, pins, time });
    mkdirSync(out, { recursive: true });
    for (const [name, bytes] of assets) {
      writeFileSync(join(out, name), bytes);
      chmodSync(join(out, name), 0o644);
    }
    process.stdout.write(`${nasManifestLines(assets).join('\n')}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
