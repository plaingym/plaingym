// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, fchmodSync, fchownSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  statSync, unlinkSync, writeFileSync, type BigIntStats,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  assertSameSecret, assertUsableSecret, bootstrapSecrets, SecretFileError, secretFileMessages, secretFileValue, type BootstrapSecret,
  type SecretReader,
} from '../core/secret-files.js';
import { setupLink } from '../areas/setup/setup.token.js';
import {
  checkRoute, initOriginFiles, installOrigin, localCertificateFiles, originCheck, readNonce, RouteError, setupState, waitUntil,
  type FetchOrigin, type OriginFileOptions, type SetupState, type WaitOptions,
} from './https-route.js';

/**
 * Each file's owner and mode: `node` (1000) in the app image, `postgres` (999) in the Debian PostgreSQL image
 * `deploy/compose.yaml` pins. The role passwords are read by both, so `postgres` reads them through the group.
 */
export const secretFileOwners: Record<SecretReader, { uid: number; gid: number; mode: number }> = {
  postgres: { uid: 999, gid: 999, mode: 0o600 },
  app: { uid: 1000, gid: 1000, mode: 0o600 },
  both: { uid: 1000, gid: 999, mode: 0o640 },
};

export interface InitOptions {
  /** Whether the process runs as root, which may give each new file to the user that reads it. */
  readonly root: boolean;
  readonly chown?: (fd: number, uid: number, gid: number) => void;
  readonly originFiles?: OriginFileOptions;
  /** Waits while another init holds a directory's lock (tests pass their own). */
  readonly sleep?: (ms: number) => void;
}

/** 32 random bytes as 64 hex characters, the length the installer uses for every bootstrap secret. */
const generate = () => randomBytes(32).toString('hex');
const partialSuffix = '.partial';
const setupToken = bootstrapSecrets.find(secret => secret.name === 'SETUP_TOKEN')!;

function existingValue(secret: BootstrapSecret, path: string): string | undefined {
  try { lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new SecretFileError(secretFileMessages.unreadable(secret, path));
  }
  let content: string;
  try { content = readFileSync(path, 'utf8'); } catch { throw new SecretFileError(secretFileMessages.unreadable(secret, path)); }
  return secretFileValue(secret, path, content);
}

/**
 * Leftovers of an init that stopped while writing, which never became the secret file. Only ones over a minute old:
 * a newer one may be another init's, written while it holds a lock this init took over as stale.
 */
function removePartials(path: string): void {
  let names: string[];
  try { names = readdirSync(dirname(path)); } catch { return; }
  const prefix = `.${basename(path)}.`;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(partialSuffix)) continue;
    const partial = join(dirname(path), name);
    try { if (Date.now() - lstatSync(partial).mtimeMs > staleLockMs) unlinkSync(partial); } catch { /* Gone already. */ }
  }
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? 'unknown error';

/** Makes a secret file's directory. */
function makeDirectory(directory: string): void {
  let created: string | undefined;
  try { created = mkdirSync(directory, { recursive: true }); } catch (error) {
    throw new SecretFileError(`The init can't make the directory ${directory} (${errorCode(error)}). Refusing to start`);
  }
  // The image's entrypoint runs with umask 077, which would leave a new directory to root alone: open each one it
  // made to the readers, whose files keep their own modes.
  if (created) for (let made = resolve(directory); made.length >= resolve(created).length; made = dirname(made)) chmodSync(made, 0o755);
}

const noHardLinks = (directory: string, error: unknown) => new SecretFileError(
  `The directory ${directory} doesn't support hard links (${errorCode(error)}), which the init needs to put each secret file in place whole; ` +
  'some SMB and CIFS mounts lack them. Keep the secret files on a named volume or a local disk. Refusing to start');

const lockName = '.gym-app-init.lock';
const lockPollMs = 100;
/**
 * Making the secret files takes milliseconds, so a lock this old, or one another init has held this long while this
 * one waited, was left by an init that stopped: it is removed rather than block every later init.
 */
const staleLockMs = 60_000;
const sleepSync = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/**
 * Takes the directory's init lock, waiting while another init holds it, and checks that the directory can hold the
 * links each new file is put in place with. Returns the release.
 */
