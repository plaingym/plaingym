// SPDX-License-Identifier: AGPL-3.0-only
import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, fchmodSync, fchownSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, statSync, unlinkSync, writeFileSync,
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
  /** Secrets (`APP_ENCRYPTION_KEY`, say) whose missing file may get a new value though other files exist (`--regenerate`). */
  readonly regenerate?: readonly string[];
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

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? 'unknown error';

/**
 * Leftovers of an init that stopped while writing, which never became the secret file. The caller holds the
 * directory's lock, so no other init is writing one now.
 */
function removePartials(path: string): void {
  const directory = dirname(path), prefix = `.${basename(path)}.`;
  let names: string[];
  try { names = readdirSync(directory); } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw new SecretFileError(`The init can't read the directory ${directory} (${errorCode(error)}). Refusing to start`);
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(partialSuffix)) continue;
    const partial = join(directory, name);
    try { unlinkSync(partial); } catch (error) {
      if (errorCode(error) !== 'ENOENT') throw new SecretFileError(`The init can't remove ${partial}, a stopped init's partial file (${errorCode(error)}). Refusing to start`);
    }
  }
}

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
 * Making the files takes milliseconds (a local test certificate, a second or two), and an init never waits while it
 * holds a lock, so a lock this init has seen unchanged for this long of its own waiting was left by an init that
 * stopped: it is removed rather than block every later init. Only time this init measured counts, never the lock's
 * timestamp, which a network volume's clock may set.
 */
const staleLockMs = 60_000;
const sleepSync = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
/** The holder of a lock whose content can't be read (a dangling link, say), which still keeps the place. */
const unreadableLock = 'unreadable';

/** The random token in a lock file (empty while its init is writing it), or undefined when there is no lock. */
function lockHolder(lock: string): string | undefined {
  try { return readFileSync(lock, 'utf8'); } catch {
    try { lstatSync(lock); return unreadableLock; } catch { return undefined; }
  }
}

/** Creates the lock with a new random token in it; undefined when another init holds it. */
function takeLock(directory: string, lock: string): string | undefined {
  let fd: number;
  try { fd = openSync(lock, 'wx', 0o600); } catch (error) {
    if (errorCode(error) === 'EEXIST') return undefined;
    throw new SecretFileError(`The init can't create files in ${directory} (${errorCode(error)}). Refusing to start`);
  }
  const token = randomBytes(16).toString('hex');
  try { writeFileSync(fd, token); } catch (error) {
    closeSync(fd);
    try { unlinkSync(lock); } catch { /* Left for a later init to judge stopped. */ }
    throw new SecretFileError(`The init can't write its lock ${lock} (${errorCode(error)}). Refusing to start`);
  }
  closeSync(fd);
  return token;
}

/** Removes the lock only while it holds this init's token: one a later init took over and replaced is that init's. */
function releaseLock(lock: string, token: string): void {
  if (lockHolder(lock) === token) try { unlinkSync(lock); } catch { /* Already removed. */ }
}

/**
 * Removes a lock judged stale, atomically: it is renamed to a name of this init's own, so of two inits that judged it
 * stale only one gets it, and then checked. When what this init got is a newer lock (the other init removed the stale
 * one and took its own in between), it is put back, unless a third init has taken the place meanwhile.
 */
function removeStaleLock(lock: string, stale: string): void {
  const claimed = `${lock}.${randomBytes(6).toString('hex')}.stale`;
  try { renameSync(lock, claimed); } catch (error) {
    if (errorCode(error) === 'ENOENT') return;
    throw new SecretFileError(`The init can't remove the stale lock ${lock} (${errorCode(error)}). Refusing to start`);
  }
  if (lockHolder(claimed) !== stale) try { linkSync(claimed, lock); } catch { /* A third init holds the place. */ }
  try { unlinkSync(claimed); } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw new SecretFileError(`The init can't remove the stale lock ${claimed} (${errorCode(error)}). Refusing to start`);
  }
}

/** Checks that a directory can hold the links each new secret file is put in place with, by linking the lock. */
function checkLinks(directory: string, lock: string): void {
  const probe = join(directory, `${lockName}.${randomBytes(6).toString('hex')}.link`);
  try { linkSync(lock, probe); } catch (error) { throw noHardLinks(directory, error); }
  try { unlinkSync(probe); } catch (error) {
    throw new SecretFileError(`The init can't remove its link check ${probe} (${errorCode(error)}). Refusing to start`);
  }
}