function lockDirectory(directory: string, sleep: (ms: number) => void): () => void {
  const lock = join(directory, lockName);
  /** Which file holds the lock: another init's new lock at the same path is a different file, or a later one. */
  const identify = (stats: BigIntStats) => ({ id: `${stats.dev}:${stats.ino}:${stats.mtimeNs}`, mtimeMs: Number(stats.mtimeMs) });
  // The lock itself, never what it may point to: a dangling link there would otherwise never be identified or aged.
  const identity = () => { try { return identify(lstatSync(lock, { bigint: true })); } catch { return undefined; } };
  let seen: string | undefined, waited = 0, mine: string;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      try { mine = identify(fstatSync(fd, { bigint: true })).id; } finally { closeSync(fd); }
      break;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw new SecretFileError(`The init can't create files in ${directory} (${errorCode(error)}). Refusing to start`);
    }
    const held = identity();
    if (!held) continue;
    if (held.id !== seen) { seen = held.id; waited = 0; }
    if (waited >= staleLockMs || Date.now() - held.mtimeMs > staleLockMs) {
      // Only the file judged stale: another init that removed it first may already hold a new lock here.
      if (identity()?.id === held.id) try { unlinkSync(lock); } catch (error) {
        if (errorCode(error) !== 'ENOENT') throw new SecretFileError(`The init can't remove the stale lock ${lock} (${errorCode(error)}). Refusing to start`);
      }
      seen = undefined;
      continue;
    }
    sleep(lockPollMs);
    waited += lockPollMs;
  }
  // Only this init's own lock: one a later init removed as stale and replaced is that init's.
  const release = () => { if (identity()?.id === mine) try { unlinkSync(lock); } catch { /* Already removed. */ } };
  const probe = join(directory, `${lockName}.${randomBytes(6).toString('hex')}.link`);
  try { linkSync(lock, probe); } catch (error) { release(); throw noHardLinks(directory, error); }
  try { unlinkSync(probe); } catch (error) {
    release();
    throw new SecretFileError(`The init can't remove its link check ${probe} (${errorCode(error)}). Refusing to start`);
  }
  return release;
}

/**
 * Writes the whole value to a new file beside the target, then links it into place: the link fails if the target
 * exists, so a file is never replaced, and a stopped run never leaves a partly written secret under the target's name.
 * The caller holds the directory's lock, so any partial file there is a stopped run's.
 */
function createSecretFile(secret: BootstrapSecret, path: string, value: string, options: InitOptions): void {
  const directory = dirname(path);
  removePartials(path);
  const owner = secretFileOwners[secret.reader];
  const partial = join(directory, `.${basename(path)}.${randomBytes(6).toString('hex')}${partialSuffix}`);
  const fd = openSync(partial, 'wx', 0o600);
  try {
    writeFileSync(fd, value);
    // The mode first: once the file belongs to another user, root needs a further capability to change it.
    if (options.root) {
      fchmodSync(fd, owner.mode);
      (options.chown ?? fchownSync)(fd, owner.uid, owner.gid);
    }
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { linkSync(partial, path); } catch (error) {
    if (errorCode(error) === 'EEXIST') throw new SecretFileError(`The file ${secret.file} names appeared while the init made it: ${path}. Run the init again`);
    // The lock's link check passed, so links work here: name what did fail (a full disk, say).
    throw new SecretFileError(`The init can't put the file ${secret.file} names in place: ${path} (${errorCode(error)}). Refusing to start`);
  } finally { unlinkSync(partial); }
  // Keep the new name across a power loss, where the platform can sync a directory.
  try {
    const directoryFd = openSync(directory, 'r');
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  } catch { /* Not every platform opens a directory for syncing; the file itself is synced. */ }
}

/**
 * The one-shot init: for each bootstrap secret whose `<NAME>_FILE` is set, keeps an existing file unchanged, or
 * creates a missing one from the variable when it is set, else from 32 random bytes. Everything is checked before the
 * first file is written. Returns one line per secret (variable names and paths, never a value).
 */
export function initSecretFiles(env: NodeJS.ProcessEnv, options: InitOptions): string[] {
  const configured = bootstrapSecrets.filter(secret => env[secret.file]);
  if (!configured.length) throw new SecretFileError('Set the <NAME>_FILE variable of each secret the init should create');
  const first = planSecretFiles(env, configured);
  const missing = first.filter(entry => entry.existing === undefined);
  if (missing.length && !options.root)
    throw new SecretFileError(`Run the init as root (user 0) so each new file belongs to the user that reads it: ${missing.map(entry => entry.secret.file).join(', ')}`);
  if (!missing.length) return first.map(({ secret, path }) => `kept ${secret.file} ${path}`);
  // Another init may be making the same files: each directory's lock lets one at a time plan again and write.
  const directories = [...new Set(missing.map(entry => resolve(dirname(entry.path))))].sort();
  for (const directory of directories) makeDirectory(directory);
  const releases: (() => void)[] = [];
  try {
    for (const directory of directories) releases.push(lockDirectory(directory, options.sleep ?? sleepSync));
    const plan = planSecretFiles(env, configured);
    return plan.map(({ secret, path, given, existing }) => {
      if (existing !== undefined) return `kept ${secret.file} ${path}`;
      createSecretFile(secret, path, given || generate(), options);
      return given ? `seeded ${secret.file} ${path} from ${secret.name}` : `generated ${secret.file} ${path}`;
    });
  } finally { for (const release of releases.reverse()) release(); }
}

/** Identifies a secret's file by its full path and, when it exists, the file itself (a link or another name for it). */
function fileKeys(path: string): string[] {
  const keys = [`path:${resolve(path)}`];
  try {
    // As big integers: some file IDs (NTFS's) don't fit a double, so two files could round to one.
    const { dev, ino } = statSync(path, { bigint: true });
    if (ino) keys.push(`inode:${dev}:${ino}`);
  } catch { /* Missing, or refused when its value is read. */ }
  return keys;
}

/**
 * Reads each configured secret's file and checks what the init would do with it, writing nothing: no two secrets on
 * one file, a variable that matches an existing file, and a variable that would seed a missing one that its reader
 * accepts.
 */
function planSecretFiles(env: NodeJS.ProcessEnv, configured: readonly BootstrapSecret[]) {
  const files = new Map<string, BootstrapSecret>();
  return configured.map(secret => {
    const path = env[secret.file]!, given = env[secret.name];
    for (const key of fileKeys(path)) {
      const other = files.get(key);
      if (other) throw new SecretFileError(secretFileMessages.samePath(other, secret, path));
      files.set(key, secret);
    }
    const existing = existingValue(secret, path);
    if (existing !== undefined) assertSameSecret(secret, given, existing);
    else if (given) assertUsableSecret(secret, given);
    return { secret, path, given, existing };
  });
}

/** The setup link the init prints last, from the token it kept or created and `PUBLIC_ORIGIN` or `GYM_HOSTNAME`. */
export function initSetupLink(env: NodeJS.ProcessEnv): string {
  const tokenPath = env.SETUP_TOKEN_FILE;
  const token = tokenPath ? existingValue(setupToken, tokenPath) : env.SETUP_TOKEN;
  const origin = env.PUBLIC_ORIGIN || (env.GYM_HOSTNAME ? `https://${env.GYM_HOSTNAME}` : undefined);
  if (!origin) throw new SecretFileError('Set GYM_HOSTNAME or PUBLIC_ORIGIN to print the setup link');
  if (!token) throw new SecretFileError('Set SETUP_TOKEN_FILE or SETUP_TOKEN to print the setup link');
  return setupLink(origin, token);
}

type Io = { stdout(line: string): void; stderr(line: string): void };

/**
 * `gym-app init`: checks the HTTPS route when `HTTPS_ROUTE` is set, prints what it did with each file, then the setup
 * link. With `PLAINGYM_ORIGIN_NONCE_FILE` set it also keeps or makes the origin check's files, and leaves the link to
 * `gym-app init --setup-link`, which prints it once the gym's address reaches this install. Returns the exit status.
 */
export function runInit(options: InitOptions, io: Io, env: NodeJS.ProcessEnv = process.env): number {
  try {
    const route = checkRoute(env);
    for (const line of initSecretFiles(env, options)) io.stdout(line);
    for (const line of initOriginFiles(env, route, options.originFiles)) io.stdout(line);
    if (env.PLAINGYM_ORIGIN_NONCE_FILE) io.stdout(`The setup link follows in the setup-link container's log once ${installOrigin(env).origin} reaches this install`);
    else io.stdout(`Setup link: ${initSetupLink(env)}`);
    return 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : 'The init failed');
    return 1;
  }
}