/** A directory's real path, so that two spellings of it (a symlink, say) share one lock. */
function realDirectory(directory: string): string {
  try { return realpathSync.native(directory); } catch (error) {
    throw new SecretFileError(`The init can't read the directory ${directory} (${errorCode(error)}). Refusing to start`);
  }
}

export interface LockOptions {
  /** Whether to check that each directory can hold hard links, which the secret files are put in place with. */
  readonly links: boolean;
  readonly sleep?: ((ms: number) => void) | undefined;
}

/**
 * Makes each directory and takes its init lock (each real directory once, in one order for every init), waiting while
 * another init holds one. It never waits holding a lock: it lets go of those it took and starts over, so its own locks
 * never look stopped to another init. Returns the release of every lock.
 */
export function lockDirectories(directories: readonly string[], options: LockOptions): () => void {
  const byReal = new Map<string, string>();
  for (const directory of directories) {
    makeDirectory(directory);
    const real = realDirectory(directory);
    if (!byReal.has(real)) byReal.set(real, directory);
  }
  const locks = [...byReal].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, directory]) => ({ directory, lock: join(directory, lockName) }));
  const sleep = options.sleep ?? sleepSync;
  /** The holder this init last saw in each busy lock, and how long it has waited on it unchanged. */
  const watched = new Map<string, { holder: string; waited: number }>();
  for (;;) {
    const held: { lock: string; token: string }[] = [];
    const release = () => { for (const { lock, token } of held.splice(0).reverse()) releaseLock(lock, token); };
    let busy: string | undefined;
    try {
      for (const { directory, lock } of locks) {
        const token = takeLock(directory, lock);
        if (token === undefined) { busy = lock; break; }
        held.push({ lock, token });
        if (options.links) checkLinks(directory, lock);
      }
    } catch (error) { release(); throw error; }
    if (busy === undefined) return release;
    release();
    const holder = lockHolder(busy);
    if (holder === undefined) continue;
    const seen = watched.get(busy);
    if (seen?.holder !== holder) watched.set(busy, { holder, waited: 0 });
    else if (seen.waited >= staleLockMs) {
      removeStaleLock(busy, holder);
      watched.delete(busy);
      continue;
    }
    sleep(lockPollMs);
    watched.get(busy)!.waited += lockPollMs;
  }
}

/**
 * Writes the whole value to a new file beside the target, then links it into place: the link fails if the target
 * exists, so a file is never replaced, and a stopped run never leaves a partly written secret under the target's name.
 * The caller holds the directory's lock and removed every partial file there, a stopped run's.
 */
function createSecretFile(secret: BootstrapSecret, path: string, value: string, options: InitOptions): void {
  const directory = dirname(path);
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
  let linkError: unknown;
  try { linkSync(partial, path); } catch (error) { linkError = error; }
  // Gone already only if another init judged this one stopped and removed it; a link error says more than this one.
  try { unlinkSync(partial); } catch (error) { if (linkError === undefined && errorCode(error) !== 'ENOENT') throw error; }
  if (linkError !== undefined) {
    if (errorCode(linkError) === 'EEXIST') throw new SecretFileError(`The file ${secret.file} names appeared while the init made it: ${path}. Run the init again`);
    // The lock's link check passed, so links work here: name what did fail (a full disk, say).
    throw new SecretFileError(`The init can't put the file ${secret.file} names in place: ${path} (${errorCode(linkError)}). Refusing to start`);
  }
  // Keep the new name across a power loss, where the platform can sync a directory.
  try {
    const directoryFd = openSync(directory, 'r');
    try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
  } catch { /* Not every platform opens a directory for syncing; the file itself is synced. */ }
}

/** The secrets `--regenerate` and `INIT_REGENERATE` (names separated by commas or spaces) allow a new value for. */
function regeneratedSecrets(env: NodeJS.ProcessEnv, options: InitOptions): Set<string> {
  const names = [...options.regenerate ?? [], ...(env.INIT_REGENERATE ?? '').split(/[\s,]+/)].filter(Boolean);
  const unknown = names.filter(name => !bootstrapSecrets.some(secret => secret.name === name));
  if (unknown.length) {
    throw new SecretFileError(`--regenerate and INIT_REGENERATE take the names of bootstrap secrets (${bootstrapSecrets.map(secret => secret.name).join(', ')}), not ${unknown.map(name => JSON.stringify(name.slice(0, 40))).join(', ')}. Refusing to start`);
  }
  return new Set(names);
}

/**
 * Refuses to make a new value for a missing file while another configured file exists: the install already uses the
 * value it held, which a new one can't replace (a new `APP_ENCRYPTION_KEY` can't open what the old one encrypted, and a
 * new role password doesn't match PostgreSQL's). A variable that seeds the file, or `--regenerate`, allows it.
 */