export interface SetupLinkOptions extends WaitOptions {
  readonly fetch?: FetchOrigin;
}

/**
 * `gym-app init --setup-link`: waits until the origin check through the gym's address answers the value the init
 * wrote, logging what to fix meanwhile, then until the app answers there, and prints the setup link (or, once setup
 * is done, where to sign in). Returns the exit status.
 */
export async function runSetupLink(io: Io, env: NodeJS.ProcessEnv = process.env, options: SetupLinkOptions = {}): Promise<number> {
  try {
    const checked = checkRoute(env);
    if (!checked) throw new RouteError('Set HTTPS_ROUTE to the route of the x-https line in use: certificate, tunnel, proxy or local');
    const nonce = readNonce(env.PLAINGYM_ORIGIN_NONCE_FILE), link = initSetupLink(env), { origin, route } = checked;
    let ca: Buffer | undefined;
    if (route === 'local') {
      const { certificate } = localCertificateFiles(dirname(env.PLAINGYM_ORIGIN_NONCE_FILE!));
      try { ca = readFileSync(certificate); } catch { throw new RouteError(`The local test certificate ${certificate} can't be read: start the project again so the init makes it`); }
    }
    io.stdout(`Waiting until ${origin.origin} reaches this install: ${origin.origin}/.well-known/plaingym-origin must answer ${nonce}`);
    await waitUntil(originCheck(origin, route, nonce, ca, options.fetch), io.stdout, options);
    let state: SetupState | undefined;
    await waitUntil(async () => {
      const answer = await setupState(origin, ca, options.fetch);
      if (answer === 'open' || answer === 'complete') { state = answer; return undefined; }
      return `${origin.origin} reaches this install, but the gym's app doesn't answer there yet${answer ? ` (HTTP ${answer.status})` : ''}. It starts once the database is ready: read the app container's log`;
    }, io.stdout, options);
    if (state === 'complete') io.stdout(`${origin.origin} reaches this install, and its setup is complete: sign in at ${origin.origin}/login`);
    else {
      io.stdout(`${origin.origin} reaches this install.`);
      io.stdout(`Setup link: ${link}`);
    }
    return 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : 'The setup link check failed');
    return 1;
  }
}