function refuseNewValues(plan: ReturnType<typeof planSecretFiles>, regenerate: ReadonlySet<string>): void {
  if (!plan.some(entry => entry.existing !== undefined)) return;
  const refused = plan.filter(entry => entry.existing === undefined && !entry.given && !regenerate.has(entry.secret.name));
  if (!refused.length) return;
  throw new SecretFileError(
    `${refused.map(({ secret, path }) => `The file ${secret.file} names is missing: ${path}.`).join(' ')} The other secret files exist, so this ` +
    'install already uses the value it held, and a new one would not match it. Restore the file from where you keep a copy, ' +
    `or, to make a new value, run the init with ${refused.map(({ secret }) => `--regenerate ${secret.name}`).join(' ')} ` +
    `(or INIT_REGENERATE=${refused.map(({ secret }) => secret.name).join(',')}). Refusing to start`);
}

/**
 * The one-shot init: for each bootstrap secret whose `<NAME>_FILE` is set, keeps an existing file unchanged, or
 * creates a missing one from the variable when it is set, else from 32 random bytes; once another of the files exists,
 * only for a secret `--regenerate` names. Everything is checked before the first file is written. Returns one line per
 * secret (variable names and paths, never a value).
 */
export function initSecretFiles(env: NodeJS.ProcessEnv, options: InitOptions): string[] {
  const configured = bootstrapSecrets.filter(secret => env[secret.file]);
  if (!configured.length) throw new SecretFileError('Set the <NAME>_FILE variable of each secret the init should create');
  const regenerate = regeneratedSecrets(env, options);
  const first = planSecretFiles(env, configured);
  const missing = first.filter(entry => entry.existing === undefined);
  if (missing.length && !options.root)
    throw new SecretFileError(`Run the init as root (user 0) so each new file belongs to the user that reads it: ${missing.map(entry => entry.secret.file).join(', ')}`);
  if (!missing.length) return first.map(({ secret, path }) => `kept ${secret.file} ${path}`);
  // Another init may be making the same files: each directory's lock lets one at a time plan again and write. Whether
  // a missing file is new to the install is decided under the lock too, never from another init's files half made.
  const directories = missing.map(entry => dirname(entry.path));
  const release = lockDirectories(directories, { links: true, sleep: options.sleep });
  try {
    const plan = planSecretFiles(env, configured);
    refuseNewValues(plan, regenerate);
    const locked = new Set(directories.map(realDirectory));
    for (const { path } of plan) if (locked.has(realDirectory(dirname(path)))) removePartials(path);
    return plan.map(({ secret, path, given, existing }) => {
      if (existing !== undefined) return `kept ${secret.file} ${path}`;
      createSecretFile(secret, path, given || generate(), options);
      return given ? `seeded ${secret.file} ${path} from ${secret.name}` : `generated ${secret.file} ${path}`;
    });
  } finally { release(); }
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

/** Exit status `runInit` returns for a `SecretFileError` refusal, distinct from unexpected failures (1) and bad usage (2). */
export const initRefusalStatus = 3;

/**
 * `gym-app init`: checks the HTTPS route when `HTTPS_ROUTE` is set, prints what it did with each file, then the setup
 * link. With `PLAINGYM_ORIGIN_NONCE_FILE` set it also keeps or makes the origin check's files, and leaves the link to
 * `gym-app init --setup-link`, which prints it once the gym's address reaches this install. Returns the exit status:
 * 0 on success, `initRefusalStatus` (3) on a `SecretFileError` refusal, and 1 on any other failure.
 */
export function runInit(options: InitOptions, io: Io, env: NodeJS.ProcessEnv = process.env): number {
  try {
    const route = checkRoute(env);
    for (const line of initSecretFiles(env, options)) io.stdout(line);
    // The origin files hold no secret and need no links, but two inits must not pair one's certificate with the other's key.
    const lock = (directory: string) => lockDirectories([directory], { links: false, sleep: options.sleep });
    for (const line of initOriginFiles(env, route, { lock, ...options.originFiles })) io.stdout(line);
    if (env.PLAINGYM_ORIGIN_NONCE_FILE) io.stdout(`The setup link follows in the setup-link container's log once ${installOrigin(env).origin} reaches this install`);
    else io.stdout(`Setup link: ${initSetupLink(env)}`);
    return 0;
  } catch (error) {
    io.stderr(error instanceof Error ? error.message : 'The init failed');
    return error instanceof SecretFileError ? initRefusalStatus : 1;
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
